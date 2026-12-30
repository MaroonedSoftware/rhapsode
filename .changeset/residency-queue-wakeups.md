---
---

A request waiting for a model slot is no longer left asleep beside a free one. A release woke only the
request at the front of the queue, and that one could already have timed out, or fail to load, so
another still waiting slept until its `evictionWaitSeconds` ran out and was refused with
`model_unavailable`. A release now wakes every waiting request, and several waiting for the same model
share it at once instead of taking turns.
