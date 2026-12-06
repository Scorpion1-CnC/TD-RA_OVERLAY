// Setup for the observer overlay: finds Command & Conquer Remastered on this PC, copies the
// unit icons and faction logos out of YOUR install (no EA art is shipped with the overlay),
// and remembers the game folder in config.json.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { execFileSync } from "node:child_process";
import { extractIcons } from "./cameos.mjs";
import { INSTALL_ROOT } from "./paths.mjs";

const isGame = (dir) => !!dir && fs.existsSync(path.join(dir, "Data", "TEXTURES_SRGB.MEG")) && fs.existsSync(path.join(dir, "ClientG.exe"));

function steamLibraries() {
  const roots = new Set(["C:/Program Files (x86)/Steam"]);
  for (const key of ["HKCU\\Software\\Valve\\Steam", "HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam"]) {
    try {
      const out = execFileSync("reg", ["query", key], { encoding: "utf8", windowsHide: true });
      const m = out.match(/(?:SteamPath|InstallPath)\s+REG_SZ\s+(.+)/g) ?? [];
      for (const line of m) roots.add(line.replace(/.*REG_SZ\s+/, "").trim());
    } catch {}
  }
  const libs = new Set();
  for (const root of roots) {
    libs.add(root);
    try {
      const vdf = fs.readFileSync(path.join(root, "steamapps", "libraryfolders.vdf"), "utf8");
      for (const [, p] of vdf.matchAll(/"path"\s+"([^"]+)"/g)) libs.add(p.replace(/\\\\/g, "\\"));
    } catch {}
  }
  return [...libs].map((l) => path.join(l, "steamapps", "common", "CnCRemastered"));
}

function candidates() {
  const list = [];
  try { const c = JSON.parse(fs.readFileSync(path.join(INSTALL_ROOT, "config.json"), "utf8").replace(/^\uFEFF/, "")); if (c.remastered) list.push(c.remastered); } catch {}
  list.push(...steamLibraries());
  for (const drive of ["C", "D", "E", "F"]) {
    list.push(`${drive}:/Program Files/EA Games/Command and Conquer Remastered Collection`,
              `${drive}:/Program Files (x86)/Origin Games/Command and Conquer Remastered Collection`,
              `${drive}:/SteamLibrary/steamapps/common/CnCRemastered`, `${drive}:/Games/CnCRemastered`);
  }
  return list;
}

async function main() {
  console.log("TD / RA Observer Overlay - setup\n");
  let game = candidates().find(isGame);
  if (game) console.log("Found Command & Conquer Remastered:\n  " + game + "\n");
  else {
    console.log("Could not find Command & Conquer Remastered by itself.");
    console.log("In Steam: right-click the game > Manage > Browse local files, copy that folder's path and paste it here.\n");
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    for (;;) {
      const answer = (await rl.question("Remastered folder: ")).trim().replace(/^"|"$/g, "");
      if (isGame(answer)) { game = answer; break; }
      console.log("  That folder has no ClientG.exe / Data\\TEXTURES_SRGB.MEG - try again.");
    }
    rl.close();
  }
  const data = path.join(game, "Data"), web = path.join(INSTALL_ROOT, "web");
  console.log("Copying unit icons and faction logos from your install...");
  const td = extractIcons(data, path.join(web, "cameos"), "td", () => {});
  const ra = extractIcons(data, path.join(web, "cameos-ra"), "ra", () => {});
  const logos = extractIcons(data, path.join(web, "logos"), "logos", () => {});
  console.log(`  ${td} Tiberian Dawn icons, ${ra} Red Alert icons, ${logos} faction logos`);
  fs.writeFileSync(path.join(INSTALL_ROOT, "config.json"), JSON.stringify({ remastered: game }, null, 2));
  console.log("\nSetup done. Start the overlay with \"Start Overlay.cmd\".");
}

main().catch((e) => { console.error("\nSetup failed: " + (e?.message ?? e)); process.exitCode = 1; });
