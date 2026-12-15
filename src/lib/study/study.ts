/**
 * Client for the `study` Edge Function plus the local study history.
 *
 * Every request carries the Supabase publishable key in the `apikey` header
 * (required by the Functions gateway alongside the user's bearer token).
 * Errors keep the server's machine `code`, `retryable` and `fallback` hints
 * so the UI can offer the right recovery (retry, or paste a transcript).
 */
import { supabase, SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from '../supabase';
import { AppError } from '../errors';
import { translate } from '../i18n';
import { guideFromLegacyPack } from './merge';
import type { StudyCoverage, StudyEntry, StudyPack, TranscriptPlan, ChunkNotes } from './types';

export type { StudyEntry, StudyPack } from './types';

export const STUDY_FUNCTION_URL = `${SUPABASE_URL}/functions/v1/study`;

const ID = /^[A-Za-z0-9_-]{11}$/;

/** `https://youtu.be/<id>?t=<seconds>` for timestamp links. */
export function watchUrl(videoId: string, seconds?: number | null): string {
  return typeof seconds === 'number' && seconds > 0
    ? `https://youtu.be/${videoId}?t=${Math.floor(seconds)}`
    : `https://youtu.be/${videoId}`;
}

/** Extract a YouTube video id client-side (mirrors the Edge Function). */
export function parseVideoId(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  if (ID.test(raw)) return raw;
  try {
    const url = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
    const host = url.hostname.toLowerCase();
    if (host === 'youtu.be' || host === 'www.youtu.be') {
      const id = url.pathname.slice(1).split('/')[0];
      return ID.test(id) ? id : null;
    }
    if (['www.youtube.com', 'youtube.com', 'm.youtube.com', 'music.youtube.com', 'www.youtube-nocookie.com', 'youtube-nocookie.com'].includes(host)) {
      const v = url.searchParams.get('v');
      if (v && ID.test(v)) return v;
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length >= 2 && ['shorts', 'embed', 'live', 'v', 'e'].includes(parts[0].toLowerCase()) && ID.test(parts[1])) return parts[1];
    }
    return null;
  } catch {
    return null;
  }
}

/** Describe what kind of YouTube link was pasted (for the input hint). */
export function describeLink(input: string): 'watch' | 'shorts' | 'short-link' | 'embed' | 'live' | 'id' | null {
  const id = parseVideoId(input);
  if (!id) return null;
  const raw = input.trim();
  if (ID.test(raw)) return 'id';
  if (/youtu\.be\//i.test(raw)) return 'short-link';
  if (/\/shorts\//i.test(raw)) return 'shorts';
  if (/\/embed\//i.test(raw)) return 'embed';
  if (/\/live\//i.test(raw)) return 'live';
  return 'watch';
}

/** Error codes the Edge Function can return, mapped to friendly messages. */
const CODE_MESSAGES: Record<string, string> = {
  invalid_url: 'Paste a valid YouTube link or video id.',
  // Caption failures describe the problem only. The import suggestion (MANUAL_IMPORT_HINT) is added by the
  // UI, and only when the deployed service is confirmed to support transcript import (protocol 2).
  no_captions: 'This video has no captions or subtitles, so there is no transcript to study from.',
  video_unavailable: 'This video is not available (it may be private, removed or blocked in this region).',
  video_restricted: 'This video is private, members-only or age-restricted, so its captions cannot be read.',
  transcript_unavailable: 'YouTube lists captions for this video but did not return their text. Please try again.',
  network: 'Could not reach YouTube right now. Please try again.',
  no_model: 'No free study model is configured yet.',
  model_busy: 'The free study models are busy right now. Please wait a minute and try again.',
  generation_timeout: 'The study models took too long to respond. Please try again.',
  generation_failed: 'The study notes could not be generated right now. Please try again.',
  invalid_output: 'The study models returned incomplete notes. Please try again.',
  chunk_too_large: 'Part of this transcript is too large to process.',
  import_empty: 'The transcript you pasted is empty or could not be read.',
  import_too_large: 'That transcript is too large to import.',
  unsupported: 'Transcript import needs the updated study service, which is not deployed yet. Please use a YouTube link for now.',
  rate_limited: 'You are making too many requests. Please wait a moment.',
  usage_limit: 'You have reached your usage limit for now. Please try again later.',
  access_pending: 'Your access is waiting for approval.',
  access_blocked: 'Your access has been blocked.',
  unauthorized: 'Please sign in to use Study mode.',
  internal_error: 'Something went wrong on our side.',
};

/** Codes worth retrying automatically / offering a retry button for. */
const RETRYABLE = new Set(['network', 'transcript_unavailable', 'model_busy', 'generation_timeout', 'generation_failed', 'invalid_output', 'rate_limited', 'internal_error', 'offline']);
/**
 * Suggestion shown next to a caption failure, only when transcript import is known to work
 * (protocol 2 confirmed). The legacy v1 service rejects imports, so it is never promised there.
 */
export const MANUAL_IMPORT_HINT = 'You can paste a transcript or upload a subtitle file instead.';

export class StudyError extends AppError {
  readonly retryable: boolean;
  readonly fallback: 'manual_transcript' | null;
  readonly retryAfterMs: number | null;
  constructor(message: string, status: number, code: string, opts: { retryable?: boolean; fallback?: 'manual_transcript' | null; retryAfterMs?: number | null; detail?: string } = {}) {
    super(message, status, opts.detail, code);
    this.name = 'StudyError';
    this.retryable = opts.retryable ?? RETRYABLE.has(code);
    // Never inferred from the code: the legacy v1 service returns the same caption codes but cannot
    // import transcripts. Only an explicit server hint (protocol 2) or the caller sets it.
    this.fallback = opts.fallback ?? null;
    this.retryAfterMs = opts.retryAfterMs ?? null;
  }
}

export function studyErrorMessage(code: string | undefined, fallbackMessage?: string): string {
  if (code && CODE_MESSAGES[code]) return translate(CODE_MESSAGES[code]);
  return fallbackMessage || translate('The study notes could not be generated. Please try again.');
}

/** Headers for every Study request: user bearer token + publishable `apikey`. */
export async function studyHeaders(): Promise<Record<string, string>> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.access_token) throw new StudyError(translate('Your session has expired. Please sign in again.'), 401, 'unauthorized', { retryable: false });
  return {
    Authorization: `Bearer ${session.access_token}`,
    'Content-Type': 'application/json',
    ...(SUPABASE_PUBLISHABLE_KEY ? { apikey: SUPABASE_PUBLISHABLE_KEY } : {}),
  };
}

function retryAfter(res: Response): number | null {
  const h = res.headers.get('Retry-After');
  if (!h) return null;
  const s = Number(h);
  return Number.isFinite(s) && s >= 0 ? Math.min(s, 60) * 1000 : null;
}

async function toStudyError(res: Response): Promise<StudyError> {
  let code = res.status === 401 ? 'unauthorized' : res.status === 429 ? 'rate_limited' : res.status >= 500 ? 'internal_error' : 'invalid_request';
  let message = '';
  let retryable: boolean | undefined;
  let fallback: 'manual_transcript' | null | undefined;
  let detail: string | undefined;
  let bodyRetryAfterMs: number | null = null;
  try {
    const data = await res.json() as Record<string, unknown>;
    if (typeof data.code === 'string') code = data.code;
    if (typeof data.error === 'string') message = data.error;
    if (typeof data.retryable === 'boolean') retryable = data.retryable;
    if (data.fallback === 'manual_transcript') fallback = 'manual_transcript';
    if (typeof data.request_id === 'string') detail = `request ${data.request_id}`;
    // Cross-origin responses cannot expose Retry-After unless allowed, so the server repeats it in the body.
    if (typeof data.retry_after === 'number' && Number.isFinite(data.retry_after) && data.retry_after >= 0) {
      bodyRetryAfterMs = Math.min(data.retry_after, 60) * 1000;
    }
  } catch { /* keep the HTTP-derived code */ }
  return new StudyError(studyErrorMessage(code, message || `The study service returned HTTP ${res.status}.`), res.status, code, {
    retryable, fallback, detail, retryAfterMs: retryAfter(res) ?? bodyRetryAfterMs,
  });
}

async function postStudy<T>(body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const headers = await studyHeaders();
  let res: Response;
  try {
    res = await fetch(STUDY_FUNCTION_URL, { method: 'POST', headers, body: JSON.stringify(body), signal });
  } catch (error) {
    if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) throw error;
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    throw new StudyError(
      translate(offline ? 'You are offline. Reconnect and try again.' : 'Could not reach the study service. Check your connection and try again.'),
      0,
      offline ? 'offline' : 'network',
    );
  }
  if (!res.ok) throw await toStudyError(res);
  try {
    return await res.json() as T;
  } catch {
    throw new StudyError(translate('The study service returned an unexpected response.'), res.status, 'internal_error');
  }
}

// ── Protocol detection ─────────────────────────────────────────────────────

/**
 * 2 = chunked pipeline confirmed (GET answered `{ protocol: 2 }`).
 * 1 = legacy single-call service (GET answered without a protocol, as the v1 function does).
 * 0 = unknown (network error, 401, 5xx…): not cached, and callers must not assume 2.
 */
export type StudyProtocol = 0 | 1 | 2;

let protocolPromise: Promise<StudyProtocol> | null = null;

/** Detect the deployed study service. Definitive answers (1 or 2) are cached per session. */
export function studyProtocol(): Promise<StudyProtocol> {
  protocolPromise ??= (async (): Promise<StudyProtocol> => {
    let result: StudyProtocol = 0;
    try {
      const res = await fetch(STUDY_FUNCTION_URL, { method: 'GET', headers: await studyHeaders() });
      if (res.ok) {
        const data = await res.json().catch(() => null) as { protocol?: unknown } | null;
        // Only a well-formed JSON health answer counts; anything else stays unknown.
        if (data && typeof data === 'object') result = data.protocol === 2 ? 2 : 1;
      }
    } catch { /* unknown */ }
    if (result === 0) protocolPromise = null; // retry the probe next time
    return result;
  })();
  return protocolPromise;
}

/** Test hook. */
export function resetStudyProtocol(): void {
  protocolPromise = null;
}

// ── Actions ────────────────────────────────────────────────────────────────

export interface TranscriptRequest {
  url?: string;
  manual?: { text: string; filename?: string; title?: string };
  language: string;
}

/** Full transcript as server-planned chunks (no model spend). Legacy servers answer with a pack instead. */
export async function requestTranscript(req: TranscriptRequest, signal?: AbortSignal): Promise<{ kind: 'plan'; plan: TranscriptPlan } | { kind: 'legacy'; videoId: string; pack: StudyPack; coverage: LegacyCoverage | null }> {
  const data = await postStudy<Record<string, unknown>>({ action: 'transcript', ...req }, signal);
  if (data.pack && typeof data.pack === 'object') {
    return {
      kind: 'legacy',
      videoId: typeof data.videoId === 'string' ? data.videoId : parseVideoId(req.url ?? '') ?? '',
      pack: data.pack as StudyPack,
      coverage: (data.coverage as LegacyCoverage) ?? null,
    };
  }
  if (!Array.isArray(data.chunks) || typeof data.totalSegments !== 'number') {
    throw new StudyError(translate('The study service returned an unexpected response.'), 200, 'internal_error');
  }
  return { kind: 'plan', plan: data as unknown as TranscriptPlan };
}

export interface LegacyCoverage {
  complete: boolean;
  processedSegments: number;
  totalSegments: number;
  processedUntil: number;
}

/** Legacy single-call pack (protocol 1 servers). */
export async function requestLegacyPack(url: string, language: string, signal?: AbortSignal): Promise<{ videoId: string; pack: StudyPack; coverage: LegacyCoverage | null }> {
  const data = await postStudy<Record<string, unknown>>({ url, language }, signal);
  if (!data.pack || typeof data.pack !== 'object') {
    throw new StudyError(translate('The study service returned an unexpected response.'), 200, 'internal_error');
  }
  return {
    videoId: typeof data.videoId === 'string' ? data.videoId : parseVideoId(url) ?? '',
    pack: data.pack as StudyPack,
    coverage: (data.coverage as LegacyCoverage) ?? null,
  };
}

export interface ChunkRequest {
  language: string;
  title: string | null;
  chunk: { index: number; total: number; start: number; end: number; text: string; contextLines: number; timed: boolean };
}

export async function requestChunkNotes(req: ChunkRequest, signal?: AbortSignal): Promise<ChunkNotes> {
  const data = await postStudy<{ notes?: ChunkNotes }>({ action: 'chunk', ...req }, signal);
  if (!data.notes || !Array.isArray(data.notes.sections)) {
    throw new StudyError(translate('The study service returned an unexpected response.'), 200, 'invalid_output');
  }
  return data.notes;
}

export interface SynthesisRequest {
  language: string;
  outline: { titleHint: string | null; sections: { heading: string; timestamp: number | null }[]; summaries: string[]; keyConcepts: string[]; coverage: 'complete' | 'partial' };
}

export async function requestSynthesis(req: SynthesisRequest, signal?: AbortSignal): Promise<{ title: string; mainTopic: string; overview: string; revisionSummary: string[] }> {
  const data = await postStudy<{ synthesis?: { title: string; mainTopic: string; overview: string; revisionSummary: string[] } }>({ action: 'synthesize', ...req }, signal);
  if (!data.synthesis) throw new StudyError(translate('The study service returned an unexpected response.'), 200, 'invalid_output');
  return data.synthesis;
}

// ── Local history (newest first, per account + video + language) ────────────

const LEGACY_CACHE_KEY = 'solo-ai-study-packs';
const CACHE_KEY_PREFIX = 'solo-ai-study-packs:user:';
const CACHE_LIMIT = 12;
/** Only keep chunk prompt texts for entries up to this size (regeneration without refetch). */
const MAX_STORED_CHUNK_CHARS = 250_000;

function cacheStorageKey(userId: string | null | undefined): string | null {
  if (typeof userId !== 'string' || !userId.trim()) return null;
  return `${CACHE_KEY_PREFIX}${encodeURIComponent(userId)}`;
}

/**
 * The old cache key had no account owner. It is unsafe to migrate that data to
 * whichever account happens to sign in first, so remove it rather than guess.
 */
export function clearLegacyStudyCache(): void {
  try { localStorage.removeItem(LEGACY_CACHE_KEY); } catch { /* unavailable storage */ }
}

/** Clear only one explicitly identified account's local Study history. */
export function clearStudyCache(userId: string | null | undefined): void {
  const key = cacheStorageKey(userId);
  if (!key) return;
  try { localStorage.removeItem(key); } catch { /* unavailable storage */ }
}

export function studyCacheKey(id: string, language: string): string {
  return `${id}:${language.toLowerCase()}`;
}

/** Stable short hash for imported transcripts (cache key without a video id). */
export function hashText(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `import-${(h >>> 0).toString(36)}`;
}

function isGuide(g: unknown): boolean {
  if (!g || typeof g !== 'object') return false;
  const r = g as Record<string, unknown>;
  return typeof r.title === 'string' && Array.isArray(r.sections) && Array.isArray(r.quiz) && Array.isArray(r.flashcards);
}

function isCoverage(c: unknown): c is StudyCoverage {
  if (!c || typeof c !== 'object') return false;
  const r = c as Record<string, unknown>;
  return (r.status === 'complete' || r.status === 'partial' || r.status === 'unverified') && typeof r.totalSegments === 'number';
}

/** Coverage for packs that came from the old single-call service. */
export function legacyCoverage(raw: LegacyCoverage | null): StudyCoverage {
  const missing = raw && !raw.complete
    ? [{ start: raw.processedUntil, end: raw.processedUntil, segments: raw.totalSegments - raw.processedSegments, reason: 'legacy' as const }]
    : [];
  return {
    status: raw && !raw.complete ? 'partial' : 'unverified',
    source: 'legacy',
    timed: true,
    totalSegments: raw?.totalSegments ?? 0,
    processedSegments: raw?.processedSegments ?? 0,
    totalChunks: 1,
    processedChunks: 1,
    failedChunks: [],
    missingRanges: missing,
    transcriptStart: null,
    transcriptEnd: null,
    videoDuration: null,
    captionKind: null,
    captionLanguage: null,
  };
}

/** Build a history entry for a legacy pack. */
export function legacyEntry(videoId: string, pack: StudyPack, language: string, coverage: LegacyCoverage | null, url?: string): StudyEntry {
  const now = Date.now();
  const guide = guideFromLegacyPack(pack);
  return {
    version: 2,
    key: studyCacheKey(videoId, language),
    videoId,
    title: guide.title,
    language,
    createdAt: now,
    updatedAt: now,
    guide,
    coverage: legacyCoverage(coverage),
    chunks: [],
    input: { url: url ?? videoId },
  };
}

/** Upgrade any stored record (v1 {videoId, pack} or v2) — invalid records are dropped. */
function upgrade(item: unknown): StudyEntry | null {
  if (!item || typeof item !== 'object') return null;
  const r = item as Record<string, unknown>;
  if (r.version === 2) {
    if (typeof r.key !== 'string' || !isGuide(r.guide) || !isCoverage(r.coverage) || typeof r.language !== 'string') return null;
    const entry = r as unknown as StudyEntry;
    return { ...entry, chunks: Array.isArray(entry.chunks) ? entry.chunks : [], input: entry.input ?? {} };
  }
  // v1 records are upgraded only when already stored under an authenticated account key.
  if (typeof r.videoId === 'string' && r.pack && typeof r.pack === 'object') {
    const pack = r.pack as StudyPack;
    if (!Array.isArray(pack.notes) || !Array.isArray(pack.quiz) || !Array.isArray(pack.flashcards)) return null;
    return { ...legacyEntry(r.videoId, pack, 'English', null), createdAt: 0, updatedAt: 0 };
  }
  return null;
}

export function loadStudyCache(userId: string | null | undefined): StudyEntry[] {
  const key = cacheStorageKey(userId);
  if (!key) return [];
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: StudyEntry[] = [];
    for (const item of parsed) {
      const entry = upgrade(item);
      if (entry && !seen.has(entry.key)) {
        seen.add(entry.key);
        out.push(entry);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function writeCache(userId: string | null | undefined, entries: StudyEntry[]): boolean {
  const key = cacheStorageKey(userId);
  if (!key) return false;
  try {
    localStorage.setItem(key, JSON.stringify(entries));
    return true;
  } catch {
    return false;
  }
}

/**
 * Persist entries within the storage quota: first drop stored chunk texts
 * (oldest first), then whole entries (oldest first). The newest entry always
 * survives with its guide, quiz and flashcards.
 */
function saveStudyCache(userId: string | null | undefined, entries: StudyEntry[]): StudyEntry[] {
  if (!cacheStorageKey(userId)) return [];
  let next = entries.slice(0, CACHE_LIMIT).map((e) => {
    const size = e.chunkTexts?.reduce((n, t) => n + t.length, 0) ?? 0;
    return size > MAX_STORED_CHUNK_CHARS ? { ...e, chunkTexts: undefined } : e;
  });
  if (writeCache(userId, next)) return next;
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i].chunkTexts) {
      next = next.map((e, j) => (j === i ? { ...e, chunkTexts: undefined } : e));
      if (writeCache(userId, next)) return next;
    }
  }
  while (next.length > 1) {
    next = next.slice(0, -1);
    if (writeCache(userId, next)) return next;
  }
  return next;
}

export function rememberStudyEntry(userId: string | null | undefined, entry: StudyEntry): StudyEntry[] {
  if (!cacheStorageKey(userId)) return [];
  const rest = loadStudyCache(userId).filter((e) => e.key !== entry.key);
  return saveStudyCache(userId, [entry, ...rest]);
}

export function forgetStudyEntry(userId: string | null | undefined, key: string): StudyEntry[] {
  const next = loadStudyCache(userId).filter((e) => e.key !== key);
  writeCache(userId, next);
  return next;
}

export function findStudyEntry(userId: string | null | undefined, key: string): StudyEntry | null {
  return loadStudyCache(userId).find((e) => e.key === key) ?? null;
}
