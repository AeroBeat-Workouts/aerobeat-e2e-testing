// @ts-check
// End-to-end: a real BeatSaver archive's audio, through the service's charts-only
// storage, back through client assembly, into AeroBeat's real intake.
//
// No GPU: the "generated" package is the provider's own charts repackaged with an
// edited song, which exercises exactly what matters here — that the client can
// rebuild the edited song from the original audio plus the manifest.

import assert from "node:assert/strict";
import { suite, test } from "../../scripts/run-tests.js";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ensureArchive } from "../../src/fixtures.js";
import { inspectArchive } from "../../src/oracle.js";

const run = promisify(execFile);
const SERVICE = new URL("../../../aerobeat-bsgen-service/src/", import.meta.url);

suite("charts-only round trip through real intake");

test("charts + original audio + manifest rebuild a package that real intake accepts", async () => {
  const { stripSong, buildManifest } = await import(new URL("pipeline/manifest.js", SERVICE).href);
  const { assemblePackage, MANIFEST_ENTRY } = await import(new URL("client/assemble.js", SERVICE).href);

  const archive = await ensureArchive("5aa2");
  const dir = await mkdtemp(join(tmpdir(), "aerobeat-roundtrip-"));
  const src = join(dir, "src");
  await mkdir(src);
  await run("unzip", ["-q", archive.path, "-d", src]);
  const info = JSON.parse((await run("cat", [join(src, "info.dat")])).stdout);
  const original = join(dir, "original.egg");
  await run("cp", [join(src, info._songFilename), original]);

  // Simulate bsgen's edit: 1.25 s lead-in, written into the "generated" package.
  const edits = { leadSeconds: 1.25, gainDb: 0 };
  await run("ffmpeg", ["-v", "error", "-y", "-i", original, "-af", "adelay=1250:all=1", "-c:a", "libvorbis", "-q:a", "6", "-f", "ogg", join(src, info._songFilename)]);
  await run("mv", [join(src, "info.dat"), join(src, "Info.dat")]);
  const generated = join(dir, "generated.zip");
  const { stdout: names } = await run("ls", [src]);
  await run("zip", ["-q", "-X", generated, ...names.trim().split("\n")], { cwd: src });

  // Service side: gate the full package, then store charts only.
  const gateFull = await inspectArchive(generated);
  assert.equal(gateFull.ok, true, `full package must pass intake: ${gateFull.ok ? "" : gateFull.message}`);
  const { chartsZip } = await stripSong(generated, dir, async (songFilename) => ({
    [MANIFEST_ENTRY]: JSON.stringify(await buildManifest({
      ref: { provider: "beatsaver", mapId: "5aa2" }, archiveSha256: archive.sha256,
      sourceEntry: info._songFilename, sourceAudioPath: original, songFilename, edits,
    })),
  }));
  const stored = join(dir, "stored.zip");
  await writeFile(stored, chartsZip);
  const chartsOnly = await inspectArchive(stored);
  assert.equal(chartsOnly.ok, false, "charts alone must not import; that is why assembly exists");

  // Client side: original audio + stored charts -> importable package.
  const { packagePath } = await assemblePackage({ chartsZip: stored, audioPath: original, workDir: dir, outPath: join(dir, "assembled.zip") });
  const verdict = await inspectArchive(packagePath);
  assert.equal(verdict.ok, true, `assembled package must pass real intake: ${verdict.ok ? "" : verdict.message}`);
  console.log(`       stored ${chartsZip.byteLength} B of charts; assembled package imports`);
  await rm(dir, { recursive: true, force: true });
});
