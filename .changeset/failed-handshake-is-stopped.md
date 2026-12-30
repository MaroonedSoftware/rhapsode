---
---

An engine worker that starts but fails its handshake is now stopped. One that timed out, printed
something else on stdout first, or spoke a contract this core does not was left running, and the next
request started another beside it. It now gets `SIGTERM`, then `SIGKILL` after `workers.drainGraceMs`,
and counts towards `workers.maxRestarts`, so an engine that can never start stops being tried.
