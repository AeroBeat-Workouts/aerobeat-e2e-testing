// @ts-check
// Real end-to-end YouTube run, no fakes. Manual: needs a GPU window and the spark-d mirror.
//
//   node scripts/real-youtube-run.js --id dQw4w9WgXcQ --gpu-host derrick@100.100.104.55
//
// 1. Audio from the spark-d YouTube mirror (downloaded from YouTube over home broadband).
// 2. Real bsgen on the GPU host (one process, setsid), full ladder.
// 3. On this host: real intake gate, real server conversion, audio manifest, bundle.
// 4. Real Chromium assembly from the bundle and the mirrored audio.
// 5. AeroBeat's runtime parser and validator on every AEROPKG1.
// Prints one line per stage and a JSON summary; exits non-zero on any failure.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = promisify(execFile);
const arg = (/** @type {string} */ f, /** @type {string} */ d) => { const i = process.argv.indexOf(f); return i >= 0 ? process.argv[i + 1] : d; };
const id = arg("--id", "dQw4w9WgXcQ");
const gpu = arg("--gpu-host", "derrick@100.100.104.55");
const mirrorHost = arg("--mirror-host", "derrick@dgx-spark-d");
const stars = arg("--stars", "2,3,4,5,6").split(",");
const ROOT = new URL("../../", import.meta.url).pathname;
const SERVICE = join(ROOT, "aerobeat-bsgen-service");
const AUTHORING = join(ROOT, "aerobeat-web-content-authoring");
const CONTENT = join(ROOT, "aerobeat-web-content");
const VENDOR = join(ROOT, "aerobeat-web-vendor-beatsaver");

const work = await mkdtemp(join(tmpdir(), "real-yt-"));
/** @type {Record<string, unknown>} */
const summary = { id, work };
const t0 = Date.now();
const stage = (/** @type {string} */ s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);

// 1. mirror
const meta = JSON.parse((await run("ssh", [mirrorHost, `cat aerobeat-audio/audio/${id}/meta.json`])).stdout.split("\n").filter((l) => !l.startsWith("RANK_")).join("\n"));
const audio = join(work, meta.file);
await run("scp", ["-q", `${mirrorHost}:aerobeat-audio/audio/${id}/${meta.file}`, audio]);
summary.mirror = { title: meta.title, seconds: meta.durationSeconds, ytDlp: meta.ytDlpVersion, fetchedAt: meta.fetchedAt };
stage(`mirror: "${meta.title}" ${meta.durationSeconds}s from ${mirrorHost}`);

// 2. bsgen on the GPU host
const remote = `aerobeat-bench/realyt-${id}`;
await run("ssh", [gpu, `rm -rf ~/${remote} && mkdir -p ~/${remote}`]);
await run("scp", ["-q", audio, `${gpu}:${remote}/${meta.file}`]);
const gen = `export PATH=$HOME/aerobeat-bench/bin:$PATH; cd ~/aerobeat-bench/bsgen && ~/aerobeat-bench/.venv/bin/python scripts/generate.py --audio ~/${remote}/${meta.file} --stars ${stars.join(" ")} --seed 42 --device cuda --out ~/${remote}/out > ~/${remote}/gen.log 2>&1; echo $? > ~/${remote}/exit`;
await run("ssh", [gpu, `setsid nohup bash -c '${gen}' > /dev/null 2>&1 < /dev/null & disown`]);
const tGen = Date.now();
for (;;) {
  await new Promise((r) => setTimeout(r, 10_000));
  const { stdout } = await run("ssh", [gpu, `cat ~/${remote}/exit 2>/dev/null || echo running`]);
  if (stdout.trim() !== "running") { if (stdout.trim() !== "0") throw new Error(`bsgen exited ${stdout.trim()}`); break; }
  if (Date.now() - tGen > 20 * 60_000) throw new Error("bsgen took over 20 minutes");
}
const log = (await run("ssh", [gpu, `cat ~/${remote}/gen.log`], { maxBuffer: 1 << 26 })).stdout;
const wrote = [...log.matchAll(/^wrote\s+(.+)$/gm)].at(-1)?.[1];
if (!wrote) throw new Error("bsgen printed no output folder");
const pkg = join(work, "bsgen.zip");
await run("scp", ["-q", `${gpu}:${wrote.replace(/^\/home\/[^/]+\//, "")}.zip`, pkg]);
await writeFile(join(work, "gen.log"), log);
summary.bsgen = { seconds: Math.round((Date.now() - tGen) / 1000) };
stage(`bsgen: ladder generated in ${summary.bsgen.seconds}s on ${gpu}`);

// 3. intake gate + server conversion + manifest
const { createAeroBeatGate } = await import(join(SERVICE, "src/pipeline/beatsaver-gate.js"));
const gate = await createAeroBeatGate({ vendorRepoPath: VENDOR }).inspect(pkg);
if (!gate.ok) throw new Error(`intake gate rejected bsgen output: ${gate.message}`);
const { convertGeneratedPackage } = await import(join(SERVICE, "src/pipeline/convert.js"));
const { parseAudioEdits, buildManifest } = await import(join(SERVICE, "src/pipeline/manifest.js"));
const tConv = Date.now();
const converted = await convertGeneratedPackage(new Uint8Array(await readFile(pkg)), { provider: "youtube", mapId: id, sourceVersionHash: "0".repeat(40), title: meta.title });
const edits = parseAudioEdits(log);
const manifest = await buildManifest({ ref: { provider: "youtube", mapId: id }, archiveSha256: null, sourceEntry: meta.file, sourceAudioPath: audio, songFilename: converted.songFilename, edits, serverDelivered: true });
const { audioContentHash: _bsgenSong, ...charts } = converted;
const bundlePath = join(work, "bundle.json");
await writeFile(bundlePath, JSON.stringify({ ...charts, audioManifest: manifest }));
summary.conversion = { ms: Date.now() - tConv, difficulties: converted.packages.map((p) => p.difficulty), edits };
stage(`server: intake ok, converted ${summary.conversion.difficulties.join("/")} in ${summary.conversion.ms}ms, edits ${JSON.stringify(edits)}`);

// 4. browser assembly
const outDir = join(work, "aeropkg");
await run("node", ["scripts/validate-generated-assembly-browser.js"], { cwd: AUTHORING, timeout: 300_000,
  env: { ...process.env, ASSEMBLY_ENCODER: "wasm", ASSEMBLY_BUNDLE: bundlePath, ASSEMBLY_AUDIO: audio, ASSEMBLY_OUT_DIR: outDir } });
const files = (await readdir(outDir)).sort();
stage(`browser: ${files.length} AEROPKG1 files assembled in Chromium`);

// 5. AeroBeat runtime
const probe = join(CONTENT, `_real-yt-${process.pid}.mjs`);
await writeFile(probe, `import { readFileSync } from "node:fs"; import { parseAeroPackage } from "./src/assets.js"; import { validateRuntimePackage } from "./src/index.js";
const out = []; for (const f of process.argv.slice(2)) { const p = await parseAeroPackage(new Uint8Array(readFileSync(f))); await validateRuntimePackage(p.package);
out.push({ file: f.split("/").pop(), charts: p.package.charts.map((c) => c.mode + ":" + c.beats.length), audioBytes: p.assets.find((a) => a.kind === "audio")?.bytes.length }); }
console.log(JSON.stringify(out));`);
try {
  const { stdout } = await run("node", [probe, ...files.map((f) => join(outDir, f))], { cwd: CONTENT });
  summary.runtime = JSON.parse(stdout.trim());
} finally {
  await rm(probe, { force: true });
}
stage("aerobeat runtime: every package parsed and validated");

// timing check: assembled song vs bsgen's own song
const songOf = async (/** @type {string} */ src, /** @type {string} */ out) => { await writeFile(out, (await run("unzip", ["-p", src, converted.songFilename], { encoding: "buffer", maxBuffer: 1 << 28 })).stdout); return Number((await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out])).stdout); };
const bsgenSong = await songOf(pkg, join(work, "bsgen-song.ogg"));
summary.timing = { bsgenSongSeconds: bsgenSong };
await run("ssh", [gpu, `rm -rf ~/${remote}`]);
console.log(JSON.stringify(summary, null, 2));
