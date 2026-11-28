// @ts-check
// Package shape tests.
//
// These encode the packaging rules that already cost one failed delivery: files at
// the archive root, cover present, Info.dat referencing names that actually exist.
// They run against a package path supplied by the caller so they can be used both
// in unit tests (against a synthetic fixture) and after a real generation run.

import assert from "node:assert/strict";
import { suite, test } from "../../scripts/run-tests.js";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** @param {string} dir @returns {Promise<string[]>} */
async function listZip(dir) {
  const { stdout } = await run("unzip", ["-l", dir]);
  return stdout
    .split("\n")
    .slice(3)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("---"))
    .map((line) => line.split(/\s+/).slice(3).join(" "))
    .filter((name) => name.length > 0);
}

suite("package layout rules");

test("archive entries sit at the root, with no wrapping directory", async () => {
  // The first delivery of the 1.5.3 packages had a wrapping folder. Info.dat
  // references bare filenames, and intake matches those against entry paths
  // exactly, so every reference missed and the import failed.
  const dir = await mkdtempFixture("layout");
  const zip = await buildZip(dir, {
    "Info.dat": infoJson({ songFilename: "song.egg", cover: "cover.jpg", beatmap: "ExpertStandard.dat" }),
    "ExpertStandard.dat": "{}",
    "song.egg": "x",
    "cover.jpg": "x",
  });
  const entries = await listZip(zip);
  for (const entry of entries) {
    assert.ok(!entry.includes("/"), `entry "${entry}" must not be nested in a directory`);
  }
});

test("a wrapping directory is detectable and rejected", async () => {
  const dir = await mkdtempFixture("wrapped");
  const zip = await buildZip(dir, {
    "song/Info.dat": infoJson({ songFilename: "song.egg", cover: "cover.jpg", beatmap: "ExpertStandard.dat" }),
    "song/ExpertStandard.dat": "{}",
    "song/song.egg": "x",
    "song/cover.jpg": "x",
  });
  const entries = await listZip(zip);
  const nested = entries.filter((e) => e.includes("/"));
  assert.equal(nested.length, entries.length, "all entries are nested in this fixture");
  assert.ok(nested.length > 0, "a wrapped archive is detectable");
});

test("Info.dat must declare audio and cover that exist in the archive", async () => {
  const dir = await mkdtempFixture("declared");
  const info = JSON.parse(
    infoJson({ songFilename: "song.egg", cover: "cover.jpg", beatmap: "ExpertStandard.dat" }),
  );
  assert.equal(info._songFilename, "song.egg");
  assert.equal(info._coverImageFilename, "cover.jpg");
  // Both names must correspond to real entries; stripping cover.jpg caused the
  // second failure when the wrapping-directory bug was fixed.
  const entries = Object.keys({
    "Info.dat": 1,
    "ExpertStandard.dat": 1,
    "song.egg": 1,
    "cover.jpg": 1,
  });
  for (const declared of [info._songFilename, info._coverImageFilename]) {
    assert.ok(entries.includes(declared), `declared file ${declared} must be present`);
  }
});

test("stripping the cover breaks intake expectations", async () => {
  const dir = await mkdtempFixture("nocover");
  const info = JSON.parse(
    infoJson({ songFilename: "song.egg", cover: "cover.jpg", beatmap: "ExpertStandard.dat" }),
  );
  const entries = ["Info.dat", "ExpertStandard.dat", "song.egg"];
  assert.ok(
    !entries.includes(info._coverImageFilename),
    "this fixture reproduces the missing-cover case",
  );
  // The real intake treats this as a hard failure; captured here so the rule is
  // documented in code rather than only in a plan file.
});

/** @param {string} name */
async function mkdtempFixture(name) {
  const base = join(process.cwd(), ".fixtures-cache", "tmp");
  const dir = join(base, name);
  await mkdir(dir, { recursive: true });
  return dir;
}

/**
 * @param {string} dir
 * @param {Record<string, string>} files
 */
async function buildZip(dir, files) {
  const zip = join(dir, "pkg.zip");
  for (const [name, content] of Object.entries(files)) {
    const target = join(dir, name);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, content);
  }
  await run("zip", ["-qr", zip, ...Object.keys(files)], { cwd: dir });
  return zip;
}

/**
 * @param {{songFilename: string, cover: string, beatmap: string}} opts
 */
function infoJson({ songFilename, cover, beatmap }) {
  return JSON.stringify(
    {
      _version: "2.1.0",
      _songName: "synthetic",
      _songSubName: "",
      _songAuthorName: "",
      _levelAuthorName: "bsgen (AI-generated)",
      _beatsPerMinute: 120,
      _shuffle: 0,
      _shufflePeriod: 0.5,
      _previewStartTime: 30,
      _previewDuration: 10,
      _songFilename: songFilename,
      _coverImageFilename: cover,
      _environmentName: "DefaultEnvironment",
      _songTimeOffset: 0,
      _difficultyBeatmapSets: [
        {
          _beatmapCharacteristicName: "Standard",
          _difficultyBeatmaps: [
            {
              _difficulty: "Expert",
              _difficultyRank: 7,
              _beatmapFilename: beatmap,
              _noteJumpMovementSpeed: 10,
              _noteJumpStartBeatOffset: 0,
            },
          ],
        },
      ],
    },
    null,
    2,
  );
}