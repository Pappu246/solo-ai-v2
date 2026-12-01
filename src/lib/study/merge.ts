/**
 * Merge per-chunk study notes into one coherent guide.
 *
 *  - Sections stay in transcript order. A section that straddles a chunk
 *    boundary (the overlap makes the model describe it twice) is merged with
 *    its twin instead of appearing twice.
 *  - Definitions, concepts, facts, formulas, quiz questions and flashcards are
 *    de-duplicated by normalized-text similarity; when two items are the same
 *    idea the more detailed text and the earliest timestamp are kept, so
 *    unique concepts are never dropped.
 *  - Quiz questions and flashcards are selected round-robin across chunks so
 *    the whole video is represented, not just its opening.
 *  - Coverage is computed from what actually succeeded: it is "complete" only
 *    when every transcript segment was processed.
 */
import type {
  ChunkNotes, ChunkState, StudyCoverage, StudyDefinition, StudyFlashcard, StudyFormula,
  StudyGuide, StudyPack, StudyQuestion, StudySection, TimedItem, TranscriptPlan,
} from './types';

// ── Text similarity ────────────────────────────────────────────────────────

/** Lowercase, Unicode-normalize and strip punctuation (Devanagari-safe). */
export function normalizeText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenSet(text: string): Set<string> {
  // Single letters are noise, but single digits distinguish "step 1" from "step 2".
  return new Set(normalizeText(text).split(' ').filter((t) => t.length > 1 || /\p{N}|[^\p{ASCII}]/u.test(t)));
}

/** Jaccard similarity of word sets, with containment counted as near-identical. */
export function similarity(a: string, b: string): number {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const ta = tokenSet(a);
  const tb = tokenSet(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const jaccard = inter / (ta.size + tb.size - inter);
  // "F = ma" vs "Newton's second law: F = ma" — the shorter is contained in the longer.
  const containment = inter / Math.min(ta.size, tb.size);
  return Math.min(ta.size, tb.size) >= 3 && containment >= 0.9 ? Math.max(jaccard, 0.85) : jaccard;
}

function earliest(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

/** Keep unique strings; near-duplicates collapse to the longer wording. */
export function dedupeStrings(items: string[], threshold = 0.8): string[] {
  const out: string[] = [];
  for (const item of items) {
    const text = item.trim();
    if (!text) continue;
    const at = out.findIndex((o) => similarity(o, text) >= threshold);
    if (at < 0) out.push(text);
    else if (text.length > out[at].length) out[at] = text;
  }
  return out;
}

function dedupeTimed<T extends { timestamp: number | null }>(
  items: T[],
  keyOf: (item: T) => string,
  threshold: number,
  detailOf: (item: T) => number = (item) => keyOf(item).length,
): T[] {
  const out: T[] = [];
  for (const item of items) {
    const key = keyOf(item);
    if (!normalizeText(key)) continue;
    const at = out.findIndex((o) => similarity(keyOf(o), key) >= threshold);
    if (at < 0) {
      out.push(item);
      continue;
    }
    const keep = detailOf(item) > detailOf(out[at]) ? item : out[at];
    out[at] = { ...keep, timestamp: earliest(out[at].timestamp, item.timestamp) };
  }
  return out;
}

// ── Quiz validation (defense in depth: never trust a cached/served index) ──

export function isValidQuestion(q: unknown): q is StudyQuestion {
  if (!q || typeof q !== 'object') return false;
  const r = q as Record<string, unknown>;
  return typeof r.question === 'string' && r.question.trim().length > 0
    && Array.isArray(r.options) && r.options.length >= 2
    && r.options.every((o) => typeof o === 'string' && o.trim().length > 0)
    && Number.isInteger(r.answerIndex) && (r.answerIndex as number) >= 0 && (r.answerIndex as number) < r.options.length;
}

/** Round-robin pick across chunk buckets so every part of the video is represented. */
export function roundRobin<T extends { chunkIndex?: number }>(items: T[], limit: number): T[] {
  const buckets = new Map<number, T[]>();
  for (const item of items) {
    const k = item.chunkIndex ?? 0;
    buckets.set(k, [...(buckets.get(k) ?? []), item]);
  }
  const keys = [...buckets.keys()].sort((a, b) => a - b);
  const picked: T[] = [];
  for (let round = 0; picked.length < limit; round++) {
    let any = false;
    for (const k of keys) {
      const bucket = buckets.get(k)!;
      if (round < bucket.length) {
        any = true;
        if (picked.length < limit) picked.push(bucket[round]);
      }
    }
    if (!any) break;
  }
  // Present in transcript order.
  return picked.sort((a, b) => (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0));
}

export function quizLimit(chunks: number): number {
  return Math.min(40, Math.max(10, chunks * 3));
}
export function flashcardLimit(chunks: number): number {
  return Math.min(80, Math.max(12, chunks * 4));
}

// ── Merge ──────────────────────────────────────────────────────────────────

function sectionText(s: { heading: string; points: string[] }): string {
  return `${s.heading} ${s.points.join(' ')}`;
}

/** True when `b` (first section of the next chunk) repeats `a` (last section of the previous one). */
function sameBoundarySection(a: StudySection, b: StudySection): boolean {
  if (similarity(a.heading, b.heading) >= 0.6) return true;
  if (!a.points.length || !b.points.length) return false;
  const shared = b.points.filter((p) => a.points.some((q) => similarity(p, q) >= 0.8)).length;
  return shared / b.points.length >= 0.5;
}

export interface MergeInput {
  chunks: Pick<ChunkState, 'index' | 'status' | 'notes'>[];
}

export type MergedNotes = Omit<StudyGuide, 'title' | 'mainTopic' | 'overview' | 'revisionSummary' | 'synthesis'> & {
  summaries: { chunkIndex: number; text: string }[];
};

export function mergeChunkNotes({ chunks }: MergeInput): MergedNotes {
  const done = chunks
    .filter((c): c is typeof c & { notes: ChunkNotes } => c.status === 'done' && Boolean(c.notes))
    .sort((a, b) => a.index - b.index);

  const sections: StudySection[] = [];
  const definitions: StudyDefinition[] = [];
  const keyConcepts: TimedItem[] = [];
  const facts: TimedItem[] = [];
  const formulas: StudyFormula[] = [];
  const quiz: StudyQuestion[] = [];
  const flashcards: StudyFlashcard[] = [];
  const summaries: { chunkIndex: number; text: string }[] = [];

  let prevChunkIndex: number | null = null;
  for (const chunk of done) {
    const n = chunk.notes;
    if (n.summary) summaries.push({ chunkIndex: chunk.index, text: n.summary });
    n.sections.forEach((raw, i) => {
      const section: StudySection = {
        id: `s-${chunk.index}-${i}`,
        heading: raw.heading,
        timestamp: raw.timestamp,
        points: dedupeStrings(raw.points),
        explanation: raw.explanation,
        examples: dedupeStrings(raw.examples),
        chunkIndexes: [chunk.index],
      };
      const last = sections[sections.length - 1];
      const adjacent = prevChunkIndex !== null && chunk.index === prevChunkIndex + 1 && i === 0;
      if (last && adjacent && sameBoundarySection(last, section)) {
        last.points = dedupeStrings([...last.points, ...section.points]);
        last.examples = dedupeStrings([...last.examples, ...section.examples]);
        if (section.explanation && (!last.explanation || similarity(last.explanation, section.explanation) < 0.8)) {
          last.explanation = last.explanation ? `${last.explanation}\n\n${section.explanation}` : section.explanation;
        }
        last.timestamp = earliest(last.timestamp, section.timestamp);
        last.chunkIndexes = [...new Set([...last.chunkIndexes, chunk.index])];
      } else {
        sections.push(section);
      }
    });
    for (const d of n.definitions) definitions.push({ ...d, chunkIndex: chunk.index });
    for (const c of n.keyConcepts) keyConcepts.push({ ...c, chunkIndex: chunk.index });
    for (const f of n.facts) facts.push({ ...f, chunkIndex: chunk.index });
    for (const f of n.formulas) formulas.push({ ...f, chunkIndex: chunk.index });
    for (const q of n.quiz) if (isValidQuestion(q)) quiz.push({ ...q, chunkIndex: chunk.index });
    for (const c of n.flashcards) if (c.front?.trim() && c.back?.trim()) flashcards.push({ ...c, chunkIndex: chunk.index });
    prevChunkIndex = chunk.index;
  }

  const uniqueQuiz = dedupeTimed(quiz, (q) => q.question, 0.75, (q) => q.explanation.length + q.question.length);
  const uniqueCards = dedupeTimed(flashcards, (c) => c.front, 0.8, (c) => c.back.length);
  return {
    sections,
    definitions: dedupeTimed(definitions, (d) => d.term, 0.9, (d) => d.definition.length),
    keyConcepts: dedupeTimed(keyConcepts, (c) => c.text, 0.8),
    facts: dedupeTimed(facts, (f) => f.text, 0.8),
    formulas: dedupeTimed(formulas, (f) => f.latex.replace(/\s+/g, ''), 0.95, (f) => f.meaning.length),
    quiz: roundRobin(uniqueQuiz, quizLimit(done.length)),
    flashcards: roundRobin(uniqueCards, flashcardLimit(done.length)),
    summaries,
  };
}

/** Local framing when the synthesis call fails — built only from existing notes. */
export function fallbackSynthesis(merged: MergedNotes, titleHint: string | null): Pick<StudyGuide, 'title' | 'mainTopic' | 'overview' | 'revisionSummary'> {
  const title = titleHint?.trim() || merged.sections[0]?.heading || 'Study notes';
  return {
    title,
    mainTopic: '',
    overview: merged.summaries.map((s) => s.text).join(' '),
    revisionSummary: dedupeStrings([
      ...merged.keyConcepts.map((c) => c.text),
      ...merged.sections.map((s) => s.heading),
    ]).slice(0, 12),
  };
}

// ── Coverage ───────────────────────────────────────────────────────────────

export function computeCoverage(
  plan: Pick<TranscriptPlan, 'source' | 'timed' | 'totalSegments' | 'omitted' | 'transcriptStart' | 'transcriptEnd' | 'durationSeconds' | 'track'>,
  chunks: Pick<ChunkState, 'index' | 'start' | 'end' | 'segments' | 'status' | 'error'>[],
): StudyCoverage {
  const done = chunks.filter((c) => c.status === 'done');
  const failed = chunks.filter((c) => c.status !== 'done');
  const processedSegments = done.reduce((n, c) => n + c.segments, 0);
  const missingRanges: StudyCoverage['missingRanges'] = [
    ...failed.map((c) => ({ start: c.start, end: c.end, segments: c.segments, reason: 'failed' as const })),
    ...plan.omitted.map((o) => ({ ...o, reason: 'limit' as const })),
  ].sort((a, b) => a.start - b.start);
  const complete = processedSegments === plan.totalSegments && missingRanges.length === 0 && plan.totalSegments > 0;
  return {
    status: complete ? 'complete' : 'partial',
    source: plan.source,
    timed: plan.timed,
    totalSegments: plan.totalSegments,
    processedSegments,
    totalChunks: chunks.length,
    processedChunks: done.length,
    failedChunks: failed.map((c) => ({ index: c.index, start: c.start, end: c.end, segments: c.segments, error: c.error ?? 'Not processed' })),
    missingRanges,
    transcriptStart: plan.transcriptStart,
    transcriptEnd: plan.transcriptEnd,
    videoDuration: plan.durationSeconds,
    captionKind: plan.track.kind,
    captionLanguage: plan.track.language,
  };
}

/** True when the captions stop well before the end of the video (YouTube metadata). */
export function captionsEndEarly(coverage: StudyCoverage): boolean {
  if (coverage.videoDuration === null || coverage.transcriptEnd === null) return false;
  return coverage.videoDuration - coverage.transcriptEnd > Math.max(60, coverage.videoDuration * 0.1);
}

// ── Legacy packs ───────────────────────────────────────────────────────────

/** Convert a protocol-1 pack into a guide (coverage cannot be verified). */
export function guideFromLegacyPack(pack: StudyPack): StudyGuide {
  const notes = Array.isArray(pack.notes) ? pack.notes : [];
  return {
    title: typeof pack.title === 'string' && pack.title ? pack.title : 'Study notes',
    mainTopic: '',
    overview: typeof pack.summary === 'string' ? pack.summary : '',
    revisionSummary: [],
    synthesis: 'legacy',
    sections: notes
      .filter((n) => n && typeof n.heading === 'string' && typeof n.body === 'string')
      .map((n, i) => ({
        id: `s-0-${i}`,
        heading: n.heading,
        timestamp: typeof n.timestamp === 'number' ? n.timestamp : null,
        points: [],
        explanation: null,
        examples: [],
        body: n.body,
        chunkIndexes: [0],
      })),
    definitions: [],
    keyConcepts: [],
    facts: [],
    formulas: [],
    quiz: (Array.isArray(pack.quiz) ? pack.quiz : []).filter(isValidQuestion),
    flashcards: (Array.isArray(pack.flashcards) ? pack.flashcards : []).filter((c) => c && typeof c.front === 'string' && typeof c.back === 'string'),
  };
}

export { sectionText };
