---
---

`/speak/stream` holds at most 100,000 characters waiting to be spoken, about an hour and a half of speech, and one frame of at most 1 MiB. A session that goes past either is closed, where one socket used to be able to fill the server's memory. Cutting a long buffer into sentences no longer slows down with the square of its length, and a model that takes over a minute to load no longer ends the session as idle.
