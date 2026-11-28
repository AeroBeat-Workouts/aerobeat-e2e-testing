// @ts-check
// Guard that this repo does not reach for AWS or the network in unit tests.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const BANNED = ["@aws" + "-sdk/", "aws" + "-sdk"];
let bad = 0;

async function walk(dir) {
  let entries = [];
  try { entries = await readdir(join(ROOT, dir), { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name === "node_modules") continue;
    const rel = join(dir, e.name);
    if (rel === "scripts/check-imports.js") continue;
    if (e.isDirectory()) { await walk(rel); continue; }
    if (!e.name.endsWith(".js")) continue;
    const src = await readFile(join(ROOT, rel), "utf8");
    for (const b of BANNED) {
      if (src.includes(b)) { console.error(`${rel}: imports "${b}" - product test code must not depend on AWS`); bad += 1; }
    }
  }
}
await walk("src");
await walk("test");
await walk("scripts");
if (bad) { console.error(`\n${bad} import violation(s)`); process.exit(1); }
console.log("imports ok");
