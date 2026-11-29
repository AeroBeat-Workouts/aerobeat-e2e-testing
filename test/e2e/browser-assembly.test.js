// @ts-check
// End-to-end: browser assembly in real Chromium, against a real BeatSaver archive.
//
// The service side stores charts only. Here the Node reference assembler and the
// browser assembler (aerobeat-web-content-authoring/src/generated-assembly.js) both
// rebuild the package from the same charts zip and the same original audio. Both
// must pass AeroBeat's real intake, and their songs must be equally long: same lead-in.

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
const AUTHORING = new URL("../../../aerobeat-web-content-authoring/", import.meta.url).pathname;

/** @param {string} zip @param {string} entry @param {string} out */
async function songDuration(zip, entry, out) {
  const { stdout } = await run("unzip", ["-p", zip, entry], { encoding: "buffer", maxBuffer: 1 << 28 });
  await writeFile(out, stdout);
  const { stdout: d } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out]);
  return Number(d.trim());
}

suite("browser assembly matches the reference and passes real intake");

test("a real map assembled in Chromium imports, and matches the Node reference", async () => {
  const { stripSong, buildManifest } = await import(new URL("pipeline/manifest.js", SERVICE).href);
  const { assemblePackage, MANIFEST_ENTRY } = await import(new URL("client/assemble.js", SERVICE).href);

  const archive = await ensureArchive("5aa2");
  const dir = await mkdtemp(join(tmpdir(), "aerobeat-browser-asm-"));
  const src = join(dir, "src");
  await mkdir(src);
  await run("unzip", ["-q", archive.path, "-d", src]);
  const info = JSON.parse((await run("cat", [join(src, "info.dat")])).stdout);
  const original = join(dir, "original.egg");
  await run("cp", [join(src, info._songFilename), original]);

  // A "generated" package with bsgen-style edits: 1.25 s lead-in and +3 dB.
  const edits = { leadSeconds: 1.25, gainDb: 3 };
  await run("ffmpeg", ["-v", "error", "-y", "-i", original, "-af", "adelay=1250:all=1,volume=3.00dB,alimiter=limit=0.891:level=disabled:latency=1",
    "-c:a", "libvorbis", "-q:a", "6", "-f", "ogg", join(src, info._songFilename)]);
  await run("mv", [join(src, "info.dat"), join(src, "Info.dat")]);
  const generated = join(dir, "generated.zip");
  const names = (await run("ls", [src])).stdout.trim().split("\n");
  await run("zip", ["-q", "-X", generated, ...names], { cwd: src });

  const { chartsZip } = await stripSong(generated, dir, async (songFilename) => ({
    [MANIFEST_ENTRY]: JSON.stringify(await buildManifest({
      ref: { provider: "beatsaver", mapId: "5aa2" }, archiveSha256: archive.sha256,
      sourceEntry: info._songFilename, sourceAudioPath: original, songFilename, edits,
    })),
  }));
  const charts = join(dir, "charts.zip");
  await writeFile(charts, chartsZip);

  const reference = join(dir, "reference.zip");
  await assemblePackage({ chartsZip: charts, audioPath: original, workDir: dir, outPath: reference });

  const browserOut = join(dir, "browser.zip");
  await run("node", ["scripts/validate-generated-assembly-browser.js"], {
    cwd: AUTHORING, timeout: 180_000,
    env: { ...process.env, ASSEMBLY_CHARTS_ZIP: charts, ASSEMBLY_AUDIO: original, ASSEMBLY_OUT: browserOut },
  });

  for (const [label, zip] of [["reference", reference], ["browser", browserOut]]) {
    const verdict = await inspectArchive(zip);
    assert.equal(verdict.ok, true, `${label} package must pass real intake: ${verdict.ok ? "" : verdict.message}`);
  }
  const refDur = await songDuration(reference, info._songFilename, join(dir, "ref.ogg"));
  const brDur = await songDuration(browserOut, info._songFilename, join(dir, "br.ogg"));
  const origDur = Number((await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", original])).stdout.trim());
  assert.ok(Math.abs(brDur - refDur) < 0.05, `browser song ${brDur.toFixed(3)} s vs reference ${refDur.toFixed(3)} s`);
  assert.ok(Math.abs(brDur - origDur - 1.25) < 0.05, `browser lead-in ${(brDur - origDur).toFixed(3)} s, expected 1.25 s`);
  console.log(`       reference ${refDur.toFixed(3)} s, browser ${brDur.toFixed(3)} s, original ${origDur.toFixed(3)} s`);
  await rm(dir, { recursive: true, force: true });
});
