---
---

The management routes check the name a request was sent to, not only the page it came from. A web page whose name had been rebound to this machine could read the settings, every install job and its events, and through the Docker image's page port it did so with the management token that proxy attaches. A request is now answered only when its `Host`, and a proxy's `X-Forwarded-Host`, is `localhost`, an IP address or the host of an origin in `management.origins`. A caller that presents the token itself may still use any name. **On upgrade:** if you reach the page's port by name from a script (`curl http://tower:8081/api/...`), or the page through a proxy of your own, add that origin to `management.origins`.
