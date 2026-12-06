// meg.mjs list <file.meg> [filter]   |   meg.mjs get <file.meg> <name> <out>
import fs from "node:fs";
export function readMeg(path) {
  const fd = fs.openSync(path, "r");
  const head = Buffer.alloc(24); fs.readSync(fd, head, 0, 24, 0);
  let numNames, numFiles, pos;
  if (head.readUInt32LE(0) === 0xffffffff) { numNames = head.readUInt32LE(12); numFiles = head.readUInt32LE(16); pos = 24; }
  else { numNames = head.readUInt32LE(0); numFiles = head.readUInt32LE(4); pos = 8; }
  const big = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 64 << 20)); fs.readSync(fd, big, 0, big.length, 0);
  const names = [];
  for (let i = 0; i < numNames; i++) { const n = big.readUInt16LE(pos); names.push(big.toString("latin1", pos + 2, pos + 2 + n)); pos += 2 + n; }
  const files = [];
  for (let i = 0; i < numFiles; i++) {
    const r = pos + i * 20;
    files.push({ size: big.readUInt32LE(r + 10), start: big.readUInt32LE(r + 14), name: names[big.readUInt16LE(r + 18)] });
  }
  return { fd, files, get(f) { const b = Buffer.alloc(f.size); fs.readSync(fd, b, 0, f.size, f.start); return b; } };
}
if (process.argv[1].endsWith("meg.mjs")) {
  const [, , cmd, file, a, b] = process.argv;
  const m = readMeg(file);
  if (cmd === "list") for (const f of m.files) { if (!a || new RegExp(a, "i").test(f.name)) console.log(f.size, f.name); }
  if (cmd === "get") { const f = m.files.find((x) => x.name.toUpperCase() === a.toUpperCase()); fs.writeFileSync(b, m.get(f)); console.log("wrote", b, f.size); }
}
