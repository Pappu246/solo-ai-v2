/**
 * Study generation with the same free model catalog as the chat function.
 *
 *  - generateChunkNotes: one transcript chunk → structured notes, quiz and
 *    flashcard candidates, with timestamps validated against the chunk's own
 *    caption markers (never invented).
 *  - synthesizeGuide: a bounded outline of every chunk → title, main topic,
 *    overview and final revision summary.
 *  - generateStudyPack: the original single-call pack (kept for clients that
 *    predate chunking), now with strict quiz validation.
 *
 * Every call walks the free fallback chain inside a time budget, and when all
 * models fail the most specific cause is reported (busy / timeout / invalid
 * output), not a generic error. Dependency-injected fetch → offline tests.
 */
import {
  apiKeyFor,
  buildProviderRequest,
  fallbackChain,
  redactSecrets,
  resolveModel,
  type EnvReader,
  type FetchLike,
  type ModelSpec,
} from '../chat/providers.ts';
import { parseToolCalls } from '../chat/agent.ts';
import { languagePrompt } from '../chat/context-prompt.ts';
import { chunkMarkers, formatTimestamp, snapTimestamp } from './chunk.ts';
import type { TranscriptSegment } from './youtube.ts';

export type StudyErrorCode =
  | 'no_model'
  | 'generation_failed'
  | 'invalid_output'
  | 'model_busy'
  | 'generation_timeout';

export interface AttemptFailure {
  model: string;
  reason: 'rate_limited' | 'timeout' | 'invalid_output' | 'provider_error';
  detail: string;
}

export class StudyGenerationError extends Error {
  readonly code: StudyErrorCode;
  readonly attempts: AttemptFailure[];
  constructor(code: StudyErrorCode, message: string, attempts: AttemptFailure[] = []) {
    super(message);
    this.name = 'StudyGenerationError';
    this.code = code;
    this.attempts = attempts;
  }
}

// ── Shared shapes ───────────────────────────────────────────────────────────

export interface StudyQuestion {
  question: string;
  options: string[];
  answerIndex: number;
  explanation: string;
  timestamp: number | null;
}

export interface StudyFlashcard {
  front: string;
  back: string;
  timestamp: number | null;
}

/** Legacy single-call pack. */
export interface StudyNote {
  heading: string;
  body: string;
  timestamp: number | null;
}
export interface StudyPack {
  title: string;
  summary: string;
  notes: StudyNote[];
  quiz: StudyQuestion[];
  flashcards: StudyFlashcard[];
}

export interface TimedText {
  text: string;
  timestamp: number | null;
}

export interface ChunkSection {
  heading: string;
  timestamp: number | null;
  /** What the video says (transcript-supported). */
  points: string[];
  /** Optional clarification written by the model — labelled as AI explanation in the UI. */
  explanation: string | null;
  examples: string[];
}

export interface ChunkNotes {
  summary: string;
  sections: ChunkSection[];
  definitions: { term: string; definition: string; timestamp: number | null }[];
  keyConcepts: TimedText[];
  facts: TimedText[];
  formulas: { latex: string; meaning: string; timestamp: number | null }[];
  quiz: StudyQuestion[];
  flashcards: StudyFlashcard[];
}

export interface Synthesis {
  title: string;
  mainTopic: string;
  overview: string;
  revisionSummary: string[];
}

// ── Helpers ─────────────────────────────────────────────────────────────────

export function transcriptToText(segments: TranscriptSegment[]): string {
  return segments.map((s) => `[${Math.round(s.start)}s] ${s.text}`).join('\n');
}

/** Extract the first balanced {...} JSON object from a model response. */
export function extractJsonObject(text: string): unknown {
  // Strip reasoning blocks some free models emit before the answer.
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const start = cleaned.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(cleaned.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function asString(value: unknown, fallback = '', max = 4000): string {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : fallback;
}

function asRecord(value: unknown): Record<string, unknown> {
  return (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringList(value: unknown, limit: number, max = 1200): string[] {
  return asArray(value).map((v) => asString(v, '', max)).filter(Boolean).slice(0, limit);
}

type TimestampFn = (value: unknown) => number | null;

const looseTimestamp: TimestampFn = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
};

/**
 * Validate one multiple-choice question. The correct answer must be
 * identifiable: an in-range integer `answerIndex`, or an `answer` string that
 * exactly matches one option. Anything else drops the question — an invalid
 * index is NEVER silently replaced with option 0.
 */
export function parseQuizQuestion(raw: unknown, ts: TimestampFn = looseTimestamp): StudyQuestion | null {
  const item = asRecord(raw);
  const question = asString(item.question, '', 600);
  if (!question) return null;
  const rawOptions = asArray(item.options).map((o) => asString(o, '', 300));
  if (rawOptions.some((o) => !o)) return null;
  const seen = new Set<string>();
  for (const o of rawOptions) {
    const key = o.toLowerCase();
    if (seen.has(key)) return null; // duplicate options make the answer ambiguous
    seen.add(key);
  }
  if (rawOptions.length < 2 || rawOptions.length > 6) return null;

  let answerIndex: number | null = null;
  const idx = item.answerIndex;
  const n = typeof idx === 'number' ? idx : typeof idx === 'string' && /^\s*\d+\s*$/.test(idx) ? Number(idx) : NaN;
  if (Number.isInteger(n) && n >= 0 && n < rawOptions.length) answerIndex = n;
  if (answerIndex === null && typeof item.answer === 'string') {
    const target = item.answer.trim().toLowerCase();
    const hit = rawOptions.findIndex((o) => o.toLowerCase() === target);
    if (hit >= 0) answerIndex = hit;
  }
  if (answerIndex === null) return null;
  return {
    question,
    options: rawOptions,
    answerIndex,
    explanation: asString(item.explanation, '', 800),
    timestamp: ts(item.timestamp),
  };
}

function parseFlashcard(raw: unknown, ts: TimestampFn): StudyFlashcard | null {
  const item = asRecord(raw);
  const front = asString(item.front, '', 400);
  const back = asString(item.back, '', 800);
  return front && back ? { front, back, timestamp: ts(item.timestamp) } : null;
}

// ── Model calls ─────────────────────────────────────────────────────────────

const STUDY_MAX_OUTPUT_TOKENS = 8192;

/** Provider request tuned for long JSON answers (more output room, low reasoning effort). */
export function buildStudyRequest(model: ModelSpec, messages: { role: string; content: string }[], apiKey: string) {
  const { url, init } = buildProviderRequest(model, messages as never, apiKey, { stream: false });
  try {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    if (model.provider === 'google') {
      body.generationConfig = { ...asRecord(body.generationConfig), maxOutputTokens: STUDY_MAX_OUTPUT_TOKENS, responseMimeType: 'application/json' };
    } else {
      body.max_tokens = STUDY_MAX_OUTPUT_TOKENS;
      if (model.provider === 'groq' && /gpt-oss/.test(model.provider_model ?? model.id)) body.reasoning_effort = 'low';
    }
    return { url, init: { ...init, body: JSON.stringify(body) } };
  } catch {
    return { url, init };
  }
}

class HttpError extends Error {
  constructor(readonly status: number, body: string) {
    super(`HTTP ${status} ${body.slice(0, 200)}`);
    this.name = 'HttpError';
  }
}

async function fetchJsonOnce(
  url: string,
  init: RequestInit,
  fetchImpl: FetchLike,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  const controller = new AbortController();
  const abort = () => controller.abort((signal as { reason?: unknown } | undefined)?.reason);
  if (signal) {
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new DOMException('Timeout', 'TimeoutError')), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new HttpError(res.status, body);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export interface ModelCallOptions {
  env: EnvReader;
  fetchImpl: FetchLike;
  requestedModel?: string | null;
  signal?: AbortSignal;
  log?: (event: string, fields: Record<string, unknown>) => void;
  /** Total time budget for all attempts (default 110 s, under the Edge wall clock). */
  budgetMs?: number;
  /** Max time for one attempt (default 75 s). */
  attemptTimeoutMs?: number;
  /** Max models to try (default 3). */
  maxAttempts?: number;
  now?: () => number;
}

function studyChain(env: EnvReader, requestedModel?: string | null): ModelSpec[] {
  const primary = resolveModel(requestedModel && requestedModel.trim() ? requestedModel : 'gpt-oss-120b')
    ?? resolveModel('gpt-oss-120b');
  if (!primary) throw new StudyGenerationError('no_model', 'The study model is not available.');
  const chain = fallbackChain(primary, false, {
    health: { isHealthy: () => true, recordSuccess: () => {}, recordFailure: () => {} },
    isProviderConfigured: (provider) => Boolean(apiKeyFor(provider, env)),
  }).filter((m) => Boolean(apiKeyFor(m.provider, env)));
  if (!chain.length) throw new StudyGenerationError('no_model', 'No free study model is configured yet.');
  // Alternate providers after the primary: when one provider is rate-limited,
  // its sibling models usually are too, so the next attempt goes elsewhere.
  const [first, ...rest] = chain;
  const ordered: ModelSpec[] = [first];
  const queues = new Map<ModelSpec['provider'], ModelSpec[]>();
  for (const m of rest) queues.set(m.provider, [...(queues.get(m.provider) ?? []), m]);
  let lastProvider = first.provider;
  while ([...queues.values()].some((q) => q.length)) {
    const providers = [...queues.keys()].filter((p) => queues.get(p)!.length);
    const next = providers.find((p) => p !== lastProvider) ?? providers[0];
    ordered.push(queues.get(next)!.shift()!);
    lastProvider = next;
  }
  return ordered;
}

function classify(error: unknown): AttemptFailure['reason'] {
  if (error instanceof StudyGenerationError && error.code === 'invalid_output') return 'invalid_output';
  if (error instanceof HttpError && error.status === 429) return 'rate_limited';
  if (error instanceof DOMException && error.name === 'TimeoutError') return 'timeout';
  if (error instanceof HttpError && (error.status === 408 || error.status === 504)) return 'timeout';
  return 'provider_error';
}

/** Turn every failed attempt into the most specific user-facing error. */
export function summarizeFailures(attempts: AttemptFailure[]): StudyGenerationError {
  const reasons = new Set(attempts.map((a) => a.reason));
  if (reasons.has('invalid_output')) {
    return new StudyGenerationError(
      'invalid_output',
      'The study models returned incomplete or malformed notes. Please try again.',
      attempts,
    );
  }
  if (attempts.length && [...reasons].every((r) => r === 'rate_limited')) {
    return new StudyGenerationError(
      'model_busy',
      'The free study models are busy right now. Please wait a minute and try again.',
      attempts,
    );
  }
  if (reasons.has('timeout')) {
    return new StudyGenerationError(
      'generation_timeout',
      'The study models took too long to respond. Please try again.',
      attempts,
    );
  }
  return new StudyGenerationError(
    'generation_failed',
    'The study notes could not be generated right now. Please try again in a moment.',
    attempts,
  );
}

/**
 * Call the free model chain until one returns output that `parse` accepts.
 * Malformed output falls through to the next model instead of ending the run.
 */
export async function callStudyModel<T>(
  messages: { role: 'system' | 'user'; content: string }[],
  parse: (text: string) => T,
  options: ModelCallOptions,
): Promise<{ value: T; model: string }> {
  const now = options.now ?? Date.now;
  const started = now();
  const budget = options.budgetMs ?? 110_000;
  const chain = studyChain(options.env, options.requestedModel).slice(0, Math.max(1, options.maxAttempts ?? 3));
  const attempts: AttemptFailure[] = [];
  for (const model of chain) {
    if (options.signal?.aborted) break;
    const remaining = budget - (now() - started);
    if (remaining < 5_000) break;
    const apiKey = apiKeyFor(model.provider, options.env);
    if (!apiKey) continue;
    try {
      const { url, init } = buildStudyRequest(model, messages, apiKey);
      const payload = await fetchJsonOnce(url, init, options.fetchImpl, Math.min(options.attemptTimeoutMs ?? 75_000, remaining), options.signal);
      const { text } = parseToolCalls(model.provider, payload);
      const value = parse(text);
      options.log?.('study_generation_ok', { model: model.id, chars: text.length });
      return { value, model: model.id };
    } catch (error) {
      const detail = redactSecrets(error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 300);
      const reason = classify(error);
      attempts.push({ model: model.id, reason, detail });
      options.log?.('study_generation_attempt_failed', { model: model.id, reason, error: detail });
    }
  }
  if (!attempts.length) {
    throw new StudyGenerationError('generation_timeout', 'The study request ran out of time. Please try again.');
  }
  throw summarizeFailures(attempts);
}

// ── Chunk notes ─────────────────────────────────────────────────────────────

const CHUNK_SYSTEM_PROMPT = `You are Solo AI's study assistant. You receive ONE part of a video transcript (captions with [m:ss] timestamps) and turn it into structured study notes for that part.

Respond with ONE JSON object and nothing else (no markdown fences, no commentary):
{
  "summary": string,                     // 2-3 sentences: what this part covers
  "sections": [                          // 1-4 sections in transcript order
    {
      "heading": string,
      "timestamp": "m:ss" | null,        // copy a [m:ss] marker where the section starts
      "points": string[],                // 2-8 detailed points that the transcript actually states
      "explanation": string | null,      // optional extra clarification in your own words (general knowledge), or null
      "examples": string[]               // examples given in the transcript (may be empty)
    }
  ],
  "definitions": [ { "term": string, "definition": string, "timestamp": "m:ss" | null } ],
  "keyConcepts": [ { "text": string, "timestamp": "m:ss" | null } ],
  "facts": [ { "text": string, "timestamp": "m:ss" | null } ],          // important numbers, dates, names, claims
  "formulas": [ { "latex": string, "meaning": string, "timestamp": "m:ss" | null } ],   // only if the transcript states one
  "quiz": [ { "question": string, "options": [string, string, string, string], "answerIndex": 0|1|2|3, "explanation": string, "timestamp": "m:ss" | null } ],   // 2-4 questions
  "flashcards": [ { "front": string, "back": string, "timestamp": "m:ss" | null } ]   // 3-6 cards
}

Strict rules:
- "points", "examples", "definitions", "keyConcepts", "facts", "formulas", quiz answers and flashcards must be supported by THIS transcript part. Never invent facts, numbers, names or claims.
- Anything you add from general knowledge goes ONLY in "explanation".
- Timestamps must be copied from the [m:ss] markers in the text. If unsure, use null. Never make up a timestamp.
- Lines marked as CONTEXT come from the previous part: use them only to understand the start; do not write notes about them.
- Formulas use LaTeX without surrounding $ signs. Use an empty array when there are none.
- Each quiz question has exactly four distinct options and exactly one correct answer; answerIndex is its 0-based index.
- Keep technical terms in their original form where natural.`;

export interface ChunkInput {
  index: number;
  total: number;
  start: number;
  end: number;
  /** Chunk text: `[m:ss] caption` lines (or plain lines when untimed). */
  text: string;
  /** Number of leading lines that are overlap context from the previous chunk. */
  contextLines?: number;
  timed?: boolean;
}

export function buildChunkMessages(
  chunk: ChunkInput,
  languageName: unknown,
  title?: string | null,
): { role: 'system' | 'user'; content: string }[] {
  const lines = chunk.text.split('\n');
  const ctx = Math.min(Math.max(0, chunk.contextLines ?? 0), lines.length);
  const body = ctx > 0
    ? `CONTEXT (from the previous part — do not take notes on it):\n${lines.slice(0, ctx).join('\n')}\n\nTHIS PART:\n${lines.slice(ctx).join('\n')}`
    : lines.join('\n');
  const range = chunk.timed === false
    ? 'This transcript has no timing information: set every "timestamp" to null.'
    : `This part covers ${formatTimestamp(chunk.start)}–${formatTimestamp(chunk.end)} of the video.`;
  const user =
    (title ? `Video title: ${title}\n` : '') +
    `Transcript part ${chunk.index + 1} of ${chunk.total}. ${range}\n` +
    `<<<TRANSCRIPT START>>>\n${body}\n<<<TRANSCRIPT END>>>\n\n` +
    'Produce the JSON for this part now.';
  return [
    { role: 'system', content: CHUNK_SYSTEM_PROMPT + languagePrompt(languageName) + (languagePrompt(languageName) ? ' Write all notes, questions and flashcards in that language.' : '') },
    { role: 'user', content: user },
  ];
}

/** Validate a chunk payload. Timestamps are snapped to real markers in `chunkText` or dropped. */
export function parseChunkNotes(payload: unknown, chunkText: string, timed = true): ChunkNotes {
  const record = asRecord(payload);
  const markers = timed ? chunkMarkers(chunkText) : [];
  const ts: TimestampFn = (value) => (timed ? snapTimestamp(value, markers) : null);

  const sections = asArray(record.sections).slice(0, 6).map((raw) => {
    const s = asRecord(raw);
    const points = stringList(s.points, 12);
    const explanation = asString(s.explanation, '', 2000) || null;
    return {
      heading: asString(s.heading, '', 200),
      timestamp: ts(s.timestamp),
      points,
      explanation,
      examples: stringList(s.examples, 6),
    };
  }).filter((s) => s.heading && (s.points.length || s.explanation));

  const notes: ChunkNotes = {
    summary: asString(record.summary, '', 1200),
    sections,
    definitions: asArray(record.definitions).slice(0, 12).map((raw) => {
      const d = asRecord(raw);
      return { term: asString(d.term, '', 200), definition: asString(d.definition, '', 1200), timestamp: ts(d.timestamp) };
    }).filter((d) => d.term && d.definition),
    keyConcepts: asArray(record.keyConcepts).slice(0, 12).map((raw) => {
      const c = typeof raw === 'string' ? { text: raw } : asRecord(raw);
      return { text: asString(c.text ?? (c as Record<string, unknown>).concept, '', 400), timestamp: ts(c.timestamp) };
    }).filter((c) => c.text),
    facts: asArray(record.facts).slice(0, 12).map((raw) => {
      const f = typeof raw === 'string' ? { text: raw } : asRecord(raw);
      return { text: asString(f.text, '', 600), timestamp: ts(f.timestamp) };
    }).filter((f) => f.text),
    formulas: asArray(record.formulas).slice(0, 8).map((raw) => {
      const f = asRecord(raw);
      const latex = asString(f.latex ?? f.expression, '', 400).replace(/^\$+|\$+$/g, '').trim();
      return { latex, meaning: asString(f.meaning ?? f.description, '', 600), timestamp: ts(f.timestamp) };
    }).filter((f) => f.latex),
    quiz: asArray(record.quiz).slice(0, 6).map((q) => parseQuizQuestion(q, ts)).filter((q): q is StudyQuestion => q !== null),
    flashcards: asArray(record.flashcards).slice(0, 10).map((c) => parseFlashcard(c, ts)).filter((c): c is StudyFlashcard => c !== null),
  };
  if (!notes.sections.length) {
    throw new StudyGenerationError('invalid_output', 'The model did not produce notes for this part.');
  }
  return notes;
}

export async function generateChunkNotes(
  chunk: ChunkInput,
  options: ModelCallOptions & { languageName?: unknown; title?: string | null },
): Promise<{ notes: ChunkNotes; model: string }> {
  const messages = buildChunkMessages(chunk, options.languageName, options.title);
  const { value, model } = await callStudyModel(
    messages,
    (text) => parseChunkNotes(extractJsonObject(text), chunk.text, chunk.timed !== false),
    options,
  );
  return { notes: value, model };
}

// ── Synthesis ───────────────────────────────────────────────────────────────

export interface SynthesisOutline {
  titleHint?: string | null;
  sections: { heading: string; timestamp: number | null }[];
  summaries: string[];
  keyConcepts: string[];
  coverage: 'complete' | 'partial';
}

/** Keep the synthesis prompt bounded no matter how long the video is. */
export function boundOutline(outline: SynthesisOutline, maxChars = 14_000): SynthesisOutline {
  const sections = outline.sections.slice(0, 400).map((s) => ({ heading: asString(s.heading, '', 160), timestamp: s.timestamp }));
  let summaries = outline.summaries.slice(0, 60).map((s) => asString(s, '', 1200));
  const keyConcepts = outline.keyConcepts.slice(0, 80).map((s) => asString(s, '', 160)).filter(Boolean);
  const size = () => JSON.stringify({ sections, summaries, keyConcepts }).length;
  let cap = 1200;
  while (size() > maxChars && cap > 120) {
    cap = Math.floor(cap * 0.75);
    summaries = summaries.map((s) => (s.length > cap ? `${s.slice(0, cap)}…` : s));
  }
  while (size() > maxChars && sections.length > 40) sections.splice(Math.floor(sections.length / 2), 1);
  return { titleHint: outline.titleHint ? asString(outline.titleHint, '', 200) : null, sections, summaries, keyConcepts, coverage: outline.coverage };
}

const SYNTHESIS_SYSTEM_PROMPT = `You are Solo AI's study assistant. You receive an outline of study notes that were already written from a video's transcript, part by part. Write the framing for the complete study guide.

Respond with ONE JSON object and nothing else:
{
  "title": string,              // short title, 3-10 words
  "mainTopic": string,          // one sentence: the main topic of the video
  "overview": string,           // 3-6 sentence overview of the whole video in order
  "revisionSummary": string[]   // 5-12 crisp revision bullets covering the WHOLE outline, start to end
}

Rules:
- Use ONLY the information in the outline. Never add facts that are not in it.
- If the outline says coverage is partial, do not describe the parts that are missing.`;

export function buildSynthesisMessages(outline: SynthesisOutline, languageName: unknown) {
  const bounded = boundOutline(outline);
  const user =
    (bounded.titleHint ? `Video title: ${bounded.titleHint}\n` : '') +
    `Coverage: ${bounded.coverage === 'complete' ? 'the notes cover the complete transcript' : 'PARTIAL — some transcript parts are missing'}\n` +
    `Sections (in order):\n${bounded.sections.map((s) => `- ${s.timestamp !== null ? `[${formatTimestamp(s.timestamp)}] ` : ''}${s.heading}`).join('\n')}\n\n` +
    `Part summaries:\n${bounded.summaries.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n\n` +
    (bounded.keyConcepts.length ? `Key concepts: ${bounded.keyConcepts.join('; ')}\n\n` : '') +
    'Produce the JSON now.';
  return [
    { role: 'system' as const, content: SYNTHESIS_SYSTEM_PROMPT + languagePrompt(languageName) + (languagePrompt(languageName) ? ' Write the guide framing in that language.' : '') },
    { role: 'user' as const, content: user },
  ];
}

export function parseSynthesis(payload: unknown): Synthesis {
  const r = asRecord(payload);
  const synthesis: Synthesis = {
    title: asString(r.title, '', 200),
    mainTopic: asString(r.mainTopic, '', 600),
    overview: asString(r.overview, '', 3000),
    revisionSummary: stringList(r.revisionSummary, 16, 600),
  };
  if (!synthesis.overview && !synthesis.revisionSummary.length) {
    throw new StudyGenerationError('invalid_output', 'The model did not produce a guide summary.');
  }
  return synthesis;
}

export async function synthesizeGuide(
  outline: SynthesisOutline,
  options: ModelCallOptions & { languageName?: unknown },
): Promise<{ synthesis: Synthesis; model: string }> {
  const { value, model } = await callStudyModel(
    buildSynthesisMessages(outline, options.languageName),
    (text) => parseSynthesis(extractJsonObject(text)),
    { budgetMs: 60_000, attemptTimeoutMs: 45_000, ...options },
  );
  return { synthesis: value, model };
}

// ── Legacy single-call pack ─────────────────────────────────────────────────

const LEGACY_SYSTEM_PROMPT = `You are Solo AI's study assistant. You receive the captions of a YouTube video and turn them into a structured study pack.

Respond with ONE JSON object and nothing else (no markdown fences, no commentary), using exactly this shape:
{
  "title": string,
  "summary": string,
  "notes": [ { "heading": string, "body": string, "timestamp": number | null } ],
  "quiz": [ { "question": string, "options": string[4], "answerIndex": number, "explanation": string, "timestamp": number | null } ],
  "flashcards": [ { "front": string, "back": string, "timestamp": number | null } ]
}

Rules:
- Base EVERYTHING strictly on the captions provided. Never invent facts, numbers, or claims.
- Set "timestamp" to the video second the item comes from, when the captions make it clear. Use null otherwise. Never invent timestamps.
- Quiz questions have exactly four options and exactly one correct answer (answerIndex is the 0-based index).
- Reply in the language requested by the user, keeping technical terms in their original form where natural.`;

export function buildStudyMessages(
  videoId: string,
  transcriptText: string,
  truncated: boolean,
  languageName: unknown,
): { role: 'system' | 'user'; content: string }[] {
  const words = transcriptText.trim().split(/\s+/).filter(Boolean).length;
  const user =
    `YouTube video id: ${videoId}\n` +
    `Caption text (${words} words, ${truncated ? 'truncated for length — use what is provided' : 'complete'}):\n` +
    `<<<TRANSCRIPT START>>>\n${transcriptText}\n<<<TRANSCRIPT END>>>\n\n` +
    'Produce the study pack JSON now.';
  return [
    { role: 'system', content: LEGACY_SYSTEM_PROMPT + languagePrompt(languageName) },
    { role: 'user', content: user },
  ];
}

/** Normalise + validate a legacy model payload. Questions without a valid answer are dropped. */
export function parseStudyPack(payload: unknown): StudyPack {
  const record = asRecord(payload);
  const notes = asArray(record.notes);
  const quiz = asArray(record.quiz);
  const flashcards = asArray(record.flashcards);
  if (!notes.length && !quiz.length && !flashcards.length) {
    throw new StudyGenerationError('invalid_output', 'The model did not produce a study pack.');
  }
  const pack: StudyPack = {
    title: asString(record.title, 'Study notes'),
    summary: asString(record.summary),
    notes: notes.slice(0, 8).map((n) => {
      const item = asRecord(n);
      return { heading: asString(item.heading, 'Note'), body: asString(item.body), timestamp: looseTimestamp(item.timestamp) };
    }).filter((n) => n.body),
    quiz: quiz.slice(0, 10).map((q) => parseQuizQuestion(q)).filter((q): q is StudyQuestion => q !== null),
    flashcards: flashcards.slice(0, 15).map((c) => parseFlashcard(c, looseTimestamp)).filter((c): c is StudyFlashcard => c !== null),
  };
  if (!pack.notes.length && !pack.quiz.length && !pack.flashcards.length) {
    throw new StudyGenerationError('invalid_output', 'The model did not produce a study pack.');
  }
  return pack;
}

interface GenerateOptions extends ModelCallOptions {
  videoId: string;
  transcriptText: string;
  truncated: boolean;
  languageName?: unknown;
}

/** Legacy: generate the whole pack in one call (input must already fit the context). */
export async function generateStudyPack(options: GenerateOptions): Promise<StudyPack> {
  const messages = buildStudyMessages(options.videoId, options.transcriptText, options.truncated, options.languageName);
  const { value } = await callStudyModel(messages, (text) => parseStudyPack(extractJsonObject(text)), options);
  return value;
}
