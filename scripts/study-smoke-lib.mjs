/**
 * Pure helpers for the authenticated Study production smoke
 * (scripts/study-production-smoke.mjs). Kept free of I/O so the assertion
 * logic itself is unit-testable with `node --test`.
 *
 * Every validator mirrors the real server contract in
 * supabase/functions/study/handler.ts + generate.ts and the client merge rules in
 * src/lib/study/merge.ts. Nothing here fabricates or mocks production data:
 * the smoke feeds these functions the live production responses.
 */

/** Matches compact JWS/JWT strings so they can never reach a log line. */
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;

/**
 * Remove tokens, bearer headers, email addresses and every explicitly supplied
 * secret value from a string before it is logged.
 */
export function redact(value, secrets = []) {
  let text = typeof value === "string" ? value : String(value ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) text = text.split(secret).join("[REDACTED]");
  }
  return text
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(JWT_PATTERN, "[REDACTED_JWT]")
    .replace(EMAIL_PATTERN, "[REDACTED_EMAIL]");
}

/** Escape a value for a GitHub Actions workflow command (`::notice title=...::message`). */
export function escapeCommandData(value) {
  return String(value).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

export function escapeCommandProperty(value) {
  return escapeCommandData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

export function annotation(level, title, message) {
  return `::${level} title=${escapeCommandProperty(title)}::${escapeCommandData(message)}`;
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const YT_HOSTS = new Set([
  "www.youtube.com", "youtube.com", "m.youtube.com", "music.youtube.com",
  "www.youtube-nocookie.com", "youtube-nocookie.com",
]);
const PATH_PREFIXES = new Set(["shorts", "embed", "live", "v", "e"]);

/**
 * Exact port of supabase/functions/study/youtube.ts parseVideoId, so the smoke
 * accepts precisely the links the production Study function accepts.
 */
export function videoIdFromUrl(input) {
  const raw = String(input ?? "").trim();
  if (!raw) return null;
  if (VIDEO_ID.test(raw)) return raw;
  try {
    const url = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
    const host = url.hostname.toLowerCase();
    const youtuBe = host === "youtu.be" || host === "www.youtu.be";
    if (!youtuBe && !YT_HOSTS.has(host)) return null;
    if (youtuBe) {
      const id = url.pathname.slice(1).split("/")[0];
      return VIDEO_ID.test(id) ? id : null;
    }
    const v = url.searchParams.get("v");
    if (v && VIDEO_ID.test(v)) return v;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length >= 2 && PATH_PREFIXES.has(parts[0].toLowerCase()) && VIDEO_ID.test(parts[1])) return parts[1];
    return null;
  } catch {
    return null;
  }
}

/**
 * Canonical watch URL rebuilt from a validated id. The smoke only ever sends and
 * logs this — never the raw dispatch input (which could carry userinfo, tokens or
 * newline-injected workflow commands).
 */
export function canonicalVideoUrl(videoId) {
  if (!VIDEO_ID.test(String(videoId ?? ""))) throw new Error("invalid video id");
  return `https://www.youtube.com/watch?v=${videoId}`;
}

const nonEmpty = (v) => typeof v === "string" && v.trim().length > 0;
const result = (ok, detail) => ({ ok, detail });

/** GET /functions/v1/study → { ok: true, protocol: 2, limits } */
export function validateHealth(body) {
  if (!body || typeof body !== "object") return result(false, "health response is not a JSON object");
  if (body.protocol !== 2) return result(false, `protocol=${JSON.stringify(body.protocol)} (expected 2 — chunked pipeline)`);
  const maxChunks = body.limits?.maxChunks;
  return result(true, `protocol 2, server maxChunks=${Number.isInteger(maxChunks) ? maxChunks : "unknown"}`);
}

/**
 * POST { action: "transcript", url } → full transcript plan (handler.ts handleTranscript).
 * Verifies real caption extraction and that the plan covers the whole transcript.
 */
export function validateTranscriptPlan(plan, { expectedVideoId, maxChunks }) {
  const problems = [];
  if (!plan || typeof plan !== "object") return result(false, "transcript response is not a JSON object");
  if (plan.protocol !== 2) problems.push(`protocol=${JSON.stringify(plan.protocol)}`);
  if (plan.source !== "youtube") problems.push(`source=${JSON.stringify(plan.source)} (expected youtube)`);
  if (expectedVideoId && plan.videoId !== expectedVideoId) problems.push(`videoId mismatch (${JSON.stringify(plan.videoId)})`);
  if (!Number.isInteger(plan.totalSegments) || plan.totalSegments <= 0) problems.push("no caption segments");
  if (!Number.isInteger(plan.totalChars) || plan.totalChars <= 0) problems.push("no transcript characters");
  const kind = plan.track?.kind;
  if (kind !== "manual" && kind !== "asr") problems.push(`caption track kind=${JSON.stringify(kind)}`);
  const chunks = Array.isArray(plan.chunks) ? plan.chunks : null;
  if (!chunks || chunks.length === 0) problems.push("no transcript chunks");
  if (chunks) {
    if (Number.isInteger(maxChunks) && chunks.length > maxChunks) {
      problems.push(`${chunks.length} chunks exceeds the smoke cost cap of ${maxChunks} — use a shorter video`);
    }
    chunks.forEach((c, i) => {
      if (!c || c.index !== i) problems.push(`chunk ${i} has index ${JSON.stringify(c?.index)}`);
      if (!nonEmpty(c?.text)) problems.push(`chunk ${i} has no text`);
      if (!Number.isInteger(c?.segments) || c.segments <= 0) problems.push(`chunk ${i} owns no segments`);
    });
    const owned = chunks.reduce((n, c) => n + (Number.isInteger(c?.segments) ? c.segments : 0), 0);
    if (owned !== plan.coveredSegments) problems.push(`chunks own ${owned} segments but coveredSegments=${plan.coveredSegments}`);
  }
  if (plan.coveredSegments !== plan.totalSegments) problems.push(`coveredSegments=${plan.coveredSegments} of ${plan.totalSegments}`);
  if (!Array.isArray(plan.omitted) || plan.omitted.length > 0) problems.push("transcript has omitted ranges");
  if (problems.length) return result(false, problems.join("; "));
  return result(true, `${plan.totalSegments} caption segments (${plan.totalChars} chars, ${kind} track ${plan.track?.language ?? "?"}) in ${chunks.length} chunk(s)`);
}

/** A quiz question exactly as generate.ts parseQuizQuestion guarantees it. */
export function isValidQuizQuestion(q) {
  if (!q || !nonEmpty(q.question) || !Array.isArray(q.options)) return false;
  if (q.options.length < 2 || q.options.length > 6 || !q.options.every(nonEmpty)) return false;
  // Duplicate options (case-insensitive) make the answer ambiguous; the server rejects them too.
  if (new Set(q.options.map((o) => o.trim().toLowerCase())).size !== q.options.length) return false;
  return Number.isInteger(q.answerIndex) && q.answerIndex >= 0 && q.answerIndex < q.options.length;
}

export function isValidFlashcard(c) {
  return Boolean(c) && nonEmpty(c.front) && nonEmpty(c.back);
}

/** POST { action: "chunk" } → { notes, model, index } (generate.ts parseChunkNotes). */
export function validateChunkResponse(body, expectedIndex) {
  const problems = [];
  if (!body || typeof body !== "object") return result(false, "chunk response is not a JSON object");
  if (body.index !== expectedIndex) problems.push(`index=${JSON.stringify(body.index)} (expected ${expectedIndex})`);
  const notes = body.notes;
  if (!notes || typeof notes !== "object") return result(false, "chunk response has no notes");
  const sections = Array.isArray(notes.sections) ? notes.sections : [];
  if (!sections.length) problems.push("no note sections");
  const badSection = sections.findIndex((s) => !nonEmpty(s?.heading) ||
    !((Array.isArray(s?.points) && s.points.some(nonEmpty)) || nonEmpty(s?.explanation)));
  if (badSection >= 0) problems.push(`section ${badSection} has no heading/content`);
  const quiz = Array.isArray(notes.quiz) ? notes.quiz : null;
  const cards = Array.isArray(notes.flashcards) ? notes.flashcards : null;
  if (!quiz) problems.push("quiz is not an array");
  if (!cards) problems.push("flashcards is not an array");
  if (quiz && !quiz.every(isValidQuizQuestion)) problems.push("malformed quiz question");
  if (cards && !cards.every(isValidFlashcard)) problems.push("malformed flashcard");
  if (problems.length) return result(false, problems.join("; "));
  return result(true, `${sections.length} section(s), ${quiz.length} quiz question(s), ${cards.length} flashcard(s)`);
}

/** POST { action: "synthesize" } → { synthesis, model } (generate.ts parseSynthesis). */
export function validateSynthesis(body) {
  const s = body?.synthesis;
  if (!s || typeof s !== "object") return result(false, "synthesize response has no synthesis");
  const summary = Array.isArray(s.revisionSummary) ? s.revisionSummary.filter(nonEmpty) : [];
  if (!nonEmpty(s.overview) && summary.length === 0) return result(false, "synthesis has neither an overview nor a revision summary");
  return result(true, `overview ${nonEmpty(s.overview) ? "present" : "absent"}, ${summary.length} revision point(s), title ${nonEmpty(s.title) ? "present" : "absent"}`);
}

/**
 * Coverage exactly as the client computes it (src/lib/study/merge.ts computeCoverage):
 * complete only when every caption segment was processed, no part failed and nothing was omitted.
 */
export function computeCoverage(plan, chunkStates) {
  const done = chunkStates.filter((c) => c.status === "done");
  const failed = chunkStates.filter((c) => c.status !== "done");
  const processedSegments = done.reduce((n, c) => n + c.segments, 0);
  const omitted = Array.isArray(plan.omitted) ? plan.omitted.length : 0;
  const complete = processedSegments === plan.totalSegments && failed.length === 0 && omitted === 0 && plan.totalSegments > 0;
  return {
    status: complete ? "complete" : "partial",
    totalSegments: plan.totalSegments,
    processedSegments,
    totalChunks: chunkStates.length,
    processedChunks: done.length,
    failedChunks: failed.map((c) => c.index),
  };
}

/** Outline the client sends to `synthesize` (src/lib/study/pipeline.ts), built from real chunk notes. */
export function buildOutline(plan, notesList, coverageStatus) {
  const sections = [];
  const summaries = [];
  const keyConcepts = [];
  for (const notes of notesList) {
    for (const s of notes.sections ?? []) sections.push({ heading: s.heading, timestamp: s.timestamp ?? null });
    if (nonEmpty(notes.summary)) summaries.push(notes.summary);
    for (const k of notes.keyConcepts ?? []) if (nonEmpty(k?.text)) keyConcepts.push(k.text);
  }
  return {
    titleHint: typeof plan.title === "string" ? plan.title : null,
    sections,
    summaries,
    keyConcepts: keyConcepts.slice(0, 40),
    coverage: coverageStatus === "complete" ? "complete" : "partial",
  };
}

/** Errors that must stop the run immediately (retrying cannot succeed). */
export const FATAL_CODES = new Set(["unauthorized", "access_pending", "access_blocked", "usage_limit", "no_model", "invalid_url", "video_unavailable", "video_restricted", "no_captions"]);

/**
 * Decide whether a failed Study request may be retried, and after how long.
 * Bounded: `rate_limited` waits honour retry_after (≤60 s) up to `maxRateWaits`;
 * other retryable failures back off up to `maxRetries`.
 */
/**
 * Worst-case provider (model) attempts the server makes per generation request:
 * supabase/functions/study/generate.ts callStudyModel tries up to `maxAttempts ?? 3` models.
 */
export const PROVIDER_ATTEMPTS_PER_REQUEST = 3;

/**
 * Job-wide budget of model-spending Study requests (chunk + synthesize). The job generates
 * the guide ONCE (in the browser layer; the API layer is zero-spend by default): one full
 * pass (every chunk + synthesis) plus a small retry allowance.
 */
export function defaultJobBudget(maxChunks) {
  return maxChunks + 1 + 4;
}

/**
 * Parse an integer setting strictly. Unset/empty → `fallback`; anything else must be an
 * integer within [min, max] or the result is null (callers fail closed — a malformed
 * value must never silently disable a cost cap, e.g. via NaN comparisons).
 */
export function parseBoundedInt(raw, { min, max, fallback }) {
  const text = typeof raw === "string" ? raw.trim() : raw == null ? "" : String(raw);
  if (text === "") return fallback;
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

/** Remaining job budget after the API layer, from its usage record (never negative). */
export function remainingBudget(jobBudget, usage) {
  const used = Number.isInteger(usage?.generationRequests) && usage.generationRequests >= 0 ? usage.generationRequests : jobBudget;
  return Math.max(0, jobBudget - used);
}

export function retryDecision({ status, body, attempt, rateWaits, maxRetries = 2, maxRateWaits = 3, backoffMs = 5000 }) {
  const code = typeof body?.code === "string" ? body.code : null;
  if (code && FATAL_CODES.has(code)) return { retry: false, reason: `fatal:${code}` };
  if (status === 429 && code === "rate_limited") {
    if (rateWaits >= maxRateWaits) return { retry: false, reason: "rate_limited:exhausted" };
    const hinted = Number(body?.retry_after);
    const waitMs = Math.min(60_000, Math.max(1_000, Number.isFinite(hinted) ? hinted * 1000 : 20_000));
    return { retry: true, waitMs, rateWait: true, reason: "rate_limited" };
  }
  const transient = status === 0 || status >= 500 || body?.retryable === true;
  if (!transient || body?.retryable === false) return { retry: false, reason: `status:${status}${code ? `:${code}` : ""}` };
  if (attempt >= maxRetries) return { retry: false, reason: "retries:exhausted" };
  return { retry: true, waitMs: backoffMs * 2 ** attempt, rateWait: false, reason: code ?? `status:${status}` };
}
