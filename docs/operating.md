# Running one

What an operator needs that the protocol does not say, because it is about this implementation
rather than about the contract.

## Configuration

`rhapsode.config.json` beside the binary, or wherever `RHAPSODE_CONFIG` points. It is what the box
starts with. After that, any setting below can be changed on the web page's **Settings**, with
`pnpm wizard settings <key> <value>`, or `PATCH /settings` (protocol.md § 10), which write `rhapsode.db` beside the file and never the
file itself. **A value in the database wins over the file**, so a setting changed that way stays
changed although the file still says otherwise, and `pnpm wizard settings <key> --unset` goes back to
the file's value (**Reset** on the page). Residency, each engine's keep-alive and `update.check`
apply at once; the rest wait for a restart, and the page and `pnpm wizard settings` both say which
are waiting. Engine entries are the
exception: the file's entry for an engine wins over the one an install recorded (protocol.md § 10,
"The state database").

```jsonc
{
    "server": {
        "port": 8080,
        "host": "::",
        // Comfortably longer than workers.drainGraceMs, because every module's shutdown hook is
        // awaited before the process exits. Equal values make a correct shutdown look hung.
        "shutdownGraceMs": 20000
    },
    "log": { "level": "info" },

    "residency": {
        // One is the right answer for one GPU. Raising it on a card that cannot hold two models is
        // how you turn a queue into an out-of-memory error.
        "maxResidentModels": 1,
        // How long a request for a second engine waits for the first to stop speaking before it is
        // told to try again. At maxResidentModels 1 this is simply a queue.
        "evictionWaitSeconds": 30,
        // How long a model with nothing to do stays on the card. An expiry unloads it and keeps the
        // worker, which holds about 300 MiB of CUDA context until something evicts it (§ 3). -1 keeps the model until something
        // else needs the room, which is what this server did before this setting existed; 0 frees
        // it the moment the last request lets go. Replaces idleUnloadSeconds and
        // idleTerminateSeconds, which are still read when this is not set.
        "keepAliveSeconds": 300
    },

    "workers": {
        // Keep this short. A unix socket path is limited to about 100 bytes and the failure is an
        // opaque EINVAL at bind time; rhapsode checks the length and refuses with a better message.
        // It must belong to the user the server runs as and be closed to everybody else (chmod 700),
        // or no engine starts. Under systemd, RuntimeDirectory=rhapsode needs RuntimeDirectoryMode=0700.
        "socketDir": "/run/rhapsode",
        // Each local worker keeps its cloned voices in <voiceDir>/<engine>. An engine's own `env`
        // can name RHAPSODE_VOICE_DIR instead. Default ~/.rhapsode/voices.
        "voiceDir": "/var/lib/rhapsode/voices",
        "startupTimeoutSeconds": 60,
        "drainGraceMs": 10000,
        "maxRestarts": 5,
        "restartDecaySeconds": 300
    },

    "management": {
        // Without this, the install routes answer loopback callers only. With it, a caller
        // presenting it as a bearer token is admitted from anywhere. Those routes run pip, so treat
        // this as a root password for the box: 16 characters or more, from `openssl rand -base64 32`.
        "token": null,
        // Browser origins, besides this machine's own, whose pages may call the install routes.
        // A page from anywhere else is refused, token or not. Their hosts are also the names, besides
        // localhost and any IP address, that a caller without the token may address this box by.
        "origins": []
    },

    "install": {
        // Where installed engines get their virtualenvs. Default ~/.rhapsode/venvs.
        "venvDir": "/opt/rhapsode/venvs",
        // Where adapter sources are looked for before the package index. Defaults to the python/
        // directory of the checkout the server is running from, when there is one.
        "sourceDir": null,
        // The interpreter that creates each virtualenv. Default python3.
        "python": "python3"
    },

    "update": {
        // Whether GET /update asks GitHub for the latest release: at most once a day, only when
        // something asks, with a User-Agent and nothing else. RHAPSODE_UPDATE_CHECK=0 in the
        // server's environment turns it off too. On by default. Protocol § 9.
        "check": true
    },

    "engines": {
        "tone": { "venv": "/opt/rhapsode/venvs/tone" },
        "chatterbox": {
            "venv": "/opt/rhapsode/venvs/chatterbox",
            "autostart": true,
            // This engine's own keep-alive, overriding residency.keepAliveSeconds. Worth raising
            // for a model that is slow to load and lowering for one that is quick.
            "keepAliveSeconds": 900,
            "env": { "CUDA_VISIBLE_DEVICES": "0" }
        },
        "dia": { "url": "http://gpu-02.lan:9310" }
    }
}
```

The server checks this file when it starts and does not start on a value it cannot use, or on a key it
does not know: the message names each one. Leave a setting out, or write `null`, for its default.

An engine entry with a `venv` is local and gets a process; one with a `url` is remote and does not.
That is the only difference, and everything above the transport is the same code.

Each engine gets its own virtualenv. That is the point: one engine's dependency tree cannot break
another's, and a crash takes down a worker rather than the server. The environment a worker is
spawned with is constructed rather than inherited, so it never sees the core's `PYTHONPATH` or
`VIRTUAL_ENV`.

## Installing engines

`pnpm wizard install kokoro` does it from a terminal, and anything else can do it through the
routes in `docs/protocol.md` § 10. Either way the server does the work, so it has to be running.

An engine whose weights may not be used commercially installs only once its licence is accepted by
name: the wizard and the web page ask, and a direct call adds `?accept=` with the catalog's
`weights` string, `?accept=CC-BY-NC-4.0`. Without it the install is refused, saying which licence.

What it installs is recorded in `rhapsode.db` beside the config file (or beside wherever
`RHAPSODE_CONFIG` points). The server writes that database and never touches your file. Both are
read at boot and **yours wins** where they name the same engine, so to override something about an
installed engine, such as its `env`, add an entry for it to your config rather than editing the
database. An engine you configured by hand cannot be uninstalled through the API: remove it from
your file. A server that finds the `rhapsode.engines.json` an older release wrote imports it and
renames it `rhapsode.engines.json.imported`.

If pip cannot verify a certificate because something on your network intercepts TLS, start the
server with `RHAPSODE_PIP_TRUSTED_HOSTS=pypi.org,files.pythonhosted.org`. It is deliberately not
something a client can ask for. Installing Chatterbox also needs `github.com,codeload.github.com` in
that list, because it installs upstream from a pinned commit rather than from PyPI until upstream
releases a version with Nano in it.

An engine's weights normally arrive on its first load, which for Chatterbox's `turbo` means a first
`/speak` that waits about 75 seconds on a 3.8 GB download, and for Kokoro's `fp16` 205 MB. `POST /engines/{id}/pull` (or the wizard's
offer to pull) downloads them ahead of time, without loading anything.

`pnpm wizard uninstall kokoro`, or **Uninstall** on the web page, removes an engine the server
installed. The wizard asks first, and a script has to pass `--yes`. An engine with a job running is
refused until the job ends.

Uninstalling removes the virtualenv and leaves downloaded weights where the engine put them.
Chatterbox's are in `~/.cache/huggingface`, 9.7 GB for all three variants. Kokoro's are in
`~/.cache/rhapsode/kokoro`, or wherever `RHAPSODE_KOKORO_WEIGHTS` points. Orpheus's are in
`~/.cache/huggingface` too: 3.5 GB for `q8`, 2.1 GB for `q4`, 6.6 GB for `full`, and 80 MB for
the codec they share. Dia's are there as well, 6.4 GB for the model and 0.3 GB for its codec, and
so are Breeze's, 7.0 GB for the model and 0.7 GB for its audio tokenizer, and Fish's, 9.1 GB for
the model and 1.9 GB for its codec. Fish's inference code is in `~/.cache/rhapsode/fish-speech`, or
wherever `RHAPSODE_FISH_SOURCE` points. StyleTTS 2's weights are in `~/.cache/huggingface`, 774 MB,
and its code and the three checkpoints that come with it, 141 MB, are in
`~/.cache/rhapsode/styletts2`, or wherever `RHAPSODE_STYLETTS2_SOURCE` points. Phonon's are in
`~/.cache/huggingface`, 65 MB for the model and 10 MB for its voices, and so are Phonon 40M's, 75 MB
for a build and up to 26 MB for its voices.

Kokoro needs Python 3.11 to 3.13. The installer asks uv for one when uv is on the path; without uv it
checks `install.python` first and stops, saying so, when that interpreter is outside the range.

### Orpheus

What an Orpheus install brings depends on the box, because only one of its two backends installs
without compiling anything:

- **Linux x86_64, the server image included: vLLM**, and the `full` build on an NVIDIA card. The
  weights are unsloth's ungated copy, 6.6 GB, so no token is needed. vLLM wants 7 GiB of the card
  free when it loads and holds about 7.3 GB. Its first load compiles the graph, 35 s and 8.1 GB
  held, so install it with `?pull=full` and the install does that load for you (§ 10's `warm`
  step), as a reinstall does again after an upgrade; the cache it fills is under `/data`.
  `RHAPSODE_ORPHEUS_GPU_MEMORY` in the engine's `env`, a fraction of the card, moves the 7 GiB.
- **Anywhere else: llama.cpp**, and the `q8` and `q4` builds. On a Mac pip builds it with Metal,
  which needs the Xcode command line tools (`xcode-select --install`).

The catalog's default is `q8`, which a Linux box does not have, so pull `full` by name there:
`POST /engines/orpheus/pull` with `{"variant": "full"}`. A request that names no variant uses
`full` anyway, because the core skips a default the worker does not list.

A Linux box with no NVIDIA card gets no variant it can run. Install the GGUF builds into the
engine's virtualenv by hand, which needs a C++ compiler, then restart the engine:

```bash
~/.rhapsode/venvs/orpheus/bin/pip install './python/rhapsode-engine-orpheus[llama]'
```

That is from a checkout. In the Docker image the sources are under `/app/python` instead. The engine
is not on PyPI, so pip needs a path, not a name. The virtualenv is the engine's own under
`install.venvDir`, `orpheus` or, after a reinstall, `orpheus.alt`, and a reinstall builds from the catalog
and does not carry this over: run it again afterwards.

### Dia

Dia runs through transformers and torch, in bfloat16 on an NVIDIA card. Measured on an RTX 4070 Ti
SUPER: it loads in 2.5 s, holds 3.3 GiB, peaks at 4.0 GiB while speaking and 4.9 GiB in a cloned
voice, and speaks at 1.2 to 1.4 times real time. It also runs on a Mac, in float32 on Metal, at about
a tenth of real time: 10 s of audio took 100 s on an Apple Silicon laptop. That is enough to hear it
and not enough to use it. On a CPU it will be slower still.

It generates each piece of text whole, so the first audio of a long request arrives when its first
piece is finished rather than as it is spoken: 5.2 s into a 26.5 s reading, on the card above.

Each piece is given a budget of decoder tokens from how much text it holds, because Dia does not
always stop: "one" ran to 27 s of murmur unbounded, where a ten-word line stopped by itself after
3.8 s.

It answers `/dialogue` (protocol.md § 6) with up to two speakers, which is what it was trained for,
and they come back sounding like two people.
It has no voices of its own. A request that names none is read in whichever voice the model picks,
which a `seed` holds fixed; a long one keeps its first piece's voice to the end. A cloned voice needs
the clip's `transcript` (protocol.md § 7), and clones best from 5 to 10 seconds of it.

### Breeze

**Breeze's weights are for research and non-commercial use only**, and BreezeBlue's licence covers
what you make with them on your own hardware too. The code is Apache-2.0, which is what a licence
scanner will report. An install has to accept the weights licence by name (protocol.md § 10): the
page and the wizard show it and ask, and a script sends `?accept=BreezeBlue-Research-Non-Commercial`.

It needs an NVIDIA card. Upstream's runtime runs on CUDA and nothing else, so on a Mac, a CPU box or
an AMD card the worker refuses to start, saying which card it needs.
Measured on an RTX 4070 Ti SUPER: it loads in 8.5 s, holds 7.6 GiB and about 8.0 GiB while speaking,
and streams at 1.02 to 1.05 times real time, the first audio 0.22 s after a request once warm. That
is enough to keep up with playback, with little to spare. It needs the room: on that 16 GB card, a
reload beside two other models holding 7.4 GiB between them ran out of memory.

Its inference code has no packaging upstream, so the install brings `rhapsode-vendor-breeze`, a copy
of it at one commit, in the same pip resolve as the adapter. It pins torch 2.9.1 and transformers
4.57.3, which upstream tested against.

A seed reproduces the words and not the waveform: two seeded requests make the same speech, with
differences of a fraction of a percent from upstream's codec. A cloned voice needs the clip's
`transcript`, and a request with no voice keeps its first piece's voice to the end of a long text.

### Fish

**Fish's code and weights are for research and non-commercial use only**, under the Fish Audio
Research License, and distributing it, or a product that uses it, requires the agreement, a notice,
and "Built with Fish Audio". An install has to accept it by name: `?accept=Fish-Audio-Research-License`.

rhapsode ships none of Fish Audio's code. The worker runs `fish-speech`, which a pull or the first
load downloads from upstream at a pinned commit and checks against a digest of its files
(protocol.md § 8), because its own package cannot be installed here: it depends on `pyaudio`, which
needs PortAudio's headers and a compiler. It needs Python 3.11 to 3.13.

Measured on an RTX 4070 Ti SUPER: it loads in 33 s, holds 12.3 GiB while speaking, and speaks at 1.03
to 1.08 times real time. Upstream asks for a 24 GB card; it fits 16 because the adapter keeps a
12,288-position context and drops four 1 GiB causal masks the model and codec build and never need,
but there is no room beside another model of any size. A batch arrives whole, so the first audio of a
line comes 2.5 to 5.5 s after the request.

A cloned voice needs the clip's `transcript`. A long text is cut into turns of one conversation, so
one voice holds from the first to the last. A request that is abandoned keeps the model busy until
its last batch is generated, because upstream's model thread does not wait for the decoder.

### StyleTTS 2

StyleTTS 2 needs no GPU to be useful: 191M parameters, 1.2 GiB resident, several times realtime on an
M-series Mac's CPU and faster on its GPU. It speaks English only and performs no cues, and clones
from three seconds or more of audio with no transcript.

rhapsode ships none of upstream's code. A pull or the first load downloads it from upstream at a
pinned commit and checks it against a digest of its files, because upstream has no packaging, and
three of the checkpoints the model is built from are in that repository rather than on the Hub. The
weights are checked against pinned SHA-256s too: upstream's checkpoints are pickles that torch
refuses to load as untrusted, and the adapter tells it to trust only files whose bytes are pinned.

Its weights are MIT, and upstream's README asks that listeners be told the speech is synthesised
unless the person whose voice is cloned has given permission. The six stock voices are speakers from
the corpus it was trained on, which the condition does not reach.

eSpeak NG, which it phonemizes with, exits the process when its data is at a path of 160 characters
or more, as it does for Kokoro, so a virtualenv under a long home directory fails to load with a
message saying so. Set `install.venvDir` somewhere shorter.

### Phonon

Phonon needs no GPU and no torch. There are two engines over one adapter, because their licences
differ and a licence belongs to an engine (`docs/protocol.md` § 4):

- **`phonon`** is the 31M English build: Apache-2.0, ungated, 75 MB.
- **`phonon-40m`** is the 40M builds in English, French, German, Spanish and Portuguese. **Its weights
  are CC BY-NC 4.0, for non-commercial use only**, so an install has to accept that by name:
  `?accept=CC-BY-NC-4.0`.

The 40M weights are gated too, and per repository: accepting the terms of `phonon-40m-de` unlocks nothing
else, so accept each build you want on its Hugging Face page. Then log in as [the section on installing
from the page](#installing-from-the-page) describes, with the saved login rather than `env`. Without it
the install succeeds, and its pull fails with a message naming the page to visit.

Measured on an M5 Pro's CPU, November 2026: 75x realtime for 31M, 60x for 40M `de` and `multilingual`,
with the first audio out in under 20 ms, including for a 4,096-character request. Each loads in about 0.1 s
and peaks around 400 to 450 MB. It stays on the CPU because [Ollama's figures](https://ollama.com/blog/speech-models) put the runtime's
Metal build at under half the speed, and uses 4 threads because the runtime's default of every core was the slowest setting measured. On Linux and
Windows x86_64 the wheels need a CPU with AVX2, and an older one dies with SIGILL rather than an error.

`language` decides only how numbers and symbols are spelled out: the model has no language input and
reads the words it is given. A request that names no variant stays on the build already loaded, so a
client using more than one build names its variant every time.

## The web page

`apps/web` is a page for the same routes: the catalog with both licences, and install, pull and
uninstall with each job's progress as it happens, and **Settings**, which changes what
`pnpm wizard settings` does and says which changes wait for a restart. It is a static app, and it talks to the core
through a proxy on its own origin at `/api`, so the core needs no CORS.

```bash
pnpm dev        # the server on :8080 and the page on http://localhost:8081, proxying /api to it
```

`RHAPSODE_API_TARGET` points the dev server at a core elsewhere. To serve the built page, build it
with `pnpm build` and put `apps/web/dist` behind anything that serves files and proxies `/api`. With
nginx:

```nginx
location ^~ /api/ {
    proxy_pass http://127.0.0.1:8080/;
    # The core believes this only from a proxy on its own machine, and only ever to trust a caller
    # less. Without it, everyone who can reach this page would reach the install routes as local.
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    # An install's events stream stays open while it runs.
    proxy_buffering off;
    proxy_read_timeout 1h;
    # A voice's reference clip may be 25 MB. nginx's default of 1 MB refuses about ten seconds.
    client_max_body_size 26m;
}
location / {
    root /srv/rhapsode-web;
    try_files $uri /index.html;
}
```

The install routes answer the machine the core runs on, so a page opened from another machine shows
the catalog and says installing is only for this one. That is deliberate: the page has no sign-in,
and those routes run pip. If you serve the page under a name of your own, such as
`https://rhapsode.home.arpa`, add that origin to `management.origins`, or the core will refuse the
page's requests as coming from a site it does not know.

## Docker

No checkout, no Node and no build: `compose.yaml` is the whole install, and pulls the published
image. The installer writes it, and the rest of what goes beside it, into `./rhapsode`:

```bash
curl -fsSL https://github.com/maroonedsoftware/rhapsode/releases/latest/download/install.sh | sh
```

The server is then on 127.0.0.1:8080 and the page on http://localhost:8081. It merges
`compose.gpu.yaml` when Docker has the NVIDIA runtime and `nvidia-smi` sees a card. Flags go after
`sh -s --`: `--dir` for somewhere else, `--gpu` or `--no-gpu` to decide the card yourself, `--lan`
to publish both ports on every interface (`compose.lan.yaml`, and read what it says first),
`--version` for the image tag, and `--no-start` to write the files and start nothing.

**Run it again, from that directory, to upgrade.** It replaces the three compose files with the
release's, keeping any that differ beside them with the date, pulls, and starts the new image with
`--wait`. That is what keeps an install's `compose.yaml` current: downloaded by hand, it never
changes again, which is how an install from before 0.1.24 kept naming a registry 0.1.24 was not
published to. It changes `.env` only where a flag says to, so an existing install keeps its pin,
ports and merged files.

By hand, the same is:

```bash
mkdir rhapsode && cd rhapsode
curl -fsSLO https://github.com/maroonedsoftware/rhapsode/releases/latest/download/compose.yaml
curl -fsSL -o .env https://github.com/maroonedsoftware/rhapsode/releases/latest/download/env.example
docker compose up -d     # the server on 127.0.0.1:8080, the page on http://localhost:8081
```

`.env` is optional, and is where the settings of the install live rather than in `compose.yaml`, so
a newer `compose.yaml` can be downloaded over the old one without losing them. It names the files
compose merges (`COMPOSE_FILE`, which is how `compose.gpu.yaml` stays merged without `-f` on every
command) and the image tag.

One image, [`maroonedsoftware/rhapsode`](https://hub.docker.com/r/maroonedsoftware/rhapsode) on Docker Hub. Each release publishes it for amd64 and arm64,
tagged with its version, its minor line (`0.1`) and `latest`. `RHAPSODE_VERSION` picks one, and
defaults to the minor line `compose.yaml` was released on, so a pull takes every patch release and
stops at the next minor, where breaking changes go while the version is 0.x. The
same image, under the same tags, is mirrored to `ghcr.io/maroonedsoftware/rhapsode`, where releases
went before 0.1.24, so a `compose.yaml` that still names it keeps upgrading. It
shares the version every package carries (`docs/protocol.md` § 9), so image 0.3.0 is core 0.3.0, and
it installs the engines that were released with it.

### Upgrading

The page's header shows the version the server runs, and a banner appears on every page once a newer
release is out. `GET /update` is what it reads: the core asks GitHub for the latest release at most
once a day, only when something asks, and `update.check: false` turns that off (protocol.md § 9).

The container cannot replace itself, so the upgrade is yours to run. `compose.yaml` tells the server
the image it named (`RHAPSODE_IMAGE`), and from that the banner, `GET /update` (as `upgrade`) and
`pnpm wizard update` give the exact steps for this box: what `RHAPSODE_VERSION` has to become, if
anything, and the commands after it. A `compose.yaml` from before 0.1.25 does not pass the image, and
gets the general form. Beside `compose.yaml`:

```bash
docker compose pull && docker compose up -d
```

Both volumes are kept. On the minor line that is the whole upgrade for a patch release. For a new
minor release, or if you pinned `RHAPSODE_VERSION` to a release, change it in `.env` first, or the
pull fetches the version you already have. 0.1.24 alone was published to Docker Hub without the GHCR mirror, so a
`compose.yaml` that names `ghcr.io/maroonedsoftware/rhapsode` goes from 0.1.23 straight to 0.1.25.

**Then reinstall the engines the page marks as behind.** Keeping `/data` is what makes the upgrade
cheap, and it is also what strands the engines: the virtualenvs live there, so an upgraded core comes
up talking to workers built against the version it replaced. `docs/protocol.md` § 9 pins an engine
to the core's version at install time, and an upgrade is the one thing that breaks that pin.

Nothing fails when it happens, which is why the core says so itself. Contract negotiation refuses a
worker that is too **new** and says nothing about one that is too old, and a feature added within a
contract major is an optional field the stale worker simply never sends. A core upgraded from 0.1.3
to 0.1.6 went on speaking through a worker from 0.1.2 and only stopped reporting `sizeBytes` in
`GET /residency`, which read as a card that could not be measured rather than as an engine that
needed reinstalling. So every engine on `GET /engines`, and every installed one on `GET /catalog`,
carries `outdated: true` when its worker is not this core's version, and the page marks it "Behind
this server". It is a warning, never an error: a stale worker is contract-legal and works.

**A box set up from 0.1.25 on does this by itself.** The config the image writes on first boot turns
on `update.reinstallOutdated`, so each start reinstalls every engine behind it, and its log says
which. A box with an older config has it off, and turns it on under Settings, Updates, or with
`pnpm wizard settings update.reinstallOutdated true`; after that, pull and up are the whole upgrade.
Off, reinstalling is yours to ask for.

"Reinstall all" on the Engines page does every engine that is behind. From the host, through the
page's proxy, which carries the management token:

```bash
curl -fsS -X POST http://127.0.0.1:8081/api/installs/outdated
```

or from a checkout, `pnpm wizard reinstall --all --server http://127.0.0.1:8081/api`, which follows
each job. A reinstall builds the new virtualenv beside the old one and switches to it once it works,
so the engine keeps answering while it runs, and a failure leaves it as it was. It is cheap, because
the caches are in `/data` and survive: rebuilding chatterbox on an upgraded box took 55 seconds and
downloaded nothing, against the 93 seconds and 6.2 GB its first install cost. Two things do not
carry over: the model the old worker held, so the next request loads it cold, and any package
installed into the old virtualenv by hand, such as Orpheus's `[llama]` extra above.

An engine whose weights may not be used commercially is reinstalled without asking while the
catalog names the licence its install accepted. If an upgrade relicensed the weights, "Reinstall
all" skips it and says so, and its own Reinstall button shows the new licence and asks. The same goes
for weights that moved from one commercial licence to another. An engine
installed by a release that recorded no acceptance asks once. A voice cloned into `/config/voices`
is untouched either way.

### Unattended upgrades

A box nobody watches can upgrade itself from cron on the host, because the last step is one request
that is never refused as a whole and does nothing when nothing is behind:

```bash
# /etc/cron.d/rhapsode: every night at 04:30, from the directory holding compose.yaml
30 4 * * * root cd /srv/rhapsode && docker compose pull -q && docker compose up -d --wait && curl -fsS -X POST http://127.0.0.1:8081/api/installs/outdated
```

`--wait` holds the line until the new container is healthy, so the reinstall reaches the new core.
What it prints is the reinstall's answer: the jobs it queued, and in `skipped` each engine it left
for a person, `licence` for weights that need accepting again, `busy` for one that already had a job.
With `update.reinstallOutdated` on, the start has already queued them, the `curl` finds each `busy`,
and it can be left off the line.

Leave `RHAPSODE_VERSION` on the minor line for this, as it is by default, so that the box takes
patch releases on its own and waits for you at the next minor one. Anything else that replaces a
container when its image changes works as well as `docker compose pull`, but it cannot run the
reinstall, so the `curl` still needs a cron line of its own. A box that must not phone out sets
`update.check: false` and loses nothing here: the pull does not depend on the check.

From a checkout, `compose.build.yaml` builds it from `docker/Dockerfile` instead, tagged `local` so
that a build never passes for a release. It is what the Docker smoke test runs:

```bash
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

The image is the whole install: the core, and the page behind nginx in the same container, proxying
`/api` as above. The entrypoint starts nginx beside the server and stops it only once the server has
drained. `RHAPSODE_API_PORT` and `RHAPSODE_WEB_PORT` move the published ports.

It was two containers, and one is less to run for nothing lost: unraid needed a network and a
second template so the page could find the server, the token crossed between them through a file in
`/config`, and nginx had to re-ask Docker's DNS or lose the core whenever its container was
recreated. The core still serves no page of its own (protocol.md § 13). nginx is a second process
beside it, reaching it over loopback like any other proxy on the same machine.

Coming from the two-container compose, the old page container still holds port 8081, so replace it
along with the server:

```bash
docker compose up -d --remove-orphans
```

### Two volumes

| Mount     | What                                                        | Where in it                            |
| --------- | ----------------------------------------------------------- | -------------------------------------- |
| `/config` | the config, and the state database beside it                | `rhapsode.config.json`, `rhapsode.db`  |
|           | cloned voices                                               | `voices/<engine>`                      |
| `/data`   | each engine's virtualenv                                    | `.rhapsode/venvs/<engine>`, or `<engine>.alt` after a reinstall |
|           | the Python interpreters those virtualenvs run on            | `.local/share/uv/python`               |
|           | weights: Chatterbox's Hugging Face cache, Kokoro's own      | `.cache/huggingface`, `.cache/rhapsode` |
|           | pip's and uv's download caches                              | `.cache/pip`, `.cache/uv`              |

`/config` is small and is the one to back up: a cloned voice cannot be downloaded again. `/data` is
tens of GB with Chatterbox and all of it can be. The core copies `/config` itself the first time a new
version starts, into `/config/rhapsode.backups/<time>-before-<version>/`, keeping the three newest, so
an upgrade needs no backup step of its own. To go back, stop the container and copy one over
`/config`. A copy inside the volume does not survive losing the volume, so keep backing it up
elsewhere. `/data` is the container's `HOME`, which is the
whole mechanism: everything an engine downloads already lands under `HOME`, so none of it needs to
know it is in a container.

The two are joined in one place: `rhapsode.db` names virtualenvs in `/data`. Lose `/data`
and those engines stay listed but fail to start until they are installed again, from the page or
the wizard. Lose `/config` and the downloads survive, but the engines and voices are forgotten.

On first boot, with an empty `/config`, the server writes a config there and never touches it
again. It differs from an empty one in four things: `install.sourceDir` names the Python sources in
the image, `install.python` is `3.12`, `workers.voiceDir` is `/config/voices`, and there is a
generated `management.token`. Leave `server.port` at 8080, the port compose publishes.

### No Python in the image

A virtualenv is a directory of links to the interpreter that made it. Were that `/usr/bin/python3`
in the image, every engine in `/data` would break on the first base image that ships a different
minor version, and reinstalling Chatterbox is several GB of torch. So the image has `uv` and no
Python, and uv fetches an interpreter into `/data` beside the virtualenvs that use it: 3.12 by
default, or whatever an engine's range asks for, such as Kokoro's 3.13.

The cost is that the first install fetches about 30 MB from GitHub as well as packages from PyPI,
so a network that allows one and not the other fails there. `install.python` can name an
interpreter you mount in instead.

### Installing from the page

A published port is never loopback to the core: a request through one arrives from Docker's bridge.
So the install routes answer only the management token, and nginx presents it on the page's behalf.
It follows an edit to the token once the container restarts. A token that is not a valid bearer
token, by RFC 6750's alphabet, is not presented and the log says so, since nginx would read a `$` or
`"` in it as its own syntax.

That makes the page's port the key to the install routes, which run pip, and it is why compose
publishes both ports on `127.0.0.1` only. Publishing the page to your LAN gives everyone on it that
key. The API port without the page is safe to widen: installs there still need the token.

The page's port answers `/api`'s management routes only on names it knows, because a page on a name
pointed at this machine could otherwise read them with the proxy's token: `localhost`, any IP address,
and the hosts in `management.origins`. So `curl http://tower:8081/api/installs` is refused until
`http://tower:8081` is listed, and works by address without it. Another proxy in front of this one
must pass the browser's `Host` on, as Caddy does and nginx does with `proxy_set_header Host $http_host`.

The wizard installs through the page's proxy, with no token on the host:

```bash
pnpm wizard install kokoro --server http://127.0.0.1:8081/api
```

`CUDA_VISIBLE_DEVICES` and anything else an engine should see go in that engine's `env` block in
`/config/rhapsode.config.json`, not in the container's environment, because a worker's environment is
constructed rather than inherited. Naming an engine there makes it yours rather than the API's
(`docs/protocol.md` § 10): an install of it is refused, and one already installed can no longer be
reinstalled or removed through the API.

So a Hugging Face token for an engine the API installs goes in the saved login rather than in `env`.
A worker keeps `HOME`, and `~/.cache/huggingface` is on a volume, so it survives the container:

```bash
docker compose exec server sh -c 'stty -echo; read -r t; stty echo; umask 077; mkdir -p ~/.cache/huggingface; printf %s "$t" > ~/.cache/huggingface/token'
```

### GPUs

```bash
curl -fsSLO https://github.com/maroonedsoftware/rhapsode/releases/latest/download/compose.gpu.yaml
# and in .env: COMPOSE_FILE=compose.yaml:compose.gpu.yaml
docker compose up -d
```

Name it in `COMPOSE_FILE` rather than with `-f` on the command line: with `-f`, the first
`docker compose up -d` somebody types without it recreates the server with no card, and nothing
says so until a model loads on the CPU. The installer does this for you.

The image has no CUDA of its own and needs none: the torch wheels Chatterbox installs from PyPI
carry the CUDA runtime. What cannot come with them is the driver, which has to match the host's
kernel module. So the host needs the NVIDIA driver and the NVIDIA Container Toolkit, and the
container has to ask for the GPU, which is what `compose.gpu.yaml` adds. The toolkit then mounts the
driver in for every process in the container, workers included, whatever their constructed
environment leaves out.

On unraid, with the Nvidia-Driver plugin installed, the server container asks with
`--runtime=nvidia` in Extra Parameters and a `NVIDIA_VISIBLE_DEVICES` variable, set to `all` or to a
GPU's UUID from the plugin's page. The image already sets the `NVIDIA_DRIVER_CAPABILITIES` that
style also needs, because it is not a CUDA image and nothing else would.

Either way, `GET /engines/chatterbox/capabilities` says `"device": {"type": "cuda", ...}` once it
worked. `cpu` there means the container cannot see the GPU, and Chatterbox will run, slowly, anyway.

The image carries `gcc` for the same reason it carries no CUDA: vLLM, which Orpheus's `full` build
runs on, brings CUDA in its wheels, but Triton under it compiles a small C helper at run time and
fails every load without a C compiler. It is C only; nothing in the image compiles C++ or CUDA.

It carries `git` too, because pip clones any dependency named by `git+https`. Chatterbox's upstream
names its watermarker that way, so without git every Chatterbox install failed before downloading
anything.

Measured on an RTX 4070 Ti SUPER through `compose.gpu.yaml`: installing Chatterbox took 93 seconds
and 6.2 GB in `/data`, the first `turbo` sentence 50 seconds while 3.8 GB of weights arrived, and
the next 0.45 seconds, holding 3.1 GB of VRAM. After the containers were replaced, the first
sentence took 9 seconds, loading from the volume with nothing fetched.

Docker's default ten-second stop kills a worker before the core has drained it. Compose waits 30
seconds; with `docker run`, pass `--stop-timeout 30`.

### unraid

One container, from `maroonedsoftware/rhapsode`: `/config` to `/mnt/user/appdata/rhapsode`,
`/data` to a share such as `/mnt/user/rhapsode`, `--user 99:100` so both are written as unraid's own
`nobody:users`, ports 8080 and 8081, and `--stop-timeout 30` in Extra Parameters. Choose the user
before the first start and keep it: the config and `rhapsode.db` are created readable and writable
by their owner only, because the one holds the management token and the other may, so a container
restarted as another user cannot write them. The server refuses to start naming the database rather
than failing on the first install; `chown -R 99:100` the `/config` share to mend it.

Opened as `http://tower:8081` rather than from the server itself, the page's origin is not loopback,
so add it to `management.origins`. That is also the moment the page reaches the install routes and
**Settings** from the LAN, which the section above describes the cost of. Until it is listed the page
cannot reach Settings either, so the first time, add it to the file under `/config` and restart.

## Voices

A cloned voice is a reference clip in the engine's voice store, `<workers.voiceDir>/<engine>`
(`~/.rhapsode/voices/<engine>` by default), beside a `.labels.json` the SDK keeps. The core keeps
no copy and no list of its own. Back that directory up if the voices matter; deleting a clip there
deletes the voice. Cloning and deleting answer this machine only, like installing, and a clip is
limited to 25 MB. `docs/protocol.md` § 7 has the rules.

The web page's Try panel makes, blends and deletes voices, and so does the wizard:

```bash
pnpm wizard voices list chatterbox
pnpm wizard voices clone chatterbox narrator_03 clip.wav --label "Narrator 03"
pnpm wizard voices blend kokoro host "af_bella(2)+af_sky(1)"
pnpm wizard voices delete chatterbox narrator_03
```

An engine that clones by continuing from the clip, such as Dia, also needs `--transcript` with the
words spoken in it. Cloning or blending to an id that exists replaces that voice without asking.
Deleting asks first, and a script has to pass `--yes`.

Kokoro keeps a created voice as `<id>.npz` in the same store, the style vector itself, whether it
came from a blend or an upload. A blend is resolved when it is made, so deleting a voice it was mixed
from leaves it as it was. To bring a Kokoro-FastAPI voice across, one it ships that Kokoro's own file
lacks such as `am_v0gurney`, upload its `.pt` from Kokoro-FastAPI's `api/src/voices/v1_0/` as the
reference:

```bash
curl -F id=gurney -F label=Gurney -F reference=@am_v0gurney.pt localhost:8080/engines/kokoro/voices
```

The id is yours to choose, and `am_v0gurney` itself is a legal one, so a client that already names it
needs no change. Only Kokoro's built-in names are refused, because the built-in voice would be heard
instead. A mix is the same route with a recipe where the file was:

```bash
curl -F id=host -F 'blend=af_bella(2)+af_sky(1)' localhost:8080/engines/kokoro/voices
```

## OpenAI clients

`POST /v1/audio/speech` takes OpenAI's speech request, so a client written for OpenAI works once it
is pointed at this server. Give it `http://<host>:8080/v1` as the base URL and any API key, which is
ignored. `model` is the engine, or `engine:variant`, and `voice` is one of that engine's voice ids:

```bash
curl -X POST localhost:8080/v1/audio/speech \
  -H 'content-type: application/json' \
  -d '{"model":"chatterbox:turbo","input":"Right, that was The Verve Pipe.","voice":"narrator_02","response_format":"wav"}' \
  --output line.wav
```

Three things surprise people. `tts-1` and `alloy` are refused rather than mapped to something here,
so set the client's model and voice to real ones, or clone a voice with the id the client insists
on. Leaving `response_format` out asks for `mp3`, as OpenAI does, and that needs ffmpeg with
`libmp3lame` on the engine's box. And `instructions`, or a `speed` other than 1, is refused by an
engine with no dial to carry it, instead of being quietly ignored. `docs/protocol.md` § 11 has the
rules and the reasons.

## MCP clients

`POST /mcp` is an MCP server, so an agent can list engines and voices and speak a line as tools.
It is stateless Streamable HTTP. Point a client at `http://<host>:8080/mcp`. For Claude Code:

```bash
claude mcp add --transport http rhapsode http://localhost:8080/mcp
```

A client that only launches stdio servers needs a bridge to the URL. Claude Desktop's config file
is one such client, and `mcp-remote` is one such bridge. It wants `--allow-http` for a plain-HTTP
address that is not `localhost`:

```json
{
  "mcpServers": {
    "rhapsode": { "command": "npx", "args": ["-y", "mcp-remote", "http://tower:8080/mcp", "--allow-http"] }
  }
}
```

The tools are `list_engines`, `engine_capabilities`, `list_voices`, `speak` and `speak_dialogue`.
Each one is a request to the matching public route, so it answers what that route answers and
refuses what it refuses. Nothing from the management API is a tool, so an agent cannot install,
unload or change a setting.

`speak` returns the audio as MCP audio content, in `wav` unless asked for another format, because
`wav` needs no ffmpeg on the engine's box. A line of text comes with it. What happens to the audio
depends on the client: it might play it, save it, pass it to the model, or show only the text.

Access works as it does for `/speak`: anybody who can reach :8080 can use it, and no token is
asked for. The one refusal is a browser page from an origin that is not this machine's or listed
in `management.origins`, which gets `403`. That rule stops a web page the operator visits from
driving the server through their browser. `docs/protocol.md` § 12 has the rules and the reasons.

## What to watch

`GET /health` answers while every worker is down and never blocks on one.

```json
{
    "contract": 1,
    "version": "0.1.9",
    "status": "ok",
    "engines": [
        {
            "id": "tone",
            "process": "up",
            "model": "loaded",
            "variant": "plain",
            "restarts": 0,
            "workerVersion": "0.1.6",
            "outdated": true
        }
    ],
    "residency": { "resident": 1, "max": 1, "waiting": 0 }
}
```

`version` is the server's own. `workerVersion` is the `rhapsode-worker` installed in that engine's
virtualenv, and `outdated` says whether it differs from `version`, which is an engine an upgrade left
behind: see "Upgrading" above. Both are absent for a remote engine, which has no virtualenv here.

`GET /update` is the one to poll for a release, once a day or less: it answers `updateAvailable`
without waiting on GitHub. From a checkout, `pnpm wizard update --exit-code` exits 2 when a release
is out or an engine is behind, and 1 when it could not find out, for a monitor that wants a status rather than JSON.

`residency.waiting` above zero with `blockedBy` set is the case that looks like a hang and is not: at
`maxResidentModels: 1`, a five-minute synthesis on one engine makes a request for another wait. It
is correct, and it is worth an alert threshold rather than a page.

`restarts` climbing is the one to care about. The count decays only after a worker has been up
continuously for `restartDecaySeconds`, so an engine that crashes on every third synthesis climbs
rather than resetting. At `maxRestarts` the engine is reported `failed` and stops being restarted
automatically: a version mismatch or a broken virtualenv does not get better with backoff.

`GET /residency` is the one to read when a card is full and you want to know what is holding it.

```json
{
    "resident": 1,
    "max": 1,
    "waiting": 0,
    "models": [
        {
            "engine": "dia",
            "variant": "full",
            "leases": 0,
            "lastUsedAt": "2026-09-20T11:04:02.118Z",
            "expiresAt": "2026-09-20T11:09:02.118Z",
            "keepAliveSeconds": 300,
            "sizeBytes": 3355443200
        }
    ]
}
```

`leases` is how many requests are still speaking that model, so a row with leases above zero is one
nothing can evict yet. `expiresAt` is absent while it is speaking and when its keep-alive is `-1`.
`keepAliveSeconds` is the value actually in force, which may have come from the request rather than
from your configuration. `sizeBytes` is what the worker measured the load taking and is absent where
nothing could measure it; it is a device-wide delta, so treat it as approximate.

Like `/health` and `/engines`, it starts no worker and waits on none. It is also not something a
client should call before speaking: `/speak` loads on demand, and a client checking here first has
added a round trip per utterance to ask what the server already knows.

## Logs

One JSON object per line on stdout. A worker's own lines are forwarded with `engine` attached as a
field, so the core's log and a worker's log filter the same way. Lines a worker writes that are not
JSON are passed through at `warn` rather than dropped, because torch, transformers and CUDA all
write warnings the SDK never sees and those are exactly the lines you need when a load fails.

## Formats

`GET /engines/{id}/capabilities` reports `formats`, and it reports what that worker can actually
produce rather than what the protocol defines. `pcm` and `wav` are framed by the SDK itself and are
always available; `mp3`, `opus` and `flac` need ffmpeg, and need an ffmpeg built with `libmp3lame`,
`libopus` and `flac` respectively. Distribution builds routinely ship without libopus, so the check
distinguishes "install ffmpeg" from "build one with the encoder you want", and a `/speak` asking for
a missing format says which.

Installing ffmpeg needs a worker restart to be noticed.

## Long text

`GET /engines/{id}/capabilities` reports `segmentation` beside `maxCharacters`. Where it says
`supported`, text longer than `segmentCharacters` is spoken as several generations joined into one
response rather than refused: the request still has to fit `maxCharacters`, but that ceiling is now
about how much text the engine will take in one go, not about how much it can say in one pass.

Two consequences are worth knowing before you rely on it.

**A seed reproduces a generation, not a request.** A request split four ways is four seeded
generations, seeded from yours plus the piece's index. The same request with the same seed gives the
same audio; the same seed on a request you have since edited moves every piece after the edit.

**Prosody carries across a joint only where the engine carries it.** Dia continues each piece from
the audio of the one before, so its reader stays the same person. Kokoro starts each piece fresh and
puts 250 ms of silence between them. Chatterbox starts each piece fresh as well, in the same voice,
and its turbo and nano builds end every piece on 120 ms of silence of their own. None is a fault;
they are different engines, which is why the capability document says which you have rather than
leaving you to hear it.

`stream: false` buffers the whole answer in the core (`docs/protocol.md` § 14.2), and that buffer
is bounded by `maxCharacters`. An engine with a high ceiling and a long request is a proportionally
larger buffer, so an operator raising a ceiling should know it is also raising that.

## Two things worth knowing about failure

**A `/speak` that fails mid-stream breaks the connection.** Once a `200` and a `Content-Type` are on
the wire the status cannot be taken back, so an abort is the only honest ending: a clean close would
hand you a short, silent, apparently successful file. A client will see a truncated body and an
error. If it sees a complete short file instead, that is a bug, and it is the one this behaviour
exists to prevent.

**`stream: false` reports failures strictly better.** Everything is still a pre-headers failure, so a
problem that would have torn the connection becomes an ordinary error envelope with a code and a
`retryable` flag. If your client can afford the latency, ask for it.

## Shutting down

`SIGTERM` drains: new requests are refused as `overloaded` (429, retryable), in-flight synthesis
finishes, and the workers are stopped in reverse registration order so nothing is killed out from
under a stream still reading it. `SIGKILL` after the grace period is the backstop.
