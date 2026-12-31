---
---

`/speak/stream` no longer stalls the server on a long run of text with no sentence end.

A session holding text that never reaches a full stop, which a model writing a list or a table does, used to split everything it held to find each piece to speak. With 100,000 characters waiting that was 173 ms a piece and 3 s to speak all of it, and nothing else on the server was answered meanwhile. Each piece is now cut from the front of what is waiting, in about a millisecond, and the same text takes about 30 ms in all. A `flush` of that much text took 262 ms and takes about 7 ms. The pieces are the same ones as before.
