/**
 * timeline.ts <file.Replay> <out.json>
 * Turns a Remastered replay into a once-a-second feed of what the overlay shows,
 * so the overlay can be built and checked without the game running. The live
 * overlay reads the same fields from ClientG instead.
 *
 * Approximations (replay recordings stop reporting things that don't change):
 * a unit counts as alive from its first to its last sighting, or to the end if
 * it was still seen in the last minute; buildings die where structureLosses says.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { extractReplayInfo } from "./decoder/src/replay/real-format.ts";
import { readBuildOrdersFromProduction, readObjectTracks, readCredits, readInputs, inputSenders, factionOf, readFrames, productionSideByType } from "./decoder/src/replay/object-stream.ts";
import { inputAction } from "./decoder/src/engine/apm.ts";
import { readdirSync, existsSync } from "node:fs";
import path from "node:path";
import { slotsByOwner, structureLosses } from "./decoder/src/replay/from-real.ts";
import { readHouseColors } from "./decoder/src/replay/object-stream.ts";
import { teamColors } from "./teamcolors.mjs";

// Lobby colour n is the game's MULTI(n+1) colour class, read from the installed CONFIG.MEG
// so a recoloured install (e.g. teal/red) shows its own colours.
import { DATA_DIR } from "./paths.mjs";
const MEG = process.env.TD_CONFIG_MEG ?? path.join(DATA_DIR, "CONFIG.MEG");
const palettes = { td: teamColors(MEG, "td"), ra: teamColors(MEG, "ra") };  // EA colours: CONFIG.MEG.original wins when present

// The map's start waypoints (cell = y * 64 + x), found by the map's name among the
// install's TD map files. Needed to tell the two houses apart in a mirror match.
const TD_MAPS = path.join(DATA_DIR, "CNCDATA", "TIBERIAN_DAWN");
const RA_MAPS = path.join(DATA_DIR, "CNCDATA", "RED_ALERT");
const cleanName = (s: string) => s.replace(/\([^)]*\)/g, "").replace(/\[[^\]]*\]/g, "").trim().toLowerCase();
// TD maps are 64 cells wide, RA maps 128 (map files: .INI / .MPR, both INI text).
function mapStarts(mapName: string, game: "td" | "ra" = "td"): { x: number; y: number }[] | undefined {
  const W = game === "ra" ? 128 : 64, DIR = game === "ra" ? RA_MAPS : TD_MAPS;
  const want = cleanName(mapName);
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : /\.(ini|mpr)$/i.test(e.name) ? [path.join(dir, e.name)] : []);
  for (const f of existsSync(DIR) ? walk(DIR) : []) {
    const ini = readFileSync(f, "latin1");
    const name = ini.match(/^Name=(.*)$/im)?.[1];
    if (!name || cleanName(name) !== want) continue;
    const wp = ini.match(/\[Waypoints\]([\s\S]*?)(?:\r?\n\[|$)/i)?.[1] ?? "";
    const starts: { x: number; y: number }[] = [];
    for (const [, i, cell] of wp.matchAll(/^(\d+)=(-?\d+)/gm)) if (+i < 8 && +cell >= 0) starts[+i] = { x: +cell % W, y: Math.floor(+cell / W) };
    return starts;
  }
  return undefined;
}

// Live APM the way StarCraft Remastered shows it (the decoder's apm.ts rules):
// every press counts, each fading with a 45 s time constant.
const APM_WINDOW_MS = 45_000;
function liveApm(times: number[], now: number): number {
  let counter = 0;
  for (const t of times) {
    if (t < 0) continue;                 // pressed on the loading screen: not part of the match
    if (t > now) break;
    counter += Math.exp(-(now - t) / APM_WINDOW_MS);
  }
  // The duration factor keeps the opening from reading low; floored at 10 s so a
  // couple of presses in the first second don't read as thousands.
  const factor = 1 - Math.exp(-Math.max(10_000, now) / APM_WINDOW_MS);
  return Math.round(counter / ((APM_WINDOW_MS / 60_000) * factor));
}

/**
 * @param opts.spawnLocations each header player's start position (ladder data), in
 *   info.playerList order; settles which house is which in a mirror match.
 */
export async function buildTimeline(file: string | { bytes: Uint8Array }, opts: { spawnLocations?: [number, number]; sideToOwner?: [number, number][]; typeToOwner?: [number, number][] } = {}) {
// A file path, or { bytes } whose frames were primed (primeFrames) from a live observer stream.
const raw = typeof file === "string" ? new Uint8Array(readFileSync(file)) : file.bytes;
const houseColors = await readHouseColors(raw);
let info = extractReplayInfo(raw)!;
if (!info) {
  // Live stream: no header. The players are the houses that built things; each one's
  // faction comes from what it built.
  const pre = await readBuildOrdersFromProduction(raw);
  const houses = [...pre.byOwner.keys()].filter((o) => o !== 254 && (pre.byOwner.get(o)?.length ?? 0) > 0).sort((a, b) => a - b).slice(0, 2);
  info = { matchName: "", mapName: "Live game", winningTeam: -1 as any, durationMilliseconds: 0,
    playerList: houses.map((o, i) => ({ name: "", ai: false, team: i as 0 | 1, faction: factionOf(pre.byOwner.get(o) ?? []) === "GDI" ? "0" : "1" })) };
}
const RA_NAMES = /^(TENT|BARR|POWR|APWR|DOME|SPEN|SYRD|TSLA|FTUR|PBOX|HBOX|AGUN|GAP|ATEK|STEK|PDOX|IRON|KENN|MSLO|1TNK|2TNK|3TNK|4TNK|V2RL|E7|SHOK|DOG|MEDI|MECH|SPY|THF|MNLY|TTNK|CTNK|QTNK|DTRK|HIND|MIG|YAK)$/;
const TD_NAMES = /^(NUKE|NUK2|PYLE|HAND|HQ|EYE|TMPL|GTWR|ATWR|OBLI|BGGY|BIKE|LTNK|MTNK|HTNK|FTNK|MSAM|MLRS|RMBO|E5|ORCA|BOAT)$/;
// Which game: EA's replay file name says it; else (renamed file, live stream) what was built.
// gameKnown stays false while a live stream has no telling builds yet.
let game: "td" | "ra" = "td", gameKnown = true;
const fname = typeof file === "string" ? file.split(/[\\/]/).pop()! : "";
if (/RED_ALERT/i.test(fname)) game = "ra";
else if (!/TIBERIAN_DAWN/i.test(fname)) {
  const built = (await readBuildOrdersFromProduction(raw)).production.map((p) => p.name);
  if (built.some((n) => RA_NAMES.test(n))) game = "ra";
  else if (!built.some((n) => TD_NAMES.test(n))) gameKnown = false;
}
const palette = palettes[game];
// The decoder speaks GDI/NOD; in RA, Allies stand for GDI and Soviet for NOD (header faction 0 / 1).
// RA's header faction is the country: 2 USSR and 4 Ukraine are Soviet, the rest Allies.
const factions = [0, 1].map((i) => {
  const f = String(info.playerList[i]?.faction);
  return game === "ra" ? (f === "2" || f === "4" ? "NOD" : "GDI") : (f === "0" ? "GDI" : "NOD");
}) as [string, string];
const shownFaction = (f: string) => game === "ra" ? (f === "GDI" ? "ALLIES" : "SOVIET") : f;
const spawnCells = mapStarts(info.mapName, game);
const bySpawn = (o: Parameters<typeof slotsByOwner>[0]) => slotsByOwner(o, factions, opts.spawnLocations, spawnCells);
const orders = await readBuildOrdersFromProduction(raw, bySpawn);
const slots = bySpawn(orders);
const tracks = await readObjectTracks(raw, { paths: true });
const credits = await readCredits(raw);

// Each player's presses, attributed to houses the way the decoder does it.
const inputs = await readInputs(raw);
const senders = inputSenders(inputs, orders);
const pressesByOwner = new Map<number, number[]>();
for (const m of inputs) {
  const owner = senders.get(m.sender);
  if (owner === undefined || !inputAction(m.code, m.event)) continue;
  (pressesByOwner.get(owner) ?? pressesByOwner.set(owner, []).get(owner)!).push(m.t);
}
for (const list of pressesByOwner.values()) list.sort((a, b) => a - b);
// APM counts from the match start (the last player's "loading done"), not the recording start.
const loadingDone = Math.max(0, ...inputs.filter((m) => m.code === 0x7f && m.event === 1).map((m) => m.t));

const UNITS = new Set(("E1 E2 E3 E4 E5 E6 RMBO BGGY BIKE JEEP LTNK MTNK HTNK FTNK STNK ARTY MSAM MLRS APC HARV MCV HELI ORCA TRAN BOAT"
  + " E7 SPY THF MEDI MECH SHOK DOG 1TNK 2TNK 3TNK 4TNK V2RL MNLY MRJ MGG TTNK CTNK QTNK DTRK TRUK HIND MIG YAK BADR U2 SS DD CA PT LST MSUB CARR").split(" "));   // TD + RA
const BLDGS = new Set(("FACT NUKE NUK2 PROC SILO PYLE HAND WEAP AFLD HPAD FIX HQ EYE TMPL GTWR ATWR GUN SAM OBLI"
  + " POWR APWR TENT BARR DOME ATEK STEK SPEN SYRD IRON PDOX MSLO GAP PBOX HBOX TSLA AGUN FTUR KENN").split(" "));   // TD + RA
const objectCount = new Map<number, number>();
for (const t of tracks) if (t.owner !== 254) objectCount.set(t.owner, (objectCount.get(t.owner) ?? 0) + 1);
const owners = [...slots.keys()]
  .sort((a, b) => (objectCount.get(b) ?? 0) - (objectCount.get(a) ?? 0)).slice(0, 2)   // the two real players
  .sort((a, b) => slots.get(a)! - slots.get(b)!);
const end = Math.max(...tracks.map((t) => t.samples.at(-1)?.t ?? 0));

// Mirror match with no start positions (not on the ladder): the decoder can only guess which
// house is which player. The header says who won, and the winner is the house still standing
// at the end: if the guess gave the winner's name to the house that was wiped out, swap.
if (factions[0] === factions[1] && !opts.spawnLocations && owners.length === 2 && info.playerList.length === 2 && (info.winningTeam === 0 || info.winningTeam === 1)) {
  const standing = (o: number) => tracks.filter((t) => t.owner === o && (UNITS.has(t.name) || BLDGS.has(t.name))
    && Math.max(t.samples.at(-1)!.t, t.path?.at(-1)?.t ?? 0) >= end - 20000).length;
  const winnerSlot = info.playerList.findIndex((p) => p.team === info.winningTeam);
  const [a, b] = owners, sa = standing(a), sb = standing(b);
  const winnerHouse = sa > sb * 2 ? a : sb > sa * 2 ? b : undefined;           // only when clear
  if (winnerSlot >= 0 && winnerHouse !== undefined && slots.get(winnerHouse) !== winnerSlot) {
    const other = winnerHouse === a ? b : a;
    slots.set(winnerHouse, winnerSlot as 0 | 1); slots.set(other, (1 - winnerSlot) as 0 | 1);
    owners.sort((x, y) => slots.get(x)! - slots.get(y)!);
  }
}

type Life = { owner: number; name: string; from: number; to: number; sold?: boolean; died: boolean };
const lives: Life[] = [];
// A key whose next life (segment) starts later: the earlier object on it is gone.
const reusedKeys = new Map<number, number>();
for (const t of tracks) reusedKeys.set(t.key, Math.max(reusedKeys.get(t.key) ?? -1, t.segment));
for (const t of tracks) {
  if (!owners.includes(t.owner) || !UNITS.has(t.name) || !t.samples.length) continue;
  // Zero-strength objects are not units: vehicle turrets (a buggy's gun is its own
  // "BGGY" object), aircraft rotors and shadows. Counting them doubled buggies and tanks.
  const maxHp = Math.max(0, ...t.samples.map((s) => s.hp ?? 0));
  if (maxHp <= 0) continue;
  const lastT = Math.max(t.samples.at(-1)!.t, t.path?.at(-1)?.t ?? 0);
  const lastHp = [...t.samples].reverse().find((s) => s.hp !== undefined)?.hp;
  // Gone when: its key went to another object, its last health reading was low, or it was
  // not reported for longer than a parked unit stays quiet (silences run to ~40 s).
  const died = (reusedKeys.get(t.key) ?? 0) > t.segment
    || (lastHp !== undefined && lastHp <= maxHp * 0.25)
    || lastT < end - 40_000;
  lives.push({ owner: t.owner, name: t.name, from: t.samples[0].t, to: died ? lastT : Infinity, died });
}
const losses = structureLosses(tracks, () => true);
for (const t of tracks) {
  if (!owners.includes(t.owner) || !BLDGS.has(t.name) || !t.samples.length) continue;
  const s0 = t.samples[0];
  const loss = losses.find((l) => l.owner === t.owner && l.name === t.name && l.cellX === s0.cellX && l.cellY === s0.cellY && l.at >= s0.t);
  // A sold building's last frames count down (the build-up reversed).
  const sh = t.shapes ?? [];
  let down = 0;
  for (let i = sh.length - 1; i > 0 && sh[i].v < sh[i - 1].v; i--) down++;
  const sold = !!loss && down >= 6 && (sh.at(-1)?.v ?? 99) <= 3;
  lives.push({ owner: t.owner, name: t.name, from: s0.t, to: loss ? loss.at : Infinity, sold, died: !!loss });
}
// Which sidebar record (production side) is which player. A short live window may not have
// enough finished builds to tell; the caller then passes the pairing it found earlier.
// Sides are numbered 0/1 by sorting the two sidebar record TYPES found in these frames, so in
// a short live window the numbers can mean different players from window to window; the record
// type is what stays fixed for a match. The caller's type -> owner pairing (voted over the
// match) wins; else this window's own reading.
const typeSide = productionSideByType(await readFrames(raw));
const sideToOwnerFinal = new Map<number, number>();
for (const [type, ow] of opts.typeToOwner ?? []) { const sd = typeSide.get(type); if (sd !== undefined && owners.includes(ow)) sideToOwnerFinal.set(sd, ow); }
if (sideToOwnerFinal.size < 2 || new Set(sideToOwnerFinal.values()).size < 2) { sideToOwnerFinal.clear(); for (const [sd, ow] of orders.sideToOwner) sideToOwnerFinal.set(sd, ow); }
const sideOf = new Map([...sideToOwnerFinal].map(([side, owner]) => [owner, side]));
if (sideOf.size === 1 && owners.length === 2) {
  const [known, side] = [...sideOf][0];
  const other = owners.find((o) => o !== known);
  if (other !== undefined) sideOf.set(other, side === 0 ? 1 : 0);
}
const players = owners.map((o) => {
  const slot = slots.get(o)!;
  const remap = houseColors.get(o) ?? slot;
  return { house: o, name: `Player ${slot + 1}`, steam: info.playerList[slot]?.name, faction: shownFaction(factions[slot]), remap, color: palette[`MULTI${remap + 1}`] };
});
const frames = [];
// A frame every STEP_MS of the recording, so counts change within a quarter second of the game.
const STEP_MS = 250;
for (let s = 0; s * STEP_MS <= end; s++) {
  const t = s * STEP_MS;
  frames.push({
    t: t / 1000,
    players: owners.map((o) => {
      const side = sideOf.get(o);
      const c = credits.filter((c) => c.side === side && c.t <= t).at(-1);
      const units: Record<string, number> = {}, buildings: Record<string, number> = {};
      let unitsLost = 0, buildingsLost = 0;
      for (const l of lives) {
        if (l.owner !== o || l.from > t) continue;
        const bag = UNITS.has(l.name) ? units : buildings;
        if (l.to > t) bag[l.name] = (bag[l.name] ?? 0) + 1;
        else if (l.died && !l.sold) UNITS.has(l.name) ? unitsLost++ : buildingsLost++;
      }
      // What the sidebar is building right now: runs that have started and not yet finished.
      const production = orders.runs
        .filter((r) => r.side === side && r.start <= t && t < r.end)
        .sort((a, b) => a.start - b.start)
        // rate = progress per second of game, so the overlay can move the bar between updates.
        .map((r) => ({ name: r.name, progress: Math.min(1, ((t - r.start) / Math.max(1, r.end - r.start)) * (r.peak / 1023)), rate: (r.peak / 1023) / Math.max(0.05, (r.end - r.start) / 1000) }));
      const presses = (pressesByOwner.get(o) ?? []).map((p) => p - loadingDone);
      const apm = !senders.size ? null : t > loadingDone ? liveApm(presses, t - loadingDone) : 0;
      return { credits: c?.credits ?? 0, units, buildings, unitsLost, buildingsLost, production, apm };
    }),
  });
}
// Construction Yard alerts. A standing yard animates all the time, so its frames stop
// only when it goes away; how they stop tells what happened:
//   sold      - the last frames step down: the sell animation starting ("30,29", or a
//               longer countdown like 11,10,...,3); the crew walks out at that moment
//   destroyed - frames stop where a building explosion (FBALL1/FRAG1/ART_EXP1) goes off
//   captured  - another player's yard appears on the spot
//   packed    - the owner's MCV appears on the spot (redeploy)
// Anything else (frames just stop mid-animation) is the recording re-keying the object:
// no alert, rather than a false one.
type CyEvent = { t: number; house: number; kind: "cy_sold" | "cy_lost" | "cy_captured" | "cy_packed" };
const events: CyEvent[] = [];
const near = (a: { cellX: number; cellY: number }, b: { cellX: number; cellY: number }, d: number) =>
  Math.abs(a.cellX - b.cellX) <= d && Math.abs(a.cellY - b.cellY) <= d;
const BLAST = new Set(["FBALL1", "FRAG1", "ART_EXP1"]);
for (const yard of tracks) {
  if (yard.name !== "FACT" || !owners.includes(yard.owner)) continue;
  const sh = yard.shapes ?? [];
  if (sh.length < 3) continue;
  const endT = sh[sh.length - 1].t, spot = yard.samples[0];
  if (endT > end - 3000) continue;                                   // still standing at the end
  // Sale: the tail steps down at least twice in a row; it starts where the descent starts.
  let i = sh.length - 1;
  while (i > 0 && sh[i].v < sh[i - 1].v) i--;
  const steps = sh.length - 1 - i;
  if (steps >= 1 && (steps >= 3 || sh[i].v >= 20)) { events.push({ t: sh[i].t / 1000, house: yard.owner, kind: "cy_sold" }); continue; }
  const after = (o: (typeof tracks)[number], within: number) => o !== yard && o.samples.length > 0 && o.samples[0].t >= endT - 1500 && o.samples[0].t <= endT + within;
  if (tracks.some((o) => o.name === "FACT" && o.owner !== yard.owner && owners.includes(o.owner) && after(o, 3000) && near(o.samples[0], spot, 1)))
    { events.push({ t: endT / 1000, house: yard.owner, kind: "cy_captured" }); continue; }
  if (tracks.some((o) => o.name === "MCV" && o.owner === yard.owner && after(o, 3000) && near(o.samples[0], spot, 3)))
    { events.push({ t: endT / 1000, house: yard.owner, kind: "cy_packed" }); continue; }
  if (tracks.some((o) => BLAST.has(o.name) && after(o, 2000) && near(o.samples[0], spot, 3)))
    events.push({ t: endT / 1000, house: yard.owner, kind: "cy_lost" });
}
events.sort((a, b) => a.t - b.t);
// Remastered's replay clock reads 0:00 when the last player finished loading (input 0x7f/1),
// several seconds into the recording; frames and events here are recording time.
// Every credit reading per player as flat [ms, credits, ms, credits, ...], changes only,
// so the overlay can show the balance at the exact moment rather than per frame.
const creditSeries = owners.map((o) => {
  const side = sideOf.get(o), out: number[] = [];
  for (const c of credits) {
    if (c.side !== side) continue;
    const v = Math.max(0, Math.round(c.credits));
    if (out.length && out[out.length - 1] === v) continue;
    out.push(c.t, v);
  }
  return out;
});
return { game, gameKnown, map: info.mapName, durationMs: info.durationMilliseconds, matchStartMs: loadingDone, stepMs: STEP_MS, players, frames, events, creditSeries,
  sideToOwner: [...sideOf].map(([owner, side]) => [side, owner] as [number, number]), sidesFromData: orders.sideToOwner.size, sidesData: [...orders.sideToOwner] as [number, number][],
  typesData: [...orders.sideToOwner].flatMap(([sd, ow]) => [...typeSide].filter(([, s2]) => s2 === sd).map(([type]) => [type, ow] as [number, number])) };
}

if (process.argv[1]?.endsWith("timeline.mts")) {
  const [file, out] = process.argv.slice(2);
  const t = await buildTimeline(file);
  writeFileSync(out, JSON.stringify(t));
  console.log(`${t.map}: ${t.frames.length} s, events ${JSON.stringify(t.events)}`);
}
