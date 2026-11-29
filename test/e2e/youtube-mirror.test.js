// @ts-check
// End-to-end: backfill from the YouTube mirror. yt-dlp is replaced by something that
// fails if called, so a pass proves generation used only stored audio.

import assert from "node:assert/strict";
import { suite, test } from "../../scripts/run-tests.js";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFakePackage } from "../../../aerobeat-bsgen-service/test/helpers/fake-package.js";

const run = promisify(execFile);
const S = (p) => new URL(`../../../aerobeat-bsgen-service/src/${p}`, import.meta.url).href;
const ID = "dQw4w9WgXcQ";

suite("youtube backfill from the mirror");

test("charts generate from mirrored audio with YouTube unreachable", async () => {
  const root = await mkdtemp(join(tmpdir(), "yt-mirror-e2e-"));
  const yt = await import(new URL("../../../aerobeat-vendor-youtube/src/index.js", import.meta.url).href);
  const mirror = yt.createYouTubeMirror({ root: join(root, "mirror") });
  const src = join(root, "seed.webm");
  await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=330:duration=4", "-c:a", "libopus", "-f", "webm", src]);
  await mirror.put(ID, src, { title: "Seeded", uploader: "Artist", durationSeconds: 4, ytDlpVersion: "2026.11.23" });

  const provider = yt.createYouTubeProvider({
    mirror,
    exec: async () => { throw Object.assign(new Error("yt-dlp must not run"), { stderr: "called" }); },
  });
  const { createLocalBlobStore } = await import(S("local/blob-store.js"));
  const { createLocalCatalogStore } = await import(S("local/catalog-store.js"));
  const { createLocalQueueStore } = await import(S("local/queue-store.js"));
  const { createPipeline } = await import(S("pipeline/generate.js"));
  let seenAudio = "";
  const pipeline = createPipeline({
    blobs: createLocalBlobStore({ root: join(root, "b") }),
    catalog: createLocalCatalogStore({ root: join(root, "c") }),
    queue: createLocalQueueStore({ root: join(root, "q") }),
    compute: {
      async run(req) { seenAudio = req.audioPath; await mkdir(join(root, "out"), { recursive: true }); return { packagePath: await writeFakePackage(join(root, "out"), "p"), elapsedMs: 1, bsgenVersion: "1.5.3" }; },
      async capacity() { return { available: true, devices: 1 }; },
      async weightsHash() { return "a".repeat(64); },
    },
    providers: { youtube: provider },
    gate: { async inspect() { return { ok: true, manifest: {} }; } },
    workDir: join(root, "w"),
    converter: { converterVersion: "1.0.0", profileHash: "p" },
  });
  const out = await pipeline.generate({ provider: "youtube", mapId: ID }, { bsgenVersion: "1.5.3", weightsHash: "a".repeat(64), stars: [4], seed: 42 }, { purpose: "backfill" });
  assert.equal(out.skipped, false);
  assert.ok(seenAudio.startsWith(join(root, "mirror")), `bsgen read mirrored audio (${seenAudio})`);
  assert.ok(await mirror.get(ID), "the mirror copy survives the job");
  assert.ok(out.record.audioBlobKey, "delivered audio is still prepared for the athlete");
});
