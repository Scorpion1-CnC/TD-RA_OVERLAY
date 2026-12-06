// Where Command & Conquer Remastered is installed.
// Setup writes config.json { "remastered": "<folder>" } in the install folder (one level above
// this file's folder); TD_REMASTERED overrides it; otherwise Steam's default folder.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
export const INSTALL_ROOT = path.resolve(here, "..");
function fromConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(INSTALL_ROOT, "config.json"), "utf8").replace(/^\uFEFF/, "")).remastered; } catch { return undefined; }
}
export const REMASTERED = process.env.TD_REMASTERED || fromConfig() || "C:/Program Files (x86)/Steam/steamapps/common/CnCRemastered";
export const DATA_DIR = path.join(REMASTERED, "Data");
