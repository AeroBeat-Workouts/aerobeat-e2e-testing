// @ts-check
// Authoritative error taxonomy for the AeroBeat generative map service.
//
// These codes are a public contract: the AeroBeat client branches on them to decide
// what to tell the athlete. Adding a code is a deliberate act. Renaming one is a
// breaking change. Every code here should be produced by a test in test/e2e/ that
// asserts it, so the taxonomy cannot drift from the implementation.
//
// Naming follows the existing AeroBeat vendor convention (see
// aerobeat-web-vendor-beatsaver/src/errors.js), which uses snake_case codes rather
// than SCREAMING_SNAKE. Keeping that consistency matters more than the casing itself.

/**
 * @typedef {object} ErrorCodeSpec
 * @property {string} code             Machine-readable identifier sent to clients.
 * @property {number} httpStatus       HTTP status the API maps this to.
 * @property {boolean} retryable       Whether a client may sensibly retry unchanged.
 * @property {string} athleteMessage   Plain-language text safe to show an athlete.
 * @property {string} when            When the service emits this.
 */

/** @type {Readonly<Record<string, ErrorCodeSpec>>} */
export const ERROR_CODES = Object.freeze({
  // ---- Request shape and authorization ------------------------------------
  invalid_request: {
    code: "invalid_request",
    httpStatus: 400,
    retryable: false,
    athleteMessage: "That request was not understood.",
    when: "Missing/malformed fields, unknown provider, unknown mode, bad star ladder.",
  },
  unauthenticated: {
    code: "unauthenticated",
    httpStatus: 401,
    retryable: false,
    athleteMessage: "Please sign in to request a new song.",
    when: "A cold generation was requested with no valid token.",
  },
  forbidden_tier: {
    code: "forbidden_tier",
    httpStatus: 403,
    retryable: false,
    athleteMessage: "This feature needs a higher account tier.",
    when: "Principal's tier does not include the operation (e.g. playlist on free).",
  },

  // ---- Quota and admission ------------------------------------------------
  quota_exhausted: {
    code: "quota_exhausted",
    httpStatus: 429,
    retryable: false,
    athleteMessage: "You have used today's new-song requests. Cached songs still work.",
    when: "Principal has consumed its cold-generation allowance for the window.",
  },
  rate_limited: {
    code: "rate_limited",
    httpStatus: 429,
    retryable: true,
    athleteMessage: "Too many requests just now. Try again shortly.",
    when: "Burst rate exceeded, independent of quota.",
  },
  restart_limited: {
    code: "restart_limited",
    httpStatus: 429,
    retryable: true,
    athleteMessage: "This song could not be prepared after several tries. Try again later.",
    when: "A failed or finished conversion job was started again too often (shared per job, 3 per 24 hours by default). details: jobId, retryAt, retryAfterSeconds.",
  },

  // ---- Provider -----------------------------------------------------------
  provider_payload: {
    code: "provider_payload",
    httpStatus: 422,
    retryable: false,
    athleteMessage: "That map's files could not be read.",
    when: "Provider returned an archive that fails structural intake (bad zip, no Info.dat, no audio reference).",
  },
  archive_invalid: {
    code: "archive_invalid",
    httpStatus: 422,
    retryable: false,
    athleteMessage: "That map's file is damaged and cannot be used.",
    when: "Archive is not a readable zip, fails CRC, exceeds limits, or has forbidden entry paths. Distinct from provider_payload, which means the zip was readable but its contents are unusable.",
  },
  unsupported_format: {
    code: "unsupported_format",
    httpStatus: 422,
    retryable: false,
    athleteMessage: "That map uses a file format we cannot convert.",
    when: "Beat Saber map or metadata version outside the supported set (e.g. a difficulty with no supported version declaration).",
  },
  provider_not_found: {
    code: "provider_not_found",
    httpStatus: 404,
    retryable: false,
    athleteMessage: "That song is not available from the provider.",
    when: "Provider has no such map (deleted, wrong id, region-blocked).",
  },
  provider_unavailable: {
    code: "provider_unavailable",
    httpStatus: 502,
    retryable: true,
    athleteMessage: "The song service is not responding. Try again later.",
    when: "Provider 5xx, timeout, or transport failure.",
  },
  audio_unavailable: {
    code: "audio_unavailable",
    httpStatus: 422,
    retryable: false,
    athleteMessage: "The audio for that song could not be obtained.",
    when: "Map exists but its audio cannot be fetched, decoded, or is missing from the archive.",
  },

  // ---- Generation and compute --------------------------------------------
  compute_unavailable: {
    code: "compute_unavailable",
    httpStatus: 503,
    retryable: true,
    athleteMessage: "The mapping service is busy. Your song is queued.",
    when: "No generation capacity available. Never silently fall back to CPU.",
  },
  worker_lost: {
    code: "worker_lost",
    httpStatus: 503,
    retryable: true,
    athleteMessage: "Preparing this song was interrupted. Try again.",
    when: "Stored on a failed job whose worker stopped (lease expired) more often than the reclaim cap allows.",
  },
  generation_failed: {
    code: "generation_failed",
    httpStatus: 500,
    retryable: true,
    athleteMessage: "We could not build a playable map for that song.",
    when: "Generator ran but produced output that fails the acceptance gate.",
  },
  input_stale: {
    code: "input_stale",
    httpStatus: 409,
    retryable: false,
    athleteMessage: "That map has changed since we prepared it.",
    when: "Stored archive digest differs from the provider's current archive for the same map id.",
  },

  taken_down: {
    code: "taken_down",
    httpStatus: 410,
    retryable: false,
    athleteMessage: "This song's map has been removed and is no longer available.",
    when: "An admin removed the map. Tombstoned, so it is never regenerated.",
  },
  version_unavailable: {
    code: "version_unavailable",
    httpStatus: 400,
    retryable: false,
    athleteMessage: "That map version is not available. Try the current version.",
    when: "Requested bsgen version is not one of legacy/stable/preview, or the tier does not allow new generation (legacy).",
  },
  audio_mismatch: {
    code: "audio_mismatch",
    httpStatus: 422,
    retryable: false,
    athleteMessage: "Your copy of this song does not match the one this map was made for.",
    when: "Client-side assembly: the athlete's audio fails the manifest check (hash, or duration for extracted audio).",
  },

  // ---- Device-code sign-in (RFC 8628 names) -------------------------------
  authorization_pending: {
    code: "authorization_pending",
    httpStatus: 400,
    retryable: true,
    athleteMessage: "Waiting for you to approve the code on your phone or computer.",
    when: "A headset polls for its device-code token before the athlete approved the code.",
  },
  expired_token: {
    code: "expired_token",
    httpStatus: 400,
    retryable: false,
    athleteMessage: "That sign-in code has expired. Start again for a new one.",
    when: "A device code was used after it expired.",
  },

  // ---- Friends --------------------------------------------------------------
  handle_taken: {
    code: "handle_taken",
    httpStatus: 409,
    retryable: false,
    athleteMessage: "That handle is taken. Choose another.",
    when: "Another athlete already claimed this case-insensitive handle name.",
  },
  age_required: {
    code: "age_required",
    httpStatus: 403,
    retryable: false,
    athleteMessage: "Please tell us your birth month and year to use Friends.",
    when: "A Friends route was called before the athlete answered the age step.",
  },

  // ---- My Music -------------------------------------------------------------
  uploads_disabled: {
    code: "uploads_disabled",
    httpStatus: 403,
    retryable: false,
    athleteMessage: "Uploads are turned off for this account after repeated copyright notices.",
    when: "Adding a song to My Music (file or YouTube link) after the account reached the copyright strike limit.",
  },

  // ---- Internal -----------------------------------------------------------
  internal: {
    code: "internal",
    httpStatus: 500,
    retryable: true,
    athleteMessage: "Something went wrong on our side.",
    when: "Unclassified failure. Should be rare; each occurrence is a bug.",
  },
});

/** @returns {string[]} */
export function allCodes() {
  return Object.keys(ERROR_CODES);
}

/**
 * Contract check: codes returned to clients must be in the taxonomy.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isKnownCode(error) {
  const code = /** @type {{code?: unknown}} */ (error)?.code;
  return typeof code === "string" && code in ERROR_CODES;
}