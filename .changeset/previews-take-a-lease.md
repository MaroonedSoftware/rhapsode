---
---

Hearing a voice's preview now goes through residency, as `/speak` does. It loaded a model without the
core knowing, so previewing a voice of one engine while another was resident put both on the card, past
`residency.maxResidentModels`, and the second was never listed or freed. A preview now evicts or waits
for a slot like any other synthesis, is freed by the keep-alive, and answers a failure with an error
envelope rather than a broken connection.

A worker also no longer speaks on a model that is being unloaded. A request waiting its turn did not
check that its model was still there when the turn came. Engines need a reinstall to pick that up.
