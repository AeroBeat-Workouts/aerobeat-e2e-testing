// @ts-check
// Queue and admission semantics.
//
// These tests encode the rules the service must satisfy, using an in-memory model
// rather than a running service, so they can be written before the service exists
// and then used to prove the real implementation matches.
//
// The rules under test come from the architecture plan:
// - tiers are a queue priority and a rate limit, never a separate code path
// - no tier is excluded from cold generation; every tier is bounded
// - guests cannot trigger cold generation at all, but do get cached songs
// - playlists are paid-tier only because they consume quota far faster
// - the same request twice must not produce two runs

import assert from "node:assert/strict";
import { suite, test, expectCode } from "../../scripts/run-tests.js";
import { ERROR_CODES } from "../../src/error-codes.js";

/** @typedef {"guest"|"free"|"paid"|"admin"} Tier */

const TIERS = /** @type {const} */ ({
  guest: { name: "guest", coldQuota: 0, priority: 0, playlists: false, batch: false },
  free: { name: "free", coldQuota: 3, priority: 1, playlists: false, batch: false },
  paid: { name: "paid", coldQuota: 50, priority: 2, playlists: true, batch: true },
  admin: { name: "admin", coldQuota: Infinity, priority: 3, playlists: true, batch: true },
});

/**
 * Minimal admission model. Deliberately a plain function so the rules are
 * readable and directly testable; the real service must match this behaviour.
 *
 * @param {{tier: Tier, kind: "single"|"playlist"|"batch", usedToday: number, authenticated: boolean}} req
 * @returns {{admitted: true, priority: number} | {admitted: false, code: string}}
 */
function admit(req) {
  if (req.kind === "single" && !req.authenticated) {
    return { admitted: false, code: "unauthenticated" };
  }
  if (!req.authenticated) {
    return { admitted: false, code: "unauthenticated" };
  }
  const tier = TIERS[req.tier];
  if (req.kind === "playlist" && !tier.playlists) {
    return { admitted: false, code: "forbidden_tier" };
  }
  if (req.kind === "batch" && !tier.batch) {
    return { admitted: false, code: "forbidden_tier" };
  }
  if (req.usedToday >= tier.coldQuota) {
    return { admitted: false, code: "quota_exhausted" };
  }
  return { admitted: true, priority: tier.priority };
}

suite("admission by tier");

test("guest cannot trigger cold generation but is not an error condition for cached songs", () => {
  const cold = admit({ tier: "guest", kind: "single", usedToday: 0, authenticated: false });
  assert.equal(cold.admitted, false);
  assert.equal(/** @type {{code:string}} */ (cold).code, "unauthenticated");
  // The guest path for cached songs never reaches admission at all; it is served
  // from the cache before this logic is consulted. That is by design.
});

test("every authenticated tier can request at least one cold generation", () => {
  // Decision: no tier is excluded from cold generation. This is the test that
  // stops a future refactor from quietly gatekeeping the free tier out entirely.
  for (const tier of /** @type {Tier[]} */ (["free", "paid", "admin"])) {
    const r = admit({ tier, kind: "single", usedToday: 0, authenticated: true });
    assert.equal(r.admitted, true, `${tier} must be able to request a cold generation`);
  }
});

test("every tier is bounded except admin", () => {
  for (const tier of /** @type {Tier[]} */ (["free", "paid"])) {
    const atLimit = admit({ tier, kind: "single", usedToday: TIERS[tier].coldQuota, authenticated: true });
    assert.equal(atLimit.admitted, false);
    assert.equal(/** @type {{code:string}} */ (atLimit).code, "quota_exhausted");
  }
  const adminAtHuge = admit({ tier: "admin", kind: "single", usedToday: 100000, authenticated: true });
  assert.equal(adminAtHuge.admitted, true);
});

test("quota is per-window, so a second request within quota still succeeds", () => {
  const first = admit({ tier: "free", kind: "single", usedToday: 0, authenticated: true });
  const second = admit({ tier: "free", kind: "single", usedToday: 1, authenticated: true });
  assert.equal(first.admitted, true);
  assert.equal(second.admitted, true);
});

test("playlists are paid-tier only", () => {
  for (const tier of /** @type {Tier[]} */ (["free", "guest"])) {
    const r = admit({ tier, kind: "playlist", usedToday: 0, authenticated: tier !== "guest" });
    assert.equal(r.admitted, false);
    assert.equal(/** @type {{code:string}} */ (r).code, tier === "guest" ? "unauthenticated" : "forbidden_tier");
  }
  for (const tier of /** @type {Tier[]} */ (["paid", "admin"])) {
    const r = admit({ tier, kind: "playlist", usedToday: 0, authenticated: true });
    assert.equal(r.admitted, true, `${tier} may use playlists`);
  }
});

test("batch upload is paid-tier only", () => {
  const freeBatch = admit({ tier: "free", kind: "batch", usedToday: 0, authenticated: true });
  assert.equal(freeBatch.admitted, false);
  assert.equal(/** @type {{code:string}} */ (freeBatch).code, "forbidden_tier");
  const paidBatch = admit({ tier: "paid", kind: "batch", usedToday: 0, authenticated: true });
  assert.equal(paidBatch.admitted, true);
});

test("queue priority order is guest < free < paid < admin", () => {
  const order = /** @type {Tier[]} */ (["guest", "free", "paid", "admin"]).map((t) => TIERS[t].priority);
  for (let i = 1; i < order.length; i += 1) {
    assert.ok(order[i] > order[i - 1], "priority must increase with tier");
  }
});

test("playlist consumption is charged against the same quota as singles", () => {
  // A playlist is many songs; the plan says it burns quota faster. The exact
  // accounting is a service decision, but it must not be free.
  const paidAtLimit = admit({ tier: "paid", kind: "playlist", usedToday: TIERS.paid.coldQuota, authenticated: true });
  assert.equal(paidAtLimit.admitted, false, "a playlist must still be bounded by quota");
});

suite("work-level idempotency");

test("the same (provider, mapId, recipe) resolves to one run", () => {
  // The cache key is the idempotency mechanism; no separate Idempotency-Key
  // header is needed (an earlier draft proposed one and it was cut).
  /** @type {Map<string, string>} */
  const runs = new Map();
  /**
   * @param {string} provider
   * @param {string} mapId
   * @param {string} recipe
   */
  function enqueue(provider, mapId, recipe) {
    const key = `${provider}\u0000${mapId}\u0000${recipe}`;
    const existing = runs.get(key);
    if (existing !== undefined) return existing;
    const id = `run-${runs.size + 1}`;
    runs.set(key, id);
    return id;
  }
  const a = enqueue("beatsaver", "5aa2", "recipe-v1");
  const b = enqueue("beatsaver", "5aa2", "recipe-v1");
  const c = enqueue("beatsaver", "5aa2", "recipe-v2");
  assert.equal(a, b, "identical request must map to the same run");
  assert.notEqual(a, c, "a different recipe is a different run");
  assert.equal(runs.size, 2);
});

test("per-map identity means two mappers of one song are distinct runs", () => {
  /** @type {Set<string>} */
  const seen = new Set();
  /**
   * @param {string} mapId
   */
  function key(mapId) {
    // Note: no audio hash in the identity. This is deliberate - the per-map
    // decision means two maps of the same song stay distinct.
    const k = `beatsaver\u0000${mapId}\u0000recipe-v1`;
    seen.add(k);
    return k;
  }
  key("5aa2");
  key("aaaa");
  assert.equal(seen.size, 2, "different map ids must not collapse");
});

suite("error codes referenced by admission exist in the taxonomy");

test("admission only returns codes the taxonomy knows", () => {
  const used = new Set(["unauthenticated", "forbidden_tier", "quota_exhausted"]);
  for (const code of used) {
    assert.ok(code in ERROR_CODES, `${code} must be in the published taxonomy`);
  }
  // Guards that these are not accidentally renamed later.
  assert.equal(ERROR_CODES.unauthenticated.httpStatus, 401);
  assert.equal(ERROR_CODES.forbidden_tier.httpStatus, 403);
  assert.equal(ERROR_CODES.quota_exhausted.httpStatus, 429);
});