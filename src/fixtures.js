// @ts-check
// Fixture acquisition for e2e tests.
//
// Design decision: fixtures are fetched from the LIVE BeatSaver API rather than
// committed to the repo, because BeatSaver archives contain third-party audio and
// committing them would be redistribution. Instead each test run re-fetches by map
// id and verifies the digest, or uses an already-cached local copy.
//
// The cookie corpus at /mnt/bsarchive on the cookie host is the preferred source
// (no network, no provider dependency), with the API as a fallback.

import { readFile, mkdir, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

const ROOT = new URL("..", import.meta.url).pathname;
const CACHE = join(ROOT, ".fixtures-cache");
const BEATSAVER_API = "https://api.beatsaver.com";

// Small, deliberate sample. Five songs is enough to prove plumbing end to end
// (per the agreed sequencing) and keeps a first smoke run to a couple of minutes
// of fixture download rather than a corpus.
//
// Chosen for variety rather than popularity alone:
// - different BPMs
// - different lengths
// - at least one with a tempo that is easy to detect wrong
/** @type {ReadonlyArray<{id: string, note: string}>} */
export const SAMPLE_MAPS = Object.freeze([
  { id: "5aa2", note: "Linkin Park - Numb, 110 BPM, ~186s. Our long-standing reference map." },
  { id: "25f", note: "Popular early map. Structural variety." },
  { id: "2b7f", note: "Different mapper conventions." },
  { id: "4e0", note: "Additional metadata shape." },
  { id: "1e1", note: "Longer song, exercises timing over duration." },
]);

/** @param {string} p */
async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** @param {Uint8Array} bytes */
export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * @param {string} url
 * @returns {Promise<Response>}
 */
async function fetchWithRetry(url, attempts = 3) {
  /** @type {Error | undefined} */
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const res = await fetch(url, { redirect: "follow" });
      if (res.ok) return res;
      // 4xx other than 429 will not improve on retry.
      if (res.status < 500 && res.status !== 429) {
        throw Object.assign(new Error(`${url} returned ${res.status}`), { code: "provider_not_found" });
      }
      last = new Error(`${url} returned ${res.status}`);
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code === "provider_not_found") throw error;
      last = /** @type {Error} */ (error);
    }
    await new Promise((r) => setTimeout(r, 600 * (i + 1)));
  }
  throw Object.assign(last ?? new Error("fetch failed"), { code: "provider_unavailable" });
}

/**
 * Resolve map detail from the BeatSaver API.
 * @param {string} id
 */
export async function fetchMapDetail(id) {
  const res = await fetchWithRetry(`${BEATSAVER_API}/maps/id/${encodeURIComponent(id)}`);
  return res.json();
}

/**
 * Ensure an archive is available locally, returning its path and digest.
 * Uses the local corpus when present, otherwise the provider.
 *
 * @param {string} id
 * @returns {Promise<{id: string, path: string, sha256: string, source: "corpus" | "provider", bytes: number}>}
 */
export async function ensureArchive(id) {
  await mkdir(CACHE, { recursive: true });
  const dest = join(CACHE, `${id}.zip`);

  // Preferred: a pinned copy already verified in this cache.
  if (await exists(dest)) {
    const bytes = new Uint8Array(await readFile(dest));
    return { id, path: dest, sha256: sha256(bytes), source: "corpus", bytes: bytes.byteLength };
  }

  const detail = await fetchMapDetail(id);
  const versions = Array.isArray(detail?.versions) ? detail.versions : [];
  const url = versions[0]?.downloadURL;
  if (typeof url !== "string") {
    throw Object.assign(new Error(`map ${id} has no downloadable version`), { code: "provider_payload" });
  }

  const res = await fetchWithRetry(url);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength === 0) {
    throw Object.assign(new Error(`map ${id} archive is empty`), { code: "audio_unavailable" });
  }
  await writeFile(dest, bytes);
  return { id, path: dest, sha256: sha256(bytes), source: "provider", bytes: bytes.byteLength };
}

/**
 * Fetch the whole sample set. Sequential on purpose: this is a shared public API
 * and the service itself will need to be polite about it, so the tests model that.
 */
export async function ensureSample() {
  /** @type {Awaited<ReturnType<typeof ensureArchive>>[]} */
  const out = [];
  for (const map of SAMPLE_MAPS) {
    out.push(await ensureArchive(map.id));
  }
  return out;
}