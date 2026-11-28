// @ts-check
// Bridge to the real AeroBeat acceptance oracle.
//
// The point of this module: end-to-end tests must validate generated packages
// through AeroBeat's own intake and converter, not through a JSON shape check.
// A hand-rolled structure check passed archives that intake then rejected, which
// cost a failed delivery. Every artifact is gated here.
//
// The sibling repos are resolved at runtime rather than vendored, so the test
// suite always exercises whatever version of the authoring code is checked out.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access } from "node:fs/promises";
import { join } from "node:path";

const run = promisify(execFile);

const AEROBEAT = new URL("../../", import.meta.url).pathname;

/** @param {string} p */
async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** Locate the sibling repos, failing with a useful message rather than a stack trace. */
export async function locateAuthoring() {
  const vendors = join(AEROBEAT, "aerobeat-web-vendor-beatsaver");
  const authoring = join(AEROBEAT, "aerobeat-web-content-authoring");
  if (!(await exists(join(vendors, "src", "archive.js")))) {
    throw new Error(
      `Cannot find aerobeat-web-vendor-beatsaver at ${vendors}. ` +
        `These e2e tests require the sibling AeroBeat repos to be checked out alongside this one.`,
    );
  }
  if (!(await exists(join(authoring, "scripts", "measure-chart.mjs")))) {
    throw new Error(
      `Cannot find aerobeat-web-content-authoring at ${authoring}. ` +
        `Run npm install in that repo first; the converter needs its own node_modules.`,
    );
  }
  return { vendors, authoring };
}

/**
 * Run a package archive through AeroBeat's real intake.
 * @param {string} zipPath
 * @returns {Promise<{ok: true, manifest: any} | {ok: false, code: string, message: string}>}
 */
export async function inspectArchive(zipPath) {
  const { vendors } = await locateAuthoring();
  const script = join(vendors, "scripts", "e2e-inspect.mjs");
  try {
    const { stdout } = await run("node", [script, zipPath], { cwd: vendors, timeout: 120_000 });
    return { ok: true, manifest: JSON.parse(stdout) };
  } catch (error) {
    const stdout = /** @type {{stdout?: string}} */ (error).stdout ?? "";
    try {
      const parsed = JSON.parse(stdout);
      // Intake emits short codes ("archive", "unsupported") that we map onto the
      // published taxonomy so clients branch on one stable set of strings.
      /** @type {Record<string, string>} */
      const CODE_MAP = {
        archive: "archive_invalid",
        unsupported: "unsupported_format",
        provider_payload: "provider_payload",
        audio_unavailable: "audio_unavailable",
      };
      const raw = parsed.code ?? "provider_payload";
      return { ok: false, code: CODE_MAP[raw] ?? raw, message: parsed.message ?? "intake failed" };
    } catch {
      return {
        ok: false,
        code: "provider_payload",
        message: /** @type {Error} */ (error).message,
      };
    }
  }
}

/**
 * Run one difficulty through AeroBeat's real converter and return the measured
 * chart statistics. Requires the .dat and its sibling Info.dat staged in the same
 * directory with the names intake expects (ExpertStandard.dat / info.dat).
 *
 * @param {string} datPath
 */
export async function measureChart(datPath) {
  const { authoring } = await locateAuthoring();
  const { stdout } = await run("node", ["scripts/measure-chart.mjs", datPath], {
    cwd: authoring,
    timeout: 120_000,
  });
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}");
}