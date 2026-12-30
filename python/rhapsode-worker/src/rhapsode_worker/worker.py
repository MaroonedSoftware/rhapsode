"""The engine's state, and everything the SDK does so no adapter has to. protocol.md § 3 and § 8."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Callable, Iterator
from dataclasses import replace
from pathlib import Path
from typing import Any

from . import encoding, streaming
from . import text as textwork
from .blends import parse_blend
from .engine import (
    BlendRequest,
    CreateVoiceRequest,
    DialogueRequest,
    DialogueTurn,
    Engine,
    SpeakRequest,
    Variant,
    Voice,
    check_voice_id,
    segmentation_document,
)
from .errors import BadRequest, Overloaded, Unsupported, WorkerError, classify
from .listen import SUPPORTED_CONTRACTS
from .log import Log
from .memory import Snapshot, cost, release, snapshot


class Worker:
    """One engine, its model state, and the rules the protocol puts on both.

    The worker obeys and the core decides: there is no idle timer here, no eviction policy and no
    opinion about how many models should be resident. Those live in the core, which is the only
    component that can see the whole card.
    """

    def __init__(self, engine: Engine, contract: int, log: Log) -> None:
        self.engine = engine
        self.contract = contract
        self.log = log

        self.model = "unloaded"
        #: What the loaded model is holding, when anything could measure it. protocol.md § 3.
        self.model_bytes: int | None = None
        self.draining = False
        self._transition = asyncio.Lock()
        self._slots = asyncio.Semaphore(max(1, engine.concurrency))
        #: Synthesis threads still running, abandoned ones included. A slot is released when the
        #: request ends; this only falls when the engine's call does. protocol.md § 3.
        self._synthesising = 0
        self._settled = asyncio.Condition()
        #: Held until they run, since the loop keeps only a weak reference to a task.
        self._announcements: set[asyncio.Task[None]] = set()
        #: Set by serve(), so that /terminate can ask the server to stop without importing it.
        self.stop: Callable[[], None] = lambda: None

    # ---------------------------------------------------------------- documents

    def health(self) -> dict[str, Any]:
        document: dict[str, Any] = {
            "process": "draining" if self.draining else "up",
            "model": self.model,
        }
        if self.engine.variant is not None:
            document["variant"] = self.engine.variant
        device = self.engine.device
        document["device"] = device.type if device.vram_bytes is None else f"{device.type}:0"
        if device.vram_bytes is not None:
            document["vramBytes"] = device.vram_bytes
        # `vramBytes` is what the card holds and `modelBytes` is what this model took of it. A core
        # choosing what to evict needs the second, and has only ever been given the first.
        if self.model_bytes is not None:
            document["modelBytes"] = self.model_bytes
        return document

    def capabilities(self) -> dict[str, Any]:
        engine = self.engine
        variants = engine.variants()
        reference = engine.reference_seconds()
        formats = engine.reference_formats()
        cloning = {
            "supported": engine.supports_cloning,
            **({} if reference is None else {"referenceSeconds": list(reference)}),
            **({} if formats is None else {"formats": list(formats)}),
        }
        blending = {"supported": engine.supports_blending}
        segmentation = segmentation_document(engine.segment_characters)

        document: dict[str, Any] = {
            "contract": self.contract,
            "engine": {
                "id": engine.id,
                "displayName": engine.display_name or engine.id,
                "adapterVersion": engine.adapter_version,
                **({} if engine.upstream_version is None else {"upstreamVersion": engine.upstream_version}),
            },
            "license": _license_document(engine.license),
            "device": engine.device.document(),
            # On every variant as well as `current`, because cloning and blending need no model and a
            # client must be able to tell an engine that cannot from one that is idle. protocol.md § 4.
            "variants": {
                name: {
                    **self._variant_document(variant),
                    "cloning": cloning,
                    "blending": blending,
                    "segmentation": segmentation,
                }
                for name, variant in variants.items()
            },
            "formats": encoding.available_formats(),
        }

        # `current` is absent while nothing is resident, because a worker in up(unloaded) has
        # nothing to describe and an invented answer is worse than no answer. protocol.md § 4.
        if self.model == "loaded" and engine.variant is not None:
            resident = variants[engine.variant]
            document["current"] = {
                **self._variant_document(resident),
                "variant": engine.variant,
                "maxCharacters": resident.max_characters or engine.max_characters,
                "cloning": cloning,
                "blending": blending,
                "segmentation": segmentation,
                "streaming": {"supported": True, "granularity": "chunk"},
                "nativeFormat": {
                    "encoding": engine.native_format.encoding,
                    "sampleRate": engine.native_format.sample_rate,
                    "channels": engine.native_format.channels,
                },
            }
        return document

    def _variant_document(self, variant: Variant) -> dict[str, Any]:
        """A variant as the capability document shows it, with `dialogue` wherever the engine
        overrides it and nowhere else, so a client knows before it asks. protocol.md § 4."""
        document = variant.document()
        if self.engine.supports_dialogue:
            document["dialogue"] = {"maxSpeakers": self.engine.max_speakers}
        return document

    def voices(self) -> list[dict[str, Any]]:
        labels = self._labels().read()
        return [_labelled(voice.document(), labels) for voice in self.engine.voices()]

    # ---------------------------------------------------------------- residency

    async def ensure_loaded(self, variant: str | None = None) -> None:
        """Load on demand. protocol.md § 3.

        `/speak` does not fail with "no model loaded" and does not require `/load` first. The
        alternative was measured on a running station: the client called a model-info endpoint
        before every single synthesis to find out whether the previous request's unload had emptied
        the server, because nothing else would notice.
        """
        wanted = self.engine.effective_variant(variant)
        async with self._transition:
            await self._ensure_loaded_locked(wanted)

    async def _ensure_loaded_locked(self, wanted: str) -> None:
        if self.model == "loaded" and self.engine.variant == wanted:
            return
        if self.model == "loaded":
            await self._unload_locked()
        await self._load_locked(wanted)

    async def _load_locked(self, variant: str) -> None:
        """Load, and if that fails clear the wreckage and try exactly once more.

        A load that dies on CUDA OOM strands its own partial allocations: 3.5 GiB was measured
        stranded on a 16 GiB card. An immediate retry therefore throws itself at a card it has just
        filled. Unload-then-load-once covers the common case of a card that was briefly full and has
        since freed up, and it lives here so that every adapter gets it without knowing about it.

        Exactly once, because a second failure is a fact about the card rather than about timing,
        and a loop would hold the transition lock while the core waits to try something else.
        """
        try:
            await self._attempt_load(variant)
            return
        except WorkerError as first:
            self.log.warn(
                "model load failed; clearing stranded memory and trying once more",
                variant=variant,
                code=first.code,
                error=first,
            )

        await self._unload_locked(quiet=True)
        await self._attempt_load(variant)

    async def _attempt_load(self, variant: str) -> None:
        await self.until_synthesising_fewer_than(1)
        self.model = "loading"
        self.log.info("loading", variant=variant)
        before = snapshot(self.engine.device)
        try:
            await asyncio.to_thread(self.engine.load, variant)
        except BaseException as error:
            self.model = "unloaded"
            self.engine.variant = None
            raise classify(error) from error
        self.engine.variant = variant
        self.model = "loaded"
        self.model_bytes = self._measure(before)
        self.log.info("loaded", variant=variant, modelBytes=self.model_bytes)

    def _measure(self, before: Snapshot) -> int | None:
        """What the load cost, as the adapter's own answer or a delta across it.

        A delta of zero or less is discarded rather than reported: the load happened, so zero is
        the measurement failing rather than the model being free, and an invented number is worse
        than no number at all to a core deciding what to evict. `cost` says which delta to trust.
        """
        declared = self.engine.memory_bytes()
        if declared is not None:
            return declared
        return cost(before, snapshot(self.engine.device))

    async def _unload_locked(self, *, quiet: bool = False) -> None:
        await self.until_synthesising_fewer_than(1)
        self.model = "unloading"
        try:
            await asyncio.to_thread(self.engine.unload)
        except Exception as error:
            # An adapter whose unload throws has still lost the model as far as anybody here is
            # concerned, and refusing to move on would strand the worker in `unloading` forever.
            self.log.warn("unload raised; treating the model as gone anyway", error=error)
        finally:
            # After the adapter's own unload, and whether or not it raised: a model in a reference
            # cycle is only freed by the collector. memory.release says what that cost.
            collected = await asyncio.to_thread(release)
            self.engine.variant = None
            self.model = "unloaded"
            self.model_bytes = None
        if not quiet:
            self.log.info("unloaded", collected=collected)

    async def unload(self) -> None:
        """Idempotent, and never fatal. Unloading nothing is a success.

        An unload gives back the model, once `release` has collected the cycles it sat in, and keeps
        the process: its CUDA context, about 300 MiB, and anything outside this Python. That is why
        the core has `terminate` as well. protocol.md § 3.
        """
        async with self._transition:
            if self.model == "unloaded":
                return
            await self._unload_locked()

    async def fetch(self, variant: str) -> None:
        """Download a variant's weights, outside the transition lock.

        A download touches the disk and the network and never the device, so it has no reason to
        wait for a load to finish or to hold one up. The variant is checked first so that a typo is
        refused in a millisecond rather than after a download attempt names the wrong repository.
        """
        declared = self.engine.variants()
        if variant not in declared:
            raise Unsupported(f'no variant "{variant}"; this engine has {sorted(declared)}')
        try:
            await asyncio.to_thread(self.engine.fetch, variant)
        except BaseException as error:
            raise classify(error) from error

    # ---------------------------------------------------------------- voices

    async def create_voice(self, request: CreateVoiceRequest) -> dict[str, Any]:
        check_voice_id(request.id)
        self._check_reference_type(request.filename)
        voice: Voice = await asyncio.to_thread(self.engine.create_voice, request)
        return self._remember_label(request.id, request.label, voice)

    async def blend_voice(self, voice_id: str, recipe: str, label: str | None) -> dict[str, Any]:
        check_voice_id(voice_id)
        # Asked before the recipe is parsed, so an engine that cannot blend says so rather than
        # reporting a syntax error in a recipe it would never have read.
        if not self.engine.supports_blending:
            raise Unsupported("this engine does not blend voices")
        request = BlendRequest(
            id=voice_id, components=parse_blend(recipe), recipe=recipe.strip(), label=label
        )
        voice: Voice = await asyncio.to_thread(self.engine.blend_voice, request)
        return self._remember_label(voice_id, label, voice)

    def _check_reference_type(self, filename: str | None) -> None:
        """Refuse an upload whose type the engine did not declare. protocol.md § 7.

        Only when the upload names a type. A reference with no filename is the adapter's to judge,
        because Chatterbox has always taken an unnamed one as WAV and a client relying on that
        should not start failing here.
        """
        formats = self.engine.reference_formats()
        suffix = Path(filename).suffix.lower().lstrip(".") if filename else ""
        if formats is None or not suffix or suffix in formats:
            return
        raise Unsupported(f'a reference must be one of {", ".join(formats)}, not "{suffix}"')

    def _remember_label(self, voice_id: str, label: str | None, voice: Voice) -> dict[str, Any]:
        labels = self._labels()
        if label:
            labels.set(voice_id, label)
        else:
            # A re-record with no label keeps no stale one from the recording it replaced.
            labels.forget(voice_id)
        return _labelled(voice.document(), labels.read())

    async def delete_voice(self, voice_id: str) -> None:
        check_voice_id(voice_id)
        await asyncio.to_thread(self.engine.delete_voice, voice_id)
        self._labels().forget(voice_id)

    def _labels(self) -> VoiceLabels:
        return VoiceLabels(self.engine.voice_dir)

    # ---------------------------------------------------------------- speaking

    def validate(self, body: dict[str, Any]) -> SpeakRequest:
        """Everything an adapter should never have to check, checked once.

        An adapter never receives a request it did not declare support for, which is what lets its
        `speak()` be about synthesis rather than about argument handling.
        """
        if not isinstance(body, dict):
            raise BadRequest("the body must be a JSON object")

        text = body.get("text")
        if not isinstance(text, str) or not text:
            raise BadRequest("`text` is required and must be a non-empty string")

        variant_name = _optional_str(body, "variant")
        variant_key = self.engine.effective_variant(variant_name)
        variant = self.engine.variants()[variant_key]

        ceiling = variant.max_characters or self.engine.max_characters
        if len(text) > ceiling:
            raise BadRequest(f"`text` is {len(text)} characters and this variant accepts {ceiling}")

        fmt, language, params, seed, stream = self._shared(body, variant_key, variant)

        delivery = _optional_str(body, "delivery")
        if delivery is not None and delivery not in variant.deliveries:
            # The core drops a delivery the variant did not claim before dispatch, so reaching here
            # means somebody is talking to the worker directly. Say so rather than ignoring it.
            raise Unsupported(
                f'variant "{variant_key}" does not perform "{delivery}"; '
                f"it performs {sorted(variant.deliveries) or 'nothing'}"
            )

        return SpeakRequest(
            text=text,
            voice=_voice(body),
            variant=variant_name,
            format=fmt,
            language=language,
            delivery=delivery,
            params=params,
            seed=seed,
            stream=stream,
        )

    def validate_dialogue(self, body: dict[str, Any]) -> DialogueRequest:
        """`validate` for a conversation: the same checks, and the ones only a conversation has.
        protocol.md § 6."""
        if not isinstance(body, dict):
            raise BadRequest("the body must be a JSON object")
        if not self.engine.supports_dialogue:
            raise Unsupported(f'engine "{self.engine.id}" does not speak dialogue')

        turns = _turns(body.get("turns"))
        variant_name = _optional_str(body, "variant")
        variant_key = self.engine.effective_variant(variant_name)
        variant = self.engine.variants()[variant_key]

        speakers = tuple(dict.fromkeys(turn.speaker for turn in turns))
        if len(speakers) > self.engine.max_speakers:
            raise Unsupported(
                f"this dialogue has {len(speakers)} speakers and this engine takes {self.engine.max_speakers}"
            )

        # One take, so one budget: splitting it into turns does not buy a longer one.
        ceiling = variant.max_characters or self.engine.max_characters
        length = sum(len(turn.text) for turn in turns)
        if length > ceiling:
            raise BadRequest(f"the turns come to {length} characters and this variant accepts {ceiling}")

        voices = _dialogue_voices(body.get("voices"), speakers)
        fmt, language, params, seed, stream = self._shared(body, variant_key, variant)
        return DialogueRequest(
            turns=turns,
            voices=voices,
            variant=variant_name,
            format=fmt,
            language=language,
            params=params,
            seed=seed,
            stream=stream,
        )

    def _shared(
        self, body: dict[str, Any], variant_key: str, variant: Variant
    ) -> tuple[str, str, dict[str, float], int | None, bool]:
        """What `/speak` and `/dialogue` check alike: format, language, dials, seed and stream."""
        fmt = _optional_str(body, "format") or "wav"
        if fmt not in encoding.FORMATS:
            raise Unsupported(f'no format "{fmt}"; this contract has {sorted(encoding.FORMATS)}')
        if fmt not in encoding.available_formats():
            raise Unsupported(f'this worker cannot produce "{fmt}": {encoding.why_unavailable(fmt)}')

        language = _optional_str(body, "language")
        if language is None:
            # The first the variant lists, so an adapter never receives "no language" and never has
            # to invent an answer for it.
            language = variant.languages[0] if variant.languages else "en"
        elif language not in variant.languages:
            raise Unsupported(
                f'variant "{variant_key}" does not speak "{language}"; it speaks '
                f"{', '.join(variant.languages) or 'nothing it declared'}"
            )

        params = _validate_params(body.get("params"), variant.dials, variant_key)

        seed = body.get("seed")
        if seed is not None and not isinstance(seed, int):
            raise BadRequest("`seed` must be an integer")

        stream = body.get("stream", True)
        if not isinstance(stream, bool):
            raise BadRequest("`stream` must be a boolean")

        return fmt, language, params, seed, stream

    async def synthesis(
        self, request: SpeakRequest | DialogueRequest, variant: str, still_wanted: Callable[[], None]
    ) -> AsyncIterator[bytes]:
        """The engine's PCM on a thread, counted until that thread ends rather than until the
        request does.

        A model's `generate()` is one blocking call, so a client that hangs up stops the stream only
        when the call returns. Until then the device is busy, and loading or unloading under it is
        what crashed Dia on Metal with "failed assertion _status < MTLCommandBufferStatusCommitted".
        """
        return await self._begin(variant, lambda: self.pcm(request), still_wanted)

    async def preview(self, voice: str, still_wanted: Callable[[], None]) -> AsyncIterator[bytes]:
        """A voice's preview, in whatever is loaded, counted as any synthesis is."""
        return await self._begin(None, lambda: self.engine.preview(voice), still_wanted)

    async def _begin(
        self, variant: str | None, make: Callable[[], Iterator[bytes]], still_wanted: Callable[[], None]
    ) -> AsyncIterator[bytes]:
        """Load what a synthesis needs and count it as running, in one step. The caller holds a slot.

        Under the transition lock, because an unload takes that lock and then waits for the count to
        reach zero. Loading and counting used to be two steps with the wait for a slot between them,
        and an unload that came while a request waited saw nothing running: `engine.speak` then ran
        while `engine.unload` did, or after it on an engine holding no model. protocol.md § 3.

        `still_wanted` raises if the client has gone. It is asked last, because the load before it
        cannot be interrupted and is easily long enough for somebody to give up on.

        The caller must read from the result before it waits for anything else: the count falls when
        the synthesis thread ends, and the first read is what starts it.
        """
        async with self._transition:
            await self._ensure_loaded_locked(self.engine.effective_variant(variant))
            # An abandoned synthesis is still on the device until it really ends, and one model, one
            # utterance at a time is what `concurrency` promises. protocol.md § 3.
            await self.until_synthesising_fewer_than(max(1, self.engine.concurrency))
            still_wanted()
            return self._counted(make)

    def _counted(self, make: Callable[[], Iterator[bytes]]) -> AsyncIterator[bytes]:
        self._synthesising += 1
        return streaming.from_blocking(make, on_exit=self._synthesis_ended)

    def _synthesis_ended(self) -> None:
        self._synthesising -= 1
        task = asyncio.ensure_future(self._announce())
        self._announcements.add(task)
        task.add_done_callback(self._announcements.discard)

    async def _announce(self) -> None:
        async with self._settled:
            self._settled.notify_all()

    async def until_synthesising_fewer_than(self, limit: int) -> None:
        """Wait until fewer than `limit` synthesis threads are running, abandoned ones included."""
        async with self._settled:
            await self._settled.wait_for(lambda: self._synthesising < limit)

    def pcm(self, request: SpeakRequest | DialogueRequest) -> Iterator[bytes]:
        """The adapter's own output, still in its native format."""
        if isinstance(request, DialogueRequest):
            return self.engine.dialogue(request)
        limit = self.engine.segment_characters
        if limit is None or self.engine.splits_own_text:
            return self.engine.speak(request)
        return self._segmented(request, limit)

    def _segmented(self, request: SpeakRequest, limit: int) -> Iterator[bytes]:
        """One `speak()` per piece, joined into one take. protocol.md § 8.

        The adapter still writes a `speak()` that says one thing, which is the whole point: an
        engine becomes able to read a chapter by declaring a number, not by growing a loop.
        """
        pieces = textwork.segments(request.text, limit)
        pause = self._segment_pause()
        for index, piece in enumerate(pieces):
            if index > 0 and pause:
                yield pause
            yield from self.engine.speak(
                replace(request, text=piece, seed=_segment_seed(request.seed, index))
            )

    def _segment_pause(self) -> bytes:
        """Silence between two pieces, in the engine's own native format."""
        native = self.engine.native_format
        samples = native.sample_rate * self.engine.segment_pause_ms // 1000
        return bytes(samples * 2 * native.channels)

    def slots(self) -> asyncio.Semaphore:
        """Requests are serialised by default. One model, one utterance at a time is right for a GPU."""
        return self._slots

    def reject_if_draining(self) -> None:
        if self.draining:
            raise Overloaded("this worker is draining")

    def request_stop(self) -> None:
        """Finish what is in flight, then exit. The caller has already been answered."""
        self.stop()


def _segment_seed(seed: int | None, index: int) -> int | None:
    """A seed per piece of a seeded request, and none for an unseeded one.

    The request's plus the piece's index, so the whole request reproduces and no two pieces are
    sampled alike. Orpheus arrived at this rule first and the SDK now owns it, because every engine
    whose text is split has it: one seed for every piece makes each piece the same draw.
    """
    return None if seed is None else seed + index


def _license_document(declared: dict[str, Any]) -> dict[str, Any]:
    """Accept the `dict(code=..., weights_commercial_use=...)` form from the § 8 example."""
    if not declared:
        raise ValueError(
            "an engine must declare its licence: the weights licence is the one package metadata "
            "never reveals and the one that decides whether a commercial user may ship"
        )
    document = {
        "code": declared["code"],
        "weights": declared["weights"],
        "weightsCommercialUse": bool(
            declared.get("weights_commercial_use", declared.get("weightsCommercialUse", False))
        ),
    }
    notes = declared.get("notes")
    if notes:
        document["notes"] = notes
    return document


def _optional_str(body: dict[str, Any], key: str) -> str | None:
    value = body.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise BadRequest(f"`{key}` must be a string")
    return value


def _validate_params(
    params: Any, dials: dict[str, tuple[float, float, float]], variant: str
) -> dict[str, float]:
    """Unknown keys are refused, not ignored. protocol.md § 6.

    Ignoring them is wrong for the same reason a silently discarded dial is wrong: the client
    believes it asked for something. The message names the rejected key AND what the variant does
    have, because "a bug report delivered to the right person in under a second" is only true if it
    says what to send instead.
    """
    if params is None:
        return {}
    if not isinstance(params, dict):
        raise BadRequest("`params` must be an object")

    validated: dict[str, float] = {}
    for key, value in params.items():
        if key not in dials:
            available = ", ".join(sorted(dials)) or "none"
            raise BadRequest(f'variant "{variant}" has no dial "{key}"; it has {available}')
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise BadRequest(f'dial "{key}" takes a number')
        low, high, _ = dials[key]
        if not low <= float(value) <= high:
            raise BadRequest(f'dial "{key}" is {value} and takes {low} to {high}')
        validated[key] = float(value)
    return validated


__all__ = ["SUPPORTED_CONTRACTS", "Worker", "WorkerError"]


def _turns(value: Any) -> tuple[DialogueTurn, ...]:
    if not isinstance(value, list) or not value:
        raise BadRequest("`turns` is required and must be a non-empty list")
    turns: list[DialogueTurn] = []
    for index, turn in enumerate(value):
        if not isinstance(turn, dict):
            raise BadRequest(f"turn {index} must be an object")
        speaker, text = turn.get("speaker"), turn.get("text")
        if not isinstance(speaker, str) or not speaker:
            raise BadRequest(f"turn {index} needs a `speaker`, a non-empty string")
        if not isinstance(text, str) or not text:
            raise BadRequest(f"turn {index} needs `text`, a non-empty string")
        turns.append(DialogueTurn(speaker=speaker, text=text))
    return tuple(turns)


def _dialogue_voices(value: Any, speakers: tuple[str, ...]) -> dict[str, str]:
    """Speaker label to voice id. A label no turn uses is refused rather than ignored, because the
    likeliest reason for one is a typo that would otherwise read that speaker in a voice nobody chose."""
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise BadRequest("`voices` must be an object of speaker to voice id")
    voices: dict[str, str] = {}
    for speaker, voice in value.items():
        if speaker not in speakers:
            raise BadRequest(
                f'`voices` names "{speaker}", who has no turn; the speakers are {list(speakers)}'
            )
        if not isinstance(voice, str):
            raise BadRequest(f'the voice for "{speaker}" must be a string')
        voices[speaker] = check_voice_id(voice)
    return voices


def _voice(body: dict[str, Any]) -> str | None:
    """The request's voice, checked as a name before an adapter turns it into a path."""
    voice = _optional_str(body, "voice")
    return None if voice is None else check_voice_id(voice)


def _labelled(document: dict[str, Any], labels: dict[str, str]) -> dict[str, Any]:
    label = labels.get(document["id"])
    return document if label is None else {**document, "label": label}


class VoiceLabels:
    """The label a clone was given, kept by the SDK so no adapter has to.

    An adapter's voice store is a directory of reference clips, and a file name holds an id but not
    "The Announcer". Both adapters rebuilt the label from the file name when listing, so a voice
    created as "The Announcer" was listed as "Announcer" a moment later. One JSON file beside the
    clips, named so that no adapter's listing mistakes it for a voice.
    """

    FILE = ".labels.json"

    def __init__(self, voice_dir: Path) -> None:
        self.path = voice_dir / self.FILE

    def read(self) -> dict[str, str]:
        try:
            loaded = json.loads(self.path.read_text("utf-8"))
        except (FileNotFoundError, ValueError):
            return {}
        return (
            {key: value for key, value in loaded.items() if isinstance(value, str)}
            if isinstance(loaded, dict)
            else {}
        )

    def set(self, voice_id: str, label: str) -> None:
        self._write({**self.read(), voice_id: label})

    def forget(self, voice_id: str) -> None:
        labels = self.read()
        if labels.pop(voice_id, None) is not None:
            self._write(labels)

    def _write(self, labels: dict[str, str]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self.path.with_name(f"{self.FILE}.tmp")
        temporary.write_text(json.dumps(labels, sort_keys=True, indent=2), "utf-8")
        temporary.replace(self.path)
