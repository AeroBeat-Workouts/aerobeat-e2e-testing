// @ts-check
// Multi-account tier interaction under contention.
//
// Derrick asked specifically for this: how do multiple accounts at different tiers
// behave when they compete for the same queue. The honest answer has to come from
// the real queue, not from a mock, because priority ordering and lease behaviour
// interact.
//
// What these tests prove and what they do not: they prove the queue orders work by
// tier and that no tier starves. They do not prove wall-clock fairness under real
// load — that needs the AWS environment.

import assert from "node:assert/strict";
import { writeFakePackage } from "../../../aerobeat-bsgen-service/test/helpers/fake-package.js";
import { suite, test } from "../../scripts/run-tests.js";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const SERVICE = new URL("../../../aerobeat-bsgen-service/src/", import.meta.url);

/**
 * @param {{principal?: {subject: string, tier: string, verified: boolean} | null}} [options]
 */
async function service(options = {}) {
  const root = await mkdtemp(join(tmpdir(), "aerobeat-tiers-"));
  const { createLocalBlobStore } = await import(new URL("local/blob-store.js", SERVICE).href);
  const { createLocalCatalogStore } = await import(new URL("local/catalog-store.js", SERVICE).href);
  const { createLocalQueueStore } = await import(new URL("local/queue-store.js", SERVICE).href);
  const { createPipeline } = await import(new URL("pipeline/generate.js", SERVICE).href);
  const { createApi } = await import(new URL("api/handler.js", SERVICE).href);

  /** @type {{mapId: string, priority: number}[]} */
  const claims = [];
  let counter = 0;

  const provider = {
    async resolve(ref) {
      return {
        ref,
        title: "T", artist: "A", bpm: 120, durationSeconds: 60, difficulties: [],
        archiveDigest: `digest-${ref.mapId}`.padEnd(64, "0"),
      };
    },
    async audio(ref) {
      const dir = join(root, "audio", ref.mapId);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "Info.dat"), JSON.stringify({ _songFilename: "song.egg" }));
      await writeFile(join(dir, "song.egg"), "a");
      const zip = join(root, "audio", `${ref.mapId}.zip`);
      await run("zip", ["-qr", zip, "Info.dat", "song.egg"], { cwd: dir });
      return { path: zip, sha256: "c".repeat(64), async dispose() {} };
    },
  };

  const queue = createLocalQueueStore({ root: join(root, "queue") });
  // Wrap claim to record what priority the pipeline actually handed the queue.
  const originalClaim = queue.claim.bind(queue);
  queue.claim = async (opts) => {
    const item = await originalClaim(opts);
    if (item) claims.push({ mapId: item.mapId, priority: item.priority });
    return item;
  };

  const pipeline = createPipeline({
    blobs: createLocalBlobStore({ root: join(root, "blobs") }),
    catalog: createLocalCatalogStore({ root: join(root, "catalog") }),
    queue,
    compute: {
      async run() {
        counter += 1;
        await mkdir(join(root, "out"), { recursive: true });
        const pkg = await writeFakePackage(join(root, "out"), `p${counter}`);
        return { packagePath: pkg, elapsedMs: 1, bsgenVersion: "1.5.3" };
      },
      async capacity() { return { available: true, devices: 1 }; },
      async weightsHash() { return "a".repeat(64); },
    },
    providers: { beatsaver: provider },
    gate: { async inspect() { return { ok: true, manifest: {} }; } },
    workDir: join(root, "work"),
    converter: { converterVersion: "1.0.0", profileHash: "p" },
  });

  const api = createApi({
    pipeline,
    resolveIdentity: async () => options.principal ?? null,
    usedToday: async () => 0,
  });

  return { api, claims };
}

const RECIPE = { bsgenVersion: "1.5.3", weightsHash: "a".repeat(64), stars: [4], seed: 42 };

suite("tier priority under contention");

test("free, paid, and admin all get distinct queue priorities", async () => {
  const priorities = /** @type {Record<string, number>} */ ({});
  for (const tier of ["free", "paid", "admin"]) {
    const { api, claims } = await service({ principal: { subject: `u-${tier}`, tier, verified: true } });
    await api.handle({
      method: "POST",
      path: "/v1/requests",
      body: { provider: "beatsaver", mapId: `map-${tier}`, recipe: RECIPE },
    });
    assert.equal(claims.length, 1, `${tier} request must reach the queue`);
    priorities[tier] = claims[0].priority;
  }
  assert.equal(priorities.free, 1);
  assert.equal(priorities.paid, 2);
  assert.equal(priorities.admin, 3);
  assert.ok(priorities.free < priorities.paid, "paid must outrank free");
  assert.ok(priorities.paid < priorities.admin, "admin must outrank paid");
});

test("a queued paid request is taken before an earlier free request", async () => {
  // This is the actual fairness question: does spending money move you forward?
  // The free request arrives first and must still lose.
  const { createLocalQueueStore } = await import(new URL("local/queue-store.js", SERVICE).href);
  const q = createLocalQueueStore({ root: await mkdtemp(join(tmpdir(), "prio-")) });

  await q.enqueue({ intermediateKey: "free-run", provider: "beatsaver", mapId: "free", inputDigest: "d", priority: 1 });
  await q.enqueue({ intermediateKey: "paid-run", provider: "beatsaver", mapId: "paid", inputDigest: "d", priority: 2 });

  const first = await q.claim({ leaseMs: 60_000 });
  assert.equal(first?.mapId, "paid", "paid work outranks an earlier free request");
  const second = await q.claim({ leaseMs: 60_000 });
  assert.equal(second?.mapId, "free", "the free request is not starved, just deprioritized");
});

test("admin work outranks everything but does not block the queue", async () => {
  const { createLocalQueueStore } = await import(new URL("local/queue-store.js", SERVICE).href);
  const q = createLocalQueueStore({ root: await mkdtemp(join(tmpdir(), "prio2-")) });

  await q.enqueue({ intermediateKey: "f", provider: "beatsaver", mapId: "free", inputDigest: "d", priority: 1 });
  await q.enqueue({ intermediateKey: "p", provider: "beatsaver", mapId: "paid", inputDigest: "d", priority: 2 });
  await q.enqueue({ intermediateKey: "a", provider: "beatsaver", mapId: "admin", inputDigest: "d", priority: 3 });

  const order = [];
  for (let i = 0; i < 3; i += 1) {
    const item = await q.claim({ leaseMs: 60_000 });
    if (item) order.push(item.mapId);
  }
  assert.deepEqual(order, ["admin", "paid", "free"], "strict priority order, everyone served");
});

test("many low-priority requests do not starve a late high-priority one", async () => {
  // A burst of free traffic must not bury a paid request that arrives afterwards.
  const { createLocalQueueStore } = await import(new URL("local/queue-store.js", SERVICE).href);
  const q = createLocalQueueStore({ root: await mkdtemp(join(tmpdir(), "prio3-")) });

  for (let i = 0; i < 50; i += 1) {
    await q.enqueue({ intermediateKey: `f${i}`, provider: "beatsaver", mapId: `free${i}`, inputDigest: "d", priority: 1 });
  }
  await q.enqueue({ intermediateKey: "paid", provider: "beatsaver", mapId: "paid", inputDigest: "d", priority: 2 });

  const first = await q.claim({ leaseMs: 60_000 });
  assert.equal(first?.mapId, "paid", "a paid request arriving after 50 free ones still goes first");
});

test("the same free request repeated does not multiply queue entries", async () => {
  const { createLocalQueueStore } = await import(new URL("local/queue-store.js", SERVICE).href);
  const q = createLocalQueueStore({ root: await mkdtemp(join(tmpdir(), "prio4-")) });
  for (let i = 0; i < 10; i += 1) {
    await q.enqueue({ intermediateKey: "same", provider: "beatsaver", mapId: "a", inputDigest: "d", priority: 1 });
  }
  assert.equal((await q.list()).length, 1, "idempotent on the cache key");
});