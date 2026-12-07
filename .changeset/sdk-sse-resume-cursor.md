---
---

The client SDK's event streams resume more reliably. A stream's `lastEventId` now advances only when its event is dispatched, so an event cut off by a dropped connection is sent again on resume rather than skipped, and an empty event id clears the cursor instead of sending an empty `Last-Event-ID` header. This comes from regenerating the SDK with the updated contract compiler.
