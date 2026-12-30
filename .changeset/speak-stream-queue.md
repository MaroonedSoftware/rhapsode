---
---

A `/speak/stream` session that closes while it is queued for a model now gives up its place. It used to
wait on, and at its turn evicted a loaded model to load one nobody was listening for. A session whose
worker was stopped while it queued now speaks through the new one, rather than answering `ready` and
failing its first sentence as `internal`.
