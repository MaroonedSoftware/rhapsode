options {
    keys: {
        area: rhapsode
    }
}

# Every shape both halves of the protocol share. The public API and the worker API are declared in
# their own files and both reference these, which is what makes "a worker speaks the engine-scoped
# subset of the public API" (protocol.md § 1) checkable rather than a claim in prose.

############################################################################################
# The capability document. protocol.md § 4.
############################################################################################

contract mode(loose) Dial: {
    min: number             # Inclusive.
    max: number             # Inclusive.
    default: number         # What the engine uses when the request says nothing.
}

# What one build of an engine can perform. Capabilities depend on which build is loaded, which is
# the whole reason this document has two levels: chatterbox `turbo` performs the paralinguistic
# tags and discards the dials, while `original` is the other way round.
contract mode(loose) Variant: {
    cues: array(string)                 # A subset of the standard vocabulary, § 5.
    deliveries: array(string)           # Ditto. Not an enum: § 9 forbids failing on an unknown one.
    dials: record(string, Dial)         # Engine-specific numbers, named by the adapter.
    languages?: array(string)
    maxCharacters?: int                 # Overrides the engine's own ceiling for this build.
    cloning?: Cloning                   # Optional only because contract 1 shipped without it. § 4.
    blending?: Blending                 # Beside cloning, for the same reason: it needs no model. § 7.
    segmentation?: Segmentation         # Whether long text is split into several generations. § 8.
    dialogue?: Dialogue                 # Present only where this build answers /dialogue. § 6.
    compiles?: boolean                  # Its first load fills a compile cache later loads read. § 8.
}

# A build that speaks a conversation in one pass. protocol.md § 6.
contract mode(loose) Dialogue: {
    maxSpeakers: int
}

contract mode(loose) Cloning: {
    supported: boolean
    referenceSeconds?: array(number)    # [min, max] of usable reference audio.
    formats?: array(string)             # File types a `reference` may be. § 7.
}

# Whether a create may carry a `blend` recipe instead of a `reference`. § 7.
contract mode(loose) Blending: {
    supported: boolean
}

# Whether text longer than one generation is split rather than refused. protocol.md § 8.
#
# Declared because a client cannot see the split and is affected by it: a `seed` reproduces a
# generation, so a request split four ways is four seeded generations, and prosody carries across a
# joint only where the engine carries it.
contract mode(loose) Segmentation: {
    supported: boolean
    segmentCharacters?: int             # The most one generation gets. Absent where nothing splits.
}

contract mode(loose) Streaming: {
    supported: boolean
    granularity?: enum(chunk, sentence)
}

contract mode(loose) NativeFormat: {
    encoding: string        # v1 accepts pcm_s16le and nothing else.
    sampleRate: int
    channels: int
}

# The resident build, and everything true only while it is resident. Absent from the capability
# document entirely when nothing is loaded, because a worker in up(unloaded) has nothing to
# describe and an invented answer is worse than no answer.
contract mode(loose) CurrentVariant: Variant & {
    variant: string
    cloning: Cloning
    blending?: Blending     # Absent means no, so a worker that predates it is read correctly.
    streaming: Streaming
    nativeFormat: NativeFormat
}

contract mode(loose) EngineIdentity: {
    id: string
    displayName: string
    adapterVersion: string
    upstreamVersion?: string
}

# Code and weights separately, because the weights licence is the one package metadata never reveals
# and the one that decides whether a commercial user may ship. A scanner reads the package, reports
# the code licence, and is wrong in the way that matters.
contract mode(loose) License: {
    code: string
    weights: string
    weightsCommercialUse: boolean
    notes?: string
}

contract mode(loose) Device: {
    type: enum(cuda, rocm, mps, cpu)
    name: string
    vramBytes?: int
}

contract mode(loose) Capabilities: {
    contract: int                           # The contract major this worker settled on. § 9.
    engine: EngineIdentity
    license: License
    device: Device
    current?: CurrentVariant
    variants: record(string, Variant)
    formats: array(string)                  # What this worker can actually encode, here and now.
}

############################################################################################
# Voices. protocol.md § 7.
############################################################################################

contract mode(loose) Voice: {
    id: string
    label: string
    description?: string
    spec: string            # Opaque. Changes whenever the rendering would. Never parse it.
    tags?: array(string)
    previewUrl?: string     # Worker-scoped; the core rewrites it on the way out.
}

contract CreateVoiceForm: {
    id: string
    label?: string
    reference?: binary      # Exactly one of `reference` and `blend`. § 7.
    blend?: string          # A recipe, `name(weight)+name(weight)`, over voices the engine has.
    transcript?: string     # The words spoken in the reference. Required by an engine that continues from it.
}

############################################################################################
# Speaking. protocol.md § 6.
############################################################################################

contract SpeakRequest: {
    text: string(min=1)
    voice?: string
    variant?: string                                    # Absent means whatever is loaded.
    format?: enum(wav, mp3, opus, flac, pcm)
    language?: string                                   # From the effective variant's `languages`.
    delivery?: enum(hushed, frantic)                    # Closed, and deliberately has no word for "ordinary".
    params?: record(string, number)                     # Validated against the effective variant's dials.
    seed?: int
    stream?: boolean
}

# The public shape, which the worker's `/speak` does not share: `keepAliveSeconds` is core policy
# and a worker has no opinion about how long anything stays resident. protocol.md § 3.
contract EngineSpeakRequest: SpeakRequest & {
    engine: string
    keepAliveSeconds?: int(min=-1)                      # -1 never expires, 0 frees on release.
}

# One speaker's line in a conversation. `speaker` is a label the request makes up, not a voice.
contract DialogueTurn: {
    speaker: string(min=1)
    text: string(min=1)
}

# A conversation in one take. protocol.md § 6. `/speak`'s fields except `text`, `voice` and
# `delivery`: a delivery reads a whole line one way, and a dialogue has more than one reader.
contract DialogueRequest: {
    turns: array(DialogueTurn)
    voices?: record(string, string)                     # Speaker label to voice id.
    variant?: string
    format?: enum(wav, mp3, opus, flac, pcm)
    language?: string
    params?: record(string, number)
    seed?: int
    stream?: boolean
}

# As `EngineSpeakRequest` is to `SpeakRequest`, and for the same reason.
contract EngineDialogueRequest: DialogueRequest & {
    keepAliveSeconds?: int(min=-1)
}

contract LoadRequest: {
    variant?: string
}

# Required, unlike a load's: there is no "whatever is loaded" to fall back on for weights that are
# not loaded yet. protocol.md § 8.
contract FetchRequest: {
    variant: string
}

############################################################################################
# Failure. protocol.md § 6.
############################################################################################

# `retryable` is a field rather than something the client infers from the status, because the
# distinction that matters is between "this request was wrong" and "this request was fine and the
# server was not". A caller that conflates them either retries a permanent failure forever or
# discards work that would have succeeded on the next pass.
contract mode(loose) ErrorDetail: {
    # A closed set that § 9 grows at the end. A reader that meets a code from a newer contract must
    # not lose the envelope over it: `message` and `retryable` are the two fields that decide what
    # the caller does next, and they parse fine. The core falls back to `internal` for the code and
    # keeps the rest, rather than reporting a parse failure in place of the real error.
    code: enum(bad_request, unknown_engine, unknown_voice, unsupported, model_unavailable, oom, overloaded, internal, forbidden, conflict)
    message: string
    retryable: boolean
    acceptLicense?: string              # The weights licence to show somebody and send as `accept`. Core only. § 10.
}

contract mode(loose) ErrorBody: {
    error: ErrorDetail
}

############################################################################################
# Residency. protocol.md § 3.
############################################################################################

contract mode(loose) WorkerHealth: {
    process: enum(up, draining)
    model: enum(unloaded, loading, loaded, unloading)
    variant?: string
    device?: string
    vramBytes?: int                                     # What the card holds in total.
    modelBytes?: int                                    # What the loaded model took of it, measured. § 3.
}

contract mode(loose) EngineSummary: {
    id: string
    displayName: string
    license: License
    process: enum(down, starting, up, draining, failed)
    model: enum(unloaded, loading, loaded, unloading)
    variant?: string
    lastError?: string
    restarts: int
    # `rhapsode-worker` as installed in this engine's venv, read from the venv rather than asked of
    # the worker so that a `down` engine still answers. A diagnostic, never negotiation: one that
    # differs from the core's version is a pin an upgrade broke. Absent where nothing can say, which
    # includes every remote engine. protocol.md § 9.
    workerVersion?: string
    # Whether `workerVersion` differs from this core's version, so no client compares the two.
    # Absent exactly when `workerVersion` is. A warning, never a refusal. protocol.md § 9.
    outdated?: boolean
}

contract mode(loose) ResidencySummary: {
    resident: int
    max: int
    waiting: int
    blockedBy?: string      # Named, because a wait at maxResidentModels 1 looks exactly like a hang.
}

# One model on the card, and what the core knows about it. protocol.md § 3.
contract mode(loose) ResidentModel: {
    engine: string
    variant: string
    leases: int                     # Requests still speaking it. A model with leases is not evictable.
    lastUsedAt: string              # ISO 8601, UTC.
    expiresAt?: string              # Absent while it is speaking, or when its keep-alive says never.
    keepAliveSeconds: int           # The one in force here: request, then engine, then server.
    sizeBytes?: int                 # What the worker measured the model taking, where it could.
}

contract mode(loose) ResidencyDetail: ResidencySummary & {
    models: array(ResidentModel)
}

contract mode(loose) CoreHealth: {
    contract: int
    version: string                             # The running core's package version, for display. Not the contract. § 9.
    status: enum(ok, degraded)
    engines: array(EngineSummary)
    residency: ResidencySummary
}

# Whether a newer release exists, asked by the core so that no client orders versions. § 9.
contract mode(loose) UpdateStatus: {
    version: string                             # This core.
    check: enum(off, pending, ok, failed)       # off: turned off. pending: no answer yet. failed: the last attempt got none.
    latest?: string                             # The latest release, without its `v`. Present with `ok`.
    updateAvailable?: boolean                   # Whether `latest` is newer than this core. Present with `ok`.
    releaseUrl?: string                         # The release's page, for its notes.
    checkedAt?: string                          # ISO 8601, UTC. When `latest` was read.
    distribution: enum(docker, source)          # Which upgrade instructions apply.
    upgrade?: UpgradeSteps                      # This box's instructions exactly. With updateAvailable, in the image, when compose named the image. § 9.
}

# What upgrading this box takes, worked out by the core from the image compose named. § 9.
contract mode(loose) UpgradeSteps: {
    image: string                               # The image reference compose.yaml named, tag and all.
    version?: string                            # Set RHAPSODE_VERSION to this in .env first. Absent when the tag already takes the release.
    commands: array(string)                     # Then these, in order, beside compose.yaml.
}

############################################################################################
# Managing engines. protocol.md § 10.
############################################################################################

# What exists, installed or not. `/engines` is what this box has; this is what it could have, with
# both licences, because the weights licence is only worth reading before the install.
contract mode(loose) CatalogEntry: {
    id: string
    displayName: string
    license: License
    package: string                             # The Python distribution the installer installs.
    defaultVariant?: string
    installed: enum(no, installing, yes)
    managed: boolean                            # Installed through the API, so removable by it.
    workerVersion?: string                      # As on EngineSummary, for an installed engine. § 9.
    outdated?: boolean                          # As on EngineSummary. § 9.
    warmed?: array(string)                      # The variants warmed, for an engine this API installed. § 10.
}

contract mode(loose) InstallJob: {
    id: string
    engine: string
    kind: enum(install, pull, reinstall, warm)
    variant?: string                            # What a pull fetches or a warm loads, or an install fetches in step 5.
    state: enum(queued, running, succeeded, failed)
    step?: enum(venv, packages, verify, register, weights, warm)
    createdAt: string                           # ISO 8601, UTC.
    startedAt?: string
    finishedAt?: string
    error?: ErrorDetail                         # Present exactly when `state` is `failed`.
}

# An outdated engine `POST /installs/outdated` did not queue, and why: each is one a single
# reinstall would have to ask somebody about. § 10.
contract mode(loose) ReinstallSkipped: {
    engine: string
    reason: enum(licence, busy, uncatalogued)   # Needs `accept`; has a job already; the catalog no longer has it.
}

contract mode(loose) ReinstallOutdated: {
    jobs: array(InstallJob)                     # One reinstall per outdated engine this API installed, in id order.
    skipped: array(ReinstallSkipped)
}

contract PullRequest: {
    variant?: string                            # Absent means the engine's default variant.
}

contract WarmRequest: {
    variant?: string                            # Absent means the engine's default variant.
}

# One event on a job's stream, `GET /installs/{job}/events`. The shape is ServerKit's server feed,
# declared here so a client can parse it without depending on ServerKit.
contract mode(loose) FeedProgress: {
    phase: string                               # The job's step.
    index: int
    total: int
    status: enum(running, done, failed)
}

contract mode(loose) FeedEvent: {
    id: int                                     # The Last-Event-ID resume key.
    ts: string
    source: string
    level: enum(debug, info, warn, error)
    kind: enum(progress, status, log, error, heartbeat)
    message?: string
    correlationId?: string                      # The job id.
    progress?: FeedProgress
    data?: json
}
