/**
 * Offline tests for study-pack generation: prompt building, JSON extraction,
 * output validation and the model call (scripted fetch, no network/env).
 */
import {
  boundOutline,
  buildChunkMessages,
  buildStudyRequest,
  buildSynthesisMessages,
  callStudyModel,
  generateChunkNotes,
  parseChunkNotes,
  parseQuizQuestion,
  parseSynthesis,
  summarizeFailures,
  buildStudyMessages,
  extractJsonObject,
  generateStudyPack,
  parseStudyPack,
  StudyGenerationError,
  transcriptToText,
} from "./generate.ts";
import type { FetchLike } from "./youtube.ts";

class AssertionError extends Error {
  constructor(message: string) { super(message); this.name = "AssertionError"; }
}
function assert(condition: unknown, message?: string): asserts condition {
  if (!condition) throw new AssertionError(message ?? "expected a truthy value");
}
function show(value: unknown): string {
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}
function assertEquals<T>(actual: T, expected: T, message?: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new AssertionError(message ?? `expected ${show(expected)}, got ${show(actual)}`);
  }
}

function response(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "Content-Type": "application/json" } });
}

const PACK_JSON = JSON.stringify({
  title: "Quantum basics",
  summary: "An intro to qubits.",
  notes: [{ heading: "Qubits", body: "A qubit can be 0 or 1.", timestamp: 12 }],
  quiz: [{
    question: "What is a qubit?",
    options: ["A classical bit", "A quantum bit", "A byte", "A nibble"],
    answerIndex: 1,
    explanation: "Qubits are quantum bits.",
    timestamp: 12,
  }],
  flashcards: [{ front: "Qubit?", back: "A quantum bit.", timestamp: 12 }],
});

// ── transcriptToText / buildStudyMessages ──────────────────────────────────

Deno.test("transcriptToText keeps timestamps", () => {
  const text = transcriptToText([
    { start: 1.5, duration: 2, text: "Hello" },
    { start: 4, duration: 1, text: "world" },
  ]);
  assertEquals(text, "[2s] Hello\n[4s] world");
});

Deno.test("buildStudyMessages wraps the transcript and marks truncation", () => {
  const messages = buildStudyMessages("abc12345678", "[1s] hi there", true, "Hindi");
  assertEquals(messages.length, 2);
  assertEquals(messages[0].role, "system");
  assert(messages[0].content.includes("study assistant"), "system prompt present");
  assert(messages[0].content.includes("Hindi"), "language prompt present");
  assert(messages[1].content.includes("abc12345678"), "video id present");
  assert(messages[1].content.includes("truncated for length"), "truncation flag present");
  assert(messages[1].content.includes("[1s] hi there"), "transcript present");
});

// ── extractJsonObject ──────────────────────────────────────────────────────

Deno.test("extractJsonObject pulls the first JSON object out of prose", () => {
  const payload = extractJsonObject(`Here is the pack:\n${PACK_JSON}\nDone.`);
  assert(payload !== null, "object should be extracted");
  assertEquals((payload as { title: string }).title, "Quantum basics");
});

Deno.test("extractJsonObject returns null without a balanced object", () => {
  assertEquals(extractJsonObject("no json at all"), null);
  assertEquals(extractJsonObject('{"unbalanced": true'), null);
});

// ── parseStudyPack ─────────────────────────────────────────────────────────

Deno.test("parseStudyPack validates and normalizes a payload", () => {
  const pack = parseStudyPack(JSON.parse(PACK_JSON));
  assertEquals(pack.title, "Quantum basics");
  assertEquals(pack.notes.length, 1);
  assertEquals(pack.notes[0].timestamp, 12);
  assertEquals(pack.quiz[0].answerIndex, 1);
  assertEquals(pack.flashcards[0].front, "Qubit?");
});

Deno.test("parseStudyPack drops questions with an invalid answer index (never defaults to option 0)", () => {
  const pack = parseStudyPack({
    notes: [{ heading: "N", body: "B", timestamp: -5 }],
    quiz: [
      { question: "Out of range", options: ["a", "b"], answerIndex: 9, explanation: "" },
      { question: "Negative", options: ["a", "b"], answerIndex: -1 },
      { question: "Fractional", options: ["a", "b"], answerIndex: 1.5 },
      { question: "Missing", options: ["a", "b"] },
      { question: "Garbage", options: ["a", "b"], answerIndex: "first" },
      { question: "Valid", options: ["a", "b", "c"], answerIndex: 2 },
    ],
    flashcards: [],
  });
  assertEquals(pack.quiz.map((q) => q.question), ["Valid"]);
  assertEquals(pack.quiz[0].answerIndex, 2);
  assertEquals(pack.notes[0].timestamp, null, "negative timestamp rejected");
});

Deno.test("parseStudyPack rejects payloads with no usable sections", () => {
  let error: unknown;
  try {
    parseStudyPack({ title: "x" });
  } catch (e) {
    error = e;
  }
  assert(error instanceof StudyGenerationError, "should throw StudyGenerationError");
  assertEquals(error.code, "invalid_output");
});

// ── generateStudyPack ──────────────────────────────────────────────────────

Deno.test("generateStudyPack returns a pack from a working free model", async () => {
  const fetchImpl: FetchLike = async () => response(
    JSON.stringify({ choices: [{ message: { content: PACK_JSON } }] }),
  );
  const pack = await generateStudyPack({
    env: (name) => (name === "GROQ_API_KEY" ? "test-key" : undefined),
    fetchImpl,
    videoId: "abc12345678",
    transcriptText: "[1s] hello world",
    truncated: false,
  });
  assertEquals(pack.title, "Quantum basics");
  assertEquals(pack.flashcards.length, 1);
});

/** Extract the hostname so URL checks compare hosts, never loose substrings. */
function hostOf(input: string): string {
  try {
    return new URL(input).hostname;
  } catch {
    return "";
  }
}

Deno.test("generateStudyPack falls back to another free provider on failure", async () => {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (input) => {
    calls.push(input);
    if (hostOf(input) === "api.groq.com") return response("provider exploded", 503);
    if (hostOf(input) === "openrouter.ai") {
      return response(JSON.stringify({ choices: [{ message: { content: PACK_JSON } }] }));
    }
    return response("unexpected", 500);
  };
  const pack = await generateStudyPack({
    env: (name) => (name === "GROQ_API_KEY" || name === "OPENROUTER_API_KEY" ? "test-key" : undefined),
    fetchImpl,
    videoId: "abc12345678",
    transcriptText: "[1s] hello",
    truncated: false,
  });
  assertEquals(pack.title, "Quantum basics");
  assert(calls.some((u) => hostOf(u) === "api.groq.com"), "groq was tried first");
  assert(calls.some((u) => hostOf(u) === "openrouter.ai"), "openrouter was tried as fallback");
});

Deno.test("generateStudyPack errors when no provider key is configured", async () => {
  let error: unknown;
  try {
    await generateStudyPack({
      env: () => undefined,
      fetchImpl: async () => response("{}"),
      videoId: "abc12345678",
      transcriptText: "[1s] hello",
      truncated: false,
    });
  } catch (e) {
    error = e;
  }
  assert(error instanceof StudyGenerationError, "should throw StudyGenerationError");
  assertEquals(error.code, "no_model");
});

Deno.test("generateStudyPack errors when every provider fails", async () => {
  let error: unknown;
  try {
    await generateStudyPack({
      env: (name) => (name === "GROQ_API_KEY" ? "test-key" : undefined),
      fetchImpl: async () => response("boom", 500),
      videoId: "abc12345678",
      transcriptText: "[1s] hello",
      truncated: false,
    });
  } catch (e) {
    error = e;
  }
  assert(error instanceof StudyGenerationError, "should throw StudyGenerationError");
  assertEquals(error.code, "generation_failed");
});

Deno.test("generateStudyPack rejects model output that is not a study pack", async () => {
  let error: unknown;
  try {
    await generateStudyPack({
      env: (name) => (name === "GROQ_API_KEY" ? "test-key" : undefined),
      fetchImpl: async () => response(
        JSON.stringify({ choices: [{ message: { content: "I cannot help with that." } }] }),
      ),
      videoId: "abc12345678",
      transcriptText: "[1s] hello",
      truncated: false,
    });
  } catch (e) {
    error = e;
  }
  assert(error instanceof StudyGenerationError, "should throw StudyGenerationError");
  assertEquals(error.code, "invalid_output");
});

// ── Quiz validation ────────────────────────────────────────────────────────

Deno.test("parseQuizQuestion resolves the answer from an exact answer string", () => {
  const q = parseQuizQuestion({ question: "Capital of France?", options: ["Berlin", "Paris", "Rome", "Madrid"], answer: "paris" });
  assertEquals(q?.answerIndex, 1);
});

Deno.test("parseQuizQuestion accepts a numeric-string index but rejects ambiguity", () => {
  assertEquals(parseQuizQuestion({ question: "Q", options: ["a", "b"], answerIndex: "1" })?.answerIndex, 1);
  assertEquals(parseQuizQuestion({ question: "Q", options: ["same", "Same"], answerIndex: 0 }), null, "duplicate options");
  assertEquals(parseQuizQuestion({ question: "Q", options: ["only one"], answerIndex: 0 }), null, "too few options");
  assertEquals(parseQuizQuestion({ question: "Q", options: ["a", ""], answerIndex: 0 }), null, "blank option");
  assertEquals(parseQuizQuestion({ question: "Q", options: ["a", "b"], answerIndex: 2, answer: "c" }), null, "unresolvable");
  assertEquals(parseQuizQuestion({ question: "", options: ["a", "b"], answerIndex: 0 }), null, "no question");
});

// ── Chunk notes ────────────────────────────────────────────────────────────

const CHUNK_TEXT = "[1:00] Newton's second law says force equals mass times acceleration.\n[1:04] So F equals m a.\n[1:30] For example a 2 kg cart pushed at 3 metres per second squared needs 6 newtons.";

const CHUNK_JSON = {
  summary: "Newton's second law.",
  sections: [{
    heading: "Second law",
    timestamp: "1:00",
    points: ["Force equals mass times acceleration."],
    explanation: "This is a vector equation.",
    examples: ["A 2 kg cart at 3 m/s² needs 6 N."],
  }],
  definitions: [{ term: "Force", definition: "Mass times acceleration.", timestamp: "1:04" }],
  keyConcepts: [{ text: "F = ma", timestamp: "1:05" }],
  facts: [{ text: "6 newtons for the cart", timestamp: "1:31" }],
  formulas: [{ latex: "$F = ma$", meaning: "Newton's second law", timestamp: "1:04" }],
  quiz: [
    { question: "What does F equal?", options: ["ma", "mv", "m/a", "a/m"], answerIndex: 0, explanation: "F = ma", timestamp: "9:59" },
    { question: "Broken", options: ["x", "y", "z", "w"], answerIndex: 7, explanation: "" },
  ],
  flashcards: [{ front: "F = ?", back: "ma", timestamp: "1:00" }],
};

Deno.test("parseChunkNotes snaps timestamps to real caption markers and rejects invented ones", () => {
  const notes = parseChunkNotes(CHUNK_JSON, CHUNK_TEXT);
  assertEquals(notes.sections[0].timestamp, 60);
  assertEquals(notes.definitions[0].timestamp, 64);
  assertEquals(notes.keyConcepts[0].timestamp, 64, "1:05 snaps back to the 1:04 marker");
  assertEquals(notes.facts[0].timestamp, 90);
  assertEquals(notes.quiz[0].timestamp, null, "9:59 is not in this chunk → null, never invented");
});

Deno.test("parseChunkNotes keeps transcript points separate from AI explanation", () => {
  const notes = parseChunkNotes(CHUNK_JSON, CHUNK_TEXT);
  assertEquals(notes.sections[0].points, ["Force equals mass times acceleration."]);
  assertEquals(notes.sections[0].explanation, "This is a vector equation.");
  assertEquals(notes.formulas[0].latex, "F = ma", "surrounding $ stripped");
});

Deno.test("parseChunkNotes drops quiz questions without a valid answer", () => {
  const notes = parseChunkNotes(CHUNK_JSON, CHUNK_TEXT);
  assertEquals(notes.quiz.length, 1);
  assertEquals(notes.quiz[0].question, "What does F equal?");
});

Deno.test("parseChunkNotes forces null timestamps for untimed transcripts", () => {
  const notes = parseChunkNotes(CHUNK_JSON, "Force equals mass times acceleration.", false);
  assert(notes.sections.every((s) => s.timestamp === null));
  assert(notes.flashcards.every((c) => c.timestamp === null));
});

Deno.test("parseChunkNotes rejects a payload without sections", () => {
  let error: unknown;
  try { parseChunkNotes({ summary: "x", quiz: CHUNK_JSON.quiz }, CHUNK_TEXT); } catch (e) { error = e; }
  assert(error instanceof StudyGenerationError);
  assertEquals(error.code, "invalid_output");
});

Deno.test("buildChunkMessages marks overlap context, range and language", () => {
  const messages = buildChunkMessages({ index: 1, total: 4, start: 64, end: 95, text: CHUNK_TEXT, contextLines: 1 }, "Hindi", "Physics 101");
  assert(messages[0].content.includes("Hindi"), "language prompt present");
  assert(messages[1].content.includes("part 2 of 4"), "part position");
  assert(messages[1].content.includes("1:04–1:35"), "time range");
  assert(messages[1].content.includes("CONTEXT (from the previous part"), "overlap labelled");
  assert(messages[1].content.indexOf("[1:00]") < messages[1].content.indexOf("THIS PART:"), "context line precedes the part");
  assert(messages[1].content.includes("Physics 101"), "title included");
});

Deno.test("buildChunkMessages tells the model there are no timestamps for untimed text", () => {
  const messages = buildChunkMessages({ index: 0, total: 1, start: 0, end: 0, text: "plain", timed: false }, "English");
  assert(messages[1].content.includes("no timing information"));
});

Deno.test("generateChunkNotes returns validated notes from the model", async () => {
  const fetchImpl: FetchLike = async () => response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(CHUNK_JSON) } }] }));
  const { notes, model } = await generateChunkNotes(
    { index: 0, total: 1, start: 60, end: 95, text: CHUNK_TEXT },
    { env: (n) => (n === "GROQ_API_KEY" ? "k" : undefined), fetchImpl },
  );
  assertEquals(model, "gpt-oss-120b");
  assertEquals(notes.sections.length, 1);
});

// ── Fallback chain & specific errors ───────────────────────────────────────

const BOTH_KEYS = (name: string) => (name === "GROQ_API_KEY" || name === "OPENROUTER_API_KEY" ? "test-key" : undefined);

Deno.test("malformed output from one model falls back to the next (not a hard stop)", async () => {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (input) => {
    calls.push(hostOf(input));
    if (hostOf(input) === "api.groq.com") return response(JSON.stringify({ choices: [{ message: { content: "Sorry, no JSON." } }] }));
    return response(JSON.stringify({ choices: [{ message: { content: PACK_JSON } }] }));
  };
  const pack = await generateStudyPack({ env: BOTH_KEYS, fetchImpl, videoId: "abc12345678", transcriptText: "[1s] hi", truncated: false });
  assertEquals(pack.title, "Quantum basics");
  assertEquals(calls, ["api.groq.com", "openrouter.ai"], "alternates provider after the failure");
});

Deno.test("all models rate-limited → model_busy (specific, retryable)", async () => {
  const error = await (async () => {
    try {
      await callStudyModel([{ role: "user", content: "x" }], (t) => t, { env: BOTH_KEYS, fetchImpl: async () => response("slow down", 429) });
    } catch (e) { return e; }
  })();
  assert(error instanceof StudyGenerationError);
  assertEquals(error.code, "model_busy");
  assertEquals(error.attempts.length, 3, "bounded attempts");
  assert(error.attempts.every((a) => a.reason === "rate_limited"));
});

Deno.test("invalid output is preserved as the cause even when other attempts were busy", async () => {
  let n = 0;
  const fetchImpl: FetchLike = async () => (n++ === 0
    ? response(JSON.stringify({ choices: [{ message: { content: "{\"title\": \"only\"}" } }] }))
    : response("busy", 429));
  const error = await (async () => {
    try {
      await generateStudyPack({ env: BOTH_KEYS, fetchImpl, videoId: "abc12345678", transcriptText: "[1s] hi", truncated: false });
    } catch (e) { return e; }
  })();
  assert(error instanceof StudyGenerationError);
  assertEquals(error.code, "invalid_output");
});

Deno.test("timeouts surface as generation_timeout", async () => {
  const fetchImpl: FetchLike = (_input, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
  });
  const error = await (async () => {
    try {
      await callStudyModel([{ role: "user", content: "x" }], (t) => t, { env: BOTH_KEYS, fetchImpl, attemptTimeoutMs: 10, budgetMs: 60_000, maxAttempts: 2 });
    } catch (e) { return e; }
  })();
  assert(error instanceof StudyGenerationError);
  assertEquals(error.code, "generation_timeout");
});

Deno.test("the time budget stops further attempts", async () => {
  let clock = 0;
  let calls = 0;
  const fetchImpl: FetchLike = async () => { calls++; clock += 50_000; return response("boom", 500); };
  const error = await (async () => {
    try {
      await callStudyModel([{ role: "user", content: "x" }], (t) => t, { env: BOTH_KEYS, fetchImpl, budgetMs: 60_000, now: () => clock, maxAttempts: 5 });
    } catch (e) { return e; }
  })();
  assertEquals(calls, 2, "second attempt starts with 10 s left, third would exceed the budget");
  assert(error instanceof StudyGenerationError);
  assertEquals(error.code, "generation_failed");
});

Deno.test("summarizeFailures picks the most specific cause", () => {
  assertEquals(summarizeFailures([{ model: "a", reason: "rate_limited", detail: "" }, { model: "b", reason: "timeout", detail: "" }]).code, "generation_timeout");
  assertEquals(summarizeFailures([{ model: "a", reason: "provider_error", detail: "" }]).code, "generation_failed");
});

Deno.test("buildStudyRequest gives long JSON answers room (and low reasoning effort on gpt-oss)", () => {
  const { init } = buildStudyRequest(
    { id: "gpt-oss-120b", provider: "groq", provider_model: "openai/gpt-oss-120b" } as never,
    [{ role: "user", content: "x" }],
    "k",
  );
  const body = JSON.parse(String(init.body));
  assertEquals(body.max_tokens, 8192);
  assertEquals(body.reasoning_effort, "low");
  assertEquals(body.stream, false);
  const google = JSON.parse(String(buildStudyRequest({ id: "gemini-3.7-flash", provider: "google" } as never, [{ role: "user", content: "x" }], "k").init.body));
  assertEquals(google.generationConfig.responseMimeType, "application/json");
});

// ── Synthesis ──────────────────────────────────────────────────────────────

Deno.test("boundOutline keeps the synthesis prompt bounded for very long videos", () => {
  const outline = {
    titleHint: "Long lecture",
    sections: Array.from({ length: 300 }, (_, i) => ({ heading: `Section ${i} about a topic`, timestamp: i * 60 })),
    summaries: Array.from({ length: 40 }, () => "word ".repeat(300)),
    keyConcepts: Array.from({ length: 100 }, (_, i) => `concept ${i}`),
    coverage: "complete" as const,
  };
  const bounded = boundOutline(outline);
  assert(JSON.stringify({ s: bounded.sections, m: bounded.summaries, k: bounded.keyConcepts }).length <= 14_500);
  assertEquals(bounded.summaries.length, 40, "every part keeps a summary");
  const messages = buildSynthesisMessages(outline, "English");
  assert(messages[1].content.includes("complete transcript"));
});

Deno.test("buildSynthesisMessages flags partial coverage", () => {
  const messages = buildSynthesisMessages({ sections: [], summaries: ["a"], keyConcepts: [], coverage: "partial" }, "Hindi");
  assert(messages[1].content.includes("PARTIAL"));
  assert(messages[0].content.includes("Hindi"));
});

Deno.test("parseSynthesis validates the guide framing", () => {
  const s = parseSynthesis({ title: "T", mainTopic: "M", overview: "O", revisionSummary: ["a", "", "b"] });
  assertEquals(s.revisionSummary, ["a", "b"]);
  let error: unknown;
  try { parseSynthesis({ title: "only" }); } catch (e) { error = e; }
  assert(error instanceof StudyGenerationError);
});
