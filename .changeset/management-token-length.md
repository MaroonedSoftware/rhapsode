---
---

The management token must be at least 16 characters, wherever it is set. One character used to be accepted. `openssl rand -base64 32` makes a good one. **On upgrade:** a shorter token in the config file stops the server from starting. One saved through the settings page is cleared at the start with a warning, which leaves the config file's token, or none, and then only this machine may manage engines.
