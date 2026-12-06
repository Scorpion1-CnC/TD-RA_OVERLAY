// build-native.mjs: builds the four helper programs with the Microsoft C++ compiler (MSVC).
//   node tools/build-native.mjs      ->  tdoverlay.exe, tdclock.exe, tdstream.exe, tdnames.exe
// Used by the GitHub Actions build and locally. Each program gets a version resource
// (product name + version from package.json), which code signing requires.
// The WebView2 SDK (BSD licence) is fetched from nuget.org when it is missing, pinned by hash.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const build = path.join(root, "build");
fs.mkdirSync(build, { recursive: true });
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const PRODUCT = pkg.productName;
const version = pkg.version;                                   // "1.2.3"
const v4 = [...version.split(".").map((n) => parseInt(n, 10) || 0), 0, 0, 0].slice(0, 4).join(",");

// 1. WebView2 SDK (only tdoverlay needs it)
const WV2_VERSION = "1.0.4370.26";
const WV2_SHA256 = "1c0dacac84b70109b3fd42f90c53a0ba942abc3a87590d7a4e0ccd86e4a06cf4";
const wv2 = path.join(root, "sdk", "webview2");
if (!fs.existsSync(path.join(wv2, "pkg", "build", "native", "include", "WebView2.h"))) {
  fs.mkdirSync(wv2, { recursive: true });
  const zip = path.join(wv2, "wv2.zip");
  let buf;
  if (fs.existsSync(zip)) buf = fs.readFileSync(zip);           // fetched before
  else {
    const url = `https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/${WV2_VERSION}`;
    console.log("fetching", url);
    const r = await fetch(url);
    if (!r.ok) throw new Error(`WebView2 SDK download failed: ${r.status}`);
    buf = Buffer.from(await r.arrayBuffer());
  }
  const sha = crypto.createHash("sha256").update(buf).digest("hex");
  if (sha !== WV2_SHA256) throw new Error(`WebView2 SDK hash mismatch: ${sha}`);
  fs.writeFileSync(path.join(wv2, "wv2.zip"), buf);
  fs.mkdirSync(path.join(wv2, "pkg"), { recursive: true });
  execFileSync(path.join(process.env.SystemRoot ?? "C:/Windows", "System32", "tar.exe"), ["-xf", path.join(wv2, "wv2.zip"), "-C", path.join(wv2, "pkg")], { stdio: "inherit" });
}

// 2. version resources
const programs = [
  { name: "tdoverlay", desc: "See-through overlay window over C&C Remastered", flags: "/DUNICODE /D_UNICODE", link: "/SUBSYSTEM:WINDOWS" },
  { name: "tdclock", desc: "Reads the replay clock shown by C&C Remastered (read-only)" },
  { name: "tdstream", desc: "Picks up live observer data from C&C Remastered (read-only)" },
  { name: "tdnames", desc: "Reads player names shown by C&C Remastered (read-only)" },
];
const rcString = (s) => s.replace(/"/g, '""');
for (const p of programs) {
  fs.writeFileSync(path.join(build, `${p.name}.rc`), `#include <winver.h>
VS_VERSION_INFO VERSIONINFO
FILEVERSION ${v4}
PRODUCTVERSION ${v4}
FILEFLAGSMASK 0x3fL
FILEFLAGS 0x0L
FILEOS VOS_NT_WINDOWS32
FILETYPE VFT_APP
FILESUBTYPE 0x0L
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904b0"
    BEGIN
      VALUE "CompanyName", "${rcString(PRODUCT)} contributors"
      VALUE "FileDescription", "${rcString(p.desc)}"
      VALUE "FileVersion", "${version}"
      VALUE "InternalName", "${p.name}"
      VALUE "LegalCopyright", "MIT licence"
      VALUE "OriginalFilename", "${p.name}.exe"
      VALUE "ProductName", "${rcString(PRODUCT)}"
      VALUE "ProductVersion", "${version}"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x409, 1200
  END
END
`);
}

// 3. compile (one cmd session with the MSVC environment)
const vswhere = path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft Visual Studio", "Installer", "vswhere.exe");
const vs = execFileSync(vswhere, ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"], { encoding: "utf8" }).trim();
if (!vs) throw new Error("Visual Studio with the C++ tools was not found");
const lines = ["@echo off", `call "${path.join(vs, "VC", "Auxiliary", "Build", "vcvars64.bat")}" >nul || exit /b 1`, `cd /d "${root}"`];
for (const p of programs) {
  lines.push(`rc /nologo /fo build\\${p.name}.res build\\${p.name}.rc || exit /b 1`);
  lines.push(`cl /nologo /O2 /EHsc /std:c++17 /W3 ${p.flags ?? ""} ${p.name}.cpp build\\${p.name}.res /Fo:build\\ /Fe:${p.name}.exe${p.link ? ` /link ${p.link}` : ""} || exit /b 1`);
}
fs.writeFileSync(path.join(build, "build.cmd"), lines.join("\r\n") + "\r\n");
execFileSync("cmd", ["/d", "/c", path.join(build, "build.cmd")], { stdio: "inherit" });
console.log(`built ${programs.map((p) => p.name + ".exe").join(", ")} (${PRODUCT} ${version})`);
