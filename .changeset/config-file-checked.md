---
---

The config file is checked when the server starts, against the same rules as `PATCH /settings`. A value it cannot use, or a key it does not know, stops the start with a message naming each one. It used to be believed, and `management.origins` written as a string rather than a list turned the check that keeps foreign pages out of the install routes into a substring search. **On upgrade:** a file with a misspelt key or an invalid value that used to start will not, and the message says what to change.
