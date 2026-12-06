/**
 * Request handling for the `study` Edge Function, with every external
 * dependency injected (auth, access gate, usage budget, rate limiter, fetch,
 * env) so the full HTTP contract is testable offline. index.ts wires the real
 * Supabase clients in.
 *
 * Protocol 2 (chunked, complete-coverage pipeline — orchestrated by the client
 * so no single request approaches the Edge wall-clock limit):
 *
 *   GET                         → { ok, protocol: 2, limits }
 *   POST { action: "transcript", url | manual }
 *        → full transcript metadata + overlapping chunks (no model spend)
 *   POST { action: "chunk", chunk, language, title }
 *        → structured notes / quiz / flashcards for one chunk
 *   POST { action: "synthesize", outline, language }
 *        → title, main topic, overview, revision summary
 *   POST { url } (no action)    → legacy single-call pack for older clients,
 *                                 with honest `coverage` reporting
 */
import { accessDeniedMessage, type AccessStatus } from '../shared/access.ts';
import type { EnvReader, FetchLike } from '../chat/providers.ts';
import { StudyFetchError, fetchTranscript, parseVideoId, type TranscriptSegment } from './youtube.ts';
import { CHUNK_DEFAULTS, chunkTranscript, normalizeSegments } from './chunk.ts';
import { MAX_IMPORT_CHARS, parseSubtitles } from './subtitles.ts';
import {
  StudyGenerationError,
  generateChunkNotes,
  generateStudyPack,
  synthesizeGuide,
  transcriptToText,
  type SynthesisOutline,
} from './generate.ts';

export const STUDY_PROTOCOL = 2;
/** Largest chunk text the server accepts (chunk plan ceiling + overlap + slack). */
export const MAX_CHUNK_TEXT = CHUNK_DEFAULTS.maxChunkChars + CHUNK_DEFAULTS.overlapChars + 2_000;
const LEGACY_MAX_CHARS = 32_000;

export interface StudyUser { id: string; email?: string | null }

export interface UsageLike {
  checkChat(userId: string): Promise<{ allowed: boolean; reason: 'minute' | 'day' | 'tokens' | null }>;
  recordTokens(userId: string, tokens: number): Promise<unknown>;
}

export interface StudyDeps {
  env: EnvReader;
  fetchImpl: FetchLike;
  authenticate: (req: Request) => Promise<StudyUser | null>;
  resolveAccess: (user: StudyUser, req: Request) => Promise<AccessStatus>;
  usage: (req: Request, log: (event: string, fields: Record<string, unknown>) => void) => UsageLike;
  rateLimit: (userId: string) => boolean;
  cors: (req: Request) => Record<string, string>;
  log: (requestId: string, event: string, fields?: Record<string, unknown>) => void;
  newId?: () => string;
}

const FETCH_STATUS: Record<string, number> = {
  invalid_url: 400,
  video_unavailable: 404,
  video_restricted: 403,
  no_captions: 422,
  transcript_unavailable: 502,
  network: 502,
};

const GENERATION_STATUS: Record<string, number> = {
  no_model: 503,
  model_busy: 503,
  generation_timeout: 504,
  invalid_output: 502,
  generation_failed: 502,
};

function languageOf(body: Record<string, unknown>): string | undefined {
  return typeof body.language === 'string' ? body.language.slice(0, 40) : undefined;
}

/** ISO codes to prefer when picking a caption track for a UI language name. */
export function preferredCaptionLanguages(languageName: string | undefined): string[] {
  const name = (languageName ?? '').toLowerCase();
  if (name.startsWith('hindi')) return ['hi', 'en'];
  return ['en', 'hi'];
}

export function createStudyHandler(deps: StudyDeps): (req: Request) => Promise<Response> {
  const newId = deps.newId ?? (() => crypto.randomUUID());

  return async (req: Request): Promise<Response> => {
    const id = newId();
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { ...deps.cors(req), 'Content-Type': 'application/json', 'X-Request-Id': id },
      });
    const fail = (code: string, message: string, status: number, extra: Record<string, unknown> = {}) =>
      json({ error: message, code, request_id: id, ...extra }, status);
    // Per-minute budgets are fixed windows aligned to the minute (see consume_usage), so the
    // next window opens at the top of the next minute. Sent in the body because a cross-origin
    // browser cannot read a non-safelisted Retry-After header unless it is exposed.
    const rateLimited = () => {
      const retryAfter = 60 - (Math.floor(Date.now() / 1000) % 60) + 1;
      const res = fail('rate_limited', 'You are making too many requests. Please wait a moment.', 429, { retryable: true, retry_after: retryAfter });
      res.headers.set('Retry-After', String(retryAfter));
      return res;
    };
    const log = (event: string, fields: Record<string, unknown> = {}) => deps.log(id, event, fields);

    if (req.method === 'OPTIONS') return new Response(null, { headers: deps.cors(req) });
    try {
      const user = await deps.authenticate(req);
      if (!user) return fail('unauthorized', 'Please sign in to use Study mode.', 401);
      if (req.method === 'GET') {
        return json({
          ok: true,
          protocol: STUDY_PROTOCOL,
          limits: { maxChunks: CHUNK_DEFAULTS.maxChunks, maxChunkText: MAX_CHUNK_TEXT, maxImportChars: MAX_IMPORT_CHARS },
        });
      }
      if (req.method !== 'POST') return fail('method_not_allowed', 'Method not allowed', 405);
      if (!deps.rateLimit(user.id)) return rateLimited();

      const access = await deps.resolveAccess(user, req);
      if (access !== 'approved') {
        return fail(access === 'blocked' ? 'access_blocked' : 'access_pending', accessDeniedMessage(access), 403);
      }

      let body: Record<string, unknown>;
      try {
        const parsed = await req.json();
        body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
      } catch {
        return fail('invalid_request', 'Invalid JSON body.', 400);
      }
      const action = typeof body.action === 'string' ? body.action : 'legacy';
      const language = languageOf(body);

      // Model-spending actions share the chat usage budget.
      const usage = deps.usage(req, log);
      const checkUsage = async (): Promise<Response | null> => {
        const decision = await usage.checkChat(user.id);
        if (decision.allowed) return null;
        if (decision.reason === 'minute') return rateLimited();
        return fail('usage_limit', 'You have reached your usage limit for now. Please try again later.', 429, { retryable: false });
      };
      const generationFailure = (error: unknown): Response => {
        if (error instanceof StudyGenerationError) {
          log('study_generation_failed', { code: error.code, attempts: error.attempts.map((a) => `${a.model}:${a.reason}`).join(',') });
          return fail(error.code, error.message, GENERATION_STATUS[error.code] ?? 502, {
            retryable: error.code !== 'no_model',
          });
        }
        throw error;
      };

      if (action === 'transcript') {
        return await handleTranscript(body, language, deps, fail, json, log);
      }

      if (action === 'chunk') {
        const chunk = body.chunk && typeof body.chunk === 'object' ? body.chunk as Record<string, unknown> : null;
        const text = typeof chunk?.text === 'string' ? chunk.text : '';
        const index = Number(chunk?.index);
        const total = Number(chunk?.total);
        if (!chunk || !text.trim() || !Number.isInteger(index) || !Number.isInteger(total) || index < 0 || total < 1 || index >= total) {
          return fail('invalid_request', 'The transcript part is missing or malformed.', 400);
        }
        if (text.length > MAX_CHUNK_TEXT || total > CHUNK_DEFAULTS.maxChunks) {
          return fail('chunk_too_large', 'This transcript part is too large to process.', 413);
        }
        const denied = await checkUsage();
        if (denied) return denied;
        try {
          const { notes, model } = await generateChunkNotes({
            index,
            total,
            start: Number(chunk.start) || 0,
            end: Number(chunk.end) || 0,
            text,
            contextLines: Number(chunk.contextLines) || 0,
            timed: chunk.timed !== false,
          }, {
            env: deps.env,
            fetchImpl: deps.fetchImpl,
            languageName: language,
            title: typeof body.title === 'string' ? body.title.slice(0, 200) : null,
            requestedModel: typeof body.model === 'string' ? body.model : null,
            signal: req.signal,
            log,
          });
          await usage.recordTokens(user.id, Math.ceil((text.length + JSON.stringify(notes).length) / 4));
          log('study_chunk_done', { index, total, sections: notes.sections.length, quiz: notes.quiz.length, model });
          return json({ notes, model, index });
        } catch (error) {
          return generationFailure(error);
        }
      }

      if (action === 'synthesize') {
        const outline = body.outline && typeof body.outline === 'object' ? body.outline as Record<string, unknown> : null;
        if (!outline || !Array.isArray(outline.sections) || !Array.isArray(outline.summaries)) {
          return fail('invalid_request', 'The study outline is missing or malformed.', 400);
        }
        if (JSON.stringify(outline).length > 200_000) {
          return fail('chunk_too_large', 'The study outline is too large.', 413);
        }
        const denied = await checkUsage();
        if (denied) return denied;
        const normalized: SynthesisOutline = {
          titleHint: typeof outline.titleHint === 'string' ? outline.titleHint : null,
          sections: (outline.sections as unknown[]).map((s) => {
            const r = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>;
            const t = Number(r.timestamp);
            return { heading: String(r.heading ?? ''), timestamp: r.timestamp === null || !Number.isFinite(t) ? null : t };
          }).filter((s) => s.heading),
          summaries: (outline.summaries as unknown[]).map((s) => String(s ?? '')).filter(Boolean),
          keyConcepts: Array.isArray(outline.keyConcepts) ? (outline.keyConcepts as unknown[]).map((s) => String(s ?? '')) : [],
          coverage: outline.coverage === 'complete' ? 'complete' : 'partial',
        };
        try {
          const { synthesis, model } = await synthesizeGuide(normalized, {
            env: deps.env,
            fetchImpl: deps.fetchImpl,
            languageName: language,
            signal: req.signal,
            log,
          });
          await usage.recordTokens(user.id, Math.ceil(JSON.stringify(normalized).length / 4 + JSON.stringify(synthesis).length / 4));
          return json({ synthesis, model });
        } catch (error) {
          return generationFailure(error);
        }
      }

      if (action !== 'legacy') return fail('invalid_request', 'Unknown study action.', 400);

      // ── Legacy single-call pack (clients from before protocol 2) ──────────
      const videoId = parseVideoId(typeof body.url === 'string' ? body.url : '');
      if (!videoId) return fail('invalid_url', 'Please paste a valid YouTube link or video id.', 400);
      const denied = await checkUsage();
      if (denied) return denied;
      let segments: TranscriptSegment[];
      try {
        segments = (await fetchTranscript(videoId, deps.fetchImpl, { preferredLanguages: preferredCaptionLanguages(language) })).segments;
      } catch (error) {
        return transcriptFailure(error, fail, log, videoId);
      }
      let total = 0;
      let last = segments.length;
      for (let i = 0; i < segments.length; i++) {
        if (total + segments[i].text.length > LEGACY_MAX_CHARS) { last = i; break; }
        total += segments[i].text.length;
      }
      const used = segments.slice(0, last);
      const transcriptText = transcriptToText(used);
      try {
        const pack = await generateStudyPack({
          env: deps.env,
          fetchImpl: deps.fetchImpl,
          videoId,
          transcriptText,
          truncated: last < segments.length,
          languageName: language,
          requestedModel: typeof body.model === 'string' ? body.model : null,
          signal: req.signal,
          log,
        });
        await usage.recordTokens(user.id, Math.ceil((transcriptText.length + JSON.stringify(pack).length) / 4));
        return json({
          pack,
          videoId,
          coverage: {
            complete: last === segments.length,
            processedSegments: last,
            totalSegments: segments.length,
            processedUntil: used.length ? used[used.length - 1].start + used[used.length - 1].duration : 0,
          },
        });
      } catch (error) {
        return generationFailure(error);
      }
    } catch (error) {
      log('study_unhandled_error', { detail: String(error) });
      return fail('internal_error', 'Something went wrong on our side.', 500);
    }
  };
}

function transcriptFailure(
  error: unknown,
  fail: (code: string, message: string, status: number, extra?: Record<string, unknown>) => Response,
  log: (event: string, fields?: Record<string, unknown>) => void,
  videoId: string,
): Response {
  const code = error instanceof StudyFetchError ? error.code : 'network';
  const message = error instanceof StudyFetchError ? error.message : 'Could not load the transcript right now.';
  log('study_transcript_failed', {
    videoId,
    code,
    ...(error instanceof StudyFetchError ? {
      stage: error.stage,
      upstreamStatus: error.upstreamStatus,
      failureKind: error.failureKind,
    } : {}),
  });
  return fail(code, message, FETCH_STATUS[code] ?? 502, {
    retryable: code === 'network' || code === 'transcript_unavailable',
    // Every caption failure has the same supported fallback.
    fallback: code === 'invalid_url' ? undefined : 'manual_transcript',
  });
}

async function handleTranscript(
  body: Record<string, unknown>,
  language: string | undefined,
  deps: StudyDeps,
  fail: (code: string, message: string, status: number, extra?: Record<string, unknown>) => Response,
  json: (body: unknown, status?: number) => Response,
  log: (event: string, fields?: Record<string, unknown>) => void,
): Promise<Response> {
  const manual = body.manual && typeof body.manual === 'object' ? body.manual as Record<string, unknown> : null;
  const urlVideoId = typeof body.url === 'string' && body.url.trim() ? parseVideoId(body.url) : null;

  let segments: TranscriptSegment[];
  let timed = true;
  let source: 'youtube' | 'import';
  let meta: { title: string | null; durationSeconds: number | null; trackLanguage: string | null; trackKind: 'manual' | 'asr' | 'import'; format?: string };

  if (manual) {
    if (typeof body.url === 'string' && body.url.trim() && !urlVideoId) {
      return fail('invalid_url', 'Please paste a valid YouTube link or video id.', 400);
    }
    const text = typeof manual.text === 'string' ? manual.text : '';
    try {
      const parsed = parseSubtitles(text, typeof manual.filename === 'string' ? manual.filename : '');
      segments = parsed.segments;
      timed = parsed.timed;
      meta = { title: typeof manual.title === 'string' ? manual.title.slice(0, 200) : null, durationSeconds: null, trackLanguage: null, trackKind: 'import', format: parsed.format };
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === 'too_large';
      return fail(
        tooLarge ? 'import_too_large' : 'import_empty',
        tooLarge ? 'That transcript is too large to import.' : 'The transcript you pasted is empty or could not be read.',
        tooLarge ? 413 : 400,
      );
    }
    source = 'import';
  } else {
    if (!urlVideoId) return fail('invalid_url', 'Please paste a valid YouTube link or video id.', 400);
    try {
      const result = await fetchTranscript(urlVideoId, deps.fetchImpl, { preferredLanguages: preferredCaptionLanguages(language) });
      segments = result.segments;
      meta = { title: result.video.title, durationSeconds: result.video.durationSeconds, trackLanguage: result.track.languageCode, trackKind: result.track.kind };
    } catch (error) {
      return transcriptFailure(error, fail, log, urlVideoId);
    }
    source = 'youtube';
  }

  const normalized = normalizeSegments(segments);
  if (!normalized.length) {
    return fail(source === 'import' ? 'import_empty' : 'transcript_unavailable', 'The transcript contains no readable text.', source === 'import' ? 400 : 502, {
      fallback: 'manual_transcript',
    });
  }
  const plan = chunkTranscript(normalized, { timed });
  const lastSeg = normalized[normalized.length - 1];
  log('study_transcript_ok', {
    videoId: urlVideoId,
    source,
    segments: plan.totalSegments,
    chars: plan.totalChars,
    chunks: plan.chunks.length,
    omittedSegments: plan.totalSegments - plan.coveredSegments,
  });
  return json({
    protocol: STUDY_PROTOCOL,
    videoId: urlVideoId,
    source,
    title: meta.title,
    durationSeconds: meta.durationSeconds,
    track: { language: meta.trackLanguage, kind: meta.trackKind, format: meta.format ?? null },
    timed,
    totalSegments: plan.totalSegments,
    totalChars: plan.totalChars,
    transcriptStart: timed ? normalized[0].start : null,
    transcriptEnd: timed ? lastSeg.start + lastSeg.duration : null,
    chunks: plan.chunks.map((c) => ({
      index: c.index,
      start: c.start,
      end: c.end,
      contextLines: c.ownedStart - c.contextStart,
      segments: c.ownedEnd - c.ownedStart,
      text: c.text,
    })),
    coveredSegments: plan.coveredSegments,
    omitted: plan.omitted,
  });
}
