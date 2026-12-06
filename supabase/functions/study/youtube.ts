/**
 * YouTube transcript helpers for the Study function.
 *
 * No API key: the watch page HTML exposes the caption track list
 * (`captionTracks`) plus the video title/length, and the `baseUrl` on each
 * track returns the captions as XML. When that URL comes back empty (YouTube
 * increasingly gates web caption URLs), the InnerTube player endpoint is
 * asked for an alternate track list. Everything is dependency-injected (fetch)
 * so parsing and extraction logic is unit-testable offline.
 *
 * The FULL transcript is returned — no truncation. Long videos are handled by
 * chunking downstream (see chunk.ts), never by silently dropping captions.
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface TranscriptSegment {
  /** Start time in seconds. */
  start: number;
  /** Duration in seconds (best-effort; may be 0 when the source omits it). */
  duration: number;
  text: string;
}

export type StudyErrorCode =
  | 'invalid_url'
  | 'video_unavailable'
  | 'video_restricted'
  | 'no_captions'
  | 'transcript_unavailable'
  | 'network';

export class StudyFetchError extends Error {
  readonly code: StudyErrorCode;
  /** Safe, non-content diagnostics used only for server-side telemetry. */
  readonly stage?: 'watch_page' | 'embed_page' | 'mobile_watch_page' | 'innertube' | 'captions';
  readonly upstreamStatus?: number;
  readonly failureKind?: string;

  constructor(error: {
    code: StudyErrorCode;
    message: string;
    stage?: StudyFetchError['stage'];
    upstreamStatus?: number;
    failureKind?: string;
  }) {
    super(error.message);
    this.name = 'StudyFetchError';
    this.code = error.code;
    this.stage = error.stage;
    this.upstreamStatus = error.upstreamStatus;
    this.failureKind = error.failureKind;
  }
}

const ID = /^[A-Za-z0-9_-]{11}$/;

/** Extract a YouTube video id from any common URL shape (watch, shorts, youtu.be, embed, live). */
export function parseVideoId(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  // Bare 11-char id.
  if (ID.test(raw)) return raw;
  try {
    const url = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
    const host = url.hostname.toLowerCase();
    const youtuBe = host === 'youtu.be' || host === 'www.youtu.be';
    const ytHosts = host === 'www.youtube.com' || host === 'youtube.com' || host === 'm.youtube.com'
      || host === 'music.youtube.com' || host === 'www.youtube-nocookie.com' || host === 'youtube-nocookie.com';
    if (!youtuBe && !ytHosts) return null;
    if (youtuBe) {
      const id = url.pathname.slice(1).split('/')[0];
      return ID.test(id) ? id : null;
    }
    const v = url.searchParams.get('v');
    if (v && ID.test(v)) return v;
    // /shorts/<id>, /embed/<id>, /live/<id>, /v/<id>
    const parts = url.pathname.split('/').filter(Boolean);
    const knownPrefixes = new Set(['shorts', 'embed', 'live', 'v', 'e']);
    if (parts.length >= 2 && knownPrefixes.has(parts[0].toLowerCase()) && ID.test(parts[1])) return parts[1];
    return null;
  } catch {
    return null;
  }
}

const BROWSER_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Cookie': 'CONSENT=YES+cb.20210328-17-p0.en+FX+678; SOCS=CAISNQgQEitib3FfaWRlbnRpdHlmcm9udGVuZHVpc2VydmVyXzIwMjMwODI5LjA3X3AwGgJlbiACGgYIgLC_pwY',
};

/** Extract the first JSON array that follows `key":` in `html` via balanced-bracket scanning. */
export function extractJsonArray(html: string, key: string): unknown[] | null {
  const needle = `"${key}":`;
  const at = html.indexOf(needle);
  if (at < 0) return null;
  let i = at + needle.length;
  while (i < html.length && /\s/.test(html[i])) i++;
  if (html[i] !== '[') return null;
  const start = i;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(html.slice(start, i + 1));
          return Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export interface CaptionTrack {
  baseUrl?: string;
  name?: { simpleText?: string; runs?: { text?: string }[] };
  languageCode?: string;
  kind?: string;
}

export interface VideoInfo {
  title: string | null;
  durationSeconds: number | null;
  /** InnerTube key from the page, used for the alternate caption track list. */
  innertubeKey: string | null;
  tracks: CaptionTrack[];
}

function readJsonString(html: string, from: number, key: string): string | null {
  const re = new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`, 'g');
  re.lastIndex = from;
  const m = re.exec(html);
  if (!m || m.index - from > 4000) return null;
  try {
    return JSON.parse(`"${m[1]}"`);
  } catch {
    return null;
  }
}

/** Title, length, InnerTube key and caption tracks from watch page HTML. */
export function parseWatchPage(html: string): VideoInfo {
  const details = html.indexOf('"videoDetails":');
  const title = details >= 0 ? readJsonString(html, details, 'title') : null;
  const length = details >= 0 ? readJsonString(html, details, 'lengthSeconds') : null;
  const keyMatch = /"INNERTUBE_API_KEY":"([A-Za-z0-9_-]+)"/.exec(html);
  const tracks = (extractJsonArray(html, 'captionTracks') as CaptionTrack[] | null) ?? [];
  const seconds = length !== null ? Number(length) : NaN;
  return {
    title: title && title.trim() ? title.trim() : null,
    durationSeconds: Number.isFinite(seconds) && seconds > 0 ? seconds : null,
    innertubeKey: keyMatch ? keyMatch[1] : null,
    tracks: tracks.filter((t) => t && typeof t === 'object'),
  };
}

function playability(html: string): { status: string; reason: string } | null {
  const m = /"playabilityStatus":\{"status":"([A-Z_]+)"(?:,"reason":"((?:[^"\\]|\\.)*)")?/.exec(html);
  if (!m) return null;
  let reason = '';
  try { reason = m[2] ? JSON.parse(`"${m[2]}"`) : ''; } catch { reason = ''; }
  return { status: m[1], reason };
}

function withTimeout(timeoutMs: number): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Timeout', 'TimeoutError')), timeoutMs);
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

function isTimeout(error: unknown): boolean {
  return error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/**
 * Fetch video metadata and caption tracks from multiple public YouTube page
 * routes. The canonical watch page can be intermittently blocked from hosted
 * server egress, while the embed/mobile page may still return player metadata.
 *
 * Each attempt shares one overall timeout budget. We only return "no captions"
 * after at least one page was fetched successfully and none exposed tracks or
 * an InnerTube key; transient HTTP/network failures remain retryable.
 */
export async function fetchVideoInfo(videoId: string, fetchImpl: FetchLike, timeoutMs = 20_000): Promise<VideoInfo> {
  const attempts: Array<{ url: string; stage: NonNullable<StudyFetchError['stage']> }> = [
    {
      url: `https://www.youtube.com/watch?v=${videoId}&bpctr=9999999999&has_verified=1`,
      stage: 'watch_page',
    },
    { url: `https://www.youtube.com/embed/${videoId}`, stage: 'embed_page' },
    { url: `https://m.youtube.com/watch?v=${videoId}`, stage: 'mobile_watch_page' },
  ];

  const startedAt = Date.now();
  let bestInfo: VideoInfo | null = null;
  let lastError: StudyFetchError | null = null;
  // Keep transient failures sticky: a later 404/restriction cannot prove
  // there are no captions if an earlier route could not be inspected.
  let transientError: StudyFetchError | null = null;

  for (const attempt of attempts) {
    const remaining = timeoutMs - (Date.now() - startedAt);
    if (remaining <= 0) break;
    const t = withTimeout(Math.min(8_000, remaining));

    try {
      const res = await fetchImpl(attempt.url, {
        headers: BROWSER_HEADERS,
        signal: t.signal,
      });
      if (!res.ok) {
        lastError = new StudyFetchError({
          code: res.status === 404 ? 'video_unavailable' : 'network',
          message: res.status === 404
            ? 'This video is not available.'
            : `Could not reach YouTube (HTTP ${res.status}).`,
          stage: attempt.stage,
          upstreamStatus: res.status,
          failureKind: 'http',
        });
        if (lastError.code === 'network') transientError ??= lastError;
        continue;
      }

      const html = await res.text();
      const play = playability(html);
      if (play?.status === 'ERROR') {
        lastError = new StudyFetchError({
          code: 'video_unavailable',
          message: 'This video is not available (it may be private or removed).',
          stage: attempt.stage,
          failureKind: 'playability_error',
        });
        continue;
      }
      if (play?.status === 'LOGIN_REQUIRED' || play?.status === 'AGE_CHECK_REQUIRED' || play?.status === 'CONTENT_CHECK_REQUIRED') {
        lastError = new StudyFetchError({
          code: 'video_restricted',
          message: 'This video is private, members-only or age-restricted, so its captions cannot be read.',
          stage: attempt.stage,
          failureKind: play.status.toLowerCase(),
        });
        continue;
      }
      if (play?.status === 'UNPLAYABLE') {
        lastError = new StudyFetchError({
          code: 'video_unavailable',
          message: 'This video cannot be played in this region or embed context.',
          stage: attempt.stage,
          failureKind: 'unplayable',
        });
        continue;
      }

      const info = parseWatchPage(html);
      if (!bestInfo || info.tracks.length > bestInfo.tracks.length || (!bestInfo.innertubeKey && info.innertubeKey)) {
        bestInfo = info;
      }
      // A key is enough to continue through the InnerTube fallback; a track
      // list is immediately usable and avoids unnecessary upstream requests.
      if (info.tracks.length || info.innertubeKey) return info;
    } catch (error) {
      if (error instanceof StudyFetchError) {
        lastError = error;
      } else {
        lastError = new StudyFetchError({
          code: 'network',
          message: isTimeout(error) ? 'Timed out while loading the video page.' : 'Could not reach YouTube right now.',
          stage: attempt.stage,
          failureKind: isTimeout(error) ? 'timeout' : error instanceof Error ? error.name : 'unknown',
        });
      }
      if (lastError.code === 'network') transientError ??= lastError;
    } finally {
      t.done();
    }
  }

  // A successful page with no tracks is evidence of "no captions" only when
  // no transient upstream failure prevented the other page variants being read.
  if (transientError) throw transientError;
  if (bestInfo && !lastError) return bestInfo;
  if (bestInfo) return bestInfo;
  if (lastError) throw lastError;
  throw new StudyFetchError({
    code: 'network',
    message: 'Could not reach YouTube right now.',
    stage: 'watch_page',
    failureKind: 'timeout',
  });
}
/** Backwards-compatible helper: caption tracks only (throws no_captions when absent). */
export async function fetchCaptionTracks(videoId: string, fetchImpl: FetchLike, timeoutMs = 20_000): Promise<CaptionTrack[]> {
  const info = await fetchVideoInfo(videoId, fetchImpl, timeoutMs);
  if (!info.tracks.length) {
    throw new StudyFetchError({ code: 'no_captions', message: 'This video has no captions or subtitles to study from.' });
  }
  return info.tracks;
}

/** The InnerTube lookup failed (HTTP error, timeout, bad body): caption availability is unknown. */
export class InnertubeUnavailable extends Error {
  constructor(detail: string) {
    super(`InnerTube lookup failed: ${detail}`);
    this.name = 'InnertubeUnavailable';
  }
}

/**
 * Alternate caption track list from the InnerTube player endpoint (Android
 * client). Resolves to the listed tracks (possibly none); throws
 * `InnertubeUnavailable` when the lookup itself fails.
 */
export async function fetchInnertubeTracks(
  videoId: string,
  innertubeKey: string,
  fetchImpl: FetchLike,
  timeoutMs = 15_000,
): Promise<CaptionTrack[]> {
  const t = withTimeout(timeoutMs);
  try {
    const res = await fetchImpl(`https://www.youtube.com/youtubei/v1/player?key=${encodeURIComponent(innertubeKey)}&prettyPrint=false`, {
      method: 'POST',
      headers: { ...BROWSER_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ context: { client: { clientName: 'ANDROID', clientVersion: '20.10.38' } }, videoId }),
      signal: t.signal,
    });
    if (!res.ok) throw new InnertubeUnavailable(`status ${res.status}`);
    const data = await res.json().catch(() => { throw new InnertubeUnavailable('invalid json'); }) as Record<string, unknown>;
    const captions = (data?.captions as Record<string, unknown> | undefined)?.playerCaptionsTracklistRenderer as Record<string, unknown> | undefined;
    const tracks = Array.isArray(captions?.captionTracks) ? captions!.captionTracks as CaptionTrack[] : [];
    return tracks.filter((tr) => tr && typeof tr.baseUrl === 'string');
  } catch (error) {
    // A failed lookup says nothing about whether captions exist: never turn it into "no captions".
    throw error instanceof InnertubeUnavailable ? error : new InnertubeUnavailable(isTimeout(error) ? 'timeout' : 'network');
  } finally {
    t.done();
  }
}

/**
 * Order caption tracks by preference: human captions before auto-generated
 * (ASR), and within each group the preferred languages (default English) first.
 */
export function rankTracks(tracks: CaptionTrack[], preferred: string[] = ['en']): CaptionTrack[] {
  const usable = tracks.filter((t) => typeof t.baseUrl === 'string' && t.baseUrl);
  const langRank = (t: CaptionTrack) => {
    const code = (t.languageCode ?? '').toLowerCase();
    const i = preferred.findIndex((p) => code.startsWith(p.toLowerCase()));
    return i < 0 ? preferred.length : i;
  };
  return [...usable].sort((a, b) => {
    const asrA = a.kind === 'asr' ? 1 : 0;
    const asrB = b.kind === 'asr' ? 1 : 0;
    if (asrA !== asrB) return asrA - asrB;
    return langRank(a) - langRank(b);
  });
}

/** Pick the best caption track: prefer human captions in a preferred language, then any human, then ASR. */
export function pickTrack(tracks: CaptionTrack[], preferred: string[] = ['en']): CaptionTrack | null {
  return rankTracks(tracks, preferred)[0] ?? null;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'",
};

function codePoint(n: number): string {
  return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
}

/** Tag-removal passes before the final guard; each pass is linear, so the whole clean stays O(n). */
export const MAX_TAG_PASSES = 4;

/**
 * Remove markup tags (a `<` followed by a letter, `/`, `!` or `?`).
 *
 * A few linear passes unwrap ordinary nesting such as `<scr<b>ipt>` cleanly.
 * The pass count is bounded: looping "until stable" is quadratic on hostile
 * input (one inner tag per pass over a 1M-character import).
 *
 * Safety does not depend on the passes. The final guard removes every
 * maximal run of `<` that is followed by a tag-start character. Removing the
 * whole run (not just its last `<`) means removal cannot create a new opener:
 * `<<a` becomes `a`, not `<a`. After the guard, no `<` in the output is
 * followed by a letter, `/`, `!` or `?`, so the result contains no tag.
 * A spaced comparison such as `a < b` or `x<5` is real content and is kept.
 */
export function stripTags(text: string): string {
  let out = text;
  for (let pass = 0; pass < MAX_TAG_PASSES; pass++) {
    const next = out.replace(/<[a-z/!?][^<>]*>/gi, '');
    if (next === out) break;
    out = next;
  }
  // `/<+/g` consumes each maximal run once (no backtracking across the run), so this is linear too.
  return out.replace(/<+/g, (run: string, at: number, all: string) => (TAG_START.test(all.charAt(at + run.length)) ? '' : run));
}

const TAG_START = /^[a-z/!?]$/i;

/** Decode HTML/XML entities in a single pass, so `&amp;lt;` becomes `&lt;` (never `<`). */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+|#39);/gi, (m, ref: string) => {
    if (ref[0] === '#' && ref !== '#39') {
      return ref[1] === 'x' || ref[1] === 'X' ? codePoint(parseInt(ref.slice(2), 16)) : codePoint(Number(ref.slice(1)));
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? m;
  });
}

/**
 * Turn caption markup into plain spoken text: strip tags first, then decode
 * entities once. The result is plain text (an escaped `&lt;b&gt;` in the source
 * stays visible as the literal text `<b>`) and is never interpreted as HTML.
 */
export function cleanCaptionText(text: string): string {
  return decodeEntities(stripTags(text)).replace(/\s+/g, ' ').trim();
}

/**
 * Classic timedtext (`<text start dur>`) carries an HTML caption string inside
 * XML: the XML layer is decoded first (`I&amp;#39;m` → `I&#39;m`,
 * `&lt;font&gt;` → `<font>`), then the HTML layer is cleaned like any caption
 * (tags stripped until stable, entities decoded once). Each layer is decoded
 * exactly once, so a literal `&amp;lt;` typed by the captioner stays `&lt;`.
 * Same layering as youtube-transcript-api (XML parse → html.unescape → strip).
 */
export function classicCaptionText(xmlText: string): string {
  return cleanCaptionText(decodeEntities(stripTags(xmlText)));
}

/** json3 `utf8` strings are already plain text: no entity decoding, whitespace only. */
export function plainCaptionText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Parse YouTube timedtext into timestamped segments. Supports the classic
 * format (`<text start dur>` seconds), srv3 (`<p t d>` milliseconds, with
 * `<s>` word spans) and json3 (`{"events":[...]}`).
 */
export function parseTimedTextXml(body: string): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  const trimmed = body.trim();
  if (trimmed.startsWith('{')) {
    try {
      const data = JSON.parse(trimmed) as { events?: { tStartMs?: number; dDurationMs?: number; segs?: { utf8?: string }[] }[] };
      for (const ev of data.events ?? []) {
        const text = plainCaptionText((ev.segs ?? []).map((s) => s.utf8 ?? '').join(''));
        if (text && Number.isFinite(ev.tStartMs)) {
          segments.push({ start: (ev.tStartMs as number) / 1000, duration: Number(ev.dDurationMs ?? 0) / 1000 || 0, text });
        }
      }
    } catch { /* fall through to empty */ }
    return segments;
  }
  const classic = /<text(?:\s+[^>]*)?\s+start="([\d.]+)"(?:\s+dur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g;
  let match: RegExpExecArray | null;
  while ((match = classic.exec(body)) !== null) {
    const start = Number(match[1]);
    const duration = match[2] !== undefined ? Number(match[2]) : 0;
    const text = classicCaptionText(match[3]);
    if (Number.isFinite(start) && text) {
      segments.push({ start, duration: Number.isFinite(duration) ? duration : 0, text });
    }
  }
  if (segments.length) return segments;
  const srv3 = /<p\s+[^>]*?t="(\d+)"(?:[^>]*?\sd="(\d+)")?[^>]*>([\s\S]*?)<\/p>/g;
  while ((match = srv3.exec(body)) !== null) {
    const start = Number(match[1]) / 1000;
    const duration = match[2] !== undefined ? Number(match[2]) / 1000 : 0;
    const text = cleanCaptionText(match[3]);
    if (Number.isFinite(start) && text) segments.push({ start, duration: Number.isFinite(duration) ? duration : 0, text });
  }
  return segments;
}

export interface TranscriptResult {
  segments: TranscriptSegment[];
  track: { languageCode: string | null; name: string | null; kind: 'manual' | 'asr' };
  video: { title: string | null; durationSeconds: number | null };
}

function trackName(t: CaptionTrack): string | null {
  return t.name?.simpleText ?? t.name?.runs?.map((r) => r.text ?? '').join('') ?? null;
}

async function downloadTrack(track: CaptionTrack, fetchImpl: FetchLike, timeoutMs: number): Promise<TranscriptSegment[]> {
  // Ask for the classic XML format; srv3/json3 are parsed too if YouTube ignores it.
  const url = track.baseUrl!.replace(/([?&])fmt=[^&]*&?/, '$1').replace(/[?&]$/, '');
  const t = withTimeout(timeoutMs);
  try {
    const res = await fetchImpl(url, { headers: BROWSER_HEADERS, signal: t.signal });
    if (!res.ok) {
      throw new StudyFetchError({ code: 'transcript_unavailable', message: `Caption download failed (HTTP ${res.status}).` });
    }
    return parseTimedTextXml(await res.text());
  } finally {
    t.done();
  }
}

export interface FetchTranscriptOptions {
  /** Preferred caption languages (ISO codes), most preferred first. */
  preferredLanguages?: string[];
  timeoutMs?: number;
}

/**
 * Fetch the full transcript: watch page → ranked caption tracks → timedtext.
 * Falls back to the InnerTube track list and then to the next-ranked track
 * when a caption URL returns nothing. Returns every segment (no truncation).
 */
export async function fetchTranscript(
  videoId: string,
  fetchImpl: FetchLike,
  options: FetchTranscriptOptions = {},
): Promise<TranscriptResult> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const preferred = options.preferredLanguages?.length ? options.preferredLanguages : ['en'];
  const info = await fetchVideoInfo(videoId, fetchImpl, timeoutMs);

  let candidates = rankTracks(info.tracks, preferred);
  let triedInnertube = false;
  if (!candidates.length && info.innertubeKey) {
    triedInnertube = true;
    try {
      candidates = rankTracks(await fetchInnertubeTracks(videoId, info.innertubeKey, fetchImpl), preferred);
    } catch {
      // The page listed no tracks but the fallback could not be checked: retryable, not "no captions".
      throw new StudyFetchError({ code: 'network', message: 'Could not check this video for captions right now.' });
    }
  }
  if (!candidates.length) {
    throw new StudyFetchError({
      code: 'no_captions',
      message: 'This video has no captions or subtitles to study from.',
    });
  }

  let lastError: unknown = null;
  const tried = new Set<string>();
  const attempt = async (list: CaptionTrack[]): Promise<TranscriptResult | null> => {
    // At most two tracks per list: the best one and its next-best alternative.
    for (const track of list.slice(0, 2)) {
      if (tried.has(track.baseUrl!)) continue;
      tried.add(track.baseUrl!);
      try {
        const segments = await downloadTrack(track, fetchImpl, timeoutMs);
        if (segments.length) {
          return {
            segments,
            track: { languageCode: track.languageCode ?? null, name: trackName(track), kind: track.kind === 'asr' ? 'asr' : 'manual' },
            video: { title: info.title, durationSeconds: info.durationSeconds },
          };
        }
      } catch (error) {
        lastError = error;
      }
    }
    return null;
  };

  const first = await attempt(candidates);
  if (first) return first;
  if (!triedInnertube && info.innertubeKey) {
    let altTracks: CaptionTrack[] = [];
    try {
      altTracks = await fetchInnertubeTracks(videoId, info.innertubeKey, fetchImpl);
    } catch (error) {
      lastError = error;
    }
    const alt = await attempt(rankTracks(altTracks, preferred));
    if (alt) return alt;
  }
  if (isTimeout(lastError)) {
    throw new StudyFetchError({ code: 'network', message: 'Timed out while downloading the captions.' });
  }
  if (lastError && !(lastError instanceof StudyFetchError)) {
    throw new StudyFetchError({ code: 'network', message: 'Could not download the captions right now.' });
  }
  throw new StudyFetchError({
    code: 'transcript_unavailable',
    message: 'YouTube lists captions for this video but did not return their text.',
  });
}
