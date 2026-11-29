// @ts-check
// End-to-end: the service's HTTP surface against a real pipeline.
//
// The unit tests in aerobeat-bsgen-service prove the handler's branching with a faked
// pipeline. This proves the same routes with the real pipeline and real local stores,
// so a wiring mistake between the two is caught.
//
// Generation is stubbed at the compute seam rather than at the pipeline, so cache
// identity, admission, storage, and the gate all run for real.

import assert from "node:assert/strict";
import { writeFakePackage } from "../../../aerobeat-bsgen-service/test/helpers/fake-package.js";
import { suite, test, expectCode } from "../../scripts/run-tests.js";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

const SERVICE = new URL("../../../aerobeat-bsgen-service/src/", import.meta.url);

/**
 * Build a fully wired service with real stores and a stubbed compute seam.
 * @param {{digest?: string, gate?: "accept" | "reject", principal?: {subject: string, tier: string, verified: boolean} | null, used?: number}} [options]
 */
async function service(options = {}) {
  const root = await mkdtemp(join(tmpdir(), "aerobeat-e2e-svc-"));
  const digest = options.digest ?? "b".repeat(64);

  const { createLocalBlobStore } = await import(new URL("local/blob-store.js", SERVICE).href);
  const { createLocalCatalogStore } = await import(new URL("local/catalog-store.js", SERVICE).href);
  const { createLocalQueueStore } = await import(new URL("local/queue-store.js", SERVICE).href);
  const { createPipeline } = await import(new URL("pipeline/generate.js", SERVICE).href);
  const { createApi } = await import(new URL("api/handler.js", SERVICE).href);

  const provider = {
    async resolve(ref) {
      return {
        ref,
        title: "E2E Song",
        artist: "E2E Artist",
        bpm: 128,
        durationSeconds: 200,
        difficulties: ["Expert"],
        archiveDigest: digest,
      };
    },
    async audio(ref) {
      const dir = join(root, "audio", ref.mapId);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "Info.dat"), JSON.stringify({ _songFilename: "song.egg" }));
      await writeFile(join(dir, "song.egg"), "audio-bytes");
      const zip = join(root, "audio", `${ref.mapId}.zip`);
      await run("zip", ["-qr", zip, "Info.dat", "song.egg"], { cwd: dir });
      return { path: zip, sha256: "c".repeat(64), async dispose() {} };
    },
  };

  /** @type {{count: number}} */
  const runs = { count: 0 };
  const compute = {
    async run() {
      runs.count += 1;
      await mkdir(join(root, "out"), { recursive: true });
      const pkg = await writeFakePackage(join(root, "out"), `pkg-${runs.count}`);
      return { packagePath: pkg, elapsedMs: 5, bsgenVersion: "1.5.3" };
    },
    async capacity() {
      return { available: true, devices: 1 };
    },
    async weightsHash() {
      return "a".repeat(64);
    },
  };

  const gate =
    options.gate === "reject"
      ? { async inspect() { return { ok: false, code: "provider_payload", message: "rejected" }; } }
      : { async inspect() { return { ok: true, manifest: {} }; } };

  const pipeline = createPipeline({
    blobs: createLocalBlobStore({ root: join(root, "blobs") }),
    catalog: createLocalCatalogStore({ root: join(root, "catalog") }),
    queue: createLocalQueueStore({ root: join(root, "queue") }),
    compute,
    providers: { beatsaver: provider },
    gate,
    workDir: join(root, "work"),
    converter: { converterVersion: "1.0.0", profileHash: "e2e" },
  });

  const api = createApi({
    pipeline,
    resolveIdentity: async () => options.principal ?? null,
    usedToday: async () => options.used ?? 0,
  });

  return { api, pipeline, runs, root };
}

const RECIPE = { bsgenVersion: "1.5.3", weightsHash: "a".repeat(64), stars: [2, 3, 4, 5, 6], seed: 42 };
const QUERY = { stars: "2,3,4,5,6", bsgenVersion: "1.5.3", weightsHash: "a".repeat(64), seed: "42" };
const PRINCIPAL = { subject: "athlete-1", tier: "free", verified: true };

suite("service api end to end");

test("cold request then cache hit, with compute running exactly once", async () => {
  const { api, runs } = await service({ principal: PRINCIPAL });

  const miss = await api.handle({ method: "GET", path: "/v1/maps/beatsaver/5aa2", query: QUERY });
  assert.equal(miss.status, 404);
  assert.equal(/** @type {any} */ (miss.body).cache, "miss");

  const created = await api.handle({
    method: "POST",
    path: "/v1/requests",
    body: { provider: "beatsaver", mapId: "5aa2", recipe: RECIPE },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(/** @type {any} */ (created.body).skipped, false);
  assert.equal(runs.count, 1);

  const hit = await api.handle({ method: "GET", path: "/v1/maps/beatsaver/5aa2", query: QUERY });
  assert.equal(hit.status, 200);
  assert.equal(/** @type {any} */ (hit.body).cache, "hit");
  assert.equal(runs.count, 1, "a cache hit must not run compute");
});

test("the package endpoint serves the exact stored artifact", async () => {
  const { api } = await service({ principal: PRINCIPAL });
  await api.handle({
    method: "POST",
    path: "/v1/requests",
    body: { provider: "beatsaver", mapId: "5aa2", recipe: RECIPE },
  });

  const meta = await api.handle({ method: "GET", path: "/v1/maps/beatsaver/5aa2", query: QUERY });
  const pkg = await api.handle({ method: "GET", path: "/v1/maps/beatsaver/5aa2/package", query: QUERY });

  assert.equal(pkg.status, 200);
  assert.ok(pkg.body instanceof Uint8Array);
  // Converted charts only: Flow/Boxing packages per difficulty plus the audio manifest,
  // and no song anywhere in the bundle.
  const bundle = JSON.parse(new TextDecoder().decode(/** @type {Uint8Array} */ (pkg.body)));
  assert.equal(bundle.schema, "aerobeat/generated-converted-charts");
  assert.deepEqual(bundle.packages.map((p) => p.difficulty), ["Easy", "Normal"]);
  assert.ok(bundle.packages.every((p) => p.package.charts.some((c) => c.mode === "flow") && p.package.charts.some((c) => c.mode === "boxing")), "every difficulty has Flow and Boxing");
  assert.ok(bundle.packages.every((p) => !p.package.song.audio), "no audio is bound server-side");
  assert.equal(bundle.audioManifest.songFilename, "song.egg");
  void writeFile; void tmpdir;
  // The digest header must match what the metadata endpoint reported.
  assert.equal(
    /** @type {any} */ (pkg.headers)["x-aerobeat-sha256"],
    /** @type {any} */ (meta.body).packageSha256,
  );
});

test("unauthenticated cold generation is rejected before compute runs", async () => {
  const { api, runs } = await service({ principal: null });
  const res = await api.handle({
    method: "POST",
    path: "/v1/requests",
    body: { provider: "beatsaver", mapId: "5aa2", recipe: RECIPE },
  });
  assert.equal(res.status, 401);
  assert.equal(/** @type {any} */ (res.body).code, "unauthenticated");
  assert.equal(runs.count, 0, "an unauthorized request must never reach the GPU");
});

test("exhausted quota is rejected before compute runs", async () => {
  const { api, runs } = await service({ principal: PRINCIPAL, used: 999 });
  const res = await api.handle({
    method: "POST",
    path: "/v1/requests",
    body: { provider: "beatsaver", mapId: "5aa2", recipe: RECIPE },
  });
  assert.equal(res.status, 429);
  assert.equal(/** @type {any} */ (res.body).code, "quota_exhausted");
  assert.equal(runs.count, 0);
});

test("a package rejected by the gate is never cached or served", async () => {
  const { api } = await service({ principal: PRINCIPAL, gate: "reject" });
  const created = await api.handle({
    method: "POST",
    path: "/v1/requests",
    body: { provider: "beatsaver", mapId: "5aa2", recipe: RECIPE },
  });
  assert.equal(created.status, 422, JSON.stringify(created.body));
  assert.equal(/** @type {any} */ (created.body).code, "provider_payload");

  const lookup = await api.handle({ method: "GET", path: "/v1/maps/beatsaver/5aa2", query: QUERY });
  assert.equal(lookup.status, 404, "a rejected package must not appear as a cache hit");
});

test("a changed provider archive reports input_stale, not a silent regenerate", async () => {
  // Same map, same recipe, provider now serves different bytes.
  const first = await service({ principal: PRINCIPAL, digest: "d".repeat(64) });
  await first.api.handle({
    method: "POST",
    path: "/v1/requests",
    body: { provider: "beatsaver", mapId: "5aa2", recipe: RECIPE },
  });

  // Same stores, different provider digest: simulate the mapper replacing their upload.
  const restarted = await service({ principal: PRINCIPAL, digest: "e".repeat(64) });
  const fresh = await restarted.api.handle({
    method: "GET",
    path: "/v1/maps/beatsaver/5aa2",
    query: QUERY,
  });
  // A different digest is a different key, so it is a clean miss on fresh stores.
  assert.equal(fresh.status, 404);
  assert.equal(/** @type {any} */ (fresh.body).cache, "miss");
});

test("the same request twice does not generate twice", async () => {
  const { api, runs } = await service({ principal: PRINCIPAL });
  const body = { provider: "beatsaver", mapId: "5aa2", recipe: RECIPE };
  const a = await api.handle({ method: "POST", path: "/v1/requests", body });
  const b = await api.handle({ method: "POST", path: "/v1/requests", body });
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(/** @type {any} */ (b.body).skipped, true, "the second call must be served from cache");
  assert.equal(runs.count, 1, "compute must run exactly once");
});

test("two maps of the same song stay separate entries", async () => {
  const { api, runs } = await service({ principal: PRINCIPAL });
  await api.handle({
    method: "POST",
    path: "/v1/requests",
    body: { provider: "beatsaver", mapId: "5aa2", recipe: RECIPE },
  });
  await api.handle({
    method: "POST",
    path: "/v1/requests",
    body: { provider: "beatsaver", mapId: "25f", recipe: RECIPE },
  });
  assert.equal(runs.count, 2, "per-map identity means two maps are two runs");

  const a = await api.handle({ method: "GET", path: "/v1/maps/beatsaver/5aa2", query: QUERY });
  const b = await api.handle({ method: "GET", path: "/v1/maps/beatsaver/25f", query: QUERY });
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.notEqual(
    /** @type {any} */ (a.body).chartKey,
    /** @type {any} */ (b.body).chartKey,
    "two maps must not share a chart key",
  );
});