---
---

The web page and the wizard no longer lose track of what the server is doing.

On the web page, speaking on a variant other than the loaded one keeps the line, the voice, the dials and the audio on the Try page, where it used to reset all of them and cut the audio off as it played. Leaving that page mid-request no longer leaks the audio. The panel following an install recovers when its stream is refused, by a proxy whose core is restarting for example: it reads the job again and shows how it ended or why it cannot be read, and follows it again if it is still running.

`pnpm wizard install`, `reinstall` and `warm` reconnect when the connection drops and carry on from the last line they printed, instead of reporting a failure for a job that went on to finish. If the server stays away they say that the job may still be running.

`pnpm wizard update --exit-code` exits 1 when the server could not check for a release, or has no answer yet, where it used to exit 0 as if everything were up to date. `--server` pointed at the web page rather than the API says to add `/api`. The config file `pnpm wizard setup` and `doctor --fix` write is readable by its owner only, since `management.token` can go in it; an existing file keeps its mode, so `chmod 600 rhapsode.config.json` if yours holds a token.

`pnpm wizard uninstall <engine>` removes an engine the server installed, which only the web page could do. `pnpm wizard voices list`, `clone`, `blend` and `delete` manage an engine's voices as the Try page does. Uninstalling and deleting ask first, and a script passes `--yes`.

A refusal that needs a weights licence accepted now names that licence in `error.acceptLicense`, and the web page and the wizard show it and ask, on a reinstall as well as an install. A reinstall asks whenever the weights' licence is not the one accepted at install, where before it asked only when commercial use was no longer allowed. "Reinstall all" skips such an engine and says so.
