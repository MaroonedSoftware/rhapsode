---
---

The core and the Python worker SDK refuse a socket directory that belongs to another user or that anybody else can open. The default is a predictable name in the system's temporary directory, so another account on the machine could create it first and answer for a worker. **On upgrade:** a `workers.socketDir` more open than mode `0700` stops engines from starting until it is closed: `chmod 700`, or `RuntimeDirectoryMode=0700` under systemd.
