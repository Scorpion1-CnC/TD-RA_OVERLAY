// make-dist.mjs: builds the easy-install package.
//   node tools/make-dist.mjs  ->  dist/TD-RA Observer Overlay/  and  dist/TD-RA-Observer-Overlay.zip
// The package carries NO EA art: Setup copies the icons and logos from the user's own install.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const require = createRequire(path.join(root, "package.json"));
const esbuild = require("esbuild");
const NAME = "TD-RA Observer Overlay";
const out = path.join(root, "dist", NAME);
const app = path.join(out, "app");

fs.rmSync(path.join(root, "dist"), { recursive: true, force: true });
fs.mkdirSync(app, { recursive: true });
fs.mkdirSync(path.join(out, "web"), { recursive: true });
fs.mkdirSync(path.join(out, "scans"), { recursive: true });

// 1. server + setup, each one file (decoder included)
for (const [entry, file] of [["overlay-server.mts", "server.mjs"], ["setup.mjs", "setup.mjs"]]) {
  await esbuild.build({
    entryPoints: [path.join(root, "tools", entry)], outfile: path.join(app, file),
    bundle: true, platform: "node", format: "esm", target: "node20", logLevel: "warning",
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  });
}
// 2. a portable Node.js to run them (MIT licence, see LICENSES.txt)
fs.copyFileSync(process.execPath, path.join(app, "node.exe"));
// 3. helper programs (all read-only towards the game)
for (const [from, to] of [["tdoverlay.exe", "tdoverlay.exe"], ["tdclock.exe", "tdclock.exe"], ["tdstream.exe", "tdstream.exe"], ["tdnames.exe", "tdnames.exe"]])
  fs.copyFileSync(path.join(root, from), path.join(out, to));
// 4. pages (icons and logos are added by Setup from the user's install)
for (const f of ["overlay.html", "control.html"]) fs.copyFileSync(path.join(root, "web", f), path.join(out, "web", f));
fs.writeFileSync(path.join(out, "overlay-settings.json"), JSON.stringify({ firstTo: 3, score: {}, counted: [], swap: false, auto: true, intro: true, introSeconds: 18 }, null, 2));

// 5. launchers
const crlf = (s) => s.replace(/\r?\n/g, "\r\n");
fs.writeFileSync(path.join(out, "Setup.cmd"), crlf(`@echo off
cd /d "%~dp0"
app\\node.exe app\\setup.mjs
echo.
pause
`));
fs.writeFileSync(path.join(out, "Start Overlay.cmd"), crlf(`@echo off
rem TD / RA Observer Overlay. OBS: Browser source http://127.0.0.1:4646/ at 1920x1080.
cd /d "%~dp0"
if not exist config.json (
  echo First start: running setup...
  app\\node.exe app\\setup.mjs || (pause & exit /b 1)
)
if not exist web\\cameos\\E1.png app\\node.exe app\\setup.mjs
rem Smart App Control / App Control can refuse to start unsigned programs: check first.
set HELPERS_OK=
rem (helpers are called as .\\name.exe: some PCs don't search the current folder for bare names)
for /f "delims=" %%a in ('.\\tdnames.exe 2^>nul') do set HELPERS_OK=1
if not defined HELPERS_OK (
  echo.
  echo  Windows will not start the overlay's helper programs ^(Smart App Control / App Control^).
  echo  Starting in REPLAY-ONLY MODE instead, which needs no helper programs:
  echo    - shows in OBS ^(browser source below^); no see-through window over the game
  echo    - replays only: live observer games need the helper programs
  echo    - names come from the replay site; if a name is missing, click it on the control page
  echo  See README.txt, section "Blocked by your organization's policy".
  echo.
  call "%~dp0Stop Overlay.cmd" >nul 2>&1
  start "TD-RA overlay (close to stop)" /min app\\node.exe app\\server.mjs --clock log
  echo Overlay is running ^(replay-only mode^).
  echo   OBS browser source : http://127.0.0.1:4646/   ^(1920 x 1080^)
  echo   Score + intro page : http://127.0.0.1:4646/control
  echo Stop it with "Stop Overlay.cmd".
  echo.
  pause
  exit /b 0
)
call "%~dp0Stop Overlay.cmd" >nul 2>&1
if not exist scans mkdir scans
del /q scans\\live2.bin >nul 2>&1
start "TD-RA overlay (close to stop)" /min app\\node.exe app\\server.mjs
start "" /b .\\tdclock.exe scans\\clock.json
start "" /b .\\tdstream.exe scans\\live2.bin --watch --fresh
start "" .\\tdoverlay.exe
echo.
echo Overlay is running.
echo   OBS browser source : http://127.0.0.1:4646/   (1920 x 1080)
echo   Score + intro page : http://127.0.0.1:4646/control
echo Stop it with "Stop Overlay.cmd".
timeout /t 6 >nul
`));
fs.writeFileSync(path.join(out, "Stop Overlay.cmd"), crlf(`@echo off
taskkill /im tdoverlay.exe /f >nul 2>&1
taskkill /im tdclock.exe /f >nul 2>&1
taskkill /im tdstream.exe /f >nul 2>&1
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='node.exe'\\" | ? { $_.CommandLine -match 'server.mjs' } | %% { Stop-Process -Id $_.ProcessId -Force }"
echo Overlay stopped.
`));
fs.writeFileSync(path.join(out, "Score and intro control.url"), crlf("[InternetShortcut]\nURL=http://127.0.0.1:4646/control\n"));
fs.writeFileSync(path.join(out, "LICENSE.txt"), crlf(fs.readFileSync(path.join(root, "LICENSE"), "utf8")));
fs.writeFileSync(path.join(out, "README.txt"), crlf(fs.readFileSync(path.join(root, "README.txt"), "utf8")));
fs.writeFileSync(path.join(out, "LICENSES.txt"), crlf(`app\\node.exe is Node.js (https://nodejs.org), MIT licence, copyright Node.js contributors and Joyent, Inc.
The replay decoder is MIT (github.com/Scorpion1-CnC/cnc-remastered-replay).
tdoverlay.exe uses the Microsoft Edge WebView2 SDK (static loader), copyright Microsoft Corporation, BSD licence.
This overlay itself is MIT licensed (LICENSE.txt); source: github.com/Scorpion1-CnC/TD-RA_OVERLAY
No Electronic Arts art or game files are included: Setup copies unit icons and faction logos from your own
Command & Conquer Remastered install into the web folder on your PC.
`));

// 6. zip
const zip = path.join(root, "dist", "TD-RA-Observer-Overlay.zip");
execFileSync("powershell", ["-NoProfile", "-Command", `Compress-Archive -Force -Path '${out}' -DestinationPath '${zip}'`], { stdio: "inherit" });
const mb = (p) => (fs.statSync(p).size / 1048576).toFixed(1) + " MB";
console.log("package:", out);
console.log("zip:", zip, mb(zip));
