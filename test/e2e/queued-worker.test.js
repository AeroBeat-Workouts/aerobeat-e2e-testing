// @ts-check
// End-to-end: the queued path on the AWS stores (emulated). POST returns 202, a worker
// drains the queue, the job reports done, usage is charged once, and an upload goes
// all the way to the AeroBeat runtime. Skips loudly if the emulators are not running.

import assert from "node:assert/strict";
import { suite, test } from "../../scripts/run-tests.js";
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { writeFakePackage } from "../../../aerobeat-bsgen-service/test/helpers/fake-package.js";

const run = promisify(execFile);
const S = (p) => new URL(`../../../aerobeat-bsgen-service/src/${p}`, import.meta.url).href;
const AUTHORING = new URL("../../../aerobeat-web-content-authoring/", import.meta.url).pathname;
const CONTENT = new URL("../../../aerobeat-web-content/", import.meta.url).pathname;
const EMU = { s3: process.env.S3_ENDPOINT ?? "http://127.0.0.1:19090", ddb: process.env.DDB_ENDPOINT ?? "http://127.0.0.1:18000" };
const up = async (u) => { try { await fetch(u, { signal: AbortSignal.timeout(2000) }); return true; } catch { return false; } };
const emulators = (await up(EMU.s3)) && (await up(EMU.ddb));

suite("queued worker path on AWS stores (emulated)");

test(emulators ? "upload -> 202 -> worker -> done -> wasm assembly -> AeroBeat runtime" : "SKIPPED: S3/DynamoDB emulators not running", async () => {
  if (!emulators) return;
  const { createAwsStores } = await import(new URL("../../../aerobeat-vendor-aws/src/index.js", import.meta.url).href);
  const creds = { accessKeyId: "test", secretAccessKey: "test" };
  const id = randomUUID().slice(0, 8);
  const stores = await createAwsStores({
    bucket: "aerobeat-e2e", createBucket: true,
    tables: { catalog: `q-catalog-${id}`, queue: `q-queue-${id}`, takedowns: `q-takedowns-${id}`, usage: `q-usage-${id}` },
    s3: { endpoint: EMU.s3, region: "us-east-1", forcePathStyle: true, credentials: creds },
    dynamo: { endpoint: EMU.ddb, region: "us-east-1", credentials: creds },
  });
  const root = await mkdtemp(join(tmpdir(), "aerobeat-queued-"));
  const { createUploadProvider } = await import(S("providers/upload.js"));
  const { createPipeline } = await import(S("pipeline/generate.js"));
  const { createApi } = await import(S("api/handler.js"));
  const uploads = createUploadProvider({ root });
  const pipeline = createPipeline({
    blobs: stores.blobs, catalog: stores.catalog, queue: stores.queue, takedowns: stores.takedowns,
    compute: { async run() { return { packagePath: await writeFakePackage(join(root, "out"), "p"), log: "song: starts at 0.30 s; 1.70 s of silence put before it, so the map doesn't start at once", elapsedMs: 1, bsgenVersion: "1.5.3" }; },
      async capacity() { return { available: true, devices: 1 }; }, async weightsHash() { return "a".repeat(64); } },
    providers: { upload: uploads }, gate: { async inspect() { return { ok: true, manifest: {} }; } },
    workDir: join(root, "w"), converter: { converterVersion: "1.0.0", profileHash: "q" },
  });
  const api = createApi({ pipeline, uploads, usage: stores.usage, resolveIdentity: async (t) => (t ? { subject: t, tier: "free", verified: true } : null) });

  const song = join(root, "mine.ogg");
  await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=15", "-c:a", "libvorbis", "-q:a", "6", song]);
  const staged = await api.handle({ method: "POST", path: "/v1/uploads", query: { title: "My Track" }, headers: { authorization: "Bearer athlete" }, body: new Uint8Array(await readFile(song)) });
  assert.equal(staged.status, 201);
  const mapId = /** @type {any} */ (staged.body).mapId;
  const recipe = { bsgenVersion: "1.5.3", weightsHash: "a".repeat(64), stars: [2, 3], seed: 42 };
  const req = await api.handle({ method: "POST", path: "/v1/requests", headers: { authorization: "Bearer athlete" }, body: { provider: "upload", mapId, recipe } });
  assert.equal(req.status, 202);
  const jobId = /** @type {any} */ (req.body).jobId;
  assert.equal((await stores.usage.read("athlete")).coldToday, 1, "charged once, in DynamoDB");

  const done = await pipeline.processNext({ leaseMs: 60_000 });
  assert.equal(done?.ok, true, JSON.stringify(done));
  const status = /** @type {any} */ ((await api.handle({ method: "GET", path: `/v1/requests/${jobId}` })).body);
  assert.equal(status.state, "done");

  const pkg = await api.handle({ method: "GET", path: `/v1/maps/upload/${mapId}/package`, query: { stars: "2,3", bsgenVersion: "1.5.3", weightsHash: "a".repeat(64), seed: "42" } });
  assert.equal(pkg.status, 200);
  const bundlePath = join(root, "bundle.json");
  await writeFile(bundlePath, /** @type {Uint8Array} */ (pkg.body));
  const outDir = join(root, "aeropkg");
  await run("node", ["scripts/validate-generated-assembly-browser.js"], { cwd: AUTHORING, timeout: 240_000,
    env: { ...process.env, ASSEMBLY_ENCODER: "wasm", ASSEMBLY_BUNDLE: bundlePath, ASSEMBLY_AUDIO: song, ASSEMBLY_OUT_DIR: outDir } });
  const files = (await readdir(outDir)).map((f) => join(outDir, f));
  const probe = join(CONTENT, `_q-probe-${process.pid}.mjs`);
  await writeFile(probe, `import { readFileSync } from "node:fs"; import { parseAeroPackage } from "./src/assets.js"; import { validateRuntimePackage } from "./src/index.js";
for (const f of process.argv.slice(2)) { const p = await parseAeroPackage(new Uint8Array(readFileSync(f))); await validateRuntimePackage(p.package); } console.log("ok");`);
  try {
    assert.equal((await run("node", [probe, ...files], { cwd: CONTENT })).stdout.trim(), "ok");
  } finally { await rm(probe, { force: true }); }
  assert.equal(files.length, 2);
});
