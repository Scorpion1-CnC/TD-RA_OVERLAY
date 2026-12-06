// cameos.mjs <RemasteredDataDir> <outDir>
// Cuts the TD build icons out of the player's own MT_COMMANDBAR_COMMON atlas
// (never shipped: EA art stays on the player's PC) and writes <ASSET>.png at half size.
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { readMeg } from "./meg.mjs";

// Red Alert: asset name -> BUILDICON_RA_<name>
export const ICON_FOR_RA = {
  E1: "RIFLEINFANTRY", E2: "GRENADIER", E3: "ROCKETSOLDIER", E4: "FLAMETHROWER", E6: "ENGINEER", E7: "TANYA", SPY: "SPY", THF: "THIEF",
  MEDI: "MEDIC", MECH: "MECHANIC", SHOK: "SHOCKTROOPER", DOG: "ATTACKDOG",
  "1TNK": "LIGHTTANK", "2TNK": "MEDIUMTANK", "3TNK": "HEAVYTANK", "4TNK": "MAMMOTHTANK", V2RL: "V2ROCKET", ARTY: "ARTILLERY", APC: "APC",
  HARV: "ORETRUCK", MCV: "MCV", JEEP: "RANGER", MNLY: "MINELAYER", MRJ: "RADARJAMMER", MGG: "MOBILIEGAPGEN", TTNK: "TESLATANK",
  CTNK: "CHRONOTANK", QTNK: "MADTANK", DTRK: "DEMOTRUCK", TRUK: "SUPPLYTRUCK", STNK: "PHASETRANSPORT",
  HELI: "LONGBOW", HIND: "HIND", TRAN: "CHINOOK", MIG: "MIG", YAK: "YAK", BADR: "BADGER", U2: "SPYPLANE",
  SS: "SUBMARINE", DD: "DESTROYER", CA: "CRUISER", PT: "GUNBOAT", LST: "TRANSPORT", MSUB: "MISSILESUB", CARR: "HELICARRIER",
  FACT: "CONYARD", POWR: "POWERPLANT", APWR: "ADVPOWER", PROC: "REFINERY", SILO: "SILO", TENT: "ALLIEDBARRACKS", BARR: "SOVIETBARRACKS",
  WEAP: "WARFACTORY", AFLD: "AIRFIELD", HPAD: "HELIPAD", FIX: "SERVICEDEPOT", DOME: "RADARDOME", ATEK: "ALLIEDTECHCENTER",
  STEK: "SOVIETTECHCENTER", SPEN: "SUBPEN", SYRD: "NAVALYARD", IRON: "IRONCURTAIN", PDOX: "CHRONOSPHERE", MSLO: "MISSILESILO",
  GAP: "GAPGENERATOR", PBOX: "PILLBOX", HBOX: "CAMOPILLBOX", TSLA: "TESLACOIL", GUN: "TURRET", AGUN: "AAGUN", SAM: "SAMSITE",
  FTUR: "FLAMETOWER", KENN: "KENNEL",
};

export const ICON_FOR = {
  E1: "MINIGUNNER", E2: "GRENADIER", E3: "ROCKETSOLDIER", E4: "FLAMETHROWER", E5: "CHEMWARRIOR", E6: "ENGINEER", RMBO: "COMMANDO",
  BGGY: "NODBUGGY", BIKE: "RECONBIKE", JEEP: "JEEP", LTNK: "LIGHTTANK", MTNK: "MEDIUMTANK", HTNK: "MAMMOTHTANK", FTNK: "FLAMETANK",
  STNK: "STEALTHTANK", ARTY: "ARTILLERY", MSAM: "ROCKETLAUNCHER", MLRS: "SSMLAUNCHER", APC: "APC", HARV: "HARVESTER", MCV: "MCV",
  HELI: "APACHE", ORCA: "ORCA", TRAN: "CHINOOK", BOAT: "GUNBOAT",
  FACT: "CONYARD", NUKE: "POWERPLANT", NUK2: "ADVPOWERPLANT", PROC: "REFINERY", SILO: "SILO", PYLE: "BARRACKS", HAND: "HANDOFNOD",
  WEAP: "WEAPONSFACTORY", AFLD: "AIRSTRIP", HPAD: "HELIPAD", FIX: "REPAIRFACILITY", HQ: "COMMCENTER", EYE: "ADVCOMMCTR",
  TMPL: "TEMPLEOFNOD", GTWR: "GUARDTOWER", ATWR: "ADVGUARDTOWER", GUN: "TURRET", SAM: "SAMSITE", OBLI: "OBELISK",
};

function parseMtd(b) {
  let p = 4; const count = b.readUInt32LE(p); p += 4;
  const out = new Map();
  for (let i = 0; i < count && p < b.length; i++) {
    const n = b.readUInt32LE(p); p += 4;
    const name = b.toString("latin1", p, p + n).replace(/\0.*$/, ""); p += n;
    const [x, y, w, h] = [0, 1, 2, 3].map((k) => b.readUInt32LE(p + k * 4)); p += 32 + 1;
    out.set(name.toUpperCase(), { x, y, w, h });
  }
  return out;
}

function crc32(buf) { let c, crc = ~0; for (const v of buf) { c = (crc ^ v) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; crc = (crc >>> 8) ^ c; } return ~crc >>> 0; }
function png(w, h, rgba) {
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

// game "logos": faction logos for the intro screen, full size
const LOGOS = { GDI: "UI_SIDEBAR_FACTIONLOGO_GDI", NOD: "UI_SIDEBAR_FACTIONLOGO_NOD", ALLIES: "UI_SIDEBAR_FACTIONLOGO_ALLIES", SOVIET: "UI_SIDEBAR_FACTIONLOGO_SOVIET" };

// Writes <outDir>/<ASSET>.png for game "td" | "ra" | "logos"; returns how many were written.
export function extractIcons(dataDir, outDir, game = "td", log = console.log) {
const table = game === "logos" ? LOGOS : game === "ra" ? ICON_FOR_RA : ICON_FOR, prefix = game === "logos" ? "" : game === "ra" ? "BUILDICON_RA_" : "BUILDICON_TD_";
const halve = game !== "logos";
fs.mkdirSync(outDir, { recursive: true });
const meg = readMeg(path.join(dataDir, "TEXTURES_SRGB.MEG"));
const find = (n) => meg.files.find((f) => f.name.toUpperCase().endsWith(n));
const rects = parseMtd(meg.get(find("MT_COMMANDBAR_COMMON.MTD")));
const tgaFile = find("MT_COMMANDBAR_COMMON.TGA");
const head = Buffer.alloc(18); fs.readSync(meg.fd, head, 0, 18, tgaFile.start);
const [type, W, H, bpp, desc] = [head[2], head.readUInt16LE(12), head.readUInt16LE(14), head[16], head[17]];
if (type !== 2 || bpp !== 32) throw new Error(`atlas TGA type ${type} bpp ${bpp}: not handled`);
const topDown = (desc & 0x20) !== 0;
const pixStart = tgaFile.start + 18 + head[0];
let n = 0;
for (const [asset, icon] of Object.entries(table)) {
  const r = rects.get(`${prefix}${icon}.TGA`);
  if (!r) { log("missing " + icon); continue; }
  const row = Buffer.alloc(r.w * 4), full = Buffer.alloc(r.w * r.h * 4);
  for (let y = 0; y < r.h; y++) {
    const ay = topDown ? r.y + y : H - 1 - (r.y + y);
    fs.readSync(meg.fd, row, 0, row.length, pixStart + (ay * W + r.x) * 4);
    for (let x = 0; x < r.w; x++) { const s = x * 4, d = (y * r.w + x) * 4; full[d] = row[s + 2]; full[d + 1] = row[s + 1]; full[d + 2] = row[s]; full[d + 3] = row[s + 3]; }
  }
  if (!halve) { fs.writeFileSync(path.join(outDir, `${asset}.png`), png(r.w, r.h, full)); n++; continue; }
  const w = r.w >> 1, h = r.h >> 1, half = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 4; c++) {
    const at = (yy, xx) => full[((2 * y + yy) * r.w + 2 * x + xx) * 4 + c];
    half[(y * w + x) * 4 + c] = (at(0, 0) + at(0, 1) + at(1, 0) + at(1, 1) + 2) >> 2;
  }
  fs.writeFileSync(path.join(outDir, `${asset}.png`), png(w, h, half)); n++;
}
fs.closeSync(meg.fd);
return n;
}

// CLI: cameos.mjs <RemasteredDataDir> <outDir> [td|ra|logos]
if (process.argv[1]?.endsWith("cameos.mjs")) {
  const [, , dataDir, outDir, game] = process.argv;
  console.log(`wrote ${extractIcons(dataDir, outDir, game)} images to ${outDir}`);
}
