/**
 * Study pipeline: full transcript → per-chunk notes → merge → synthesis.
 *
 *   1. `transcript` (idempotent, no model spend) — retried on transient errors.
 *   2. One `chunk` call per transcript part, two at a time. Each part retries
 *      a transient failure (busy model, timeout) with backoff; a part that
 *      still fails is reported, never silently dropped.
 *   3. Notes are merged/deduped locally; a `synthesize` call writes the
 *      overview + revision summary (falls back to a local summary built only
 *      from the notes if that call fails).
 *
 * Coverage is "complete" only when every transcript segment was processed.
 * Older servers (protocol 1) fall back to the single legacy call and the
 * result is marked "unverified"/"partial".
 */
import {
  hashText, legacyEntry, requestChunkNotes, requestLegacyPack, requestSynthesis, requestTranscript,
  StudyError, studyCacheKey, studyProtocol, type LegacyCoverage,
} from './study';
import { computeCoverage, fallbackSynthesis, mergeChunkNotes, type MergedNotes } from './merge';
import type { ChunkState, StudyCoverage, StudyEntry, StudyGuide, StudyPack, StudyProgress, TranscriptPlan } from './types';
import { translate } from '../i18n';

export interface StudyApi {
  protocol: () => Promise<number>;
  transcript: typeof requestTranscript;
  legacy: typeof requestLegacyPack;
  chunk: typeof requestChunkNotes;
  synthesize: typeof requestSynthesis;
}

const defaultApi: StudyApi = {
  protocol: studyProtocol,
  transcript: requestTranscript,
  legacy: requestLegacyPack,
  chunk: requestChunkNotes,
  synthesize: requestSynthesis,
};

export interface RunOptions {
  url?: string;
  manual?: { text: string; filename?: string; title?: string };
  /** Language name for the notes ("English", "Hindi"). */
  language: string;
  onProgress?: (progress: StudyProgress) => void;
  signal?: AbortSignal;
  api?: Partial<StudyApi>;
  /** Parallel chunk requests (free models are rate limited). */
  concurrency?: number;
  /** Extra attempts per chunk on transient failures. */
  chunkRetries?: number;
  /** Backoff base in ms (tests use 0). */
  backoffMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  /**
   * Reports what the run learned about the deployed service: the probe result when it is
   * definitive, or 2 when the service answered with a chunk plan (only protocol 2 does).
   */
  onProtocol?: (protocol: 1 | 2) => void;
}

/** Errors that stop every remaining request (retrying other parts cannot succeed). */
const FATAL = new Set(['usage_limit', 'access_pending', 'access_blocked', 'unauthorized', 'no_model', 'offline']);

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(abortError()); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isRetryable(error: unknown): boolean {
  return error instanceof StudyError && error.retryable && !FATAL.has(error.code ?? '');
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

/** Waits for a reopened per-minute window that one request may make before giving up. */
export const MAX_RATE_LIMIT_WAITS = 6;
const RATE_LIMIT_DEFAULT_WAIT_MS = 20_000;

/**
 * Retry transient failures with backoff. `rate_limited` is pacing, not failure:
 * the request waits for the window the server names (`retry_after`) and does not
 * use up its normal retries, so a long video's many parts slow down instead of
 * being marked missing. Waits are bounded and cancellable.
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  { retries, backoffMs, sleep, signal, rateLimitWaits = MAX_RATE_LIMIT_WAITS }: {
    retries: number; backoffMs: number; sleep: NonNullable<RunOptions['sleep']>; signal?: AbortSignal; rateLimitWaits?: number;
  },
): Promise<T> {
  let attempt = 0;
  let waits = 0;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (isAbort(error) || signal?.aborted) throw error;
      const hinted = error instanceof StudyError ? error.retryAfterMs : null;
      if (error instanceof StudyError && error.code === 'rate_limited' && waits < rateLimitWaits) {
        waits++;
        await sleep(Math.min(60_000, Math.max(1_000, hinted ?? RATE_LIMIT_DEFAULT_WAIT_MS)), signal);
        continue;
      }
      if (attempt >= retries || !isRetryable(error)) throw error;
      await sleep(hinted ?? backoffMs * 2 ** attempt, signal);
      attempt++;
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : translate('This part could not be processed.');
}

/** Run chunk calls with a small worker pool; fatal errors stop the queue. */
async function processChunks(
  plan: Pick<TranscriptPlan, 'chunks' | 'timed' | 'title'>,
  states: ChunkState[],
  indexes: number[],
  opts: Required<Pick<RunOptions, 'concurrency' | 'chunkRetries' | 'backoffMs'>> & Pick<RunOptions, 'signal'> & {
    language: string; api: StudyApi; sleep: NonNullable<RunOptions['sleep']>; emit: () => void;
  },
): Promise<StudyError | null> {
  const queue = [...indexes];
  let fatal: StudyError | null = null;
  const worker = async () => {
    while (queue.length && !fatal) {
      if (opts.signal?.aborted) throw abortError();
      const i = queue.shift()!;
      const c = plan.chunks[i];
      const state = states[i];
      state.status = 'running';
      state.error = undefined;
      state.code = undefined;
      opts.emit();
      try {
        state.notes = await withRetry(() => opts.api.chunk({
          language: opts.language,
          title: plan.title,
          chunk: { index: c.index, total: plan.chunks.length, start: c.start, end: c.end, text: c.text, contextLines: c.contextLines, timed: plan.timed },
        }, opts.signal), { retries: opts.chunkRetries, backoffMs: opts.backoffMs, sleep: opts.sleep, signal: opts.signal });
        state.status = 'done';
      } catch (error) {
        if (isAbort(error) || opts.signal?.aborted) throw error;
        state.status = 'failed';
        state.error = errorMessage(error);
        state.code = error instanceof StudyError ? error.code : undefined;
        if (error instanceof StudyError && FATAL.has(error.code ?? '')) fatal = error;
      }
      opts.emit();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency, queue.length)) }, worker));
  if (fatal) {
    for (const i of queue) {
      states[i].status = 'failed';
      states[i].error = (fatal as StudyError).message;
      states[i].code = (fatal as StudyError).code;
    }
    opts.emit();
  }
  return fatal;
}

function outlineFor(merged: MergedNotes, titleHint: string | null, complete: boolean) {
  return {
    titleHint,
    sections: merged.sections.map((s) => ({ heading: s.heading, timestamp: s.timestamp })),
    summaries: merged.summaries.map((s) => s.text),
    keyConcepts: merged.keyConcepts.map((c) => c.text),
    coverage: complete ? 'complete' as const : 'partial' as const,
  };
}

async function buildGuide(
  merged: MergedNotes,
  titleHint: string | null,
  coverage: StudyCoverage,
  language: string,
  api: StudyApi,
  signal?: AbortSignal,
  previous?: StudyGuide,
): Promise<StudyGuide> {
  let framing: Pick<StudyGuide, 'title' | 'mainTopic' | 'overview' | 'revisionSummary'>;
  let synthesis: StudyGuide['synthesis'] = 'model';
  if (previous && previous.synthesis === 'model') {
    framing = { title: previous.title, mainTopic: previous.mainTopic, overview: previous.overview, revisionSummary: previous.revisionSummary };
  } else {
    try {
      framing = await api.synthesize({ language, outline: outlineFor(merged, titleHint, coverage.status === 'complete') }, signal);
    } catch (error) {
      if (isAbort(error) || signal?.aborted) throw error;
      framing = fallbackSynthesis(merged, titleHint);
      synthesis = 'fallback';
    }
  }
  const { sections, definitions, keyConcepts, facts, formulas, quiz, flashcards } = merged;
  return { ...framing, synthesis, sections, definitions, keyConcepts, facts, formulas, quiz, flashcards };
}

function progressOf(phase: StudyProgress['phase'], states: ChunkState[], plan?: Pick<TranscriptPlan, 'title' | 'timed'>): StudyProgress {
  return {
    phase,
    totalChunks: states.length,
    doneChunks: states.filter((s) => s.status === 'done').length,
    failedChunks: states.filter((s) => s.status === 'failed').length,
    chunks: states.map(({ index, start, end, status }) => ({ index, start, end, status })),
    title: plan?.title,
    timed: plan?.timed,
  };
}

function entryFromLegacy(videoId: string, pack: StudyPack, language: string, coverage: LegacyCoverage | null, url?: string): StudyEntry {
  return legacyEntry(videoId, pack, language, coverage, url);
}

/** Generate a complete study guide. Throws StudyError when nothing could be produced. */
export async function runStudy(options: RunOptions): Promise<StudyEntry> {
  const api: StudyApi = { ...defaultApi, ...options.api };
  const sleep = options.sleep ?? defaultSleep;
  const backoffMs = options.backoffMs ?? 2000;
  const now = options.now ?? Date.now;
  const { language, signal } = options;
  const emit = (p: StudyProgress) => options.onProgress?.(p);

  emit({ phase: 'transcript', totalChunks: 0, doneChunks: 0, failedChunks: 0, chunks: [] });
  const protocol = await api.protocol();
  if (protocol === 1 || protocol === 2) options.onProtocol?.(protocol);

  if (protocol === 1) {
    if (options.manual) throw new StudyError(translate('Transcript import needs the updated study service, which is not deployed yet. Please use a YouTube link for now.'), 501, 'unsupported', { retryable: false });
    if (!options.url) throw new StudyError(translate('Paste a valid YouTube link or video id.'), 400, 'invalid_url');
    // Legacy POST spends model tokens — never retried automatically.
    const res = await api.legacy(options.url, language, signal);
    return entryFromLegacy(res.videoId, res.pack, language, res.coverage, options.url);
  }

  let transcript: Awaited<ReturnType<StudyApi['transcript']>>;
  try {
    transcript = await withRetry(
      () => api.transcript({ url: options.url, manual: options.manual, language }, signal),
      // Unconfirmed service: a legacy server would answer this with a full (paid) generation,
      // so it is never repeated automatically.
      { retries: protocol === 2 ? 2 : 0, rateLimitWaits: protocol === 2 ? MAX_RATE_LIMIT_WAITS : 0, backoffMs, sleep, signal },
    );
  } catch (error) {
    // A protocol-1 server ignores `action` and rejects a manual import as a bad URL.
    if (options.manual && !options.url && error instanceof StudyError && error.code === 'invalid_url') {
      throw new StudyError(translate('Transcript import needs the updated study service, which is not deployed yet. Please use a YouTube link for now.'), 501, 'unsupported', { retryable: false });
    }
    throw error;
  }
  if (transcript.kind === 'legacy') {
    // A legacy server ignores the imported text and studies the video's own captions instead:
    // never present those notes as notes of the transcript the user imported.
    if (options.manual) throw new StudyError(translate('Transcript import needs the updated study service, which is not deployed yet. Please use a YouTube link for now.'), 501, 'unsupported', { retryable: false });
    return entryFromLegacy(transcript.videoId, transcript.pack, language, transcript.coverage, options.url);
  }
  const plan = transcript.plan;
  if (protocol !== 2) options.onProtocol?.(2);
  if (!plan.chunks.length) {
    // Only a protocol-2 service answers with a plan, so transcript import is available here.
    throw new StudyError(translate('This video has no captions or subtitles, so there is no transcript to study from.'), 422, 'no_captions', { fallback: 'manual_transcript' });
  }

  const states: ChunkState[] = plan.chunks.map((c) => ({
    index: c.index, start: c.start, end: c.end, segments: c.segments, contextLines: c.contextLines, status: 'pending',
    fingerprint: hashText(c.text),
  }));
  const emitChunks = () => emit(progressOf('chunks', states, plan));
  emitChunks();

  const fatal = await processChunks(plan, states, states.map((_, i) => i), {
    concurrency: options.concurrency ?? 2,
    chunkRetries: options.chunkRetries ?? 2,
    backoffMs,
    signal,
    language,
    api,
    sleep,
    emit: emitChunks,
  });

  const done = states.filter((s) => s.status === 'done');
  if (!done.length) {
    if (fatal) throw fatal;
    const firstCode = states.find((s) => s.code)?.code;
    throw new StudyError(states[0]?.error ?? translate('The study notes could not be generated. Please try again.'), 502, firstCode ?? 'generation_failed');
  }

  const coverage = computeCoverage(plan, states);
  const merged = mergeChunkNotes({ chunks: states });
  emit(progressOf('synthesis', states, plan));
  const titleHint = plan.title ?? options.manual?.title ?? null;
  const guide = await buildGuide(merged, titleHint, coverage, language, api, signal);
  emit(progressOf('done', states, plan));

  const id = plan.videoId ?? hashText(options.manual?.text ?? '');
  const t = now();
  return {
    version: 2,
    key: studyCacheKey(id, language),
    videoId: plan.videoId,
    title: plan.title || guide.title,
    language,
    createdAt: t,
    updatedAt: t,
    guide,
    coverage,
    chunks: states,
    chunkTexts: plan.chunks.map((c) => c.text),
    input: { url: options.url, manualTitle: options.manual?.title },
  };
}

/**
 * True only when a re-fetched plan is provably the transcript the stored notes were made from:
 * same parts, same boundaries and segment counts, and the same text. Text can only be proved
 * with a recorded fingerprint, so a part saved without one (older entries) never matches:
 * edited captions with unchanged boundaries would otherwise mix new text with old notes.
 */
export function sameTranscript(stored: ChunkState[], fresh: TranscriptPlan['chunks']): boolean {
  if (stored.length !== fresh.length) return false;
  return stored.every((s, i) => {
    const f = fresh[i];
    if (f.index !== s.index || f.start !== s.start || f.end !== s.end || f.segments !== s.segments) return false;
    return s.fingerprint !== undefined && s.fingerprint === hashText(f.text);
  });
}

/** Rebuild coverage from a stored entry after some chunks were re-run. */
export function recomputeCoverage(previous: StudyCoverage, chunks: ChunkState[]): StudyCoverage {
  return computeCoverage({
    source: previous.source === 'legacy' ? 'youtube' : previous.source,
    timed: previous.timed,
    totalSegments: previous.totalSegments,
    omitted: previous.missingRanges.filter((r) => r.reason === 'limit').map(({ start, end, segments }) => ({ start, end, segments })),
    transcriptStart: previous.transcriptStart,
    transcriptEnd: previous.transcriptEnd,
    durationSeconds: previous.videoDuration,
    track: { language: previous.captionLanguage, kind: previous.captionKind ?? 'manual', format: null },
  }, chunks);
}

export interface RegenerateOptions extends Omit<RunOptions, 'url' | 'manual' | 'language'> {
  entry: StudyEntry;
  /** Chunk indexes to re-run (a section's `chunkIndexes`, or the failed parts). */
  chunkIndexes: number[];
}

/**
 * Re-run selected transcript parts (regenerate a section or retry failed
 * parts) and merge again. Uses stored chunk texts when available, otherwise
 * re-fetches the transcript (YouTube only).
 */
export async function regenerateChunks(options: RegenerateOptions): Promise<StudyEntry> {
  const { entry } = options;
  if (entry.coverage.source === 'legacy' || !entry.chunks.length) {
    throw new StudyError(translate('These notes were made by an older version. Generate them again to use this.'), 400, 'unsupported', { retryable: false });
  }
  const api: StudyApi = { ...defaultApi, ...options.api };
  const sleep = options.sleep ?? defaultSleep;
  const { signal } = options;
  const language = entry.language;

  let texts = entry.chunkTexts;
  if (!texts || texts.length !== entry.chunks.length) {
    // Only YouTube captions can be fetched again. An imported transcript (even one linked to a
    // video for timestamp links) must never be swapped for the video's captions.
    if (entry.coverage.source !== 'youtube' || !entry.input.url) {
      throw new StudyError(translate('The imported transcript is no longer stored. Import it again to regenerate.'), 400, 'unsupported', { retryable: false });
    }
    // Saved before per-part fingerprints existed: a re-fetch could not be proved to be the same text.
    if (entry.chunks.some((c) => c.fingerprint === undefined)) {
      throw new StudyError(translate('These notes were saved by an older version, so their transcript cannot be checked. Generate them again.'), 409, 'transcript_changed', { retryable: false });
    }
    const res = await withRetry(() => api.transcript({ url: entry.input.url, language }, signal), { retries: 2, backoffMs: options.backoffMs ?? 2000, sleep, signal });
    if (res.kind !== 'plan' || !sameTranscript(entry.chunks, res.plan.chunks)) {
      throw new StudyError(translate('The transcript changed since these notes were made. Generate them again.'), 409, 'transcript_changed', { retryable: false });
    }
    texts = res.plan.chunks.map((c) => c.text);
  }

  const states: ChunkState[] = entry.chunks.map((c) => ({ ...c }));
  const plan = {
    title: entry.title,
    timed: entry.coverage.timed,
    chunks: states.map((s, i) => ({ index: s.index, start: s.start, end: s.end, contextLines: s.contextLines, segments: s.segments, text: texts![i] })),
  };
  const indexes = [...new Set(options.chunkIndexes)].filter((i) => i >= 0 && i < states.length);
  const previousNotes = new Map(indexes.map((i) => [i, { status: states[i].status, notes: states[i].notes }]));
  const emitChunks = () => options.onProgress?.(progressOf('chunks', states, plan));
  emitChunks();
  const fatal = await processChunks(plan, states, indexes, {
    concurrency: options.concurrency ?? 2,
    chunkRetries: options.chunkRetries ?? 2,
    backoffMs: options.backoffMs ?? 2000,
    signal,
    language,
    api,
    sleep,
    emit: emitChunks,
  });
  // A failed regeneration keeps the notes the part already had.
  for (const [i, prev] of previousNotes) {
    if (states[i].status === 'failed' && prev.status === 'done' && prev.notes) {
      states[i] = { ...states[i], status: 'done', notes: prev.notes };
    }
  }
  const regenerated = indexes.filter((i) => states[i].status === 'done' && states[i].notes !== previousNotes.get(i)?.notes);
  if (!regenerated.length) {
    if (fatal) throw fatal;
    const failed = indexes.map((i) => entry.chunks[i]).find(Boolean);
    throw new StudyError(states[indexes[0]]?.error ?? failed?.error ?? translate('The study notes could not be generated. Please try again.'), 502, states[indexes[0]]?.code ?? 'generation_failed');
  }

  const coverage = recomputeCoverage(entry.coverage, states);
  const merged = mergeChunkNotes({ chunks: states });
  options.onProgress?.(progressOf('synthesis', states, plan));
  // Coverage improved from partial → complete: refresh the framing so it no longer says "partial".
  const keepFraming = !(entry.coverage.status !== 'complete' && coverage.status === 'complete');
  const guide = await buildGuide(merged, entry.title, coverage, language, api, signal, keepFraming ? entry.guide : undefined);
  options.onProgress?.(progressOf('done', states, plan));
  return { ...entry, guide, coverage, chunks: states, chunkTexts: texts, updatedAt: (options.now ?? Date.now)() };
}
