// @ts-check
// End-to-end: the service's pipeline and API on the AWS vendor stores (S3 + DynamoDB),
// against local emulators. No real AWS. Skips loudly if emulators are not running.

import assert from "node:assert/strict";
import { suite, test } from "../../scripts/run-tests.js";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { writeFakePackage } from "../../../aerobeat-bsgen-service/test/helpers/fake-package.js";

const run = promisify(execFile);
const S = (p) => new URL(`../../../aerobeat-bsgen-service/src/${p}`, import.meta.url).href;
const EMU = { s3: process.env.S3_ENDPOINT ?? "http://127.0.0.1:19090", ddb: process.env.DDB_ENDPOINT ?? "http://127.0.0.1:18000" };
const up = async (u) => { try { await fetch(u, { signal: AbortSignal.timeout(2000) }); return true; } catch { return false; } };
const emulators = (await up(EMU.s3)) && (await up(EMU.ddb));

suite("pipeline and API on AWS stores (emulated)");

test(emulators ? "cold request, cache hit, package, takedown — all on S3 + DynamoDB" : "SKIPPED: S3/DynamoDB emulators not running", async () => {
  if (!emulators) return;
  const awsMod = new URL("../../../aerobeat-vendor-aws/src/index.js", import.meta.url).href;
  const { createAwsStores } = await import(awsMod);
  const creds = { accessKeyId: "test", secretAccessKey: "test" };
  const id = randomUUID().slice(0, 8);
  const stores = await createAwsStores({
    bucket: "aerobeat-e2e",
    createBucket: true,
    tables: { catalog: `e2e-catalog-${id}`, queue: `e2e-queue-${id}`, takedowns: `e2e-takedowns-${id}` },
    s3: { endpoint: EMU.s3, region: "us-east-1", forcePathStyle: true, credentials: creds },
    dynamo: { endpoint: EMU.ddb, region: "us-east-1", credentials: creds },
  });

  const root = await mkdtemp(join(tmpdir(), "aerobeat-aws-e2e-"));
  const { createPipeline } = await import(S("pipeline/generate.js"));
  const { createApi } = await import(S("api/handler.js"));
  let runs = 0;
  const provider = {
    async resolve(ref) { return { ref, title: "T", artist: "A", bpm: 120, durationSeconds: 60, difficulties: [], archiveDigest: "b".repeat(64) }; },
    async audio(ref) {
      const dir = join(root, "audio", ref.mapId);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "Info.dat"), JSON.stringify({ _songFilename: "song.egg" }));
      await writeFile(join(dir, "song.egg"), "a");
      const zip = join(root, `${ref.mapId}.zip`);
      await run("zip", ["-qr", zip, "Info.dat", "song.egg"], { cwd: dir });
      return { path: zip, sha256: "c".repeat(64), async dispose() {} };
    },
  };
  const pipeline = createPipeline({
    ...stores,
    compute: {
      async run() { runs += 1; await mkdir(join(root, "out"), { recursive: true }); return { packagePath: await writeFakePackage(join(root, "out"), `p${runs}`), elapsedMs: 1, bsgenVersion: "1.5.3" }; },
      async capacity() { return { available: true, devices: 1 }; },
      async weightsHash() { return "a".repeat(64); },
    },
    providers: { beatsaver: provider },
    gate: { async inspect() { return { ok: true, manifest: {} }; } },
    workDir: join(root, "work"),
    converter: { converterVersion: "1.0.0", profileHash: "aws-e2e" },
  });
  const api = createApi({ pipeline, resolveIdentity: async (t) => (t ? { subject: "u", tier: t, verified: true } : null), usedToday: async () => 0 });
  const recipe = { bsgenVersion: "1.5.3", weightsHash: "a".repeat(64), stars: [4], seed: 42 };
  const q = { stars: "4", bsgenVersion: "1.5.3", weightsHash: "a".repeat(64), seed: "42" };

  assert.equal((await api.handle({ method: "POST", path: "/v1/requests", headers: { authorization: "Bearer paid" }, body: { mapId: "m1", recipe } })).status, 200);
  const again = await api.handle({ method: "POST", path: "/v1/requests", headers: { authorization: "Bearer paid" }, body: { mapId: "m1", recipe } });
  assert.equal(/** @type {any} */ (again.body).skipped, true);
  assert.equal(runs, 1, "DynamoDB catalog serves the second request");
  const pkg = await api.handle({ method: "GET", path: "/v1/maps/beatsaver/m1/package", query: q });
  assert.equal(pkg.status, 200);
  assert.ok(pkg.body instanceof Uint8Array && pkg.body.byteLength > 0, "package bytes come back from S3");

  const down = await api.handle({ method: "DELETE", path: "/v1/admin/maps/beatsaver/m1", headers: { authorization: "Bearer admin" }, body: { reason: "e2e" } });
  assert.equal(/** @type {any} */ (down.body).removed, 1);
  assert.equal((await api.handle({ method: "GET", path: "/v1/maps/beatsaver/m1", query: q })).status, 410);
  assert.equal(await stores.blobs.has(/** @type {any} */ ((await stores.catalog.listByMap("beatsaver", "m1"))[0])?.packageBlobKey ?? "charts/none"), false);
});
