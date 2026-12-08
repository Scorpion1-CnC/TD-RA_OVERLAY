TD / RA OBSERVER OVERLAY  -  for Command & Conquer Remastered
==============================================================

A tournament-style overlay for C&C Remastered (Tiberian Dawn and Red Alert):
  - "X vs Y" intro box with faction logos when a replay or observed game starts
  - top-middle scoreboard: names, factions, series score, big game clock, APM
  - card under the minimap: credits, production queue (0-100% bars), units (Buggy x3 ...)
  - alerts: construction yard sold / lost / captured, winner banner
  - series score counts itself (winner +1), or set it by hand on the control page

Works in REPLAYS and in LIVE OBSERVER games. It shows over the game window and as an
OBS browser source.

It only READS the game: nothing is injected, no game files are changed.
No EA art is included: Setup copies the unit icons and faction logos from YOUR install.


INSTALL (once)
--------------
1. Unzip the folder anywhere, e.g. Documents\TD-RA Observer Overlay.
   (Don't run it from inside the zip.)
2. Double-click  Setup.cmd
   It finds Remastered by itself (Steam or EA app). If it can't, it asks for the game
   folder: in Steam right-click the game > Manage > Browse local files, copy the path
   from the address bar and paste it in.
   It then copies the icons/logos and says "Setup done".

Needs: Windows 10/11 64-bit and the Microsoft Edge WebView2 Runtime (already on
Windows 11 and on most Windows 10 PCs; if the overlay window stays empty, install
"WebView2 Runtime Evergreen" from microsoft.com).


EVERY TIME
----------
1. Double-click  Start Overlay.cmd   (before or after starting Remastered)
2. Play Remastered in BORDERLESS or WINDOWED mode (Options > Video). The overlay can't
   draw over exclusive fullscreen; OBS still works in any mode.
3. Open a replay, or observe a game. The overlay appears when the game clock runs.
4. Done for the day: double-click  Stop Overlay.cmd

The overlay window only shows while Remastered is the active window, and mouse clicks
go through it to the game.


OBS
---
Add a  Browser  source:
    URL     http://127.0.0.1:4646/
    Width   1920
    Height  1080
Put it above your game capture. Tick "Shutdown source when not visible" OFF.
OBS reads the overlay from the server, so it works even if the game is not in front.


SCORE + INTRO CONTROL
---------------------
Open  Score and intro control.url  (or http://127.0.0.1:4646/control in a browser).
Tip: in OBS use Docks > Custom Browser Docks and add that URL to have it inside OBS.

  + / -        change a player's score    (keys Q / W  and  O / P)
  First to     series length (first to 2, 3, 4 ...)
  Swap sides   if the left/right players are the wrong way round
  Auto score   on = the winner gets +1 by themself when a game ends
  Reset series back to 0 - 0
  Intro        on/off, how many seconds (default 18), "Show intro now", "Skip intro"
  Names        click a player's name to type it in (Enter saves, empty = automatic again)

The intro shows once per game when a replay is opened (in the first 15 s of the game)
or when observing starts: a see-through box over the middle of the game that blooms in,
shows GAME N + map + series, then the two players VS, and breaks up again. The
scoreboard and cards slide in when it is gone.


REPLAYS
-------
Replays are read from  Documents\CnCRemastered\Replays  (also when OneDrive has moved your
Documents folder) and from your Downloads folder. Downloaded replays (e.g. from the ladder
site) work if they sit in Downloads.
The overlay reads the game's own log to see which replay you opened, so just open it in the
game. It hides by itself in the menus and as soon as you leave the replay.
Player names come from the replay site when the match is known there, otherwise from
the game itself.


LIVE OBSERVER GAMES
-------------------
Observe from the game as usual. Names, colours, credits, production and units come
from the game's own observer data. Live data is a few seconds behind; if credits or a
queue look stale for a moment, they catch up within seconds.


TROUBLESHOOTING
---------------
Nothing shows over the game
  - Is Remastered borderless/windowed? Is "Start Overlay.cmd" still running (a minimised
    "TD-RA overlay" window in the taskbar)? Click the game once so it is in front.
  - Check http://127.0.0.1:4646/ in a browser - if the overlay is there, only the window
    is the problem: run Stop Overlay.cmd, then Start Overlay.cmd again.
No unit icons / logos
  - Run Setup.cmd again.
Wrong game folder
  - Delete config.json and run Setup.cmd again.
Windows SmartScreen / antivirus warns about the .exe files
  - They are small unsigned helper programs (tdoverlay, tdclock, tdstream, tdnames) that
    only read the game's memory. Click "More info > Run anyway" or allow them.
Blocked by your organization's policy
  - "...tdclock.exe was blocked by your organization's ... policy" means Smart App Control
    (Windows 11) or an App Control policy is on. It refuses ALL unsigned programs, and
    Properties > Unblock or "Run anyway" cannot override it.
  - Start Overlay.cmd notices this and starts in REPLAY-ONLY MODE, which needs no helper
    programs (it reads the game's own log files in the game folder's "log" folder):
      works:  OBS browser source, unit counters, production, credits, APM, clock,
              CY alerts, winner, auto/manual score, intro, EA colours, map name
      not:    the see-through window over the game (use OBS, or open
              http://127.0.0.1:4646/ in a browser on a second screen)
      not:    live observer games (only replays)
      names:  from the replay site when it knows the match; otherwise the overlay shows
              "Player 1 / Player 2" - click the name on the control page and type it
              (it is remembered for that player's next replays)
  - To get everything: turn Smart App Control off (your own PC): Windows Security > App &
    browser control > Smart App Control settings > Off. Note: on many Windows versions it
    can't be turned back on afterwards without resetting Windows - decide for yourself.
  - A work / school PC: the policy is set by its IT department; only they can allow it.
Port 4646 already in use
  - Another copy is running: run Stop Overlay.cmd first.


PRIVACY
-------
The overlay runs on your PC only (http://127.0.0.1:4646 cannot be reached from other PCs).
The only thing it sends over the internet: when you open a replay, its match number goes to
the IONSCAN ladder site to look up the players' names. Nothing else is sent or collected.
Turn it off on the control page: "Look up player names online".


UNINSTALL
---------
Run Stop Overlay.cmd, then delete the folder. Nothing is installed anywhere else: no
registry entries, no services, no changes to the game.


WHAT IS IN THE FOLDER
---------------------
  Setup.cmd / Start Overlay.cmd / Stop Overlay.cmd    the launchers
  tdoverlay.exe   the see-through, click-through window over the game
  tdclock.exe     reads the game clock shown by Remastered
  tdstream.exe    picks up live observer data
  tdnames.exe     reads player names shown by Remastered
  app\            the overlay server (Node.js, included)
  web\            the overlay pages (+ icons/logos after Setup)
  scans\          temporary files while running
  config.json     your game folder (written by Setup)
  overlay-settings.json   series score and options
