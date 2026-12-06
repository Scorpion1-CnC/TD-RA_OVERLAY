# TD-RA Observer Overlay

A tournament-style stats overlay for **Command & Conquer Remastered** (Tiberian Dawn and Red
Alert), for casters and streamers. It works on **replays** and **live observer games**, as an
**OBS browser source** and as a see-through, click-through window over the game.

- Scoreboard: player names, factions, EA's original player colours, series score ("first to N"),
  game clock, APM
- Per player: credits, production queue with progress bars, unit counts (Buggy ×3 ...)
- Alerts: construction yard sold / lost / captured, winner banner
- Series score counts itself (the winner of each replay gets +1) or is set by hand on a control page
- "X vs Y" intro box with faction logos at the start of a match
- Detects the game (TD or RA) and the map by itself

It only **reads**. Nothing is injected into the game and no game files are changed. No EA art is
included. Setup copies the unit icons and faction logos from the user's own Remastered install.

## Download

Get the zip from the [Releases](../../releases) page, unzip it anywhere and follow `README.txt`
inside: run `Setup.cmd` once, then `Start Overlay.cmd`. OBS browser source:
`http://127.0.0.1:4646/` at 1920 × 1080. Score and intro control: `http://127.0.0.1:4646/control`.

Needs Windows 10/11 64-bit and the Microsoft Edge WebView2 Runtime (part of Windows 11).

**Uninstall:** run `Stop Overlay.cmd` and delete the folder. Nothing is installed anywhere else.

## How it works

- `app\server.mjs` (run by the bundled Node.js) decodes the replay file being watched into a
  timeline (units, buildings, production, credits, inputs) and serves the overlay page and its
  data on `127.0.0.1:4646` (this PC only).
- Helper programs follow the game, read-only (`PROCESS_VM_READ` on Remastered's client
  `ClientG.exe`):
  - `tdclock.exe` reads the replay clock the game shows, so the overlay stays in step
  - `tdstream.exe` copies the observer stream's replay chunks during live observing
  - `tdnames.exe` reads the player names the game shows
  - `tdoverlay.exe` is the see-through window (WebView2) that follows the game window
- If Windows won't start the helper programs, the overlay falls back to a **replay-only mode**
  that follows the game's own log files (`<game folder>\log`) instead.

Fair play: the helpers only read the game client and the overlay only shows stats when the
data of several players is present, which only happens in replays and observer mode. A player's own
client only holds its own side. The game server process is never read.

## Privacy

The overlay runs locally. The only data it sends over the internet: when a replay is opened,
its match number goes to the IONSCAN ladder site (`project-opal-two-35.vercel.app`) to look up
the players' names. Nothing else is sent or collected. Turn it off on the control page with
"Look up player names online".

This program will not transfer any other information to other networked systems unless
specifically requested by the user or the person installing or operating it.

## Code signing policy

See [CODE_SIGNING_POLICY.md](CODE_SIGNING_POLICY.md).

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by
[SignPath Foundation](https://signpath.org).

## Building from source

Needs Node.js 24 and Visual Studio (or Build Tools) with the C++ workload.

```
npm ci
npm run build
```

`tools/build-native.mjs` compiles the four helper programs with MSVC (it fetches the WebView2
SDK from nuget.org, pinned by hash). `tools/make-dist.mjs` bundles the server and setup with
esbuild and writes `dist/TD-RA Observer Overlay/` and `dist/TD-RA-Observer-Overlay.zip`.
Releases are built by GitHub Actions (`.github/workflows/build.yml`).

Development: `npx tsx tools/overlay-server.mts` (options: `--port`, `--replay FILE`,
`--clock fake|file|log`).

## Licence

MIT, see [LICENSE](LICENSE). The replay decoder in `tools/decoder` is MIT as well
([cnc-remastered-replay](https://github.com/Scorpion1-CnC/cnc-remastered-replay)). The WebView2
SDK is © Microsoft, BSD licence. The release zip bundles Node.js (MIT).

Not affiliated with or endorsed by Electronic Arts. Command & Conquer is a trademark of
Electronic Arts Inc.
