/** HTTP contract of the study function with fake auth / access / usage / fetch. */
import { createStudyHandler, MAX_CHUNK_TEXT, preferredCaptionLanguages, type StudyDeps, type UsageLike } from "./handler.ts";
import type { FetchLike } from "./youtube.ts";
import { assert, assertEquals, hostOf, pathOf, response } from "./test_helpers.ts";

const WATCH = `<html>{"INNERTUBE_API_KEY":"AIzaKey"} "playabilityStatus":{"status":"OK"} "captionTracks":[{"baseUrl":"https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en","languageCode":"en"}] "videoDetails":{"title":"Long lecture","lengthSeconds":"12000"}</html>`;
const LONG_XML = `<transcript>${Array.from({ length: 3000 }, (_, i) => `<text start="${i * 4}" dur="4">caption line ${i} explains part of the topic${i % 3 === 2 ? "." : ""}</text>`).join("")}</transcript>`;

const CHUNK_NOTES = {
  summary: "Part summary.",
  sections: [{ heading: "Intro", timestamp: "0:00", points: ["The lecture starts."], explanation: null, examples: [] }],
  definitions: [], keyConcepts: [], facts: [], formulas: [],
  quiz: [{ question: "Q?", options: ["a", "b", "c", "d"], answerIndex: 1, explanation: "b", timestamp: "0:04" }],
  flashcards: [{ front: "F", back: "B", timestamp: null }],
};

interface Harness {
  deps: StudyDeps;
  usageCalls: { checks: number; tokens: number[] };
  fetched: string[];
}

function harness(overrides: Partial<StudyDeps> & {
  usageDecision?: Awaited<ReturnType<UsageLike["checkChat"]>>;
  modelFetch?: FetchLike;
  youtubeFetch?: FetchLike;
  access?: "approved" | "pending" | "blocked";
  rateOk?: boolean;
} = {}): Harness {
  const usageCalls = { checks: 0, tokens: [] as number[] };
  const fetched: string[] = [];
  const youtube: FetchLike = overrides.youtubeFetch ?? (async (input) => {
    if (pathOf(input) === "/watch") return response(WATCH, 200, "text/html");
    if (pathOf(input) === "/api/timedtext") return response(LONG_XML, 200, "text/xml");
    return response("", 404);
  });
  const model: FetchLike = overrides.modelFetch ?? (async () =>
    response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(CHUNK_NOTES) } }] })));
  const fetchImpl: FetchLike = async (input, init) => {
    fetched.push(`${hostOf(input)}${pathOf(input)}`);
    const host = hostOf(input);
    const isYouTube = host === "youtube.com" || host.endsWith(".youtube.com");
    return isYouTube ? youtube(input, init) : model(input, init);
  };
  const deps: StudyDeps = {
    env: (n) => (n === "GROQ_API_KEY" || n === "OPENROUTER_API_KEY" ? "test-key" : undefined),
    fetchImpl,
    authenticate: async (req) => (req.headers.get("Authorization") === "Bearer good" ? { id: "user-1" } : null),
    resolveAccess: async () => overrides.access ?? "approved",
    usage: () => ({
      checkChat: async () => { usageCalls.checks++; return overrides.usageDecision ?? { allowed: true, reason: null }; },
      recordTokens: async (_u, n) => { usageCalls.tokens.push(n); return null; },
    }),
    rateLimit: () => overrides.rateOk ?? true,
    cors: () => ({ "Access-Control-Allow-Origin": "https://app.example" }),
    log: () => {},
    newId: () => "req-1",
    ...overrides,
  };
  return { deps, usageCalls, fetched };
}

function post(body: unknown, auth = "Bearer good"): Request {
  return new Request("https://fn.example/study", {
    method: "POST",
    headers: { Authorization: auth, "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function call(h: Harness, req: Request) {
  const res = await createStudyHandler(h.deps)(req);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

// ── Authentication / access / limits ───────────────────────────────────────

Deno.test("unauthenticated requests get 401 and never touch YouTube or models", async () => {
  const h = harness();
  const res = await call(h, post({ action: "transcript", url: "dQw4w9WgXcQ" }, "Bearer bad"));
  assertEquals(res.status, 401);
  assertEquals(res.body.code, "unauthorized");
  assertEquals(h.fetched, []);
});

Deno.test("GET advertises protocol 2 and limits", async () => {
  const res = await call(harness(), new Request("https://fn.example/study", { headers: { Authorization: "Bearer good" } }));
  assertEquals(res.status, 200);
  assertEquals(res.body.protocol, 2);
  assertEquals(res.body.limits.maxChunkText, MAX_CHUNK_TEXT);
  assertEquals(res.headers.get("X-Request-Id"), "req-1");
});

Deno.test("OPTIONS preflight returns CORS headers", async () => {
  const res = await createStudyHandler(harness().deps)(new Request("https://fn.example/study", { method: "OPTIONS" }));
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("Access-Control-Allow-Origin"), "https://app.example");
});

Deno.test("pending and blocked users are refused with 403", async () => {
  assertEquals((await call(harness({ access: "pending" }), post({ action: "transcript", url: "dQw4w9WgXcQ" }))).body.code, "access_pending");
  const blocked = await call(harness({ access: "blocked" }), post({ action: "transcript", url: "dQw4w9WgXcQ" }));
  assertEquals(blocked.status, 403);
  assertEquals(blocked.body.code, "access_blocked");
});

Deno.test("the local rate limiter returns 429 rate_limited", async () => {
  const res = await call(harness({ rateOk: false }), post({ action: "transcript", url: "dQw4w9WgXcQ" }));
  assertEquals(res.status, 429);
  assertEquals(res.body.code, "rate_limited");
});

Deno.test("daily usage limit blocks model-spending actions with usage_limit", async () => {
  const h = harness({ usageDecision: { allowed: false, reason: "day" } });
  const res = await call(h, post({ action: "chunk", chunk: { index: 0, total: 1, start: 0, end: 4, text: "[0:00] hi" } }));
  assertEquals(res.status, 429);
  assertEquals(res.body.code, "usage_limit");
  assert(!h.fetched.some((f) => f.includes("groq")), "no model call");
});

Deno.test("per-minute usage burst maps to rate_limited", async () => {
  const res = await call(harness({ usageDecision: { allowed: false, reason: "minute" } }), post({ action: "synthesize", outline: { sections: [], summaries: ["a"] } }));
  assertEquals(res.body.code, "rate_limited");
});

Deno.test("rate_limited responses tell the client when the window reopens (body + header)", async () => {
  for (const h of [harness({ rateOk: false }), harness({ usageDecision: { allowed: false, reason: "minute" } })]) {
    const res = await call(h, post({ action: "chunk", chunk: { index: 0, total: 1, start: 0, end: 4, text: "[0:00] hi" } }));
    assertEquals(res.status, 429);
    assertEquals(res.body.code, "rate_limited");
    assertEquals(res.body.retryable, true);
    assert(Number.isInteger(res.body.retry_after) && res.body.retry_after >= 1 && res.body.retry_after <= 61, `retry_after ${res.body.retry_after}`);
    assertEquals(res.headers.get("Retry-After"), String(res.body.retry_after));
  }
});

Deno.test("usage_limit is explicitly not retryable", async () => {
  const res = await call(harness({ usageDecision: { allowed: false, reason: "tokens" } }), post({ action: "chunk", chunk: { index: 0, total: 1, start: 0, end: 4, text: "[0:00] hi" } }));
  assertEquals(res.body.code, "usage_limit");
  assertEquals(res.body.retryable, false);
});

Deno.test("transcript retrieval does not consume the model usage budget", async () => {
  const h = harness({ usageDecision: { allowed: false, reason: "day" } });
  const res = await call(h, post({ action: "transcript", url: "https://youtu.be/dQw4w9WgXcQ" }));
  assertEquals(res.status, 200);
  assertEquals(h.usageCalls.checks, 0);
});

// ── transcript action ──────────────────────────────────────────────────────

Deno.test("transcript action returns the complete transcript as overlapping chunks", async () => {
  const res = await call(harness(), post({ action: "transcript", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10", language: "English" }));
  assertEquals(res.status, 200);
  const b = res.body;
  assertEquals(b.videoId, "dQw4w9WgXcQ");
  assertEquals(b.title, "Long lecture");
  assertEquals(b.durationSeconds, 12000);
  assertEquals(b.totalSegments, 3000);
  assertEquals(b.coveredSegments, 3000, "nothing omitted");
  assertEquals(b.omitted, []);
  assert(b.chunks.length > 5, "long transcript → many chunks");
  const owned = b.chunks.reduce((n: number, c: { segments: number }) => n + c.segments, 0);
  assertEquals(owned, 3000, "chunks own every segment");
  assertEquals(b.chunks[0].start, 0);
  assertEquals(b.transcriptEnd, 2999 * 4 + 4);
  assert(b.chunks.every((c: { text: string }) => c.text.length <= MAX_CHUNK_TEXT), "every chunk fits the server limit");
  assert(b.chunks[1].contextLines > 0, "overlap context is declared");
});

Deno.test("transcript action accepts shorts, embed and youtu.be links", async () => {
  for (const url of ["https://youtube.com/shorts/dQw4w9WgXcQ", "https://www.youtube.com/embed/dQw4w9WgXcQ", "youtu.be/dQw4w9WgXcQ"]) {
    const res = await call(harness(), post({ action: "transcript", url }));
    assertEquals(res.status, 200, url);
    assertEquals(res.body.videoId, "dQw4w9WgXcQ", url);
  }
});

Deno.test("invalid URLs are rejected with 400 invalid_url", async () => {
  for (const url of ["https://vimeo.com/123", "not a link", ""]) {
    const res = await call(harness(), post({ action: "transcript", url }));
    assertEquals(res.status, 400, url);
    assertEquals(res.body.code, "invalid_url", url);
  }
});

Deno.test("videos without captions → 422 no_captions with the manual-transcript fallback", async () => {
  const h = harness({ youtubeFetch: async () => response(`"playabilityStatus":{"status":"OK"}`, 200, "text/html") });
  const res = await call(h, post({ action: "transcript", url: "dQw4w9WgXcQ" }));
  assertEquals(res.status, 422);
  assertEquals(res.body.code, "no_captions");
  assertEquals(res.body.fallback, "manual_transcript");
  assertEquals(res.body.retryable, false);
});

Deno.test("YouTube outages are 502 network and retryable", async () => {
  const res = await call(harness({ youtubeFetch: async () => response("down", 503) }), post({ action: "transcript", url: "dQw4w9WgXcQ" }));
  assertEquals(res.status, 502);
  assertEquals(res.body.code, "network");
  assertEquals(res.body.retryable, true);
});

Deno.test("manual transcript import is chunked without calling YouTube", async () => {
  const h = harness();
  const srt = "1\n00:00:01,000 --> 00:00:03,000\nप्रकाश संश्लेषण\n\n2\n00:00:04,000 --> 00:00:06,000\nक्लोरोफिल\n";
  const res = await call(h, post({ action: "transcript", manual: { text: srt, filename: "bio.srt", title: "Biology" }, url: "https://youtu.be/dQw4w9WgXcQ" }));
  assertEquals(res.status, 200);
  assertEquals(res.body.source, "import");
  assertEquals(res.body.videoId, "dQw4w9WgXcQ", "optional link kept for timestamp jumps");
  assertEquals(res.body.track.format, "srt");
  assertEquals(res.body.timed, true);
  assertEquals(res.body.totalSegments, 2);
  assert(res.body.chunks[0].text.includes("[0:01] प्रकाश संश्लेषण"));
  assertEquals(h.fetched, []);
});

Deno.test("empty manual transcripts are rejected", async () => {
  const res = await call(harness(), post({ action: "transcript", manual: { text: "   " } }));
  assertEquals(res.status, 400);
  assertEquals(res.body.code, "import_empty");
});

// ── chunk action ───────────────────────────────────────────────────────────

Deno.test("chunk action returns validated notes and records token usage", async () => {
  const h = harness();
  const res = await call(h, post({ action: "chunk", language: "Hindi", title: "T", chunk: { index: 2, total: 5, start: 0, end: 8, text: "[0:00] hello\n[0:04] world", contextLines: 0 } }));
  assertEquals(res.status, 200);
  assertEquals(res.body.index, 2);
  assertEquals(res.body.notes.sections[0].timestamp, 0);
  assertEquals(res.body.notes.quiz[0].timestamp, 4);
  assertEquals(h.usageCalls.checks, 1);
  assertEquals(h.usageCalls.tokens.length, 1);
  assert(h.usageCalls.tokens[0] > 0);
});

Deno.test("chunk action rejects malformed and oversized chunks", async () => {
  assertEquals((await call(harness(), post({ action: "chunk", chunk: { index: 3, total: 2, text: "x" } }))).status, 400);
  assertEquals((await call(harness(), post({ action: "chunk", chunk: { index: 0, total: 1, text: "" } }))).status, 400);
  const big = await call(harness(), post({ action: "chunk", chunk: { index: 0, total: 1, text: "x".repeat(MAX_CHUNK_TEXT + 1) } }));
  assertEquals(big.status, 413);
  assertEquals(big.body.code, "chunk_too_large");
});

Deno.test("chunk action surfaces model_busy as a retryable 503", async () => {
  const res = await call(harness({ modelFetch: async () => response("busy", 429) }), post({ action: "chunk", chunk: { index: 0, total: 1, text: "[0:00] hi" } }));
  assertEquals(res.status, 503);
  assertEquals(res.body.code, "model_busy");
  assertEquals(res.body.retryable, true);
});

Deno.test("no configured model → 503 no_model, not retryable", async () => {
  const h = harness();
  h.deps.env = () => undefined;
  const res = await call(h, post({ action: "chunk", chunk: { index: 0, total: 1, text: "[0:00] hi" } }));
  assertEquals(res.status, 503);
  assertEquals(res.body.code, "no_model");
  assertEquals(res.body.retryable, false);
});

// ── synthesize / legacy / misc ─────────────────────────────────────────────

Deno.test("synthesize action returns the guide framing", async () => {
  const synthesis = { title: "Guide", mainTopic: "Topic", overview: "Overview.", revisionSummary: ["one", "two"] };
  const h = harness({ modelFetch: async () => response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(synthesis) } }] })) });
  const res = await call(h, post({ action: "synthesize", language: "English", outline: { sections: [{ heading: "Intro", timestamp: 0 }], summaries: ["s"], keyConcepts: [], coverage: "complete" } }));
  assertEquals(res.status, 200);
  assertEquals(res.body.synthesis, synthesis);
});

Deno.test("legacy requests (no action) report honest partial coverage", async () => {
  const pack = { title: "T", summary: "S", notes: [{ heading: "H", body: "B", timestamp: 0 }], quiz: [], flashcards: [] };
  const h = harness({ modelFetch: async () => response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(pack) } }] })) });
  const res = await call(h, post({ url: "dQw4w9WgXcQ" }));
  assertEquals(res.status, 200);
  assertEquals(res.body.pack.title, "T");
  assertEquals(res.body.coverage.complete, false, "a 3000-segment transcript does not fit one legacy call");
  assert(res.body.coverage.processedSegments < res.body.coverage.totalSegments);
});

Deno.test("unknown actions and bad JSON are 400", async () => {
  assertEquals((await call(harness(), post({ action: "explode" }))).body.code, "invalid_request");
  assertEquals((await call(harness(), post("{nope"))).body.code, "invalid_request");
});

Deno.test("caption language preference follows the UI language", () => {
  assertEquals(preferredCaptionLanguages("Hindi"), ["hi", "en"]);
  assertEquals(preferredCaptionLanguages("English"), ["en", "hi"]);
  assertEquals(preferredCaptionLanguages(undefined), ["en", "hi"]);
});
