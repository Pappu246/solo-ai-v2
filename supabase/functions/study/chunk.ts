/**
 * Transcript chunking for long videos.
 *
 * The whole transcript is split into overlapping, timestamp-preserving chunks
 * that each fit comfortably inside a free model's context window. Every
 * caption segment is *owned* by exactly one chunk (the overlap is extra
 * context only), so coverage can be proven: the union of owned ranges is the
 * full transcript, or the omitted ranges are reported explicitly.
 *
 * Pure functions, no I/O — shared by the Edge Function and its tests.
 */
import type { TranscriptSegment } from './youtube.ts';

export interface TranscriptChunk {
  /** 0-based chunk index. */
  index: number;
  /** First segment index included (overlap context starts here). */
  contextStart: number;
  /** First segment index this chunk owns (>= contextStart). */
  ownedStart: number;
  /** One past the last segment index this chunk owns (and includes). */
  ownedEnd: number;
  /** Start second of the first owned segment. */
  start: number;
  /** End second of the last owned segment. */
  end: number;
  /** Prompt text: one `[m:ss] caption` line per included segment. */
  text: string;
}

export interface ChunkPlan {
  chunks: TranscriptChunk[];
  totalSegments: number;
  /** Segments owned by some returned chunk. */
  coveredSegments: number;
  totalChars: number;
  /** Target size actually used (grows for very long videos). */
  targetChars: number;
  /** Time ranges (seconds) that were NOT included because of the chunk cap. */
  omitted: { start: number; end: number; segments: number }[];
}

export interface ChunkOptions {
  /** Preferred chunk size in characters (default 8000). */
  targetChars?: number;
  /** Largest chunk size the plan may grow to for long videos (default 20000). */
  maxChunkChars?: number;
  /** Overlap context carried into the next chunk, in characters (default 500). */
  overlapChars?: number;
  /** Hard cap on chunk count (default 40). Beyond it, coverage is partial. */
  maxChunks?: number;
  /**
   * False for pasted text without timing: lines carry no `[m:ss]` markers, so
   * the model cannot cite (and the server cannot accept) any timestamp.
   */
  timed?: boolean;
}

export const CHUNK_DEFAULTS = {
  targetChars: 8_000,
  maxChunkChars: 20_000,
  overlapChars: 500,
  maxChunks: 40,
} as const;

/** `m:ss` or `h:mm:ss` label for a second offset. */
export function formatTimestamp(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return `${h > 0 ? `${h}:` : ''}${mm}:${String(sec).padStart(2, '0')}`;
}

/** Parse `m:ss` / `h:mm:ss` / `123s` / `123` back to seconds (null when invalid). */
export function parseTimestamp(label: unknown): number | null {
  if (typeof label === 'number') return Number.isFinite(label) && label >= 0 ? label : null;
  if (typeof label !== 'string') return null;
  const raw = label.trim().replace(/^\[|\]$/g, '');
  if (/^\d+(\.\d+)?s?$/.test(raw)) return Number(raw.replace(/s$/, ''));
  const parts = raw.split(':');
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null;
  return parts.map(Number).reduce((acc, n) => acc * 60 + n, 0);
}

function line(segment: TranscriptSegment, timed: boolean): string {
  return timed ? `[${formatTimestamp(segment.start)}] ${segment.text}` : segment.text;
}

/**
 * Clean segments: drop empties, sort by start time, and split any single
 * segment longer than `maxChars` (e.g. a pasted transcript with no timing)
 * into pieces that share its timestamp, so no chunk can overflow.
 */
export function normalizeSegments(segments: TranscriptSegment[], maxChars: number = CHUNK_DEFAULTS.targetChars): TranscriptSegment[] {
  const clean = segments
    .filter((s) => s && typeof s.text === 'string' && s.text.trim() && Number.isFinite(s.start) && s.start >= 0)
    .map((s) => ({ start: s.start, duration: Number.isFinite(s.duration) && s.duration > 0 ? s.duration : 0, text: s.text.replace(/\s+/g, ' ').trim() }))
    .sort((a, b) => a.start - b.start);
  const out: TranscriptSegment[] = [];
  const limit = Math.max(200, maxChars - 20);
  for (const seg of clean) {
    if (seg.text.length <= limit) {
      out.push(seg);
      continue;
    }
    // Split on sentence/word boundaries; never mid-word unless a "word" is huge.
    let rest = seg.text;
    while (rest.length > limit) {
      let cut = rest.lastIndexOf('. ', limit);
      if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit);
      if (cut < limit * 0.5) cut = limit;
      out.push({ start: seg.start, duration: 0, text: rest.slice(0, cut + 1).trim() });
      rest = rest.slice(cut + 1).trim();
    }
    if (rest) out.push({ start: seg.start, duration: seg.duration, text: rest });
  }
  return out;
}

const SENTENCE_END = /[.?!।॥…"”)]$/;

/** Split a transcript into overlapping chunks. Every segment is owned exactly once. */
export function chunkTranscript(input: TranscriptSegment[], options: ChunkOptions = {}): ChunkPlan {
  const baseTarget = options.targetChars ?? CHUNK_DEFAULTS.targetChars;
  const maxChunkChars = Math.max(baseTarget, options.maxChunkChars ?? CHUNK_DEFAULTS.maxChunkChars);
  const overlapChars = Math.max(0, options.overlapChars ?? CHUNK_DEFAULTS.overlapChars);
  const maxChunks = Math.max(1, options.maxChunks ?? CHUNK_DEFAULTS.maxChunks);

  const segments = normalizeSegments(input, baseTarget);
  const timed = options.timed !== false;
  const lines = segments.map((s) => line(s, timed));
  const sizes = lines.map((l) => l.length + 1);
  const totalChars = sizes.reduce((a, b) => a + b, 0);

  // Long videos: grow the chunk size (up to the context-safe ceiling) so the
  // chunk count stays bounded instead of silently dropping content.
  const needed = Math.ceil((totalChars * 1.1) / maxChunks);
  const targetChars = Math.min(maxChunkChars, Math.max(baseTarget, needed));

  const chunks: TranscriptChunk[] = [];
  let owned = 0;
  while (owned < segments.length && chunks.length < maxChunks) {
    // Overlap: carry the tail of the previous chunk as read-only context.
    let contextStart = owned;
    if (chunks.length > 0 && overlapChars > 0) {
      let carried = 0;
      while (contextStart > 0 && carried + sizes[contextStart - 1] <= overlapChars) {
        contextStart--;
        carried += sizes[contextStart];
      }
    }
    let used = 0;
    for (let i = contextStart; i < owned; i++) used += sizes[i];

    let end = owned;
    let lastGoodBreak = -1;
    while (end < segments.length) {
      if (end > owned && used + sizes[end] > targetChars) break;
      used += sizes[end];
      end++;
      // Prefer to break at a sentence end or a pause once the chunk is 75% full.
      const gap = end < segments.length
        ? segments[end].start - (segments[end - 1].start + segments[end - 1].duration)
        : 0;
      if (used >= targetChars * 0.75 && (SENTENCE_END.test(segments[end - 1].text) || gap >= 1.5)) {
        lastGoodBreak = end;
      }
    }
    // Back up to a sensible boundary when we stopped mid-sentence (never below
    // 75% fill, and never on the final chunk).
    if (end < segments.length && lastGoodBreak > owned) end = lastGoodBreak;

    const last = segments[end - 1];
    chunks.push({
      index: chunks.length,
      contextStart,
      ownedStart: owned,
      ownedEnd: end,
      start: segments[owned].start,
      end: last.start + last.duration,
      text: lines.slice(contextStart, end).join('\n'),
    });
    owned = end;
  }

  const omitted: ChunkPlan['omitted'] = [];
  if (owned < segments.length) {
    const lastSeg = segments[segments.length - 1];
    omitted.push({
      start: segments[owned].start,
      end: lastSeg.start + lastSeg.duration,
      segments: segments.length - owned,
    });
  }
  return {
    chunks,
    totalSegments: segments.length,
    coveredSegments: owned,
    totalChars,
    targetChars,
    omitted,
  };
}

/** All timestamps (seconds) that appear as `[m:ss]` markers in a chunk's text. */
export function chunkMarkers(text: string): number[] {
  const out: number[] = [];
  const re = /^\[(\d{1,2}(?::\d{2}){1,2})\]/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const t = parseTimestamp(m[1]);
    if (t !== null) out.push(t);
  }
  return out;
}

/**
 * Validate a model-provided timestamp against the caption markers it was given.
 * Returns the closest real marker at or before the value (within `toleranceS`),
 * or null — a timestamp is never invented or moved outside the source chunk.
 */
export function snapTimestamp(value: unknown, markers: number[], toleranceS = 20): number | null {
  const t = parseTimestamp(value as string | number);
  if (t === null || !markers.length) return null;
  let best: number | null = null;
  for (const m of markers) {
    if (m <= t + 0.5 && (best === null || m > best)) best = m;
  }
  if (best === null) {
    // Slightly before the first marker (rounding) still maps to it.
    return markers[0] - t <= 2 ? markers[0] : null;
  }
  return t - best <= toleranceS ? Math.round(best) : null;
}
