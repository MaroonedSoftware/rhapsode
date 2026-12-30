---
---

A request that arrives while an engine is being uninstalled or reinstalled no longer starts its old
worker again. Stopping a worker takes up to `workers.drainGraceMs`, and a request in that window
started another from the old virtualenv: one about to be deleted, or, after a reinstall, one that went
on serving the version it replaced. Such a request now waits, and gets the reinstalled engine or
`unknown_engine`. A request whose worker was stopped while it queued for a model is spoken by the new
worker rather than failing with `internal`.
