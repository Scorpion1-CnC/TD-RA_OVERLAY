/**
 * overlay-server.mts: serves the overlay (web/) and its live data (/state).
 *
 *   tsx overlay-server.mts [--port 4646] [--replay FILE] [--clock fake]
 *
 * Replays: the replay file is decoded once (timeline.mts); the playback time comes
 * from the Remastered client (ClientG) through a clock source, and /state is the
 * timeline at that moment. Player names come from IONSCAN by match id.
 *
 * Clock sources:
 *   fake  - starts at 0 when the server starts and runs in real time (testing)
 *   file  - reads scans/clock.json { "t": seconds, "at": epoch ms, "rate": x } written
 *           by the ClientG reader; the overlay interpolates between updates.
 *   log   - NO helper programs (for PCs where Smart App Control blocks them): reads
 *           Remastered's own log files. Replays only (no live), names from IONSCAN or typed
 *           in on the control page.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { buildTimeline } from "./timeline.mts";
import { extractReplayInfo } from "./decoder/src/replay/real-format.ts";
import { execFile, execFileSync } from "node:child_process";
import { inflateSyncFlush } from "./decoder/src/replay/inflate.ts";
import { primeFrames } from "./decoder/src/replay/object-stream.ts";
import { REMASTERED } from "./paths.mjs";

const root = path.resolve(import.meta.dirname, "..");
const web = path.join(root, "web");
// Remastered saves replays in the Windows "Documents" folder, which OneDrive (or the user) may
// have moved away from %USERPROFILE%\Documents: ask the registry where it really is.
function documentsDirs(): string[] {
  const home = process.env.USERPROFILE ?? "";
  const dirs = [path.join(home, "Documents")];
  try {
    const out = execFileSync("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders", "/v", "Personal"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    const m = /Personal\s+REG_(?:EXPAND_)?SZ\s+(.+)/.exec(out);
    if (m) dirs.unshift(m[1].trim().replace(/%([^%]+)%/g, (_, v) => process.env[v] ?? `%${v}%`));
  } catch {}
  if (process.env.OneDrive) dirs.push(path.join(process.env.OneDrive, "Documents"));
  const seen = new Set<string>();
  return dirs.filter((d) => { const k = path.resolve(d).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}
const REPLAY_FOLDERS = documentsDirs().map((d) => path.join(d, "CnCRemastered", "Replays"));
const REPLAYS = REPLAY_FOLDERS.find((d) => fs.existsSync(d)) ?? REPLAY_FOLDERS[0];
const REPLAY_DIRS = [...REPLAY_FOLDERS, path.join(process.env.USERPROFILE ?? "", "Downloads")];
const replayFiles = () => REPLAY_DIRS.flatMap((d) => fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith(".Replay")).map((f) => path.join(d, f)) : []);
const SETTINGS = path.join(root, "overlay-settings.json");
const CLOCK_FILE = path.join(root, "scans", "clock.json");
const IONSCAN = "https://project-opal-two-35.vercel.app";

// The server must never die on a side job: log and keep serving.
process.on("uncaughtException", (e) => console.error("error (server keeps running):", e?.message ?? e));
process.on("unhandledRejection", (e: any) => console.error("error (server keeps running):", e?.message ?? e));

// Runs a helper program (tdnames.exe). If Windows refuses to start it (Smart App Control /
// App Control policy), Node throws on the spot instead of calling back: report it once.
let helperBlocked = false;
function runHelper(file: string, args: string[], timeout: number, done: (out: string) => void) {
  try {
    execFile(file, args, { timeout, windowsHide: true }, (err, out) => done(String(out ?? "")));
  } catch (e: any) {
    if (!helperBlocked) console.error(`\nWindows would not start ${path.basename(file)} (${e?.code ?? e}). If it says "blocked by your organization's policy",\n` +
      `Smart App Control / App Control is on and blocks the overlay's helper programs: see README.txt, "Blocked by your organization's policy".\n`);
    helperBlocked = true;
    done("");
  }
}

// One console line whenever something the overlay follows changes (game screen, clock source),
// so a pasted console shows what the overlay saw. null = nothing to say (not printed).
const statusNow = new Map<string, string | null>();
function status(key: string, text: string | null) {
  if (statusNow.get(key) === text) return;
  statusNow.set(key, text);
  if (text) console.log(`${new Date().toLocaleTimeString()}  ${text}`);
}

const arg = (name: string, def?: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const port = +(arg("port", "4646")!);
const clockMode = arg("clock", "file")!;
const noHelpers = clockMode === "log";
const started = Date.now();

// overlay-settings.json: { firstTo, score: { "<player name>": wins }, counted: [match ids], swap }.
// Edit it by hand to fix or reset a series; the overlay adds +1 for a replay's winner itself.
type Settings = { firstTo: number; score: Record<string, number>; counted: string[]; swap?: boolean; auto?: boolean;
  intro?: boolean; introSeconds?: number; introShow?: number; introSkip?: number; names?: Record<string, string>; nameLookup?: boolean };
if (!fs.existsSync(SETTINGS)) fs.writeFileSync(SETTINGS, JSON.stringify({ firstTo: 3, score: {}, counted: [], swap: false }, null, 2));
const settings = (): Settings => {
  try {
    const s = JSON.parse(fs.readFileSync(SETTINGS, "utf8").replace(/^\uFEFF/, ""));
    if (Array.isArray(s.score)) s.score = {};            // old format: [left, right]
    return { firstTo: s.firstTo ?? 3, score: s.score ?? {}, counted: s.counted ?? [], swap: !!s.swap, auto: s.auto !== false,
      intro: s.intro !== false, introSeconds: s.introSeconds ?? 18, introShow: s.introShow ?? 0, introSkip: s.introSkip ?? 0,
      names: s.names && typeof s.names === "object" ? s.names : {}, nameLookup: s.nameLookup !== false };
  } catch { return { firstTo: 3, score: {}, counted: [] }; }
};
const saveSettings = (s: Settings) => fs.writeFileSync(SETTINGS, JSON.stringify(s, null, 2));

// ---- replay + timeline -------------------------------------------------------
type Timeline = Awaited<ReturnType<typeof buildTimeline>>;
let current: { file: string; tl: Timeline; names: Map<string, string>; ids: string[]; winner?: string; matchId: string } | null = null;

// Names Remastered itself holds (any match, ladder or not): tdnames.exe reads them from ClientG.
const TDNAMES = path.join(root, "tdnames.exe");
function gameNames(ids: string[]): Promise<Map<string, string>> {
  return new Promise((res) => {
    if (noHelpers || !fs.existsSync(TDNAMES) || !ids.length) return res(new Map());
    runHelper(TDNAMES, ids, 30000, (out) => {
      try { res(new Map(Object.entries(JSON.parse(out.trim() || "{}")) as [string, string][])); } catch { res(new Map()); }
    });
  });
}
let lastNameTry = 0;
async function fillMissingNames() {
  if (!current || Date.now() - lastNameTry < 10000) return;
  const missing = current.ids.filter((id) => !current!.names.has(id));
  if (!missing.length) return;
  lastNameTry = Date.now();
  const found = await gameNames(missing);
  for (const [id, n] of found) current?.names.set(id, n);
  if (found.size) console.log("names from the game:", [...found.values()].join(", "));
}
let loading: string | null = null;
let loadSeq = 0;                       // a replay opened while another decodes: the newest request wins

function newestReplay(): string | null {
  const files = replayFiles();
  files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return files[0] ?? null;
}

// Names and start positions from IONSCAN (the replay itself only has Steam ids).
// The only thing the overlay sends over the internet: the match id of a replay being opened.
// Off switch: "Look up player names online" on the control page (settings.nameLookup).
async function ladderPlayers(file: string): Promise<Map<string, { name: string; location: number }>> {
  const out = new Map<string, { name: string; location: number }>();
  if (settings().nameLookup === false) return out;
  const matchId = path.basename(file).split(".")[2];
  if (!/^\d+$/.test(matchId ?? "")) return out;
  try {
    const r = await fetch(`${IONSCAN}/api/replay/${matchId}/players`, { signal: AbortSignal.timeout(8000) });
    if (r.ok) for (const p of (await r.json()).players ?? []) out.set(String(p.steamId), { name: String(p.name), location: Number(p.location ?? -1) });
  } catch {}
  return out;
}

async function load(file: string) {
  if (loading === file || current?.file === file) return;
  loading = file;
  const seq = ++loadSeq;
  const t0 = Date.now();
  console.log(`decoding ${path.basename(file)}...`);
  // Start positions settle which house is which player in a mirror match (Nod vs Nod).
  const ladder = await ladderPlayers(file);
  const header = extractReplayInfo(new Uint8Array(fs.readFileSync(file)));
  const locs = (header?.playerList ?? []).map((p) => ladder.get(String(p.name))?.location ?? -1);
  const spawnLocations = locs.length === 2 && locs.every((l) => l >= 0) ? (locs as [number, number]) : undefined;
  const tl = await buildTimeline(file, { spawnLocations });
  const names = new Map([...ladder].map(([id, p]) => [id, p.name]));
  const ids = (header?.playerList ?? []).map((p) => String(p.name));
  // Winner: the header's winningTeam is the team number of the player who won.
  const winner = header?.playerList.find((p) => p.team === header.winningTeam)?.name;
  const matchId = path.basename(file).split(".")[2] ?? path.basename(file);
  if (seq !== loadSeq) { console.log(`(${path.basename(file)} decoded, but another replay was opened meanwhile)`); return; }
  current = { file, tl, names, ids, winner: winner ? String(winner) : undefined, matchId };
  lastNameTry = 0; fillMissingNames();
  loading = null;
  console.log(`ready: ${tl.map}, ${tl.frames.length} s, ${[...names.values()].join(" vs ") || "no names"} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
}

// The replay being watched: the one whose length matches the total the replay screen
// shows (the file is longer by the loading screen, 0-25 s). Lengths are read once per file.
const lengths = new Map<string, { mtime: number; sec: number }>();
function replayLength(file: string): number {
  const mtime = fs.statSync(file).mtimeMs, hit = lengths.get(file);
  if (hit && hit.mtime === mtime) return hit.sec;
  const info = extractReplayInfo(new Uint8Array(fs.readFileSync(file)));
  const sec = info ? info.durationMilliseconds / 1000 : -1;
  lengths.set(file, { mtime, sec });
  return sec;
}
let lastPickTotal = -1;
function pickByTotal(total: number) {
  if (arg("replay") || logc.wantFile || total <= 0 || total === lastPickTotal) return;   // the game log names the replay: no guessing
  lastPickTotal = total;
  let best: string | null = null, bestGap = Infinity;
  for (const file of replayFiles()) {
    const gap = replayLength(file) - total;
    if (gap >= -1 && gap < 25 && gap < bestGap) { best = file; bestGap = gap; }
  }
  if (best && best !== current?.file) load(best).catch((e) => { loading = null; console.error("decode failed:", e); });
}

// ---- clock -------------------------------------------------------------------
// Returns the time the replay screen shows (0:00 = match start). The file also
// holds the loading screen before that: offset = file length - the total the screen shows.
type Clock = { t: number; offset: number; active: boolean; playing?: boolean; speed?: number; total?: number };
function replayTime(): Clock {
  if (clockMode === "fake") return { t: (Date.now() - started) / 1000, offset: 0, active: true };
  if (clockMode === "log") return logReplayTime();
  // tdclock reads the time the replay screen shows. If it finds nothing while the game log says a
  // replay is open (some PCs), the game's own ReplayLog keeps time instead, as in replay-only mode.
  const c = tdclockTime();
  let source = c.active ? "tdclock" : "none";
  let out = c;
  if (!c.active && gameMode() === "replay") { const l = logReplayTime(); if (l.active) { out = l; source = "game log"; } }
  status("clock", source === "tdclock" ? "clock: from tdclock" : source === "game log" ? "clock: from the game's ReplayLog (tdclock sees no replay clock)" : null);
  status("tdclock", !c.active && gameMode() === "replay" ? `tdclock: ${tdclockWhy()}` : null);
  return out;
}
function tdclockWhy(): string {
  let c: any;
  try { c = JSON.parse(fs.readFileSync(CLOCK_FILE, "utf8")); } catch { return "no clock file yet (tdclock.exe not running, or no replay clock found in the game so far)"; }
  if (Date.now() - c.at > 10000) return `not writing for ${Math.round((Date.now() - c.at) / 1000)} s (tdclock.exe stopped, or the game closed)`;
  if ((c.tickAt ?? c.at) < logc.replayAt - 2000) return "has not seen this replay's clock tick yet";
  if (logc.wantFile && current?.file !== logc.wantFile) return "waiting for the replay to finish decoding";
  return "replay paused for over 2 minutes";
}
function tdclockTime(): Clock {
  try {
    const c = JSON.parse(fs.readFileSync(CLOCK_FILE, "utf8"));
    pickByTotal(c.total);
    // Shown while the reader is alive and the replay plays, or has been paused under 2 minutes.
    let stale = Date.now() - c.at > 10000 || (!c.playing && (c.pausedMs ?? 0) > 120000);
    // With the game log: only on the replay screen, only for the replay it opened (not while it is
    // still being decoded), and only with a clock that ticked since then (tdclock keeps the last
    // replay's time after it closes).
    const mode = gameMode();
    if (mode && (mode !== "replay" || (logc.wantFile && current?.file !== logc.wantFile) || (c.tickAt ?? c.at) < logc.replayAt - 2000)) stale = true;
    // The text ticks once a second: between ticks, run on at the measured speed (at most one second ahead).
    // Measured from the moment the second changed (tickAt), not from the last heartbeat.
    const ahead = c.playing && !stale ? Math.min(0.999, ((Date.now() - (c.tickAt ?? c.at)) / 1000) * (c.rate ?? 1)) : 0;
    // Remastered's 0:00 = the last player done loading, recorded in the replay.
    const offset = current ? current.tl.matchStartMs / 1000 : 0;
    return { t: c.t + ahead, offset, active: !stale, playing: !!c.playing && !stale, speed: c.rate ?? 1, total: c.total ?? 0 };
  } catch { return { t: 0, offset: 0, active: false }; }
}

// ---- clock from Remastered's own log files (--clock log, no helper programs) ----
// <game>\log\LogFile_0.txt names each replay as it is opened ("Load_Recording] Successfully
// Found Replay [path]") and fills with observer-segment lines while a LIVE game is observed.
// <game>\log\ReplayLog_0.txt logs every playback frame ("Service_Playback ... CurFrame: [ms]",
// ms on the replay's own time axis, the one the timeline uses). Lines carry UTC times and
// reach the disk as written; the files roll over to .1 at 50 MB / 5 MB (ReplayLog every few
// seconds while a replay plays), so the tail is read fresh each time.
const LOG_DIR = process.env.TD_LOG_DIR || path.join(REMASTERED, "log");      // TD_LOG_DIR: tests
const MAIN_LOG = path.join(LOG_DIR, "LogFile_0.txt"), REPLAY_LOG = path.join(LOG_DIR, "ReplayLog_0.txt");
const logc = { mainOff: -1, carry: "", replayAt: 0, replayFile: "", wantFile: "", observerAt: 0, menuAt: 0, seen: false,
  samples: [] as { at: number; ms: number }[], movedAt: 0, rSize: -1, rMtime: 0, warned: false };
// What the game is showing, by the newest of its log lines: a replay, a live game being observed,
// or the menus. null = not known (no log, or none of these lines in it): then the clock and the
// live capture decide by themselves, as before.
function gameMode(): "replay" | "live" | "menu" | null {
  if (!logc.seen) return null;
  const newest = Math.max(logc.replayAt, logc.observerAt, logc.menuAt);
  if (!newest) return null;
  return newest === logc.menuAt ? "menu" : newest === logc.observerAt ? "live" : "replay";
}
const logTime = (s: string) => {
  const m = /(\d\d)-(\d\d)-(\d{4}) (\d\d):(\d\d):(\d\d),(\d{3})/.exec(s);
  return m ? Date.UTC(+m[3], +m[1] - 1, +m[2], +m[4], +m[5], +m[6], +m[7]) : 0;
};
function readTail(file: string, from: number, to: number): string {
  const fd = fs.openSync(file, "r");
  try { const b = Buffer.alloc(Math.max(0, to - from)); const n = fs.readSync(fd, b, 0, b.length, from); return b.toString("utf8", 0, n); }
  finally { fs.closeSync(fd); }
}
// The replay file a log line names; downloaded copies may have moved since: then by file name.
function resolveReplay(p: string): string | null {
  if (fs.existsSync(p)) return p;
  const base = path.basename(p.replace(/\\/g, "/"));
  return replayFiles().find((f) => path.basename(f) === base) ?? null;
}
function scanMainLog() {
  let size: number;
  try { size = fs.statSync(MAIN_LOG).size; } catch {
    if (!logc.warned) { logc.warned = true; console.error(`no Remastered log at ${MAIN_LOG} - is the game folder in config.json right?`); }
    return;
  }
  // first look: the whole file (the last replay opened may be far back); rolled over: from 0
  if (logc.mainOff < 0 || size < logc.mainOff) { logc.mainOff = Math.max(0, size - (64 << 20)); logc.carry = ""; }
  if (size === logc.mainOff) return;
  const text = logc.carry + readTail(MAIN_LOG, logc.mainOff, size);
  logc.mainOff = size;
  const cut = text.lastIndexOf("\n");
  logc.carry = text.slice(cut + 1); if (logc.carry.length > 1 << 16) logc.carry = "";
  const body = text.slice(0, cut + 1);
  const lineTime = (i: number) => logTime(body.slice(body.lastIndexOf("\n", i) + 1, i));
  const rx = /Load_Recording\] Successfully Found Replay \[([^\]\r\n]+)\]/g;
  let m: RegExpExecArray | null, last: RegExpExecArray | null = null;
  while ((m = rx.exec(body))) last = m;
  if (last) {
    const at = lineTime(last.index) || Date.now();
    if (at > logc.replayAt) { logc.replayAt = at; logc.replayFile = last[1]; }
  }
  // observing a live game: these lines come every ~2 s ("IncomingClientObserverSegmentEventClass::Execute",
  // "ReplayManagerClass::Cache_Observer_Frames"); never during a replay
  const o = Math.max(body.lastIndexOf("ObserverSegmentEventClass::Execute"), body.lastIndexOf("Cache_Observer_Frames"));
  if (o >= 0) logc.observerAt = Math.max(logc.observerAt, lineTime(o) || Date.now());
  // back in the menus (replay or game left, or the game closed)
  const q = Math.max(body.lastIndexOf("MainLoop::Quit_Game_Now"), body.lastIndexOf("BattleLoadDialogClass::Load_Main_Menu"), body.lastIndexOf("Falling out of Main_Loop"));
  if (q >= 0) logc.menuAt = Math.max(logc.menuAt, lineTime(q) || Date.now());
  logc.seen = true;
  // a replay opened after the last live game: decode it
  if (logc.replayFile && logc.replayAt >= logc.observerAt) {
    const f = resolveReplay(logc.replayFile);
    if (f) logc.wantFile = f;
    if (f && f !== current?.file && f !== loading) load(f).catch((e) => { loading = null; console.error("decode failed:", e); });
  }
}
function scanReplayLog() {
  let st: fs.Stats;
  try { st = fs.statSync(REPLAY_LOG); } catch { return; }
  if (st.size === logc.rSize && st.mtimeMs === logc.rMtime) return;      // nothing new
  logc.rSize = st.size; logc.rMtime = st.mtimeMs;
  // the newest playback line is near the end; object-import lines can bury it, so look further back if needed
  for (const span of [256 << 10, 2 << 20]) {
    const text = readTail(REPLAY_LOG, Math.max(0, st.size - span), st.size);
    const i = text.lastIndexOf("Service_Playback");
    if (i < 0) { if (span >= st.size) return; continue; }
    const line = text.slice(text.lastIndexOf("\n", i) + 1, (text.indexOf("\n", i) + 1 || text.length + 1) - 1);
    const ms = /CurFrame: \[(\d+)\]/.exec(line), at = logTime(line);
    if (!ms || !at) return;
    const s = logc.samples, prev = s.at(-1);
    if (prev && at <= prev.at) return;
    if (!prev || +ms[1] !== prev.ms) logc.movedAt = at;
    s.push({ at, ms: +ms[1] });
    while (s.length > 2 && at - s[0].at > 3000) s.shift();
    return;
  }
}
// The main log is followed in every mode: it says which replay is open, and whether the game is
// on a replay, a live game or the menus. ReplayLog (the clock) only without the helper programs.
if (clockMode !== "fake") {
  if (clockMode === "log") console.log(`no-helper mode: reading the replay clock from ${LOG_DIR}`);
  try { scanMainLog(); } catch (e: any) { console.error("log read:", e?.message ?? e); }
  setInterval(() => { try { scanMainLog(); } catch (e: any) { console.error("log read:", e?.message ?? e); } }, 1000);
}
if (clockMode !== "fake") setInterval(() => {
  try {
    const mode = gameMode();
    status("game", mode === "replay" ? `game: replay open - ${path.basename(logc.wantFile || logc.replayFile)}` : mode === "live" ? "game: observing a live game" : mode === "menu" ? "game: menus (overlay hidden)" : null);
    if (clockMode === "log" || mode === "replay") scanReplayLog();
  } catch (e: any) { console.error("log read:", e?.message ?? e); }
}, 200);
// The replay screen's time from the newest playback frame, run on at the measured speed.
function logReplayTime(): { t: number; offset: number; active: boolean; playing?: boolean; speed?: number; total?: number } {
  const offset = current ? current.tl.matchStartMs / 1000 : 0;
  const last = logc.samples.at(-1);
  const liveNow = gameMode() !== "replay";                              // live game or menus: not a replay
  // (also hidden while the newly opened replay is still being decoded)
  if (!current || !last || liveNow || last.at < logc.replayAt || (logc.wantFile && current.file !== logc.wantFile)) return { t: 0, offset, active: false };
  const now = Date.now();
  const first = logc.samples.find((x) => last.at - x.at <= 2000) ?? last;
  let speed = last.at > first.at ? (last.ms - first.ms) / (last.at - first.at) : 1;
  if (Math.abs(speed - 1) < 0.12) speed = 1;
  speed = Math.max(0, Math.min(16, speed));
  const playing = now - last.at < 700 && speed > 0.05;
  const endMs = (current.tl.frames.length - 1) * current.tl.stepMs;
  // hidden after 2 minutes without movement (menu, paused), or if the frame is not in this replay
  const stale = now - logc.movedAt > 120000 || last.ms > endMs + 30000;
  const ms = last.ms + (playing ? Math.min(1000, now - last.at) * speed : 0);
  return { t: ms / 1000 - offset, offset, active: !stale, playing: playing && !stale, speed: speed || 1, total: current.tl.durationMs / 1000 };
}

// The balance at recording time ms: the last reading at or before it.
function creditsAt(series: number[] | undefined, ms: number): number | undefined {
  if (!series || !series.length) return undefined;
  let lo = 0, hi = series.length / 2 - 1, best = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (series[mid * 2] <= ms) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  return best < 0 ? series[1] : series[best * 2 + 1];
}

// ---- live observer games -----------------------------------------------------
// tdstream.exe captures the live match's chunks into scans/live2.bin as they arrive in
// Remastered's memory. Every few seconds the last 150 s of frames are decoded the same
// way as a replay. Names are not matched to houses live yet ("Player 1/2").
const LIVE_FILE = path.join(root, "scans", "live2.bin");
const LIVE_DELAY_MS = 4000;              // the screen runs a few seconds behind the newest chunk
const live = { offset: 0, size: 0, frames: new Map<number, any>(), tl: null as any, t0: 0, newest: 0, building: false, builtAt: 0, idx: 2, recent: [] as number[], matchKey: "", sides: [] as [number, number][], votes: new Map<string, number>() };
function liveFresh() { try { return Date.now() - fs.statSync(LIVE_FILE).mtimeMs < 8000; } catch { return false; } }
function liveReset() { Object.assign(live, { offset: 0, size: 0, frames: new Map(), tl: null, newest: 0, recent: [] }); }
async function liveTick() {
  // Replays and the replay browser put the same chunks in the game's memory as a live stream:
  // when the game log says it is not observing a live game, skip what was captured meanwhile.
  const mode = gameMode();
  if (mode === "replay" || mode === "menu") {
    if (live.tl || live.frames.size) liveReset();
    try { live.offset = live.size = fs.statSync(LIVE_FILE).size; } catch {}
    return;
  }
  if (!liveFresh() || replayPlaying()) return;
  const size = fs.statSync(LIVE_FILE).size;
  if (size < live.size) Object.assign(live, { offset: 0, frames: new Map(), tl: null, newest: 0 });   // new capture
  live.size = size;
  if (size > live.offset) {
    const fd = fs.openSync(LIVE_FILE, "r"); const buf = Buffer.alloc(size - live.offset);
    fs.readSync(fd, buf, 0, buf.length, live.offset); fs.closeSync(fd);
    let o = 0;
    while (o + 36 <= buf.length) {
      const c = buf.readUInt32LE(o + 16);
      if (o + 36 + c > buf.length) break;
      const p = await inflateSyncFlush(new Uint8Array(buf.subarray(o + 36, o + 36 + c)));
      o += 36 + c;
      if (!p || p.length < 12) continue;
      const t = new DataView(p.buffer, p.byteOffset).getUint32(0, true);
      if (t === 0) continue;                                         // lobby / header frames
      // Joining a match in progress downloads its history out of order, and chunks of the
      // previous match can still turn up, so "newest" = the middle of where the last 200
      // captured frames landed; only frames near it are decoded.
      if (!live.frames.has(t)) live.frames.set(t, { index: live.idx++, t, kind: p[8], payload: p });
      live.recent.push(t); if (live.recent.length > 200) live.recent.shift();
    }
    live.offset += o;
    const sorted = [...live.recent].sort((a, b) => a - b);
    const mid = sorted[Math.floor(sorted.length / 2)] ?? 0;
    // newest = the largest frame time within 30 s of where chunks are arriving
    live.newest = Math.max(...sorted.filter((t) => Math.abs(t - mid) < 30000), 0);
    if (live.frames.size > 40000) for (const t of live.frames.keys()) if (Math.abs(t - live.newest) > 300000) live.frames.delete(t);
  }
  if (live.building || Date.now() - live.builtAt < 1000 || !live.frames.size) return;   // about once a second
  live.building = true;
  try {
    // 60 s from a keyframe decodes in ~0.8 s and still holds every living object (keyframes restate all)
    const list = [...live.frames.values()].filter((f) => f.t >= live.newest - 45000 && f.t <= live.newest).sort((a, b) => a.t - b.t);   // ~0.5 s to decode
    const k = list.findIndex((f) => f.kind === 1);                   // start at a keyframe when there is one
    const use = k > 0 && k < list.length - 100 ? list.slice(k) : list;
    const t0 = use[0].t;
    const bytes = new Uint8Array(1);
    primeFrames(bytes, use.map((f) => ({ index: f.index, t: f.t - t0, kind: f.kind, payload: f.payload })));
    live.tl = await buildTimeline({ bytes }, { typeToOwner: live.sides }); live.t0 = t0; live.builtAt = Date.now();
    // Which sidebar record is which player: every decode votes with the pairs its finished
    // builds settled; the pairing with the most votes over the match is used for all decodes.
    // votes are per sidebar record TYPE (fixed for a match), not the 0/1 side number
    for (const [type, ow] of live.tl.typesData ?? []) live.votes.set(type + ":" + ow, (live.votes.get(type + ":" + ow) ?? 0) + 1);
    const houses = live.tl.players.map((p: any) => p.house).sort((a: number, b: number) => a - b);
    const types = [...new Set([...live.votes.keys()].map((k) => +k.split(":")[0]))].sort((a, b) => a - b);
    if (houses.length === 2 && types.length >= 2) {
      const [a, b] = houses, [t1, t2] = types, vote = (ty: number, ow: number) => live.votes.get(ty + ":" + ow) ?? 0;
      const straight = vote(t1, a) + vote(t2, b), crossed = vote(t1, b) + vote(t2, a);
      const next: [number, number][] = straight === crossed ? live.sides : straight > crossed ? [[t1, a], [t2, b]] : [[t1, b], [t2, a]];
      if (JSON.stringify(next) !== JSON.stringify(live.sides)) { live.sides = next; console.log("live: sidebar pairing (type->house)", JSON.stringify(next), "votes", straight, "vs", crossed); }
    }
    const key = live.tl.players.map((p: any) => p.house + ":" + p.faction).sort().join(",");
    if (key !== live.matchKey) { if (live.matchKey) console.log("live: different match", key); live.matchKey = key; liveNames = []; lastLiveNameTry = 0; live.sides = []; live.votes = new Map(); }
  } catch (e) { console.error("live decode failed:", e); } finally { live.building = false; }
}
setInterval(() => { liveTick().catch((e) => console.error(e)); }, 1000);

// Live player names: tdnames.exe --live finds Remastered's records of the observed match's
// players ({ tag, steam id, name }). Lower tag = lower house number (checked on one match).
let liveNames: { steam: string; name: string; slot: number }[] = [];
let lastLiveNameTry = 0;
function fillLiveNames() {
  if (noHelpers || liveNames.length >= (live.tl?.players?.length ?? 2) || Date.now() - lastLiveNameTry < 15000 || !fs.existsSync(TDNAMES)) return;
  lastLiveNameTry = Date.now();
  // Remastered keeps a match's players as one array (records 64 bytes apart) whose "slot" is
  // the player's lobby colour, the row order of its PLAYER box. Older matches' arrays linger,
  // so take the array with as many players as this match has houses (the last one found).
  const want = live.tl?.players?.length ?? 2;
  runHelper(TDNAMES, ["--live", "all"], 40000, (out) => {
    try {
      const recs = (JSON.parse(out.trim() || "[]") as { at: number; steam: string; name: string; slot: number }[])
        .filter((p) => /[A-Za-z0-9]/.test(p.name)).sort((a, b) => a.at - b.at);
      const groups: (typeof recs)[] = [];
      for (const r of recs) {
        const g = groups.at(-1);
        if (g && r.at - g.at(-1)!.at === 64) g.push(r); else groups.push([r]);
      }
      const ok = groups.filter((g) => g.length >= want && new Set(g.map((r) => r.slot)).size === g.length);
      const pick = ok.filter((g) => g.length === want).at(-1);           // exactly this match's player count
      if (pick) { liveNames = pick; console.log("live names:", pick.map((p) => `${p.name} (colour ${p.slot})`).join(", ")); }
    } catch {}
  });
}

// A window whose inputs could not be matched to players has no APM: show the last one.
const lastLiveApm = new Map<number, number>();
function liveApmFor(house: number, apm: number | null | undefined) {
  if (apm != null) { lastLiveApm.set(house, apm); return apm; }
  return lastLiveApm.get(house) ?? null;
}

function liveState() {
  const tl = live.tl;
  if (!tl || (tl.players?.length ?? 0) < 2) return null;            // stray chunks (menus, replay browser), not a match
  fillLiveNames();
  const shown = live.newest - LIVE_DELAY_MS;                        // stream ms on screen
  const rel = shown - live.t0;
  const f = tl.frames[Math.max(0, Math.min(tl.frames.length - 1, Math.floor(rel / tl.stepMs)))];
  const s = settings();
  const order = tl.players.map((p: any, i: number) => i).sort((a: number, b: number) => tl.players[a].house - tl.players[b].house);
  const players = order.map((i: number, k: number) => {
    const p = tl.players[i], fp = f.players[i];
    // the record whose colour slot is this house's colour; else the k-th by slot order
    const byColour = liveNames.find((r) => r.slot === p.remap) ?? [...liveNames].sort((a, b) => a.slot - b.slot)[k];
    return { name: byColour?.name ?? `Player ${k + 1}`, faction: p.faction, color: p.color, credits: creditsAt(tl.creditSeries?.[i], rel) ?? fp.credits,
      units: fp.units, production: fp.production, apm: liveApmFor(p.house, fp.apm), powerProduced: null, powerDrained: null };
  });
  const events = tl.events.filter((e: any) => e.t * 1000 <= rel).map((e: any) => ({
    id: `live-${Math.round(e.t * 1000 + live.t0)}-${e.house}`, t: (e.t * 1000 + live.t0) / 1000 - 6, kind: e.kind,
    player: order.indexOf(tl.players.findIndex((p: any) => p.house === e.house)) }));
  return { game: tl.game ?? "td", gameKnown: tl.gameKnown ?? true, active: true, playing: true, speed: 1, map: null, time: Math.max(0, shown / 1000 - 6), players,
    series: { score: players.map((p: any) => s.score[p.name] ?? 0), firstTo: s.firstTo }, events, live: true, matchId: "live-" + live.matchKey,
    intro: { on: s.intro !== false, seconds: s.introSeconds ?? 18, show: s.introShow ?? 0, skip: s.introSkip ?? 0 } };
}

// ---- state -------------------------------------------------------------------
function replayPlaying() { const c = replayTime(); return c.active && !!current; }
function state() {
  const mode = gameMode();
  if (mode === "menu") return { active: false };                    // replay or game left: hide at once
  if (mode !== "replay" && liveFresh() && live.tl && !replayPlaying()) { const ls = liveState(); if (ls) return ls; }
  // no-helper mode can't follow live games (that needs tdstream): say so on the control page
  if (noHelpers && mode === "live" && Date.now() - logc.observerAt < 30000) return { active: false, live: true, liveNeedsHelpers: true };
  if (mode === "live") return { active: false };                    // observing, but no match decoded yet
  if (!current) return { active: false };
  const { tl, names } = current;
  const clock = replayTime();
  const t = Math.max(0, clock.t);                                   // shown time
  const f = tl.frames[Math.max(0, Math.min(tl.frames.length - 1, Math.floor(((t + clock.offset) * 1000) / tl.stepMs)))];
  let s = settings();
  fillMissingNames();
  // a name typed on the control page wins, then IONSCAN / the game, then "Player N"
  const nameOf = (steam: string, fallback: string) => s.names?.[steam] || names.get(steam) || fallback;
  // The replay reached its end: +1 for the winner, once per match.
  const atEnd = (clock.total ?? 0) > 0 && clock.t >= clock.total! - 1.5;      // the clock may stop a second short
  const winnerName = current.winner ? nameOf(current.winner, "") || null : null;
  if (s.auto !== false && atEnd && winnerName && !s.counted.includes(current.matchId)) {
    s.score[winnerName] = (s.score[winnerName] ?? 0) + 1;
    s.counted.push(current.matchId);
    saveSettings(s);
    console.log(`${winnerName} wins ${current.matchId}: ${JSON.stringify(s.score)}`);
  }
  let order = [0, 1];
  if (s.swap) order = [1, 0];
  const players = order.map((i) => {
    const p = tl.players[i], fp = f.players[i];
    return {
      name: nameOf(String(p.steam), p.name), steam: String(p.steam), faction: p.faction, color: p.color,
      credits: creditsAt(tl.creditSeries?.[i], (t + clock.offset) * 1000) ?? fp.credits, units: fp.units, production: fp.production, apm: fp.apm ?? null,
      powerProduced: null, powerDrained: null,      // not in the replay stream; live reading only
    };
  });
  const events: { id: string; t: number; kind: string; player: number }[] = tl.events.map((e, n) => ({ id: `${current!.matchId}-${n}`, t: Math.max(0, e.t - clock.offset), kind: e.kind, player: order.indexOf(tl.players.findIndex((p) => p.house === e.house)) }))
    .filter((e) => e.t <= t);
  const score = players.map((p) => s.score[p.name] ?? 0);
  if (atEnd && current.winner) {
    const w = players.findIndex((p) => p.steam === current!.winner);
    if (w >= 0) events.push({ id: `${current.matchId}-win`, t: clock.total!, kind: "win", player: w });
  }
  return { game: tl.game ?? "td", gameKnown: tl.gameKnown ?? true, matchId: current.matchId, active: clock.active, playing: clock.playing ?? true, speed: clock.speed ?? 1, map: tl.map, time: t, players, series: { score, firstTo: s.firstTo }, events,
    intro: { on: s.intro !== false, seconds: s.introSeconds ?? 18, show: s.introShow ?? 0, skip: s.introSkip ?? 0 } };
}

// ---- http --------------------------------------------------------------------
const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".json": "application/json", ".png": "image/png", ".js": "text/javascript" };
http.createServer((q, r) => {
  const url = new URL(q.url ?? "/", "http://x");
  // Score control (control.html): GET the series, POST a change. Only this PC can reach it (127.0.0.1).
  if (url.pathname === "/api/series") {
    const send = () => {
      const s = settings(), st: any = state();
      const players = (st.players ?? []).map((p: any) => ({ name: p.name, steam: p.steam ?? null, color: p.color, faction: p.faction }));
      r.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      r.end(JSON.stringify({ firstTo: s.firstTo, score: s.score, auto: s.auto !== false, swap: !!s.swap, players, map: st.map ?? null, live: !!st.live, noHelpers, liveNeedsHelpers: !!st.liveNeedsHelpers,
        intro: s.intro !== false, introSeconds: s.introSeconds ?? 18, nameLookup: s.nameLookup !== false }));
    };
    if (q.method !== "POST") return send();
    let body = "";
    q.on("data", (c) => { body += c; if (body.length > 10000) q.destroy(); });
    q.on("end", () => {
      try {
        const a = JSON.parse(body || "{}"), s = settings();
        const name = typeof a.name === "string" ? a.name.slice(0, 64) : "";
        if (a.op === "add" && name) s.score[name] = Math.max(0, (s.score[name] ?? 0) + (a.delta === -1 ? -1 : 1));
        if (a.op === "set" && name) s.score[name] = Math.max(0, Math.min(99, Math.round(+a.value || 0)));
        if (a.op === "firstTo") s.firstTo = Math.max(1, Math.min(99, Math.round(+a.value || 1)));
        if (a.op === "reset") { s.score = {}; s.counted = []; }
        if (a.op === "auto") s.auto = !!a.value;
        if (a.op === "swap") s.swap = !s.swap;
        if (a.op === "intro") s.intro = !!a.value;
        if (a.op === "introSeconds") s.introSeconds = Math.max(5, Math.min(120, Math.round(+a.value || 18)));
        if (a.op === "introShow") s.introShow = (s.introShow ?? 0) + 1;
        if (a.op === "introSkip") s.introSkip = (s.introSkip ?? 0) + 1;
        if (a.op === "nameLookup") s.nameLookup = !!a.value;
        // a player's shown name (replays without IONSCAN names show "Player 1/2"); empty = automatic again
        if (a.op === "rename" && typeof a.steam === "string" && /^\d{1,20}$/.test(a.steam)) {
          const to = typeof a.value === "string" ? a.value.trim().slice(0, 40) : "";
          const from = typeof a.from === "string" ? a.from : "";
          s.names = s.names ?? {};
          if (to) s.names[a.steam] = to; else delete s.names[a.steam];
          if (to && from && from !== to && s.score[from] != null && s.score[to] == null) { s.score[to] = s.score[from]; delete s.score[from]; }
        }
        saveSettings(s);
      } catch {}
      send();
    });
    return;
  }
  if (url.pathname === "/control") {
    r.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return fs.createReadStream(path.join(web, "control.html")).pipe(r);
  }
  if (url.pathname === "/state") {
    r.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    // v = the page file's time: the page reloads itself when it changes.
    let v = 0; try { v = fs.statSync(path.join(web, "overlay.html")).mtimeMs; } catch {}
    return r.end(JSON.stringify({ ...state(), v }));
  }
  const rel = url.pathname === "/" ? "overlay.html" : decodeURIComponent(url.pathname);
  const p = path.join(web, rel);
  if (!p.startsWith(web) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { r.writeHead(404); return r.end(); }
  r.writeHead(200, { "content-type": types[path.extname(p)] ?? "application/octet-stream", "cache-control": "no-store" });
  fs.createReadStream(p).pipe(r);
}).listen(port, "127.0.0.1", () => console.log(`overlay: http://127.0.0.1:${port}/  (OBS browser source, 1920x1080)`));

// no-helper mode: the replay the game log names (if any) wins over the newest file
const file = arg("replay") ?? (logc.wantFile ? null : newestReplay());
if (file) load(file).catch((e) => { loading = null; console.error("decode failed:", e); });
else if (!logc.wantFile) console.log(`no replays in ${REPLAY_DIRS.filter((d) => fs.existsSync(d)).join(", ") || REPLAYS}`);






