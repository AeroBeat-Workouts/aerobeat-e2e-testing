// @ts-check
// End-to-end: server-converted charts -> browser assembly (real Chromium) -> AeroBeat's
// runtime parser and validator. The standard path for every provider.
//
// The pipeline runs for real (conversion, validation, storage) on a real bsgen
// fixture; only the GPU step is replaced by that fixture.

import assert from "node:assert/strict";
import { suite, test } from "../../scripts/run-tests.js";
import { mkdtemp, mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { writeFakePackage } from "../../../aerobeat-bsgen-service/test/helpers/fake-package.js";

const run = promisify(execFile);
const S = (p) => new URL(`../../../aerobeat-bsgen-service/src/${p}`, import.meta.url).href;
const AUTHORING = new URL("../../../aerobeat-web-content-authoring/", import.meta.url).pathname;
const CONTENT = new URL("../../../aerobeat-web-content/", import.meta.url).pathname;

suite("server-converted charts import into AeroBeat");

test("bundle from the service, assembled in Chromium, parses and validates in the AeroBeat runtime", async () => {
  const root = await mkdtemp(join(tmpdir(), "aerobeat-convimport-"));
  const original = join(root, "upload.ogg");
  await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=20", "-c:a", "libvorbis", "-q:a", "6", original]);

  const { createLocalBlobStore } = await import(S("local/blob-store.js"));
  const { createLocalCatalogStore } = await import(S("local/catalog-store.js"));
  const { createLocalQueueStore } = await import(S("local/queue-store.js"));
  const { createPipeline } = await import(S("pipeline/generate.js"));
  const provider = {
    async resolve(ref) { return { ref, title: "Upload", artist: "Me", bpm: null, durationSeconds: 20, difficulties: [], archiveDigest: createHash("sha256").update(await readFile(original)).digest("hex") }; },
    async audio() { return { path: original, kind: "audio", sha256: "", async dispose() {} }; },
  };
  const pipeline = createPipeline({
    blobs: createLocalBlobStore({ root: join(root, "b") }), catalog: createLocalCatalogStore({ root: join(root, "c") }), queue: createLocalQueueStore({ root: join(root, "q") }),
    compute: {
      async run() { await mkdir(join(root, "out"), { recursive: true }); return { packagePath: await writeFakePackage(join(root, "out"), "p"), log: "song: starts at 0.10 s; 1.90 s of silence put before it, so the map doesn't start at once", elapsedMs: 1, bsgenVersion: "1.5.3" }; },
      async capacity() { return { available: true, devices: 1 }; }, async weightsHash() { return "a".repeat(64); },
    },
    providers: { upload: provider }, gate: { async inspect() { return { ok: true, manifest: {} }; } },
    workDir: join(root, "w"), converter: { converterVersion: "1.0.0", profileHash: "e2e" },
  });
  const { record } = await pipeline.generate({ provider: "upload", mapId: "my-song" }, { bsgenVersion: "1.5.3", weightsHash: "a".repeat(64), stars: [2, 3], seed: 42 });
  const bundlePath = join(root, "bundle.json");
  await writeFile(bundlePath, /** @type {Uint8Array} */ (await pipeline.fetchPackage(record)));

  const outDir = join(root, "aeropkg");
  await run("node", ["scripts/validate-generated-assembly-browser.js"], { cwd: AUTHORING, timeout: 180_000,
    env: { ...process.env, ASSEMBLY_ENCODER: "wasm", ASSEMBLY_BUNDLE: bundlePath, ASSEMBLY_AUDIO: original, ASSEMBLY_OUT_DIR: outDir } });
  const files = (await readdir(outDir)).sort();
  assert.equal(files.length, 2, `one AEROPKG1 per difficulty: ${files.join(", ")}`);

  const probe = join(CONTENT, `_e2e-probe-${process.pid}.mjs`);
  await writeFile(probe, `import { readFileSync } from "node:fs"; import { parseAeroPackage } from "./src/assets.js"; import { validateRuntimePackage } from "./src/index.js";
const out = []; for (const f of process.argv.slice(2)) { const p = await parseAeroPackage(new Uint8Array(readFileSync(f))); await validateRuntimePackage(p.package);
out.push({ modes: p.package.charts.map((c) => c.mode), beats: p.package.charts.reduce((n, c) => n + c.beats.length, 0), audio: p.assets.filter((a) => a.kind === "audio").length }); }
console.log(JSON.stringify(out));`);
  try {
    const { stdout } = await run("node", [probe, ...files.map((f) => join(outDir, f))], { cwd: CONTENT });
    const parsed = JSON.parse(stdout.trim());
    for (const p of parsed) {
      assert.ok(p.modes.includes("flow") && p.modes.includes("boxing"));
      assert.ok(p.beats > 0, "charts have beats");
      assert.equal(p.audio, 1, "the athlete's song is the only audio asset");
    }
  } finally {
    await (await import("node:fs/promises")).rm(probe, { force: true });
  }
});
