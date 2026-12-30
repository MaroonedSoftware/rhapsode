---
---

Hanging up on a request now stops it. A client that went away while its `/speak`, dialogue or OpenAI
speech request was queued for a model, or while a `stream: false` answer was being made, was not
noticed: the line was synthesised to the end and everybody behind it waited. The core now gives up the
request's place in the queue or aborts it, and the worker stops a buffered synthesis or voice preview
at the engine's next chunk, as it already did for a streamed one. Engines need a reinstall to pick up
the worker's half.
