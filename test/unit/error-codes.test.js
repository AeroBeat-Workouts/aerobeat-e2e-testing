// @ts-check
// Error taxonomy contract tests.
//
// These run without any network or generation, so they are the fast unit layer.
// Their job is to keep the published error codes stable and internally consistent:
// a client branches on these strings, so drift here is a breaking change.

import assert from "node:assert/strict";
import { suite, test, expectCode } from "../../scripts/run-tests.js";
import { ERROR_CODES, allCodes, isKnownCode } from "../../src/error-codes.js";

suite("error taxonomy");

test("every code is self-consistent", () => {
  for (const [key, spec] of Object.entries(ERROR_CODES)) {
    assert.equal(spec.code, key, `code property must match its key for ${key}`);
    assert.ok(spec.httpStatus >= 400 && spec.httpStatus <= 599, `${key} has a valid HTTP status`);
    assert.equal(typeof spec.retryable, "boolean", `${key} declares retryability`);
    assert.ok(spec.athleteMessage.length > 0, `${key} has athlete-facing text`);
    assert.ok(spec.when.length > 0, `${key} documents when it fires`);
  }
});

test("athlete messages are plain language, not internal jargon", () => {
  // A message an athlete reads should not leak internal terms. This is a light
  // guard, not a style police: it catches the obvious cases only.
  const banned = ["null", "undefined", "stack", "SQL", "exception", "node_modules"];
  for (const [key, spec] of Object.entries(ERROR_CODES)) {
    const lowered = spec.athleteMessage.toLowerCase();
    for (const term of banned) {
      assert.ok(
        !lowered.includes(term.toLowerCase()),
        `${key} athlete message must not contain "${term}"`,
      );
    }
  }
});

test("retryable codes are the ones a client can sensibly retry unchanged", () => {
  const retryable = allCodes().filter((c) => ERROR_CODES[c].retryable).sort();
  assert.deepEqual(retryable, [
    "compute_unavailable",
    "generation_failed",
    "internal",
    "provider_unavailable",
    "rate_limited",
  ]);
});

test("non-retryable client errors use 4xx and retryable ones do not use 4xx-only semantics", () => {
  for (const key of allCodes()) {
    const spec = ERROR_CODES[key];
    if (!spec.retryable) continue;
    // A retryable 4xx is only acceptable for rate limiting, where retrying later
    // genuinely helps.
    if (spec.httpStatus >= 400 && spec.httpStatus < 500) {
      assert.equal(key, "rate_limited", `${key} is retryable but returns ${spec.httpStatus}`);
    }
  }
});

test("isKnownCode accepts known codes and rejects unknown ones", () => {
  assert.equal(isKnownCode({ code: "quota_exhausted" }), true);
  assert.equal(isKnownCode({ code: "not_a_real_code" }), false);
  assert.equal(isKnownCode({}), false);
  assert.equal(isKnownCode(null), false);
  assert.equal(isKnownCode({ code: 42 }), false);
});

test("expectCode helper distinguishes right code, wrong code, and no throw", async () => {
  const withCode = (code) => () => {
    throw Object.assign(new Error("boom"), { code });
  };
  await expectCode(withCode("provider_not_found"), "provider_not_found");

  await assert.rejects(
    () => expectCode(withCode("provider_unavailable"), "provider_not_found"),
    /expected error code "provider_not_found", got "provider_unavailable"/,
  );

  await assert.rejects(
    () => expectCode(() => undefined, "provider_not_found"),
    /nothing was thrown/,
  );
});

test("audio_unavailable is distinct from provider payload failure", () => {
  // These are easy to collapse by accident. A map that exists but whose audio
  // cannot be decoded is a different situation for the athlete than a map whose
  // archive is structurally broken, and they must not share a code.
  assert.notEqual(ERROR_CODES.audio_unavailable.code, ERROR_CODES.provider_payload.code);
  assert.equal(ERROR_CODES.audio_unavailable.retryable, false);
  assert.equal(ERROR_CODES.provider_payload.retryable, false);
});

test("compute_unavailable never silently means degraded output", () => {
  // The plan pins production to GPU and returns compute_unavailable rather than
  // falling back to CPU, because CPU output is measurably worse and the athlete
  // cannot tell. This test exists so that decision cannot be quietly reversed.
  assert.equal(ERROR_CODES.compute_unavailable.retryable, true);
  assert.match(ERROR_CODES.compute_unavailable.athleteMessage, /queued/i);
});