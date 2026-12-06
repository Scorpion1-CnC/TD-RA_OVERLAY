// teamcolors.mjs [CONFIG.MEG] -> EA's colour for each lobby colour (MULTI1..MULTI6).
// Uses each colour class's RadarMapColor (the swatch EA gives that player on the radar),
// read from CONFIG.MEG.original when present, so a recoloured install still shows EA's
// colours (QM: MULTI1 yellow, MULTI2 blue). Lobby colour n = MULTI(n+1).
import fs from "node:fs";
import { readMeg } from "./meg.mjs";
import path from "node:path";
import { DATA_DIR } from "./paths.mjs";
export const DEFAULT_MEG = path.join(DATA_DIR, "CONFIG.MEG");
// game "ra" reads CNCRATEAMCOLORS.XML (RA has 8 lobby colours), else CNCTDTEAMCOLORS.XML.
export function teamColors(megPath = DEFAULT_MEG, game = "td") {
  if (fs.existsSync(megPath + ".original")) megPath += ".original";
  const m = readMeg(megPath);
  const xml = m.get(m.files.find((f) => f.name.toUpperCase().endsWith(game === "ra" ? "CNCRATEAMCOLORS.XML" : "CNCTDTEAMCOLORS.XML"))).toString("latin1");
  const out = {};
  for (const [, name, body] of xml.matchAll(/<TeamColorTypeClass Name="([^"]+)"[^>]*>([\s\S]*?)<\/TeamColorTypeClass>/g)) {
    const c = body.match(/<RadarMapColor>\s*<R>([-\d.]+)<\/R>\s*<G>([-\d.]+)<\/G>\s*<B>([-\d.]+)<\/B>/);
    if (c) out[name] = "#" + c.slice(1).map((v) => Math.round(Math.max(0, Math.min(1, +v)) * 255).toString(16).padStart(2, "0")).join("");
  }
  return out;
}
if (process.argv[1].endsWith("teamcolors.mjs")) console.log(teamColors(process.argv[2] || DEFAULT_MEG, process.argv[3]));
