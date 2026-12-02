/**
 * Unit tests for the Study smoke ASSERTION logic only (validators, coverage,
 * retry policy, redaction). They prove the smoke rejects bad production
 * responses; they are not — and must never be reported as — production
 * acceptance. Production acceptance is the live run of
 * scripts/study-production-smoke.mjs + e2e/production/study.prod.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  annotation, buildOutline, canonicalVideoUrl, computeCoverage, defaultJobBudget, isValidQuizQuestion, parseBoundedInt, redact,
  remainingBudget, retryDecision, validateChunkResponse, validateHealth, validateSynthesis, validateTranscriptPlan,
  videoIdFromUrl,
} from "./study-smoke-lib.mjs";

const plan = (overrides = {}) => ({
  protocol: 2,
  videoId: "dQw4w9WgXcQ",
  source: "youtube",
  title: "A video",
  track: { language: "en", kind: "manual", format: null },
  timed: true,
  totalSegments: 60,
  totalChars: 2400,
  chunks: [
    { index: 0, start: 0, end: 100, contextLines: 0, segments: 30, text: "[0:00] hello" },
    { index: 1, start: 100, end: 212, contextLines: 3, segments: 30, text: "[1:40] world" },
  ],
  coveredSegments: 60,
  omitted: [],
  ...overrides,
});

const notes = (overrides = {}) => ({
  summary: "Part summary",
  sections: [{ heading: "Intro", timestamp: 0, points: ["A point"], explanation: null, examples: [] }],
  definitions: [],
  keyConcepts: [{ text: "Concept", timestamp: 0 }],
  facts: [],
  formulas: [],
  quiz: [{ question: "Q?", options: ["a", "b", "c"], answerIndex: 1, explanation: "", timestamp: 0 }],
  flashcards: [{ front: "F", back: "B", timestamp: 0 }],
  ...overrides,
});

test("redact removes passwords, tokens, bearer headers and emails", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl";
  const out = redact(`user smoke@example.com pw hunter2-secret token ${jwt} Authorization: Bearer abc.def.ghi`, ["hunter2-secret"]);
  assert.ok(!out.includes("hunter2-secret"));
  assert.ok(!out.includes(jwt));
  assert.ok(!out.includes("smoke@example.com"));
  assert.ok(!out.includes("abc.def.ghi"));
});

test("annotation escapes workflow-command metacharacters", () => {
  assert.equal(annotation("error", "a:b,c", "50%\nnext"), "::error title=a%3Ab%2Cc::50%25%0Anext");
});

test("videoIdFromUrl mirrors supabase/functions/study/youtube.ts parseVideoId", () => {
  const id = "dQw4w9WgXcQ";
  for (const accepted of [
    `https://www.youtube.com/watch?v=${id}`, `https://youtu.be/${id}?t=3`, `https://www.youtu.be/${id}`,
    `https://youtube.com/shorts/${id}`, `https://m.youtube.com/watch?v=${id}`, `https://music.youtube.com/watch?v=${id}`,
    `https://www.youtube-nocookie.com/embed/${id}`, `https://youtube-nocookie.com/embed/${id}`,
    `https://www.youtube.com/v/${id}`, `https://www.youtube.com/e/${id}`, `https://www.youtube.com/live/${id}`,
    `https://www.youtube.com/EMBED/${id}`, `youtube.com/watch?v=${id}`, id,
  ]) assert.equal(videoIdFromUrl(accepted), id, accepted);
  for (const rejected of [
    `https://example.com/watch?v=${id}`, `https://user:pw@evil.example/watch?v=${id}`, "https://www.youtube.com/watch?v=short",
    `https://www.youtube.com/channel/${id}`, "", "not a url",
  ]) assert.equal(videoIdFromUrl(rejected), null, rejected);
});

test("canonicalVideoUrl only ever emits a clean watch URL (no userinfo, tokens or injected commands)", () => {
  const injected = "https://youtube.com/watch?x=1\n::error::injected&token=SECRET&v=dQw4w9WgXcQ";
  const url = canonicalVideoUrl(videoIdFromUrl(injected));
  assert.equal(url, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.throws(() => canonicalVideoUrl("bad\n::x"));
});

test("validateHealth requires protocol 2", () => {
  assert.equal(validateHealth({ ok: true, protocol: 2, limits: { maxChunks: 40 } }).ok, true);
  assert.equal(validateHealth({ ok: true }).ok, false);
  assert.equal(validateHealth(null).ok, false);
});

test("validateTranscriptPlan accepts a complete real-shaped plan", () => {
  const v = validateTranscriptPlan(plan(), { expectedVideoId: "dQw4w9WgXcQ", maxChunks: 4 });
  assert.equal(v.ok, true, v.detail);
});

test("validateTranscriptPlan rejects omitted ranges, partial coverage, wrong video, imports and cost overruns", () => {
  const opts = { expectedVideoId: "dQw4w9WgXcQ", maxChunks: 4 };
  assert.equal(validateTranscriptPlan(plan({ omitted: [{ start: 1, end: 2, segments: 1 }] }), opts).ok, false);
  assert.equal(validateTranscriptPlan(plan({ coveredSegments: 30 }), opts).ok, false);
  assert.equal(validateTranscriptPlan(plan({ videoId: "xxxxxxxxxxx" }), opts).ok, false);
  assert.equal(validateTranscriptPlan(plan({ source: "import" }), opts).ok, false);
  assert.equal(validateTranscriptPlan(plan(), { ...opts, maxChunks: 1 }).ok, false);
  assert.equal(validateTranscriptPlan(plan({ chunks: [] }), opts).ok, false);
  assert.equal(validateTranscriptPlan(plan({ totalSegments: 0 }), opts).ok, false);
});

test("validateChunkResponse checks sections, quiz and flashcards", () => {
  assert.equal(validateChunkResponse({ notes: notes(), index: 0, model: "m" }, 0).ok, true);
  assert.equal(validateChunkResponse({ notes: notes(), index: 1 }, 0).ok, false);
  assert.equal(validateChunkResponse({ notes: notes({ sections: [] }), index: 0 }, 0).ok, false);
  assert.equal(validateChunkResponse({ notes: notes({ quiz: [{ question: "Q", options: ["a"], answerIndex: 0 }] }), index: 0 }, 0).ok, false);
  assert.equal(validateChunkResponse({ notes: notes({ quiz: [{ question: "Q", options: ["a", "b"], answerIndex: 2 }] }), index: 0 }, 0).ok, false);
  assert.equal(validateChunkResponse({ notes: notes({ flashcards: [{ front: "F", back: "" }] }), index: 0 }, 0).ok, false);
  // Empty-but-valid arrays are allowed per part; the smoke requires totals > 0 across parts.
  assert.equal(validateChunkResponse({ notes: notes({ quiz: [], flashcards: [] }), index: 0 }, 0).ok, true);
});

test("isValidQuizQuestion rejects case-insensitive duplicate options like the server", () => {
  assert.equal(isValidQuizQuestion({ question: "Q", options: ["Paris", "London"], answerIndex: 0 }), true);
  assert.equal(isValidQuizQuestion({ question: "Q", options: ["Paris", "paris "], answerIndex: 0 }), false);
  assert.equal(isValidQuizQuestion({ question: "Q", options: ["a", "b", "c", "d", "e", "f", "g"], answerIndex: 0 }), false);
});

test("job-wide generation budget covers exactly one generation plus a small retry allowance", () => {
  const job = defaultJobBudget(4);
  assert.equal(job, 9);
  // CI: the API layer is zero-spend, so the browser layer gets the whole budget (≥ one full pass).
  assert.equal(remainingBudget(job, { generationRequests: 0 }), 9);
  assert.ok(remainingBudget(job, { generationRequests: 0 }) >= 4 + 1);
  // Never enough for two full passes of the maximum-size video.
  assert.ok(job < 2 * (4 + 1));
  assert.equal(remainingBudget(job, { generationRequests: 20 }), 0);
  // A missing/corrupt usage record is treated as fully spent (fail closed).
  assert.equal(remainingBudget(job, null), 0);
  assert.equal(remainingBudget(job, { generationRequests: -1 }), 0);
});

test("validateSynthesis requires an overview or revision summary", () => {
  assert.equal(validateSynthesis({ synthesis: { title: "", mainTopic: "", overview: "x", revisionSummary: [] } }).ok, true);
  assert.equal(validateSynthesis({ synthesis: { title: "t", mainTopic: "", overview: "", revisionSummary: ["p"] } }).ok, true);
  assert.equal(validateSynthesis({ synthesis: { title: "t", mainTopic: "", overview: "", revisionSummary: [] } }).ok, false);
  assert.equal(validateSynthesis({}).ok, false);
});

test("computeCoverage follows the client rule: complete only when every segment was processed", () => {
  const p = plan();
  assert.equal(computeCoverage(p, [{ index: 0, segments: 30, status: "done" }, { index: 1, segments: 30, status: "done" }]).status, "complete");
  const partial = computeCoverage(p, [{ index: 0, segments: 30, status: "done" }, { index: 1, segments: 30, status: "failed" }]);
  assert.equal(partial.status, "partial");
  assert.deepEqual(partial.failedChunks, [1]);
  assert.equal(computeCoverage(plan({ omitted: [{ start: 0, end: 1, segments: 1 }] }), [{ index: 0, segments: 30, status: "done" }, { index: 1, segments: 30, status: "done" }]).status, "partial");
});

test("buildOutline mirrors the client synthesis request", () => {
  const outline = buildOutline(plan(), [notes(), notes({ summary: "" })], "complete");
  assert.equal(outline.titleHint, "A video");
  assert.equal(outline.sections.length, 2);
  assert.deepEqual(outline.summaries, ["Part summary"]);
  assert.equal(outline.coverage, "complete");
});

test("retryDecision is bounded and never retries fatal errors", () => {
  assert.equal(retryDecision({ status: 401, body: { code: "unauthorized" }, attempt: 0, rateWaits: 0 }).retry, false);
  assert.equal(retryDecision({ status: 403, body: { code: "access_pending" }, attempt: 0, rateWaits: 0 }).retry, false);
  assert.equal(retryDecision({ status: 429, body: { code: "usage_limit", retryable: false }, attempt: 0, rateWaits: 0 }).retry, false);
  const rl = retryDecision({ status: 429, body: { code: "rate_limited", retry_after: 7 }, attempt: 0, rateWaits: 0 });
  assert.deepEqual([rl.retry, rl.waitMs, rl.rateWait], [true, 7000, true]);
  assert.equal(retryDecision({ status: 429, body: { code: "rate_limited", retry_after: 7 }, attempt: 0, rateWaits: 3 }).retry, false);
  assert.equal(retryDecision({ status: 503, body: { code: "model_busy", retryable: true }, attempt: 0, rateWaits: 0 }).retry, true);
  assert.equal(retryDecision({ status: 503, body: { code: "model_busy", retryable: true }, attempt: 2, rateWaits: 0 }).retry, false);
  assert.equal(retryDecision({ status: 400, body: { code: "invalid_request" }, attempt: 0, rateWaits: 0 }).retry, false);
  assert.equal(retryDecision({ status: 0, body: { code: "network", retryable: true }, attempt: 0, rateWaits: 0 }).retry, true);
});

test("parseBoundedInt fails closed on malformed cost caps (no NaN can disable a cap)", () => {
  const opts = { min: 1, max: 8, fallback: 4 };
  assert.equal(parseBoundedInt(undefined, opts), 4);
  assert.equal(parseBoundedInt("", opts), 4);
  assert.equal(parseBoundedInt(" 3 ", opts), 3);
  for (const bad of ["abc", "NaN", "4.5", "-1", "0", "9", "1e3", "Infinity", "0x4"]) {
    assert.equal(parseBoundedInt(bad, opts), null, bad);
  }
});
