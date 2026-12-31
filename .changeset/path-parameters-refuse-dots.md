---
---

The client SDK refuses `.` and `..` as an engine, voice or job id, throwing before it sends anything. Percent-encoding leaves both alone and URL parsing resolves them, so the request went to a different route from the one the method names: `DELETE /engines/kokoro/voices/..` is `DELETE /engines/kokoro/`. This comes from regenerating the SDK with the updated contract compiler.
