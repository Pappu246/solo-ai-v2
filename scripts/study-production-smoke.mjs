#!/usr/bin/env node

/**
 * Authenticated Study production smoke (API layer).
 *
 * Exercises the REAL production Study backend exactly the way the browser client
 * (src/lib/study/pipeline.ts) does — no mocks, no service-role key, JWT
 * verification untouched:
 *
 *   1. sign in the dedicated smoke account (Supabase Auth password grant with the
 *      public publishable key) → short-lived access token, held in memory only
 *   2. GET  /functions/v1/study                       → protocol 2
 *   3. POST { action: "transcript", url }             → real YouTube caption extraction
 *   4. POST { action: "chunk" } for EVERY chunk       → notes + quiz + flashcards   (opt-in)
 *   5. POST { action: "synthesize", outline }         → overview / revision summary (opt-in)
 *   6. coverage computed with the client's rules      → must be "complete"           (opt-in)
 *
 * Steps 1–3 spend no model calls. In CI the guide is generated exactly ONCE — by the
 * Playwright production spec (e2e/production/study.prod.ts), which also verifies notes,
 * quiz, flashcards, coverage and the browser-local (localStorage) history. Steps 4–6 run
 * only with SMOKE_STUDY_API_GENERATE=true (local backend diagnosis), so a CI job never
 * pays for two generations.
 *
 * Required env (GitHub Actions secrets — never hard-coded):
 *   SMOKE_USER_EMAIL, SMOKE_USER_PASSWORD   dedicated non-personal smoke account
 *   SMOKE_SUPABASE_PUBLISHABLE_KEY          public client key (not a service-role key)
 * Optional:
 *   SMOKE_SUPABASE_URL      default https://vqbzyutqgjbfdwxjkplq.supabase.co
 *   SMOKE_STUDY_VIDEO_URL   default: a short, stable public video with captions
 *   SMOKE_STUDY_LANGUAGE    default English
 *   SMOKE_STUDY_MAX_CHUNKS  cost cap: refuse to generate more parts than this (default 4)
 *   SMOKE_FORBIDDEN_EMAILS  comma-separated accounts that must never be used (e.g. the owner)
 *   SMOKE_STUDY_JOB_BUDGET  job-wide cap on model-spending requests (API + browser layers)
 *   SMOKE_STUDY_API_GENERATE  "true" to also generate here (diagnosis; off in CI)
 *   STUDY_SMOKE_USAGE_FILE  where to record this layer's usage + canonical URL for the browser layer
 *
 * SMOKE_JWT is intentionally NOT accepted: a long-lived pasted token cannot be
 * verified as fresh or as belonging to the dedicated account.
 */
import { writeFileSync } from "node:fs";
import {
  FATAL_CODES, PROVIDER_ATTEMPTS_PER_REQUEST, annotation, buildOutline, canonicalVideoUrl, computeCoverage,
  defaultJobBudget, parseBoundedInt, redact, retryDecision, validateChunkResponse, validateHealth, validateSynthesis,
  validateTranscriptPlan, videoIdFromUrl,
} from "./study-smoke-lib.mjs";

const DEFAULT_VIDEO = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";

const env = (name) => process.env[name]?.trim() || "";
const supabaseUrl = (env("SMOKE_SUPABASE_URL") || "https://vqbzyutqgjbfdwxjkplq.supabase.co").replace(/\/+$/, "");
const email = env("SMOKE_USER_EMAIL");
const password = process.env.SMOKE_USER_PASSWORD || "";
const publishableKey = env("SMOKE_SUPABASE_PUBLISHABLE_KEY");
// The raw input is only parsed — never logged or sent. Requests use the canonical URL.
const rawVideoInput = env("SMOKE_STUDY_VIDEO_URL") || DEFAULT_VIDEO;
const language = env("SMOKE_STUDY_LANGUAGE") || "English";
// Strictly parsed: a malformed value is a configuration failure, never a disabled cap.
const maxChunks = parseBoundedInt(env("SMOKE_STUDY_MAX_CHUNKS"), { min: 1, max: 8, fallback: 4 });
const forbidden = env("SMOKE_FORBIDDEN_EMAILS").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
const inCi = Boolean(process.env.GITHUB_ACTIONS);

// Budgets count model-spending requests (chunk + synthesize). Each can make up to
// PROVIDER_ATTEMPTS_PER_REQUEST provider attempts server-side, so worst-case provider
// usage is reported as requests × that factor.
const jobBudget = maxChunks === null ? null
  : parseBoundedInt(env("SMOKE_STUDY_JOB_BUDGET"), { min: 2, max: 40, fallback: defaultJobBudget(maxChunks) });
// Generation in this layer is opt-in. When off (the CI default) its budget is zero, so the
// whole job budget is left for the single browser-layer generation.
const apiGenerate = env("SMOKE_STUDY_API_GENERATE") === "true";
const SHARED_GENERATION_RETRIES = 2;
// Zero when disabled or when the configuration is invalid: no generation request can be sent.
const generationBudget = !apiGenerate || maxChunks === null || jobBudget === null
  ? 0
  : Math.min(maxChunks + 1 + SHARED_GENERATION_RETRIES, jobBudget);
let generationRequests = 0;
let generationRetriesLeft = SHARED_GENERATION_RETRIES;
const usageFile = env("STUDY_SMOKE_USAGE_FILE");
let canonicalUrl = "";

let accessToken = "";
const secrets = () => [password, accessToken, email].filter(Boolean);
const safe = (text) => redact(text, secrets());

const checks = [];
function record(name, ok, detail) {
  const clean = safe(detail);
  checks.push({ name, ok, detail: clean });
  console.log(`[${ok ? "PASS" : "FAIL"}] ${name} — ${clean}`);
  // Annotations are readable through the GitHub API even where raw logs are not.
  if (inCi) console.log(annotation(ok ? "notice" : "error", `Study smoke: ${name}`, `${ok ? "PASS" : "FAIL"} — ${clean}`));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function timedFetch(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, redirect: "manual", signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const studyUrl = `${supabaseUrl}/functions/v1/study`;
const authHeaders = () => ({
  Authorization: `Bearer ${accessToken}`,
  apikey: publishableKey,
  "Content-Type": "application/json",
});

/**
 * POST to the production Study function with bounded retries.
 * Returns { status, body } of the final attempt; never throws for HTTP errors.
 */
async function postStudy(payload, { timeoutMs, spendsModel }) {
  let attempt = 0;
  let rateWaits = 0;
  for (;;) {
    if (spendsModel) {
      if (generationRequests >= generationBudget) {
        return { status: 0, body: { code: "smoke_budget", error: `generation budget of ${generationBudget} request(s) exhausted` } };
      }
      generationRequests++;
    }
    let status = 0;
    let body = null;
    try {
      const res = await timedFetch(studyUrl, { method: "POST", headers: authHeaders(), body: JSON.stringify(payload) }, timeoutMs);
      status = res.status;
      body = await res.json().catch(() => null);
    } catch (error) {
      body = { code: "network", error: error instanceof Error ? error.name : "network error", retryable: true };
    }
    if (status === 200) return { status, body };
    // The server already falls back across models inside one generation request, so a
    // model-spending call is retried at most once and only from the shared retry pool.
    const decision = retryDecision({ status, body, attempt, rateWaits, maxRetries: spendsModel ? 1 : 2 });
    if (!decision.retry) return { status, body };
    if (spendsModel) {
      if (generationRetriesLeft <= 0) return { status, body };
      generationRetriesLeft--;
    }
    console.log(`[INFO] ${payload.action} HTTP ${status} (${safe(decision.reason)}); retrying in ${Math.round(decision.waitMs / 1000)}s`);
    await sleep(decision.waitMs);
    if (decision.rateWait) rateWaits++; else attempt++;
  }
}

const describeFailure = ({ status, body }) =>
  `HTTP ${status}${body?.code ? ` code=${body.code}` : ""}${body?.error ? ` — ${String(body.error).slice(0, 200)}` : ""}${body?.request_id ? ` (request ${body.request_id})` : ""}`;

function missingConfig() {
  const missing = [];
  if (!email) missing.push("SMOKE_USER_EMAIL");
  if (!password) missing.push("SMOKE_USER_PASSWORD");
  if (!publishableKey) missing.push("SMOKE_SUPABASE_PUBLISHABLE_KEY");
  return missing;
}

async function signIn() {
  if (forbidden.includes(email.toLowerCase())) {
    record("dedicated smoke account", false, "SMOKE_USER_EMAIL is listed in SMOKE_FORBIDDEN_EMAILS; refusing to use a personal/owner account.");
    return false;
  }
  try {
    const res = await timedFetch(`${supabaseUrl}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: publishableKey, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    }, 20_000);
    if (res.status !== 200) {
      // Never log the auth response body.
      record("authenticated smoke login", false, `HTTP ${res.status}; check the dedicated account credentials and email confirmation.`);
      return false;
    }
    const data = await res.json();
    if (typeof data?.access_token !== "string" || !data.access_token) {
      record("authenticated smoke login", false, "Login response did not contain an access token.");
      return false;
    }
    accessToken = data.access_token;
    // Defence in depth: tell the runner to mask the runtime token should anything ever echo it.
    if (inCi) console.log(`::add-mask::${accessToken}`);
    const expiresIn = Number(data.expires_in);
    const sameUser = typeof data?.user?.email === "string" && data.user.email.toLowerCase() === email.toLowerCase();
    record(
      "authenticated smoke login",
      sameUser,
      sameUser
        ? `Dedicated account signed in; short-lived token obtained (expires in ${Number.isFinite(expiresIn) ? `${expiresIn}s` : "unknown"}).`
        : "Token was issued for a different account than SMOKE_USER_EMAIL.",
    );
    return sameUser;
  } catch (error) {
    record("authenticated smoke login", false, error instanceof Error ? error.message : String(error));
    return false;
  }
}

async function run() {
  console.log("Solo AI authenticated Study production smoke");
  console.log(`Backend: ${studyUrl}`);

  if (maxChunks === null || jobBudget === null) {
    record("smoke configuration", false, "SMOKE_STUDY_MAX_CHUNKS must be an integer 1–8 and SMOKE_STUDY_JOB_BUDGET an integer 2–40; refusing to run with a disabled cost cap.");
    return;
  }
  const missing = missingConfig();
  if (missing.length) {
    record("smoke configuration", false, `Missing required GitHub Actions secret(s): ${missing.join(", ")}. Configure the dedicated smoke account; authentication is never weakened or skipped.`);
    return;
  }
  const expectedVideoId = videoIdFromUrl(rawVideoInput);
  if (!expectedVideoId) {
    // Do not echo the input: it could carry credentials or injected workflow commands.
    record("smoke configuration", false, "SMOKE_STUDY_VIDEO_URL is not a YouTube link the Study function accepts.");
    return;
  }
  canonicalUrl = canonicalVideoUrl(expectedVideoId);
  console.log(`Video id: ${expectedVideoId} (language ${language}, cost cap ${maxChunks} chunk(s); this layer ≤${generationBudget} generation request(s), job budget ${jobBudget}, ≤${PROVIDER_ATTEMPTS_PER_REQUEST} provider attempts each)`);

  // 0. Boundary: production must still reject anonymous requests.
  try {
    const res = await timedFetch(studyUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }, 15_000);
    record("study rejects unauthenticated POST", res.status === 401, `HTTP ${res.status} (expected 401)`);
  } catch (error) {
    record("study rejects unauthenticated POST", false, error instanceof Error ? error.message : String(error));
  }

  // 1. Authenticate the dedicated account.
  if (!(await signIn())) return;

  // 2. Protocol health (authenticated GET, no model spend).
  try {
    const res = await timedFetch(studyUrl, { method: "GET", headers: authHeaders() }, 20_000);
    const body = await res.json().catch(() => null);
    if (res.status !== 200) {
      record("study protocol health", false, describeFailure({ status: res.status, body }));
      return;
    }
    const v = validateHealth(body);
    record("study protocol health", v.ok, v.detail);
    if (!v.ok) return;
  } catch (error) {
    record("study protocol health", false, error instanceof Error ? error.message : String(error));
    return;
  }

  // 3. Transcript extraction from the real YouTube video.
  const transcript = await postStudy({ action: "transcript", url: canonicalUrl, language }, { timeoutMs: 60_000, spendsModel: false });
  if (transcript.status !== 200) {
    record("transcript extraction", false, describeFailure(transcript));
    return;
  }
  const plan = transcript.body;
  const tv = validateTranscriptPlan(plan, { expectedVideoId, maxChunks });
  record("transcript extraction", tv.ok, tv.detail);
  if (!tv.ok) return;

  if (!apiGenerate) {
    console.log("[INFO] API-layer generation is off (CI default): notes/quiz/flashcards/coverage are generated once and verified by the browser layer.");
    return;
  }

  // 4. Notes / quiz / flashcards for EVERY transcript part (sequential — free models are rate limited).
  const states = [];
  const notesList = [];
  let quizTotal = 0;
  let cardTotal = 0;
  let sectionTotal = 0;
  for (const chunk of plan.chunks) {
    const res = await postStudy({
      action: "chunk",
      language,
      title: plan.title ?? null,
      chunk: {
        index: chunk.index, total: plan.chunks.length, start: chunk.start, end: chunk.end,
        text: chunk.text, contextLines: chunk.contextLines, timed: plan.timed !== false,
      },
    }, { timeoutMs: 150_000, spendsModel: true });
    if (res.status !== 200) {
      record(`notes for part ${chunk.index + 1}/${plan.chunks.length}`, false, describeFailure(res));
      states.push({ index: chunk.index, segments: chunk.segments, status: "failed" });
      // Fatal for every remaining part (auth/access/budget) — stop instead of spending more calls.
      if (FATAL_CODES.has(res.body?.code) || res.body?.code === "smoke_budget") break;
      continue;
    }
    const cv = validateChunkResponse(res.body, chunk.index);
    record(`notes for part ${chunk.index + 1}/${plan.chunks.length}`, cv.ok, `${cv.detail}${res.body?.model ? ` (model ${res.body.model})` : ""}`);
    states.push({ index: chunk.index, segments: chunk.segments, status: cv.ok ? "done" : "failed" });
    if (cv.ok) {
      notesList.push(res.body.notes);
      sectionTotal += res.body.notes.sections.length;
      quizTotal += res.body.notes.quiz.length;
      cardTotal += res.body.notes.flashcards.length;
    }
  }
  // Parts never attempted (fatal stop) are failures too.
  for (const chunk of plan.chunks.slice(states.length)) states.push({ index: chunk.index, segments: chunk.segments, status: "failed" });

  record("notes generated", sectionTotal > 0, `${sectionTotal} note section(s) across ${notesList.length}/${plan.chunks.length} part(s)`);
  record("quiz generated", quizTotal > 0, `${quizTotal} valid multiple-choice question(s)`);
  record("flashcards generated", cardTotal > 0, `${cardTotal} valid flashcard(s)`);

  // 5. Coverage, computed with the client's own rule.
  const coverage = computeCoverage(plan, states);
  record(
    "complete transcript coverage",
    coverage.status === "complete",
    `status=${coverage.status}, ${coverage.processedSegments}/${coverage.totalSegments} segments, ${coverage.processedChunks}/${coverage.totalChunks} parts${coverage.failedChunks.length ? `, failed parts ${coverage.failedChunks.map((i) => i + 1).join(",")}` : ""}`,
  );
  if (!notesList.length) return;

  // 6. Synthesis (overview + revision summary).
  const synth = await postStudy({ action: "synthesize", language, outline: buildOutline(plan, notesList, coverage.status) }, { timeoutMs: 150_000, spendsModel: true });
  if (synth.status !== 200) {
    record("study guide synthesis", false, describeFailure(synth));
  } else {
    const sv = validateSynthesis(synth.body);
    record("study guide synthesis", sv.ok, sv.detail);
  }
}

function finish() {
  // Hand the browser layer what it may still spend, and the validated canonical URL.
  // Written first so a write failure is itself counted as a failed check.
  if (usageFile) {
    try {
      writeFileSync(usageFile, JSON.stringify({ generationRequests, jobBudget, videoUrl: canonicalUrl || null }));
    } catch (error) {
      record("usage record written", false, error instanceof Error ? error.message : String(error));
    }
  }
  const failed = checks.filter((c) => !c.ok);
  const summary = `Study smoke summary: ${checks.length - failed.length}/${checks.length} checks passed; ${generationRequests}/${generationBudget} generation request(s) used (≤${generationRequests * PROVIDER_ATTEMPTS_PER_REQUEST} provider attempts; job budget ${jobBudget}).`;
  console.log(summary);
  if (inCi) console.log(annotation(failed.length || !checks.length ? "error" : "notice", "Study smoke summary", summary));
  if (failed.length || !checks.length) {
    for (const c of failed) console.error(`  - ${c.name}: ${c.detail}`);
    process.exitCode = 1;
  }
}

run()
  .catch((error) => {
    record("study smoke aborted", false, error instanceof Error ? error.message : String(error));
  })
  .finally(finish);
