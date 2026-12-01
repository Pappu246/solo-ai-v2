/**
 * Manual transcript import: the supported fallback when a video has no
 * downloadable captions. Accepts SubRip (.srt), WebVTT (.vtt), YouTube
 * SubViewer (.sbv: `0:00:01.000,0:00:04.000` cue lines), YouTube's
 * "Show transcript" copy format (`0:00` lines followed by text), inline
 * `[m:ss] text` lines, or plain untimed text.
 *
 * Timing is only ever taken from the file — untimed text yields segments
 * flagged `timed: false`, and no timestamps are invented for it.
 */
import { cleanCaptionText, type TranscriptSegment } from './youtube.ts';
import { parseTimestamp } from './chunk.ts';

export interface ParsedSubtitles {
  segments: TranscriptSegment[];
  timed: boolean;
  format: 'srt' | 'vtt' | 'sbv' | 'timestamped' | 'plain';
}

/** Upper bound for an imported transcript (≈ 10+ hours of speech). */
export const MAX_IMPORT_CHARS = 1_000_000;

const CUE_TIME = /(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3}/;
const CUE_LINE = new RegExp(`^\\s*(${CUE_TIME.source})\\s*-->\\s*(${CUE_TIME.source})`);

function cueSeconds(label: string): number {
  const [hms, frac = '0'] = label.replace(',', '.').split('.');
  const base = parseTimestamp(hms) ?? 0;
  return base + Number(`0.${frac}`);
}

function stripMarkup(text: string): string {
  // Drop ASS/SSA override blocks like {\an8}, then share the caption cleaner (loop-until-stable tag strip + single-pass entity decode).
  return cleanCaptionText(text.replace(/\{\\[^}]*\}/g, ''));
}

/** SBV cue line: `H:MM:SS.mmm,H:MM:SS.mmm` (YouTube's SubViewer export). */
const SBV_LINE = /^\s*(\d{1,2}:\d{2}:\d{2}\.\d{1,3}),(\d{1,2}:\d{2}:\d{2}\.\d{1,3})\s*$/;

function parseSbv(text: string): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  for (const block of text.replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const lines = block.split('\n');
    const at = lines.findIndex((l) => SBV_LINE.test(l));
    if (at < 0) continue;
    const m = SBV_LINE.exec(lines[at])!;
    const start = cueSeconds(m[1]);
    const end = cueSeconds(m[2]);
    const body = stripMarkup(lines.slice(at + 1).join(' '));
    if (!body) continue;
    out.push({ start, duration: Math.max(0, end - start), text: body });
  }
  return out;
}

function parseCues(text: string): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  const blocks = text.replace(/\r\n?/g, '\n').split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n');
    const at = lines.findIndex((l) => CUE_LINE.test(l));
    if (at < 0) continue;
    const m = CUE_LINE.exec(lines[at])!;
    const start = cueSeconds(m[1]);
    const end = cueSeconds(m[3]);
    const body = stripMarkup(lines.slice(at + 1).join(' '));
    if (!body) continue;
    // Rolling auto-captions repeat the previous line; keep only the new text.
    const prev = out[out.length - 1];
    if (prev && body === prev.text) continue;
    out.push({ start, duration: Math.max(0, end - start), text: body });
  }
  return out;
}

const STAMP_ONLY = /^\s*\[?((?:\d{1,2}:)?\d{1,2}:\d{2})\]?\s*$/;
const STAMP_INLINE = /^\s*\[?((?:\d{1,2}:)?\d{1,2}:\d{2})\]?\s*[-–—:]?\s+(.+)$/;

function parseTimestamped(text: string): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let pending: number | null = null;
  for (const raw of lines) {
    const lineText = raw.trim();
    if (!lineText) continue;
    const only = STAMP_ONLY.exec(lineText);
    if (only) {
      pending = parseTimestamp(only[1]);
      continue;
    }
    const inline = STAMP_INLINE.exec(lineText);
    if (inline) {
      const t = parseTimestamp(inline[1]);
      if (t !== null) {
        out.push({ start: t, duration: 0, text: inline[2].trim() });
        pending = null;
        continue;
      }
    }
    if (pending !== null) {
      out.push({ start: pending, duration: 0, text: lineText });
      pending = null;
    } else if (out.length) {
      out[out.length - 1].text += ` ${lineText}`;
    }
  }
  // Fill durations from the next segment's start (purely derived, not invented).
  for (let i = 0; i < out.length - 1; i++) out[i].duration = Math.max(0, out[i + 1].start - out[i].start);
  return out;
}

/** Parse an imported transcript/subtitle file. Throws on empty or oversized input. */
export function parseSubtitles(input: string, filename = ''): ParsedSubtitles {
  const text = String(input ?? '').replace(/^\uFEFF/, '');
  if (!text.trim()) throw new Error('empty');
  if (text.length > MAX_IMPORT_CHARS) throw new Error('too_large');
  const lower = filename.toLowerCase();

  if (lower.endsWith('.vtt') || /^WEBVTT/.test(text.trim()) || lower.endsWith('.srt') || CUE_LINE.test(text.split('\n').find((l) => l.includes('-->')) ?? '')) {
    const cues = parseCues(text);
    if (cues.length) return { segments: cues, timed: true, format: lower.endsWith('.vtt') || /^WEBVTT/.test(text.trim()) ? 'vtt' : 'srt' };
  }

  if (lower.endsWith('.sbv') || SBV_LINE.test(text.split('\n').find((l) => l.trim()) ?? '')) {
    const cues = parseSbv(text);
    if (cues.length) return { segments: cues, timed: true, format: 'sbv' };
  }

  const stamped = parseTimestamped(text);
  // Treat as timestamped only when a good share of the lines carry a time.
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const anchored = lines.filter((l) => STAMP_ONLY.test(l) || STAMP_INLINE.test(l)).length;
  if (stamped.length >= 2 && anchored >= lines.length * 0.3) {
    return { segments: stamped, timed: true, format: 'timestamped' };
  }

  // Untimed: one segment per paragraph/sentence group; start 0, never shown as a time.
  const paragraphs = text.replace(/\r\n?/g, '\n').split(/\n{2,}|\n(?=\S)/).map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  return {
    segments: paragraphs.map((p) => ({ start: 0, duration: 0, text: p })),
    timed: false,
    format: 'plain',
  };
}
