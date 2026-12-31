# Changelog

Every package releases at one version. protocol.md § 9.

## 0.1.32

- The client SDK refuses `.` and `..` as an engine, voice or job id, throwing before it sends anything. Percent-encoding leaves both alone and URL parsing resolves them, so the request went to a different route from the one the method names: `DELETE /engines/kokoro/voices/..` is `DELETE /engines/kokoro/`. This comes from regenerating the SDK with the updated contract compiler.
- `/speak/stream` no longer stalls the server on a long run of text with no sentence end.
  
  A session holding text that never reaches a full stop, which a model writing a list or a table does, used to split everything it held to find each piece to speak. With 100,000 characters waiting that was 173 ms a piece and 3 s to speak all of it, and nothing else on the server was answered meanwhile. Each piece is now cut from the front of what is waiting, in about a millisecond, and the same text takes about 30 ms in all. A `flush` of that much text took 262 ms and takes about 7 ms. The pieces are the same ones as before.

## 0.1.31

- A request waiting for a model slot is no longer left asleep beside a free one. A release woke only the
  request at the front of the queue, and that one could already have timed out, or fail to load, so
  another still waiting slept until its `evictionWaitSeconds` ran out and was refused with
  `model_unavailable`. A release now wakes every waiting request, and several waiting for the same model
  share it at once instead of taking turns.
- The web page and the wizard no longer lose track of what the server is doing.
  
  On the web page, speaking on a variant other than the loaded one keeps the line, the voice, the dials and the audio on the Try page, where it used to reset all of them and cut the audio off as it played. Leaving that page mid-request no longer leaks the audio. The panel following an install recovers when its stream is refused, by a proxy whose core is restarting for example: it reads the job again and shows how it ended or why it cannot be read, and follows it again if it is still running.
  
  `pnpm wizard install`, `reinstall` and `warm` reconnect when the connection drops and carry on from the last line they printed, instead of reporting a failure for a job that went on to finish. If the server stays away they say that the job may still be running.
  
  `pnpm wizard update --exit-code` exits 1 when the server could not check for a release, or has no answer yet, where it used to exit 0 as if everything were up to date. `--server` pointed at the web page rather than the API says to add `/api`. The config file `pnpm wizard setup` and `doctor --fix` write is readable by its owner only, since `management.token` can go in it; an existing file keeps its mode, so `chmod 600 rhapsode.config.json` if yours holds a token.
  
  `pnpm wizard uninstall <engine>` removes an engine the server installed, which only the web page could do. `pnpm wizard voices list`, `clone`, `blend` and `delete` manage an engine's voices as the Try page does. Uninstalling and deleting ask first, and a script passes `--yes`.
  
  A refusal that needs a weights licence accepted now names that licence in `error.acceptLicense`, and the web page and the wizard show it and ask, on a reinstall as well as an install. A reinstall asks whenever the weights' licence is not the one accepted at install, where before it asked only when commercial use was no longer allowed. "Reinstall all" skips such an engine and says so.
- The config file is checked when the server starts, against the same rules as `PATCH /settings`. A value it cannot use, or a key it does not know, stops the start with a message naming each one. It used to be believed, and `management.origins` written as a string rather than a list turned the check that keeps foreign pages out of the install routes into a substring search. **On upgrade:** a file with a misspelt key or an invalid value that used to start will not, and the message says what to change.
- The management routes check the name a request was sent to, not only the page it came from. A web page whose name had been rebound to this machine could read the settings, every install job and its events, and through the Docker image's page port it did so with the management token that proxy attaches. A request is now answered only when its `Host`, and a proxy's `X-Forwarded-Host`, is `localhost`, an IP address or the host of an origin in `management.origins`. A caller that presents the token itself may still use any name. **On upgrade:** if you reach the page's port by name from a script (`curl http://tower:8081/api/...`), or the page through a proxy of your own, add that origin to `management.origins`.
- The management token must be at least 16 characters, wherever it is set. One character used to be accepted. `openssl rand -base64 32` makes a good one. **On upgrade:** a shorter token in the config file stops the server from starting. One saved through the settings page is cleared at the start with a warning, which leaves the config file's token, or none, and then only this machine may manage engines.
- The web page in the Docker image can no longer be put in a frame on another site, where a click meant for that site could land on Install.
- Engines refuse a reference clip that is too long from its header, before decoding it. A small compressed file can hold days of audio, and Dia, Fish and Breeze decoded all of it to find out. Chatterbox and StyleTTS 2 had no limit and now take 20 seconds, the top of the range they already advertised. Kokoro checks the size a voicepack's members declare before unpacking them. Reinstall an engine to get its half of this.
- The core and the Python worker SDK refuse a socket directory that belongs to another user or that anybody else can open. The default is a predictable name in the system's temporary directory, so another account on the machine could create it first and answer for a worker. **On upgrade:** a `workers.socketDir` more open than mode `0700` stops engines from starting until it is closed: `chmod 700`, or `RuntimeDirectoryMode=0700` under systemd.
- `/speak/stream` holds at most 100,000 characters waiting to be spoken, about an hour and a half of speech, and one frame of at most 1 MiB. A session that goes past either is closed, where one socket used to be able to fill the server's memory. Cutting a long buffer into sentences no longer slows down with the square of its length, and a model that takes over a minute to load no longer ends the session as idle.
- An engine worker that starts but fails its handshake is now stopped. One that timed out, printed
  something else on stdout first, or spoke a contract this core does not was left running, and the next
  request started another beside it. It now gets `SIGTERM`, then `SIGKILL` after `workers.drainGraceMs`,
  and counts towards `workers.maxRestarts`, so an engine that can never start stops being tried.
- Hanging up on a request now stops it. A client that went away while its `/speak`, dialogue or OpenAI
  speech request was queued for a model, or while a `stream: false` answer was being made, was not
  noticed: the line was synthesised to the end and everybody behind it waited. The core now gives up the
  request's place in the queue or aborts it, and the worker stops a buffered synthesis or voice preview
  at the engine's next chunk, as it already did for a streamed one. Engines need a reinstall to pick up
  the worker's half.
- A request that arrives while an engine is being uninstalled or reinstalled no longer starts its old
  worker again. Stopping a worker takes up to `workers.drainGraceMs`, and a request in that window
  started another from the old virtualenv: one about to be deleted, or, after a reinstall, one that went
  on serving the version it replaced. Such a request now waits, and gets the reinstalled engine or
  `unknown_engine`. A request whose worker was stopped while it queued for a model is spoken by the new
  worker rather than failing with `internal`.
- Hearing a voice's preview now goes through residency, as `/speak` does. It loaded a model without the
  core knowing, so previewing a voice of one engine while another was resident put both on the card, past
  `residency.maxResidentModels`, and the second was never listed or freed. A preview now evicts or waits
  for a slot like any other synthesis, is freed by the keep-alive, and answers a failure with an error
  envelope rather than a broken connection.
  
  A worker also no longer speaks on a model that is being unloaded. A request waiting its turn did not
  check that its model was still there when the turn came. Engines need a reinstall to pick that up.
- A `/speak/stream` session that closes while it is queued for a model now gives up its place. It used to
  wait on, and at its turn evicted a loaded model to load one nobody was listening for. A session whose
  worker was stopped while it queued now speaks through the new one, rather than answering `ready` and
  failing its first sentence as `internal`.

## 0.1.30

- The client SDK's event streams resume more reliably. A stream's `lastEventId` now advances only when its event is dispatched, so an event cut off by a dropped connection is sent again on resume rather than skipped, and an empty event id clears the cursor instead of sending an empty `Last-Event-ID` header. This comes from regenerating the SDK with the updated contract compiler.

## 0.1.29

- A new engine, `phonon`: Gradium's Phonon 31M through its `ptts` runtime, on the CPU with no torch. A 75 MB download, Apache-2.0 weights, 38 English voices, and speech that streams at more than 50 times realtime. `pnpm wizard install phonon`. It performs no cues and does not clone, and a seed does not reproduce its audio exactly.
- A new engine, `phonon-40m`: Gradium's Phonon 40M in English, French, German, Spanish and Portuguese, on the CPU with no torch. Its weights are CC BY-NC 4.0, so an install has to accept that licence, and they are gated, so it needs a Hugging Face login with the terms accepted. `phonon-40m:de` as the OpenAI shim's `model` speaks German.

## 0.1.28

- The client SDK's `installJobEvents` now streams. It returns an async iterable of `FeedEvent`s, with `lastEventId` for resuming and an optional `signal`, where it used to read the whole body and never return for a job still running. A 403 or 404 is now a thrown `SdkError` rather than a returned status.
- Patched dependencies for every open Dependabot alert: undici 8.12.3, body-parser 1.20.9 and 2.4.0, zod 4.6.7, fastify 5.12.7, fast-uri 3.1.9 and 4.2.3, ip-address 10.7.5 and postcss-selector-parser 6.1.5. The first five run inside the server image.

## 0.1.27

- A model loaded onto a GPU shared with other programs now reports its size. When another process freed memory during the load, the card-wide measurement came out at zero or less and the size was left out, so the web page showed "—". The worker now also reads its own torch allocator across the load and reports that figure when the card-wide one is smaller.

## 0.1.26

- The web page reads better and asks before the costly things:
  
  - A list that is still loading or failed to load now says so, rather than that it is empty.
  - Job progress is announced to screen readers, and a job the page just started is scrolled to and focused.
  - Each page has its own tab title, and the nav marks the current page.
  - Engines, jobs and keep-alive settings go by their display names, dials read as words ("CFG weight"), and a failed job names its step as the stepper does.
  - Reinstall all and Reset now ask first. Leaving Settings with an unsaved change asks too, and a generated token can be copied before it is saved.
  - The job log follows new lines only while you are at the bottom, with a button to jump back, and a failure shows its last line above the log.
  - An installed engine's card links to Try it. The expiry countdown ticks every second, a voice preview can be stopped from its row, and Cmd or Ctrl and Enter speaks the line.

## 0.1.25

- The server image is mirrored to `ghcr.io/maroonedsoftware/rhapsode` again, beside Docker Hub, so an install whose `compose.yaml` predates the move keeps finding new releases with `docker compose pull`. 0.1.24 was published to Docker Hub only, so such an install goes from 0.1.23 to this release.
- `compose.yaml` now pulls the image's minor line (`0.1`) by default rather than `latest`, so `docker compose pull` takes every patch release and stops at the next minor. A new `.env.example` holds the settings of an install, `COMPOSE_FILE` and `RHAPSODE_VERSION` among them, so that a newer `compose.yaml` can be downloaded over the old one without losing them.
- A new setting, `update.reinstallOutdated`, has the server reinstall every engine an upgrade left behind each time it starts, as `POST /installs/outdated` would, so an upgrade needs nothing after `docker compose pull` and `docker compose up -d`. It is off by default. The Docker image turns it on in the config it writes on first boot; an existing box turns it on under Settings, Updates, or with `pnpm wizard settings update.reinstallOutdated true`.
- The first time a new version of the core starts, it copies the state database, the config file and the `voices` directory beside it into `rhapsode.backups/<time>-before-<version>/` before opening anything for writing, keeping the three newest copies. An upgrade no longer needs a `docker cp` of `/config` first.
- `GET /update` now carries `upgrade`, the exact steps for this box when a release is out: what `RHAPSODE_VERSION` has to become, if anything, and the commands to run after it, leaving out the engine reinstall when `update.reinstallOutdated` does it. `compose.yaml` passes the server the image it named as `RHAPSODE_IMAGE`, which is what the core works them out from. The page's banner and `pnpm wizard update` show them. A `compose.yaml` from before this release passes nothing and gets the general instructions as before.
- A new installer: `curl -fsSL https://github.com/maroonedsoftware/rhapsode/releases/latest/download/install.sh | sh` sets up an install in `./rhapsode`, with `compose.gpu.yaml` merged when Docker can reach an NVIDIA card, and running it again in that directory upgrades it, compose files included. Every release now carries the installer, `compose.yaml`, `compose.gpu.yaml`, the new `compose.lan.yaml` (both ports on every interface) and `env.example` as assets.

## 0.1.24

- Fish now installs torch and torchaudio 2.11.0 rather than upstream's 2.8.0, which clears two of the
  three PyTorch memory-corruption advisories against it (GHSA-vgrw-7cvw-pwgx, GHSA-qfhq-4f3w-5fph).
  The third, GHSA-rrmf-rvhw-rf47, is fixed only in torch 2.13.0, and 2.11.0 is the last torchaudio
  release. Cloned voices are decoded by the adapter rather than by upstream's `torchaudio.load`, which
  from torchaudio 2.9 needs torchcodec and FFmpeg. Reinstall Fish to pick this up
  (`pnpm wizard reinstall fish`, or `POST /installs/outdated`).
- The server image is published to Docker Hub as `maroonedsoftware/rhapsode`, and no longer to `ghcr.io/maroonedsoftware/rhapsode`, which stays at 0.1.23. An existing install must download `compose.yaml` again, or change its `image:` to `maroonedsoftware/rhapsode`, before `docker compose pull` will find this release.

## 0.1.23

- The core now removes emoji and markdown emphasis from the text before a worker sees it, on `/speak`, `/dialogue`, the OpenAI shim and MCP alike. Text from a language model arrives decorated, and engines voiced the decoration: Chatterbox turbo spent over half as long again on a sentence with `*really*` and `**Jon**` in it, or with a few emoji. Emphasis keeps the words it wrapped. `snake_case`, `2 * 3` and every kind of bracket are left alone, so cues and engine tags are unaffected. `©`, `®` and `™` stay, because they are read as words. `withoutDecoration` is exported from `@rhapsode/contract` for clients that want to apply the same rule.
- The worker SDK has a `ReferenceCache` for whatever a cloning engine makes of a voice's reference clip, so the analysis happens once per voice rather than on every request. It keeps the most recently used voices, notices a re-recorded clip by its modification time and size, and is cleared by the adapter when a model loads or unloads. Chatterbox now keeps its conditionals in it, with no change in behaviour: on an M-series Mac, turbo spent 2.9 s on a cloned voice's first line and 1.0 s on each after, the same as its stock voice.
- StyleTTS 2 is in the catalog: Yinghao Aaron Li's style-diffusion model, which clones a voice from three seconds of audio with no transcript. It is 191M parameters in 1.2 GiB, several times realtime on a laptop's CPU and faster on its GPU, speaks English only and performs no cues. It has four dials from upstream's own inference: `alpha` and `beta` for how much of the timbre and the prosody come from the text rather than the clip, `diffusionSteps`, and `embeddingScale`. Six stock voices are speakers from LibriTTS and LibriSpeech, the corpora it was trained on. Its code is MIT and phonemizes through GPL code, so what the worker runs is GPL-3.0-or-later; its weights are MIT, and upstream asks that listeners be told the speech is synthesised unless the person cloned has agreed. `rhapsode-engine-styletts2` is the new adapter package; like Fish, it downloads upstream's code at a pinned commit beside the weights, and checks every checkpoint against a pinned digest before torch unpickles it.
- Fish now speaks a cloned voice with the transcript it was last given. Re-creating a voice from the same audio with its words corrected used to keep the old words until the model unloaded, and two voices cloned from one clip both spoke the first one's words, because upstream's cache kept the transcript beside the encoded clip and keyed both on the audio alone. The adapter now keeps the encoded clip in the SDK's `ReferenceCache` and reads the transcript on every request. A cloned voice's later requests still skip the encoding, which took 1.9 s of a 13.2 s first request on an M5 Pro.
- `GET /speak/stream` speaks text as a language model writes it. Open a WebSocket, send a `start` frame with `/speak`'s fields, then the text in whatever pieces it arrives in, and the server speaks each sentence once it is complete: the first on its own, so the first audio follows the first full stop rather than the last, and later ones packed together. Audio comes back as PCM in binary frames, with a `spoken` frame after each piece giving its length and duration. `flush` speaks what has arrived, finished or not, and `end` does that and closes. Every piece goes through the worker's ordinary `/speak` with all of its rules, so no engine needs anything new to take part. A web page from another origin is refused unless it is listed in `management.origins`, as at `/mcp`.
- Closing the core stops its workers even when it never listened, as when it is embedded and answered in process. Only a listening core used to stop them, so every such close left its engines running. Closing a core whose worker had been killed by a signal no longer hangs.
- A worker now drains and exits on its own when the core that spawned it dies. A core that crashed or was killed used to leave every local worker running with its model loaded, reparented to init, with nothing left to stop it.

## 0.1.22

- Breeze installs again. Its vendored inference code had torch and transformers raised past what torchaudio and qwen-tts require exactly, so pip could not resolve it and every install failed on `ResolutionImpossible`. It is back on upstream's pins, torch 2.9.1 and transformers 4.57.3.

## 0.1.21

- `POST /engines/{id}/warm` warms a variant that compiles on its first load for an engine no install warmed: one installed before installs warmed, one installed without `?pull`, or one the operator configured. It loads and unloads the variant through residency as an install's `warm` step does, as a job of kind `warm`, and records it so later reinstalls warm it again. Run it once on an Orpheus installed before installs warmed (`{ "variant": "full" }`), or its reinstall after an upgrade leaves the first request to compile, 35 s against 12. A variant that does not compile fails the job with `unsupported`. The web page names the new job kind.
- `GET /catalog` says which variants an engine this API installed has warmed, as `warmed`. `pnpm wizard warm <engine> [variant]` warms a variant that compiles on its first load; without a variant it warms every one the engine says compiles that has not been warmed. `pnpm wizard update` and `pnpm wizard reinstall` offer the same for the engines they have just reinstalled, which is what an Orpheus installed before installs warmed needs after an upgrade: its reinstall rebuilds it, but its first request would still compile, 35 s against 12.
- The Engines page offers to warm a variant that compiles on its first load and has not been warmed: on the card of an engine whose worker is running, and on a reinstall's job panel once it succeeds, which is where an Orpheus installed before installs warmed needs it after an upgrade. It asks first, saying that a warm takes a slot on the card and may evict an idle model, and follows the job like any other. It never starts a worker just to find out.

## 0.1.20

- An install that pulls a variant whose first load compiles now does that load itself, so the first request does not. A variant declares it with `compiles` in its capability document (`Variant(compiles=True)` in the SDK), and Orpheus's `full` does: vLLM compiling the graph made its first load 35 s and 8.05 GB held, against 12 s and 7.26 GB after. `POST /engines/orpheus/install?pull=full` gains a sixth step, `warm`, which loads it through residency and unloads it again, and a reinstall warms it again after the swap, since an upgrade of vLLM or torch moves the compile cache. A pull still loads nothing. In the server image the cache is on the `/data` volume, so it survives the container being recreated.

## 0.1.19

- Breeze TTS 2 is in the catalog: BreezeBlue's 3B model, which ranked first among open weights on the Artificial Analysis speech arena at its release. It speaks English and Chinese, performs all eight cues in both, streams as it generates, and clones from a clip and its `transcript`. Its code is Apache-2.0 and **its weights are for research and non-commercial use only**, so an install has to accept `BreezeBlue-Research-Non-Commercial`. It needs an NVIDIA card with about 8 GB free. `rhapsode-engine-breeze` is the new adapter package, and `rhapsode-vendor-breeze` carries upstream's inference code, which has no packaging of its own; a catalog record can now name such companions, installed in the same resolve as its adapter.
- A worker that exits before its handshake is now `internal` (500, not retryable) rather than `model_unavailable` (503, retryable), and so is an engine whose interpreter does not exist: neither will start on the next attempt, and a client trusting `retryable` would have retried them forever. Breeze TTS 2 on a Mac, which exits naming the NVIDIA card it needs, was the case that showed it. A worker killed by a signal before its handshake is still `model_unavailable`.
- An unload now gives back memory held in reference cycles. The worker SDK runs the garbage collector after every adapter's `unload`, then empties torch's cache, because a model held in a cycle is not freed when the adapter drops it: Fish Audio S2 Pro left 3.93 GiB of its 11.97 GiB on the card after unloading, and every reload then ran out of memory. Engines must be reinstalled to pick up the new SDK.
- Fish Audio S2 Pro is in the catalog, built with Fish Audio: the model that ranked second among open weights on the Artificial Analysis speech arena at its release. It speaks ten languages, performs `laugh`, `chuckle` and `clear throat`, and clones from a clip and its `transcript`. **Its code and its weights are for research and non-commercial use only**, under the Fish Audio Research License, so an install has to accept `Fish-Audio-Research-License`. rhapsode ships none of its code: the engine downloads Fish Audio's inference code from upstream at a pinned commit, beside the weights, and checks it. It fits a 16 GB NVIDIA card, at 12.3 GiB. `rhapsode-engine-fish` is the new adapter package.
- An idle model's keep-alive now unloads it and keeps the worker, instead of terminating the worker. With the SDK collecting after every unload, an unload leaves only the worker's CUDA context, about 300 MiB, so the next request reloads in seconds (1.4 s for Breeze, 4 s for Chatterbox, 13 s for Orpheus `full`) rather than starting a worker as well. Eviction still terminates, and so does `POST /engines/{engine}/unload` and `pnpm wizard unload` by default. The `--keep-process` help and the API docs now describe what an unload keeps as that context, not "roughly 30% of the card", which was uncollected reference cycles.
- Orpheus's `full` build loads on the first try. On a cold compile cache vLLM counted compiling the graph as activation memory, left nothing of its 7 GiB for the KV cache, and failed "No available memory for the cache blocks" until the SDK's retry came up on the cache that failure had filled: 50 s instead of 35. The engine now gives vLLM an explicit KV cache of one 2048-token sequence (0.22 GiB) instead of whatever profiling left, which also holds 0.44 GB less on every warm load. An operator's `RHAPSODE_ORPHEUS_GPU_MEMORY` still hands the sizing back to vLLM. Needs vLLM 0.10.2 or later.

## 0.1.18

- Long Chinese and Japanese text is now split for engines that take it in pieces. The shared splitter
  broke only at whitespace, so text written without spaces reached the model whole: 420 characters of
  Chinese went to a 300-character engine as one piece. It now breaks after `。！？` and `，、；：` with
  no space needed, keeps a closing `」` with its sentence, and as a last resort cuts a run of Han or
  kana with no punctuation at the limit. A cue such as `[clear throat]` stays whole even with no space
  around it. Latin text splits as before, and a single Latin word longer than the limit stays whole.

## 0.1.17

- A log line written with an error as one of its fields, such as `logger.error('failed', error)`,
  now includes the error's name, message, stack and cause under `extra`. Before this fix, the error
  was left out of the line.
- The MCP server's read-only tools (`list_engines`, `engine_capabilities` and `list_voices`) return
  structured results. Each one declares an `outputSchema` taken from the route's response contract,
  and a client can check every result against it.

## 0.1.16

- The site's "Why another speech server" section now starts where rhapsode did: deadair.radio, and the
  four things a radio station needed from speech that nothing else offered together.

## 0.1.15

- The website moves to https://rhapsode.dev, and the README and the TypeScript SDK's package link there.

## 0.1.14

- The server speaks MCP at `POST /mcp`, so an agent such as Claude Code can use rhapsode's engines as
  tools. `list_engines`, `engine_capabilities` and `list_voices` answer what the public routes answer.
  The endpoint is open to the same callers as `/speak`, and it refuses browser pages from origins
  that are not this machine's or listed in `management.origins`.
  
  `speak` and `speak_dialogue` return the audio as MCP audio content. They use wav unless another
  format is asked for, because wav needs no ffmpeg on the server.

## 0.1.13

- The OpenAI route and the OpenAPI document route are named "OpenAI speech" and "OpenAPI document"
  again, in the OpenAPI document, both clients and the site's API reference, and the API reference's
  groups are called "Native API", "OpenAI shim" and "Shared".

## 0.1.12

- Every operation in the OpenAPI document, and every method in the TypeScript SDK and the Python
  client, now carries a name and a one-sentence summary. The descriptions they replace were the first
  line of a longer comment and ended mid-sentence.
- rhapsode has a website, at https://maroonedsoftware.github.io/rhapsode/: a quick start, a page for
  every engine, the protocol, the operator guide, and an API reference generated from the same
  contracts as the server. The TypeScript SDK's package links to its API reference.

## 0.1.11

- The server keeps the engines it installed in `rhapsode.db`, a SQLite database beside the config
  file, rather than in `rhapsode.engines.json` (`protocol.md` § 10, "The state database"). A server
  that finds the old file imports it once and renames it `rhapsode.engines.json.imported`, so an
  upgrade needs nothing done by hand and a downgrade has the file to go back to. It is the ground for
  settings changed through the API, which make a second writer, and a transaction each is what keeps
  an install and a settings change from losing each other's write. SQLite ships with Node, so this
  adds no dependency, but it needs Node 22.13 or newer. The database is created readable by its owner
  only and is written once at boot, so a container restarted as a different user than the one that
  created it refuses to start and names the file, rather than failing at the first install.
- `GET /settings` answers every setting the server has: the value the running process is using, the
  layer it came from (the default, the config file, or the state database), and whether a change to it
  applies at once or at the next start (`protocol.md` § 10, "Settings"). A change waiting for a restart
  shows as `saved` beside the value still in use. It is a management route, reading included, because
  it names directories on the box and the origins it trusts, and it never carries the management token:
  `tokenSet` says whether there is one. The SDK has it as `settings()`.
- `PATCH /settings` changes settings without editing the config file (`protocol.md` § 10, "Settings").
  It writes the state database, which wins over the file, and `null` clears a setting so the file's
  value, or the default, shows through again. The residency settings, each engine's keep-alive and
  `update.check` apply at once: a keep-alive changed while a model sits idle moves its deadline from
  when it was last used, so a shorter one frees a model already past it. Everything else is saved for
  the next start and shows as `saved` until then. A patch is one transaction, refused whole if any of
  it is out of range, misspelt, or names an engine that is not installed. Two changes are refused as
  `conflict` because they would lock their caller out: a caller on another machine leaving the server
  with no management token, and a page leaving its own origin out of `management.origins`.
  `RHAPSODE_UPDATE_CHECK=0` still turns the update check off whatever is written. The SDK has it as
  `updateSettings()`.
- `pnpm wizard settings` lists every setting the running server has, where each came from and whether
  a change to it applies now or at the next start, with a column for any change waiting on a restart.
  `pnpm wizard settings <key>` shows one, `pnpm wizard settings <key> <value>` changes it and
  `--unset` clears it back to the config file's value or the default, all through `/settings`, so the
  wizard and the web page cannot disagree about what a setting is (`protocol.md` § 10). A value is read
  as the kind the setting already has: a number, true or false, or a comma-separated list. `-` reads
  it from stdin, which is how to give a management token without it landing in the shell's history.
  It is one command in the shape of `git config` rather than `settings set` and `settings unset`,
  because a `settings` that both listed and held subcommands took `--server` from under them.
- The web page has a **Settings** page (`protocol.md` § 10, "Settings"): every setting in cards by what
  it is for, each saying whether its value came from `rhapsode.config.json`, the default, or a change
  made here, and whether a change applies now or at the next restart. A card saves only what was changed
  in it, **Reset** puts a setting back to the file's value or the default, and the changes waiting for
  a restart are listed at the top. The management token is never shown: the page says whether one is
  set, takes a new one or generates it in the browser, and asks before removing it. A page opened from
  another machine is told that settings are only for the machine running rhapsode, as it is for
  installs. On a phone the header shows the mark without the name, so all four pages fit.
- `POST /update/check` asks GitHub for the latest release now rather than waiting out the day the core keeps an answer, and answers with the same document as `GET /update` once GitHub has. It is open to every caller and returns an answer under five minutes old as it is, so it cannot make the box ask more than twelve times an hour, and it asks nothing while the check is turned off. `protocol.md` § 9.
- `pnpm wizard update` asks the server to check GitHub now, through `POST /update/check`, rather than reading an answer that may be a day old, so it reports a release published minutes ago.
- The web page has a "Check for updates" button beside the version in its header, which asks the server to check GitHub now. A newer release brings up the upgrade banner at once; otherwise the page says this is the latest release, or that the server could not reach GitHub. The button is absent while the check is turned off, and on a phone it is an icon whose tooltip carries the version.

## 0.1.10

- `GET /health` now carries the core's own `version`, and every engine summary on `/engines` and `/health`, and every installed entry of `/catalog`, carries `outdated`: `true` when the `rhapsode-worker` in that engine's virtualenv is not this core's version, which is what an upgrade leaves behind. The core does the comparison so that no client has to order version strings. The catalog also carries `workerVersion` now. `protocol.md` § 9.
- `GET /update` says whether a newer release of rhapsode exists. The core asks GitHub for the latest release at most once a day, only when something asks, and never makes the caller wait: the first answer after boot is `check: pending`. It sends a `User-Agent` naming rhapsode and its version and nothing else, and `update.check: false` in the config or `RHAPSODE_UPDATE_CHECK=0` in the environment turns it off. The image sets `RHAPSODE_DISTRIBUTION=docker`, which the answer reports so a client knows to show `docker compose pull`. `protocol.md` § 9.
- An install now records the weights licence it accepted as `accepted` in its entry of `rhapsode.engines.json`, so that a reinstall knows whether somebody already accepted the terms the catalog now names. An install and an uninstall also clear `<venvDir>/<engine>.alt`, the slot a reinstall builds in. Nothing about a box that has installed engines changes until one is reinstalled. `protocol.md` § 10.
- `POST /engines/{engine}/reinstall` rebuilds an engine this API installed, which is how one left behind by an upgrade catches up. The new virtualenv is built in the engine's other slot, `<venvDir>/<engine>.alt` or `<venvDir>/<engine>`, and swapped in once it imports, so the engine keeps working while it builds and a failed build changes nothing. The swap waits up to ten minutes for the engine to stop speaking rather than refusing. It costs a cold load and anything installed into the old virtualenv by hand. Weights that may not be used commercially need `?accept=` only when the licence the last install accepted is not the one the catalog names now. `protocol.md` § 10.
- `POST /installs/outdated` queues a reinstall for every `outdated` engine this API installed and answers with the jobs and what it skipped: an engine whose weights licence needs accepting again, one that already has a job, or one the catalog no longer has. It never refuses as a whole, and nothing behind is `jobs: []`, so `curl -X POST http://127.0.0.1:8081/api/installs/outdated` can end an unattended upgrade. `protocol.md` § 10.
- `pnpm wizard reinstall <engine>` and `pnpm wizard reinstall --all` rebuild engines an upgrade left behind, through the running server, asking for a weights licence only when the server says it has to be accepted again. `pnpm wizard update` says whether a newer rhapsode is out and which engines are behind, gives the commands for the first, and offers the reinstall for the second; `--exit-code` changes nothing and exits 2 when anything is behind. The doctor's freshness check now points at `reinstall --all` rather than an uninstall.
- The web page shows the server's version in its header, and a banner on every page when a newer release is out, with the commands that install it: `docker compose pull && docker compose up -d` for the image, noting that a compose file pinning `RHAPSODE_VERSION` needs it changed first, and the checkout's steps otherwise.
- The Engines page marks an engine an upgrade left behind as "Behind this server", and offers Reinstall on its card and "Reinstall all" above the catalog. The dialog says what a reinstall costs, a cold load and anything installed into the virtualenv by hand, and shows the weights licence where it may not be used commercially. A hand-configured engine that is behind is marked too, and left to the operator.

## 0.1.9

- Chatterbox now declares `segmentation.segmentCharacters: 300`, so the SDK speaks long text as several generations joined into one response. Every Chatterbox build stops at 40 seconds of speech per generation, and a 1,060-character news bulletin handed to turbo whole came back as 26.7 seconds of skipped and crammed speech. `protocol.md` § 8 says where the number came from.

## 0.1.8

- `POST /engines/{id}/install` now refuses to install weights that may not be used commercially unless
  the request names their licence: `?accept=CC-BY-NC-4.0`, the catalog's `weights` string exactly.
  Without it the refusal is `bad_request` before any job starts, and it names the licence and the query
  that accepts it. An `accept` sent for commercial weights must still name their licence, so a client can
  send it on every install. The web page and the wizard already showed both licences before an install,
  but a script calling the route directly never saw either. `protocol.md` § 10 says why the licence is
  named rather than being a flag. The route now declares its `400` answer, so the SDK returns the
  refusal as a value.
- The web page and `pnpm wizard install` now send the weights licence they showed as `?accept=`, so
  they go on installing engines whose weights may not be used commercially now that the core requires
  it. The wizard's "Install under these licences?" prompt now defaults to no for those engines, since
  pressing return through a prompt is not reading it. `--yes` still accepts from a script.

## 0.1.7

- `GET /engines` and `GET /health` now carry `workerVersion` for each engine: the version of
  `rhapsode-worker` installed in that engine's virtualenv. `protocol.md` § 9 pins an engine to the
  core's version when it is installed, and an upgrade is the one thing that breaks that pin, because
  the virtualenvs live on the volume an upgrade deliberately keeps. Nothing said so. Negotiation
  refuses a worker whose contract is too new and is silent about one that is too old, and every field
  added inside a contract major since that worker was built is simply one it never sends: a box
  upgraded from 0.1.3 to 0.1.6 went on speaking through a 0.1.2 worker and only stopped reporting
  `sizeBytes`, which reads as a card that cannot be measured rather than as an engine to reinstall.
  
  It is read from the virtualenv rather than asked of the worker, so an engine that is `down` still
  answers, which is an engine's ordinary state now that a model leaves the card when nothing is using
  it. It is a diagnostic and never an input to negotiation: nothing branches on it, and a client still
  reads `contract` to decide what it may send. It is absent, rather than guessed, for a remote engine
  and for any virtualenv whose metadata cannot be read.
- `pnpm wizard doctor` gains an "engine freshness" check: every local engine's `rhapsode-worker`
  against the core's own version, naming any that an upgrade left behind and what to do about it.
  Informational rather than red, for the reason `protocol.md` § 9 gives — a stale worker speaks a
  contract this core still supports, so it works, and an operator is free to run an engine at a
  version of their choosing. It answers the question that was previously only findable by listing
  a virtualenv's `site-packages` by hand.
  
  It reads the virtualenvs the config names rather than asking a running server, because the doctor
  is for a checkout and the server may not be up. Against a container, `workerVersion` on
  `GET /engines` is the same answer from the same helper.

## 0.1.6

- An eviction now asks the worker to end its own process with `POST /terminate` and signals only when
  that does not land, which is the order `protocol.md` § 2 and § 3 always described and the code had
  backwards. The fix that matters is for a remote worker: evicting one used to destroy its connection
  pool, and because the core keeps the handle, every later request to that engine failed until the
  core restarted. A remote worker now gets the verb and keeps its connection, a local one gets the
  verb before the signal with the same `SIGKILL` backstop as before, and a shutdown still signals
  without asking. § 2 Stop gains the paragraph saying which is reached for when.
- A model with nothing left to do now leaves the card after five minutes, where before it stayed until
  something else needed the room. `residency.keepAliveSeconds` is the one setting for it and replaces
  the `idleUnloadSeconds` and `idleTerminateSeconds` pair: two deadlines were needed when there were
  two verbs to choose between, and an expiry now always terminates, because `protocol.md` § 3 measured
  an unload leaving roughly 30% behind and a deadline that runs every few minutes would give a card
  away 30% at a time. **This is on by default and it is a behaviour change**: set `keepAliveSeconds` to
  `-1` for what this server did before. Both old names are still read when the new one is absent, with
  a line in the log saying which was found, so no configuration file stops a server from starting.
  Note that `null` is not `-1`: the sample in `operating.md` documented `"idleUnloadSeconds": null` to
  mean off, and a null is read as "not set", so a file copied from it gets the five-minute default.
  An expiry also no longer terminates a model that was picked up again while its timer was already on
  its way, which was a race that could only get worse with a deadline running by default.
- An engine entry can carry its own `keepAliveSeconds`, overriding the server-wide one for that engine
  alone (`protocol.md` § 3). The deadline trades a cold start against a held card, and a cold start is
  per engine: a model that takes forty seconds to load has earned a longer stay than one that takes
  two, and the server-wide setting cannot tell them apart. `-1` on an engine pins its model where the
  rest of the server expires.
- `POST /speak` and `POST /engines/{engine}/dialogue` take `keepAliveSeconds`, saying how long the
  model that request loads should stay once it is done: `-1` never expires, `0` gives the card back as
  the audio ends, and anything else is a deadline in seconds (`protocol.md` § 3). It is the one thing
  the server cannot know and the caller often does, which is whether more is coming. Precedence is
  request, then engine, then server, and the last request to take a lease wins, because two requests
  sharing a model cannot both be right about how long it stays. A keep-alive is not a reservation: an
  eviction under a full budget still takes a pinned model, which is what keeps § 3's load-on-demand
  rule true for everybody else. The field is on the public request shapes only and is never forwarded
  to a worker, since an adapter that can see a keep-alive will eventually act on one. The OpenAI shim
  does not take it, as it takes none of the native fields (§ 11). The client SDK and the OpenAPI
  document carry it, from the same contract.
- A worker measures what a load cost and reports it as `WorkerHealth.modelBytes` (`protocol.md` § 3).
  `vramBytes` is what the card holds and has always been its capacity rather than its use, so a core
  choosing what to evict has been working from a count of models and the assumption that they are all
  the same size: Kokoro is 82M parameters and Dia is 1.6B. The SDK takes a device-wide delta across
  `load()` and clears it on unload, so an adapter gets the figure for nothing; `rhapsode-worker` gains
  an optional `Engine.memory_bytes()` for an adapter that knows the real number, which wins over the
  measurement. The measurement is card-wide on purpose, counting the runtime's context and an ONNX or
  vLLM allocation nobody attributes to a model, and torch is imported inside the function as
  `detect_device` already does, so an ONNX or pure-CPU adapter can still install the SDK. A worker
  that cannot measure reports nothing rather than `0`, since a core adding up a card reads zero as a
  model that is free, and the conformance suite now checks exactly that.
- `GET /residency` lists what is on the card: engine, variant, how many requests are still speaking
  it, when it was last used, when it expires, the keep-alive actually in force and what the worker
  measured it taking (`protocol.md` § 3). `/health` only ever gave counts, so an operator whose card
  was full could see that one model was resident and nothing about which, how large, or when it would
  go. `expiresAt` is absent while a model is speaking, because the deadline starts when the last
  request lets go, and absent when its keep-alive says never. Like `/health` and `/engines` it reads
  the core's own state: it starts no worker and waits on none, since listing what is loaded should not
  be a reason to load anything. It is deliberately not a route to call before speaking, as `/speak`
  loads on demand and § 3 spends a rule on why a client should not ask first. The client SDK gains
  `residency()` from the same contract.
- `POST /engines/{engine}/unload` frees a model now rather than waiting out its keep-alive
  (`protocol.md` § 3 and § 10). `?mode=terminate` is the default and ends the worker process, which is
  the only way to get back the roughly 30% an unload strands; `?mode=unload` keeps the process for a
  faster next load. It is behind the management guard, because somebody who can empty a card can make
  every synthesis on the box pay a cold start, and it is idempotent: an engine holding nothing is
  already in the state the request asks for, and a soft unload of nothing starts no worker to discover
  that. A terminate still ends a process holding no model, which is how an operator reclaims what a
  variant switch left behind. It is refused with `409` while the engine is speaking, for the reason an
  uninstall is: cutting off a stream hands that caller a truncated file for something they could not
  have predicted. The wizard and the web page get the same verb in the releases after this one.
- `pnpm wizard ps` shows what the running server has loaded, how big each model is and when it
  expires, and `pnpm wizard unload <engine>` gives that memory back now (`protocol.md` § 3). Both are
  clients of the API and hold no logic of their own, which is what keeps the wizard and the web page
  from drifting. `unload` terminates by default, since somebody at a terminal asking for memory back
  means all of it, and `--keep-process` is the soft verb that trades the roughly 30% an unload strands
  for a faster next load. A size that nothing could measure prints as a dash rather than as zero, and
  a model with a request still speaking it shows what is holding it instead of a countdown that has
  not started.
- The Engines page gains "On the card": what this server has loaded, how big each model is, when it
  expires, and a button to unload it now (`protocol.md` § 3). It is the one polled query in the page,
  because a keep-alive runs out without anything here asking it to, and a row left on screen minutes
  after its model has gone is worse than no row. A model with a request still speaking it shows what
  is holding it and its button is disabled rather than offered and refused, since the core answers a
  `409` there. A size nothing could measure shows as a dash, never as zero. A page opened from another
  machine reads the panel and is not offered the buttons, which is the same rule the install actions
  already follow.

## 0.1.5

- The worker SDK splits long text where a reader would pause, so an adapter's `speak()` says one thing and `maxCharacters` stops being every client's problem. An adapter declares `segment_characters` and the SDK breaks the request on sentences, then clauses, then words, calls `speak()` once per piece, seeds each piece from the request's seed plus its index, and joins the audio with whatever silence the adapter declares in `segment_pause_ms`. Three adapters had written this privately and two had written it identically: `_fit` and `_pack` in the Dia and Orpheus adapters were the same twenty lines character for character, and Kokoro's third copy had no clause fallback and a sentence pattern missing the ellipsis, so a long sentence reached the model whole. All three now call `rhapsode_worker.segments`, and Kokoro's loop is gone entirely because it carried nothing across the joint. The capability document declares the split as `segmentation`, beside `cloning` and `blending`, because a client cannot see it and is affected by it: a seed reproduces a generation, so a request split four ways is four seeded generations, and prosody carries across a joint only where the engine carries it. The shared splitter also keeps a two-word cue such as `[clear throat]` whole, which the adapters' own copies only managed because they translated cues into a space-free spelling first.

## 0.1.4

- `docs/openapi.yaml` describes the public API alone, and at the release version rather than `1.0.0`. It used to merge in the worker protocol, whose `/health` and `/speak` replaced the public ones: the document described a `/speak` that takes no `engine`. The worker protocol has its own document, `docs/openapi.worker.yaml`.
- The core serves its public API as OpenAPI 3.1 at `GET /openapi.json`, open to every caller like `/health`, with `info.version` set to the running core's version. The client SDK gains `openapi()` to read it. Worker routes are never in it.
- The web page has an **API** page listing every route the core answers, read from `GET /openapi.json`: parameters, request fields, every declared response, which routes are management routes, and the models they use. It is drawn from the running core, so it always matches the installed version.
- **Try it** shows the request it sends as code, curl or the TypeScript SDK, under "As code", with a copy button. It is built from the same body the Speak button sends, so the copied call reproduces what was heard.
- Cloning a voice takes an optional `transcript`, the words spoken in the reference clip, for an engine that clones by continuing from the clip. Such an engine refuses a create without one as `bad_request`, naming the field, and every other engine ignores it. The web page's clone form has a Transcript field, `CreateVoiceRequest.transcript` carries it to an adapter, and the conformance suite sends one with every clone.
- Each entry in a capability document's `variants` now says whether it clones, as `cloning`, the same shape `current` carries. Cloning needs no loaded model, so a client can now tell an engine that cannot clone from one that is idle. The field is optional, since contract 1 shipped without it, and the conformance suite checks that it matches what `POST /voices` actually does.
- **Try it** offers the clone form only when the chosen variant says it can clone, so Orpheus, whose voices are names its finetune was trained on, no longer shows a form that every clip would fail. A worker too old to say still gets the form, and its refusal is shown as before.
- Dia is in the catalog: Nari Labs' 1.6B model through transformers, performing all eight cues, with `cfgScale`, `temperature` and `topP` dials. It has no voices of its own, so a request naming none is read in the voice the model picks, which a `seed` fixes and which a long text keeps from its first piece to its last. It clones from a clip and its `transcript`. Its code and weights are Apache-2.0, 6.7 GB with its codec, and it wants an NVIDIA card: on a Mac it runs at about a tenth of real time. `rhapsode-engine-dia` is the new adapter package.
- `POST /engines/{engine}/dialogue` speaks a conversation in one take, on a variant whose capability document declares `dialogue` with its `maxSpeakers` (protocol.md § 6). Each turn names a speaker, and `voices` maps speakers to voice ids; a speaker with no voice is read in one the engine picks. Cues are stripped per turn, the ceiling is the sum of every turn's text, more speakers than the variant takes is `unsupported`, and a variant that does not declare it answers `unsupported`. The response is `/speak`'s in every other respect. The worker SDK gains `Engine.dialogue`, `DialogueRequest` and `max_speakers`, and declares dialogue wherever an adapter overrides it; the tone engine performs one, the client SDK has `dialogue()`, and the conformance suite checks it where it is declared.
- The worker SDK waits for a synthesis whose client hung up to end before it loads, unloads or starts another. An engine that makes audio in one blocking call, as Chatterbox and Dia do, kept running that call after the client left, and a load or unload that started under it could crash the worker: with Dia on Metal it did.
- Dia speaks dialogue: `POST /engines/dia/dialogue` makes two speakers in one pass, each with a cloned voice or one the model picks. A long conversation is read in windows of whole turns, each continuing from the voices' clips or from its own first window.
- The web page's Try it offers a conversation wherever the chosen variant declares `dialogue`: a switch between a line and a conversation of up to the variant's `maxSpeakers`, a list of turns, and a voice for each speaker. Nothing about it is written for a particular engine.
- Kokoro makes voices two ways through `POST /engines/kokoro/voices`. A `blend` recipe, `af_bella(2)+af_sky(1)` in Kokoro-FastAPI's syntax, is mixed once and kept under its own id. A `reference` is a style vector, a `.npy` or a Kokoro-FastAPI `.pt` voicepack, which is how its `v0` voices such as `am_v0gurney` come across; a `.pt` is read as data and never unpickled. The capability document says which: `current.cloning.formats` lists what a reference may be, and `current.blending.supported` whether an engine blends. The worker SDK gains an optional `blend_voice` and `reference_formats`, the conformance suite checks a blend's round trip, and the page's Try it offers a blend form and asks each engine for the files it takes.
- A worker keeps its connection open after an adapter's own exception. A plain `ValueError` or similar out of an adapter still answers `internal` with a 500, and the next request on that keep-alive connection is no longer reset. A streamed `/speak` that fails after its headers still aborts the connection, as § 6 requires.
- Text full of `[` with no `]` no longer takes quadratic time to scan for cues. The core's cue report read from every `[` to the end of the text, so 40,000 of them took 5.6 s; it now stops at the next `[`.
- Each of Dia's generations is given a budget of decoder tokens from how much text it holds, because Dia does not always stop on its own: measured on an RTX 4070 Ti SUPER, "one" ran to 27 seconds of murmur where a ten-word line stopped by itself after 3.8 seconds, so a shorter text made more audio than a longer one. A piece that uses its whole budget is logged, as one that fills the decoder's positions already was.

## 0.1.3

- `@maroonedsoftware/rhapsode-sdk` names its repository, which npm requires to accept its provenance. 0.1.2 was refused for want of it, so no 0.1.2 of the SDK exists on npm; the image and every other part of 0.1.2 were published.
- An install can download an engine's weights in the same job: `POST /engines/chatterbox/install?pull=turbo` runs a fifth step, `weights`, once the engine is registered, so the first `/speak` does not wait on the download. A failed download leaves the engine installed, to be finished with a pull, and an engine that cannot download ahead of time succeeds and fetches on first load. The SDK's `installEngine` takes an optional `{ pull }` query. A bare `POST .../install` is unchanged.
- The web page downloads an engine's default weights as part of installing it, so an engine it installs is ready to speak. The install dialog has a "Download the turbo weights too" box, ticked by default, and the job shows the download as a fifth step. If only the download fails, the page says the engine is installed and its weights can be downloaded from its card.
- `pnpm wizard install <engine>` asks about the weights before it starts, and the server downloads them as part of the install job instead of in a second job afterwards. If only the download fails, it says the engine is installed and that `--pull` retries the download. For an engine that is already installed, `--pull` still downloads its weights on their own.

## 0.1.2

- The Docker image carries git, so installing Chatterbox works in it. Upstream Chatterbox names its watermarker, `resemble-perth`, by `git+https`, and every Chatterbox install in the container failed with "Cannot find command 'git'".

## 0.1.1

- `rhapsode-engine-chatterbox` installs upstream from commit `5de7a54` on resemble-ai/chatterbox's master instead of from PyPI's 0.1.7, because Nano is in no release yet. `turbo`, `original` and `multilingual` load, speak and clone on MPS against it unchanged. An install behind a TLS-intercepting proxy now needs `github.com,codeload.github.com` in `RHAPSODE_PIP_TRUSTED_HOSTS`, and the adapter cannot be published to PyPI until upstream releases, since PyPI refuses a direct reference.
- `rhapsode-engine-chatterbox` has a fourth build, `nano`: Resemble's 110M-parameter Chatterbox Nano, loaded through upstream's turbo class with `nano=True`. It performs the same eight cues as `turbo`, has no dials, speaks English, and clones from a reference clip. Its weights are a 3.0 GB fetch from `ResembleAI/chatterbox-nano`, of which 1.9 GB is what it loads. `turbo` stays the default.
- `rhapsode-engine-chatterbox`'s README says what `nano` costs against `turbo`, measured on an Apple M5 Pro: on MPS, 5.0x realtime against 2.7x for the stock voice and 3.7x against 1.3x for a clone.
- `rhapsode-engine-chatterbox`: a request that names no voice speaks as the build's own voice again after a clone has run. Upstream keeps one set of voice conditionals per model and a clone overwrites it, so every voiceless request after the first clone spoke as that clone.
- `rhapsode-engine-chatterbox` analyses a cloned voice's reference clip once per resident build and keeps the result, instead of on every request. A warm clone now costs what the stock voice does. Re-recording a voice, changing its file on disk, or loading another build analyses it again, and the 32 most recently used voices are kept, about 1.3 MB each.
- The client SDK is published as `@maroonedsoftware/rhapsode-sdk`, under the organisation that already publishes ServerKit. `@rhapsode/sdk` never reached npm: nobody owns the `@rhapsode` scope there. Import from the new name.

## 0.1.0

- `pnpm wizard setup` takes a fresh checkout to a running server: it syncs the Python venv (offering to retry trusting PyPI when a TLS-intercepting proxy breaks pip), builds, writes `rhapsode.config.json` for the tone engine and runs the conformance suite. `pnpm wizard doctor` checks Node, pnpm, Python, the venv, the build, the config, every local engine's venv, the server port and ffmpeg, and `--fix` repairs the venv, the build and a missing config.
- `rhapsode-engine-chatterbox` now loads on Apple Silicon: the device reaches upstream as a string, which is what upstream checks before mapping a CUDA-saved checkpoint onto the CPU. It also pins `setuptools<81`, without which upstream's watermarker import fails silently and every build fails to load on a fresh install.
- `rhapsode-worker`: a model load that throws a `TypeError`, `ValueError` or `KeyError` is now reported as `internal` (500) rather than `bad_request` (400). The request named a variant and nothing else, so the failure is never the caller's to fix.
- The contract declares the engine management API from protocol.md § 10: `CatalogEntry`, `InstallJob`, `PullRequest` and `FeedEvent`, and the `/catalog`, `/engines/{engine}` (delete), `/engines/{engine}/install`, `/engines/{engine}/pull` and `/installs` operations. The error taxonomy gains `forbidden` (403) and `conflict` (409) at the end. No route answers yet.
- The server reads `rhapsode.engines.json` beside its config file, underneath it: where both name an engine, the operator's config wins field by field. Nothing writes the file yet; the install API that does is next. `loadSettings(configPath)` and `ManagedEngines` are exported for other composition roots.
- `GET /catalog` lists every engine that exists, with both licences, its Python package, and whether this box has it. A management guard (`managementGuard`) admits loopback callers, or a caller presenting `management.token` as a bearer token, and refuses anyone else with `forbidden`. ServerKit's own refusals, such as a wrong content type, now answer `bad_request` rather than `internal` 500.
- Engines can be installed and uninstalled through the API. `POST /engines/{engine}/install` queues a job that creates `<install.venvDir>/<engine>`, pip installs the adapter and the worker SDK (from `install.sourceDir`, the checkout's `python/` by default, or else the package index), imports the module to prove it, records the engine in `rhapsode.engines.json` and makes it available without a restart. `GET /installs` and `GET /installs/{job}` report jobs, which run one at a time. `DELETE /engines/{engine}` stops and removes an engine this API installed, and its virtualenv. All of them answer loopback callers, or a caller with `management.token`. `buildServer`'s third argument is now an options object: `{ managed, runner }`.
- `GET /installs/{job}/events` streams a job's progress, output lines and outcome as server-sent events, resumable with `Last-Event-ID`. The last event of a job is a `progress` with `status` `done` or `failed`; the stream stays open after it, and a client closes it.
- `POST /engines/{engine}/pull` queues a job that downloads a variant's weights through the worker's new `POST /fetch`, without loading anything, so a first `/speak` does not sit through the download. The worker SDK gains an optional `Engine.fetch(variant)`, which answers `unsupported` unless an adapter overrides it; `rhapsode-engine-chatterbox` implements it with the same repositories and files its loads read. The conformance suite checks that `/fetch` either succeeds without loading or says `unsupported`.
- `pnpm wizard install <engine>` installs an engine through the running server: it shows both licences and asks, follows the install as it happens, and offers to download the default variant's weights. `--yes` accepts the licences from a script, `--pull` downloads without asking, and `--server` and `--token` reach a server on another machine. It is a client of `docs/protocol.md` § 10 and holds no install logic of its own.
- Management routes refuse a request from a browser page that did not come from this machine or from an origin listed in the new `management.origins`, closing a hole where any website the operator visited could install or uninstall an engine by making their browser POST to localhost. A request forwarded by a proxy on this machine is local only if every address in `X-Forwarded-For` is.
- `@rhapsode/sdk`, a typed client for the public API generated from `contracts/` by ContractKit and committed. It has no dependencies. `new RhapsodeSdk({ baseUrl }).public` has a method per operation; a declared error status comes back as a value with the protocol's envelope, and an undeclared one throws `SdkError`. Read a job's event stream with an `EventSource` rather than `installJobEvents`, which cannot return while the stream is open.
- `apps/web`, a web page for installing engines, starts as a read-only catalog: every engine rhapsode knows about, with the licence for its code and, separately, for its weights, and which of them this box has. `pnpm --filter @rhapsode/web dev` serves it on port 8081 and proxies `/api` to a core on 8080.
- The web page installs, uninstalls and downloads weights. Install shows both licences and asks first; a job is followed as it happens, with its steps and the output pip prints, from the core's event stream; uninstall asks first and says the weights stay. A page opened from another machine sees the catalog, no buttons, and the core's reason.
- `rhapsode-worker`: a voice id must be a name (letters, digits, `-` and `_`, starting with a letter or digit, at most 64 characters), checked on create, delete, speak and preview before any adapter sees it. Before this, an id of `../../x` wrote a clone's reference outside the voice directory, and `*` matched whichever voice sorted first. The SDK now depends on `python-multipart`, without which every `POST /voices` failed with a 500.
- `rhapsode-engine-tone` clones: a voice's pitch comes from its reference's hash, so every clip makes a different voice, and an unknown voice is `unknown_voice` rather than the default sine. `rhapsode-engine-chatterbox`'s voice `spec` now changes when the reference does, and a re-record replaces the old clip whatever its extension. The conformance suite checks the clone round trip on engines that clone, and that an unknown voice or a voice id that is a path is refused.
- `rhapsode-worker`: a `ValueError`, `TypeError` or `KeyError` raised by adapter code is now `internal` (500) everywhere, not `bad_request` (400); the SDK raises `bad_request` itself for a request that is wrong. `rhapsode-engine-chatterbox` clones on Apple Silicon: turbo's loudness step returned float64, which MPS cannot hold, so every clone failed at its first `speak`.
- `POST /engines/{engine}/voices` clones a voice and `DELETE /engines/{engine}/voices/{voice}` removes one, behind the management guard. The upload is streamed to the worker with no copy kept, and refused over 25 MB. Each local worker now keeps its voices in `<workers.voiceDir>/<engine>`, `~/.rhapsode/voices` by default, rather than under the core's working directory.
- A "Try it" page: pick an installed engine, variant, voice, delivery, dials, language and seed from its capability document, insert the cues that variant performs, and hear the line in the page. A first request says it is loading the model when it takes more than a few seconds.
- `rhapsode-worker` keeps the label a clone was created with, in `.labels.json` in the voice store, and applies it when listing, so every adapter keeps labels without doing anything. Before, a voice created as "The Announcer" was listed as "Announcer" a moment later.
- Try it lists an engine's voices with a preview for each, clones a new voice from an uploaded clip (with its id checked before the upload, and the 25 MB cap), selects the new voice so it can be heard straight away, and deletes clones after asking.
- The contract declares the OpenAI shim from protocol.md § 11: `OpenAISpeechRequest`, `OpenAIErrorBody` and the `POST /v1/audio/speech` operation. No route answers yet.
- `rhapsode-worker`: a streamed `wav` whose engine fails before its first chunk, such as on an unknown voice, now answers with the error's status instead of a `200` and an aborted connection. The SDK primed the encoded stream, and a WAV's header comes out before the engine is asked for anything.
- `POST /v1/audio/speech` answers OpenAI's speech request, translated into `/speak` (protocol.md § 11). `model` is an engine id or `engine:variant`. `tts-1` and `alloy` are refused rather than substituted, and so are `aac`, `stream_format: "sse"`, non-empty `instructions`, and a `speed` other than 1 on a variant with no `speed` dial. Errors use OpenAI's envelope, keep the taxonomy code in `code`, and carry `x-should-retry` from `retryable`.
- `POST /speak` passes `language` to the engine. It was dropped in the core, so a multilingual variant always spoke its first language, and a language the variant does not list was never refused as `unsupported`.
- `POST /speak` refuses a field the contract does not declare with `bad_request` naming it. A misspelling such as `streaming: false` used to be ignored, and the caller got a stream it thought it had turned off.
- A catalog record can name the Python versions its engine installs on. With uv the install asks for an interpreter in that range; without it, the install fails at the `venv` step naming the range and the interpreter it has, rather than letting pip resolve an older release of the engine's dependencies.
- Kokoro is in the catalog: an ONNX engine that runs on the CPU with no torch, in three precisions (`fp16` by default, `fp32`, `int8`), with 28 English voices and a `speed` dial that the OpenAI shim's `speed` now reaches. Its weights are Apache-2.0; the code it runs is GPL-3.0-or-later through phonemizer and eSpeak NG, and the catalog says so. `rhapsode-engine-kokoro` is the new adapter package.
- `pnpm wizard setup` ends by suggesting `pnpm wizard install kokoro`, and the README and operating guide start with Kokoro rather than Chatterbox: it runs on any machine, on the CPU, from a 205 MB download. `pnpm wizard doctor` checks that the Kokoro adapter imports in the dev venv.
- rhapsode runs in Docker. `docker compose up` builds and starts the server and the web page, keeping the config, its management token and cloned voices in a `/config` volume and every installed engine, the Python it runs on and its weights in a `/data` volume, so an install survives the image being rebuilt. The image has no Python of its own, so that a base image upgrade cannot break the virtualenvs in `/data`. The page's container presents the management token for it, which is why both ports are published on 127.0.0.1 only. It runs under any uid, including unraid's 99:100, and docs/operating.md § Docker has what it keeps where.
- `rhapsode-engine-orpheus` is a new engine, and in the catalog: Orpheus (Canopy Labs' Llama 3.2 3B finetune) through llama.cpp, in `q8` and `q4` builds that run on Metal, CUDA or the CPU. It performs seven of the eight standard cues (not `clear throat`, which it has no tag for), speaks in the finetune's eight voices, and streams audio as each frame decodes instead of chunking a finished waveform. `docs/protocol.md` § 5 now says an adapter strips its engine's own tag syntax, so the standard vocabulary is the only way to reach a cue.
- `rhapsode-engine-orpheus` runs in the server image on an NVIDIA card. On Linux x86_64 the package installs vLLM rather than llama.cpp, which has no wheel there and needs a C++ compiler the image does not have, and serves the `full` build: the finetune unquantised, from unsloth's ungated bfloat16 copy, so no Hugging Face token is needed. Elsewhere it installs llama.cpp and serves `q8` and `q4` as before, and `[llama]` asks for them on a Linux box without an NVIDIA card. The worker lists only the builds its install can load, with `full` first where it can run, and has no fixed default. vLLM samples with PyTorch rather than FlashInfer, which needs nvcc, runs one sequence at a time, and claims 7 GiB of the card. Measured on an RTX 4070 Ti SUPER in the image: 1.05 times real time, first audio after 0.34 seconds, 7.5 GB of VRAM, and `rhapsode-conform` passes all 35 checks. `docs/protocol.md` § 4 now says a worker lists only the variants it can load.
- The server image carries `gcc` and `libc6-dev`, 182 MB, because Triton under vLLM compiles a small C helper at run time, and Orpheus's `full` build failed every load in the image without a C compiler. It is C only: there is still no C++ compiler and no CUDA toolkit in the image.
- A failed install job's error names the line that says why, not the last line pip printed. A package built from source used to fail with pip's footer, such as `python exited 1: ╰─> llama-cpp-python`; it now fails with the build's own error, such as `CMake Error: CMAKE_CXX_COMPILER not set, after EnableLanguage (building llama-cpp-python)`. A certificate failure is named as one, where pip's last line said there was no matching distribution.
- `rhapsode-worker`: a `stream: false` answer to `/speak` carries `X-Rhapsode-Duration-Ms`, the length of the take in milliseconds, as protocol § 6 says it does. It is computed from the PCM, so it is right for mp3 and opus as well as wav and pcm.
- `@rhapsode/core`: `/speak` with `stream: false` now reads the worker's whole answer before sending a status, as protocol § 6 says. A body too small to be audio is a `500` envelope with code `internal` instead of an aborted connection, and the response carries `Content-Length` and `X-Rhapsode-Duration-Ms`, which the core used to drop. `stream: true` is unchanged.
- `@rhapsode/core`: an engine installed by name from the package index is now pinned to the core's own version, `rhapsode-engine-kokoro==<core version>` together with `rhapsode-worker==<core version>`, as protocol § 9 now says every package releases at one version. An install from `install.sourceDir`, which is how a checkout and the server image work, is unchanged. Each engine pins `rhapsode-worker` to its own version exactly, and a test holds every engine, the worker SDK and the core to one number.
- `docker compose up` pulls `ghcr.io/maroonedsoftware/rhapsode` rather than building it, so downloading `compose.yaml` is the whole install, with no checkout. `RHAPSODE_VERSION` pins a release. The image is published for amd64 and arm64 with every release, at the version every package carries. To build from a checkout: `docker compose -f compose.yaml -f compose.build.yaml up -d --build`.
- `rhapsode-worker`: a streamed `/speak` ends with an `X-Rhapsode-Duration-Ms` trailer, declared up front in a `Trailer` header, as protocol § 6 says. uvicorn cannot send trailers, so the SDK now serves on uvicorn's h11 implementation (never httptools, even where it is installed) and adds them itself. A request over HTTP/1.0, or a worker run under another server, gets the same response without the trailer.
- `@rhapsode/core`: a streamed `/speak` now reaches the client with the worker's `X-Rhapsode-Duration-Ms` trailer. The core already declared the `Trailer` header, but it ended the response before adding the trailer, so the value was dropped every time. As § 6 says, treat it as best effort: `fetch` cannot read trailers, and a client that needs the duration on every response should ask for `stream: false`.
- `rhapsode-worker` now requires `uvicorn>=0.33,<0.54`, where it accepted anything from 0.30 below 1.0. The streamed duration trailer is written through uvicorn internals that can change in any pre-1.0 minor release, so each new minor is a deliberate upgrade, made after the worker suite passes on it. The floor is where the SDK stops a synthesis when the client hangs up: on 0.30 to 0.32 the engine ran on after the client had gone.
- `rhapsode-worker`: a worker that is sent SIGTERM more than once exits 0 after draining, as protocol § 2 says, instead of sometimes dying of the second signal with -15. It also logs `draining` once rather than once per signal.
- `rhapsode-worker` and `rhapsode-conform`: their READMEs link to the protocol by its full GitHub URL, so the link works on their PyPI pages as well as in the repository. It was a path relative to the checkout, which PyPI cannot follow.
- The Docker image serves the web page itself, so `docker compose up` runs one container instead of two. nginx runs beside the server in the same container, proxying `/api` to it over loopback and presenting the management token, and both ports are still published on 127.0.0.1 only. On unraid that is one container with ports 8080 and 8081, with no network to create and no `RHAPSODE_UPSTREAM`. Coming from the two-container compose, run `docker compose up -d --remove-orphans`, because the old page container still holds port 8081.
- There is no `web` image: `docker/Dockerfile` builds only the server, which serves the page itself. The server no longer writes `/config/management.token` for a page container to read, and removes one left by an earlier version, so the token is kept only in `rhapsode.config.json`.
