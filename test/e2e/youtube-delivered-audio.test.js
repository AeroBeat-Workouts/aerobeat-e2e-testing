// @ts-check
// End-to-end: a YouTube request through the real pipeline, stores and API.
//
// yt-dlp is replaced by a fake that writes real audio (YouTube's bot check blocks our
// hosts, see aerobeat-vendor-youtube README). Everything after it is real: charts-only
// storage, the transient delivered audio, the /audio route, expiry, and the sweeper.

import assert from "node:assert/strict";
import { suite, test } from "../../scripts/run-tests.js";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { writeFakePackage } from "../../../aerobeat-bsgen-service/test/helpers/fake-package.js";

const run = promisify(execFile);
const S = (p) => new URL(`../../../aerobeat-bsgen-service/src/${p}`, import.meta.url).href;
const ID = "dQw4w9WgXcQ";

async function service() {
  const root = await mkdtemp(join(tmpdir(), "aerobeat-yt-e2e-"));
  const { createYouTubeProvider } = await import(new URL("../../../aerobeat-vendor-youtube/src/index.js", import.meta.url).href);
  const { createLocalBlobStore } = await import(S("local/blob-store.js"));
  const { createLocalCatalogStore } = await import(S("local/catalog-store.js"));
  const { createLocalQueueStore } = await import(S("local/queue-store.js"));
  const { createPipeline } = await import(S("pipeline/generate.js"));
  const { createApi } = await import(S("api/handler.js"));
  const exec = async (_f, /** @type {string[]} */ args) => {
    if (args.includes("--print")) return { stdout: `${ID}\tSong\tArtist\t4\tFalse\n`, stderr: "" };
    const out = args[args.indexOf("-o") + 1].replace("%(ext)s", "webm");
    await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=330:duration=4", "-c:a", "libopus", "-f", "webm", out]);
    return { stdout: "", stderr: "" };
  };
  let n = 0;
  const pipeline = createPipeline({
    blobs: createLocalBlobStore({ root: join(root, "blobs") }),
    catalog: createLocalCatalogStore({ root: join(root, "catalog") }),
    queue: createLocalQueueStore({ root: join(root, "queue") }),
    compute: {
      async run() { n += 1; await mkdir(join(root, "out"), { recursive: true }); return { packagePath: await writeFakePackage(join(root, "out"), `p${n}`), elapsedMs: 1, bsgenVersion: "1.5.3" }; },
      async capacity() { return { available: true, devices: 1 }; },
      async weightsHash() { return "a".repeat(64); },
    },
    providers: { youtube: createYouTubeProvider({ exec, workRoot: join(root, "yt") }) },
    gate: { async inspect() { return { ok: true, manifest: {} }; } },
    workDir: join(root, "work"),
    converter: { converterVersion: "1.0.0", profileHash: "e2e" },
  });
  const api = createApi({ pipeline, resolveIdentity: async () => ({ subject: "athlete", tier: "paid", verified: true }), usedToday: async () => 0 });
  return { api, pipeline, root };
}

const RECIPE = { bsgenVersion: "1.5.3", weightsHash: "a".repeat(64), stars: [4], seed: 42 };
const Q = { stars: "4", bsgenVersion: "1.5.3", weightsHash: "a".repeat(64), seed: "42" };

suite("youtube: server-delivered audio");

test("a YouTube map serves charts without the song, and the song once from /audio", async () => {
  const { api, root } = await service();
  const made = await api.handle({ method: "POST", path: "/v1/requests", headers: { authorization: "Bearer t" }, body: { provider: "youtube", mapId: `https://youtu.be/${ID}`, recipe: RECIPE } });
  assert.equal(made.status, 200, JSON.stringify(made.body));

  // The same video by bare id is the same cache entry, not a second generation.
  const ok = await api.handle({ method: "POST", path: "/v1/requests", headers: { authorization: "Bearer t" }, body: { provider: "youtube", mapId: ID, recipe: RECIPE } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(/** @type {any} */ (ok.body).skipped, true, "URL and bare id are one map");
  assert.equal(/** @type {any} */ (ok.body).chartKey, /** @type {any} */ (made.body).chartKey);

  const pkg = await api.handle({ method: "GET", path: `/v1/maps/youtube/${ID}/package`, query: Q });
  const zip = join(root, "served.zip");
  await (await import("node:fs/promises")).writeFile(zip, /** @type {Uint8Array} */ (pkg.body));
  const entries = (await run("unzip", ["-Z1", zip])).stdout.trim().split("\n");
  assert.ok(!entries.includes("song.egg"), "charts zip has no song");
  const manifest = JSON.parse((await run("unzip", ["-p", zip, "aerobeat-generation.json"])).stdout);
  assert.equal(manifest.source.serverDelivered, true);
  assert.equal(manifest.verify.kind, "sha256", "delivered audio is byte-exact, so it is hash-checked");

  const audio = await api.handle({ method: "GET", path: `/v1/maps/youtube/${ID}/audio`, query: Q });
  assert.equal(audio.status, 200);
  const hash = createHash("sha256").update(/** @type {Uint8Array} */ (audio.body)).digest("hex");
  assert.equal(hash, manifest.verify.sha256, "the delivered audio is exactly what the charts were made from");
  const expires = Date.parse(/** @type {any} */ (audio.headers)["x-aerobeat-expires"]);
  assert.ok(expires - Date.now() <= 24 * 3600 * 1000 && expires - Date.now() > 23 * 3600 * 1000, "kept at most 24 h");
});

test("after 24 h the audio is gone and the sweeper deletes it", async () => {
  const { api, pipeline } = await service();
  await api.handle({ method: "POST", path: "/v1/requests", headers: { authorization: "Bearer t" }, body: { provider: "youtube", mapId: ID, recipe: RECIPE } });
  const later = Date.now() + 24 * 3600 * 1000 + 1;
  const { record } = await pipeline.lookup({ provider: "youtube", mapId: ID }, RECIPE);
  assert.equal(await pipeline.fetchDeliveredAudio(record, later), null, "expired audio is not served");
  assert.deepEqual(await pipeline.sweepTransientAudio(Date.now()), { deleted: 0 }, "nothing swept before expiry");
  assert.deepEqual(await pipeline.sweepTransientAudio(later), { deleted: 1 }, "swept after expiry");
  const res = await api.handle({ method: "GET", path: `/v1/maps/youtube/${ID}/audio`, query: Q });
  assert.equal(res.status, 422);
  assert.equal(/** @type {any} */ (res.body).code, "audio_unavailable");
});

test("BeatSaver maps never get server audio", async () => {
  const { api } = await service();
  const res = await api.handle({ method: "GET", path: "/v1/maps/beatsaver/5aa2/audio", query: Q });
  assert.ok(res.status >= 400);
});
