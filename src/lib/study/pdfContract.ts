/**
 * Integration contract: Study notes → PDF Studio (future work).
 *
 * Study never renders PDFs itself. It produces a versioned, structured,
 * *editable* document that PDF Studio can import:
 *
 *   - `blocks` keeps the semantic structure (headings, paragraphs, lists,
 *     equations, definitions, quiz, timestamps), so PDF Studio can offer real
 *     editing instead of a flattened image;
 *   - `markdown` is the same document serialized as GitHub-flavoured Markdown
 *     with `$$…$$` math and `[m:ss](https://youtu.be/…?t=s)` timestamp links —
 *     the format PDF Studio's editor already accepts today.
 *
 * Provenance is preserved: transcript-supported points and AI explanations
 * are separate block kinds, and partial coverage is stated in the document.
 */
import type { StudyEntry } from './types';
import { watchUrl } from './study';

export const STUDY_PDF_CONTRACT_VERSION = 1;

export interface StudyTimestamp {
  seconds: number;
  /** "m:ss" or "h:mm:ss". */
  label: string;
  /** Deep link into the video (null for imported transcripts without a video). */
  url: string | null;
}

export type StudyPdfInline = { text: string; timestamp?: StudyTimestamp | null };

export type StudyPdfBlock =
  | { type: 'heading'; level: 1 | 2 | 3; text: string; timestamp?: StudyTimestamp | null; anchor?: string }
  | { type: 'paragraph'; text: string; provenance: 'transcript' | 'ai' }
  | { type: 'list'; ordered: boolean; items: StudyPdfInline[]; provenance: 'transcript' | 'ai' }
  | { type: 'equation'; latex: string; display: true; caption?: string; timestamp?: StudyTimestamp | null }
  | { type: 'definition'; term: string; definition: string; timestamp?: StudyTimestamp | null }
  | { type: 'quiz'; question: string; options: string[]; answerIndex: number; explanation: string; timestamp?: StudyTimestamp | null }
  | { type: 'flashcard'; front: string; back: string; timestamp?: StudyTimestamp | null }
  | { type: 'callout'; tone: 'info' | 'warning'; text: string };

export interface StudyPdfDocument {
  contract: 'solo-ai/study-notes';
  version: typeof STUDY_PDF_CONTRACT_VERSION;
  title: string;
  subtitle: string;
  language: string;
  source: { kind: 'youtube' | 'import' | 'legacy'; videoId: string | null; url: string | null };
  coverage: { status: 'complete' | 'partial' | 'unverified'; processedSegments: number; totalSegments: number };
  generatedAt: string;
  blocks: StudyPdfBlock[];
  /** Same content as Markdown + LaTeX (PDF Studio editor input). */
  markdown: string;
}

export interface SerializeOptions {
  /** Include quiz + flashcards appendix (default true). */
  includePractice?: boolean;
  /** Localized labels (defaults to English). */
  t?: (text: string) => string;
  now?: Date;
}

export function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

function stamp(seconds: number | null | undefined, videoId: string | null): StudyTimestamp | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
  return { seconds, label: formatClock(seconds), url: videoId ? watchUrl(videoId, seconds) : null };
}

/** Build the structured, editable document for PDF Studio. */
export function toStudyPdfDocument(entry: StudyEntry, opts: SerializeOptions = {}): StudyPdfDocument {
  const t = opts.t ?? ((s: string) => s);
  const g = entry.guide;
  const vid = entry.videoId;
  const ts = (s: number | null | undefined) => (entry.coverage.timed ? stamp(s, vid) : null);
  const blocks: StudyPdfBlock[] = [];

  if (entry.coverage.status !== 'complete') {
    blocks.push({
      type: 'callout',
      tone: 'warning',
      text: entry.coverage.status === 'partial'
        ? `${t('Partial coverage')}: ${entry.coverage.processedSegments}/${entry.coverage.totalSegments} ${t('transcript lines were processed.')}`
        : t('Coverage could not be verified for these notes.'),
    });
  }
  if (g.mainTopic) blocks.push({ type: 'heading', level: 2, text: t('Main topic') }, { type: 'paragraph', text: g.mainTopic, provenance: 'ai' });
  if (g.overview) blocks.push({ type: 'heading', level: 2, text: t('Overview') }, { type: 'paragraph', text: g.overview, provenance: 'ai' });

  if (g.sections.length) blocks.push({ type: 'heading', level: 2, text: t('Notes') });
  for (const s of g.sections) {
    blocks.push({ type: 'heading', level: 3, text: s.heading, timestamp: ts(s.timestamp), anchor: s.id });
    if (s.body) blocks.push({ type: 'paragraph', text: s.body, provenance: 'transcript' });
    if (s.points.length) blocks.push({ type: 'list', ordered: false, items: s.points.map((p) => ({ text: p })), provenance: 'transcript' });
    if (s.examples.length) blocks.push({ type: 'list', ordered: false, items: s.examples.map((e) => ({ text: `${t('Example')}: ${e}` })), provenance: 'transcript' });
    if (s.explanation) blocks.push({ type: 'paragraph', text: s.explanation, provenance: 'ai' });
  }

  if (g.definitions.length) {
    blocks.push({ type: 'heading', level: 2, text: t('Definitions') });
    for (const d of g.definitions) blocks.push({ type: 'definition', term: d.term, definition: d.definition, timestamp: ts(d.timestamp) });
  }
  if (g.keyConcepts.length) {
    blocks.push({ type: 'heading', level: 2, text: t('Key concepts') });
    blocks.push({ type: 'list', ordered: false, items: g.keyConcepts.map((c) => ({ text: c.text, timestamp: ts(c.timestamp) })), provenance: 'transcript' });
  }
  if (g.facts.length) {
    blocks.push({ type: 'heading', level: 2, text: t('Important facts') });
    blocks.push({ type: 'list', ordered: false, items: g.facts.map((f) => ({ text: f.text, timestamp: ts(f.timestamp) })), provenance: 'transcript' });
  }
  if (g.formulas.length) {
    blocks.push({ type: 'heading', level: 2, text: t('Formulas') });
    for (const f of g.formulas) blocks.push({ type: 'equation', latex: f.latex, display: true, caption: f.meaning || undefined, timestamp: ts(f.timestamp) });
  }
  if (g.revisionSummary.length) {
    blocks.push({ type: 'heading', level: 2, text: t('Revision summary') });
    blocks.push({ type: 'list', ordered: true, items: g.revisionSummary.map((r) => ({ text: r })), provenance: 'ai' });
  }
  if (opts.includePractice !== false) {
    if (g.quiz.length) {
      blocks.push({ type: 'heading', level: 2, text: t('Quiz') });
      for (const q of g.quiz) blocks.push({ type: 'quiz', question: q.question, options: q.options, answerIndex: q.answerIndex, explanation: q.explanation, timestamp: ts(q.timestamp) });
    }
    if (g.flashcards.length) {
      blocks.push({ type: 'heading', level: 2, text: t('Flashcards') });
      for (const c of g.flashcards) blocks.push({ type: 'flashcard', front: c.front, back: c.back, timestamp: ts(c.timestamp) });
    }
  }

  const doc: Omit<StudyPdfDocument, 'markdown'> = {
    contract: 'solo-ai/study-notes',
    version: STUDY_PDF_CONTRACT_VERSION,
    title: g.title || entry.title,
    subtitle: [entry.title !== g.title ? entry.title : '', vid ? watchUrl(vid) : t('Imported transcript')].filter(Boolean).join(' · '),
    language: entry.language,
    source: { kind: entry.coverage.source, videoId: vid, url: vid ? watchUrl(vid) : null },
    coverage: { status: entry.coverage.status, processedSegments: entry.coverage.processedSegments, totalSegments: entry.coverage.totalSegments },
    generatedAt: (opts.now ?? new Date(entry.updatedAt || Date.now())).toISOString(),
    blocks,
  };
  return { ...doc, markdown: blocksToMarkdown(doc.title, doc.subtitle, blocks, t) };
}

// ── Markdown serializer ────────────────────────────────────────────────────

function mdTimestamp(t?: StudyTimestamp | null): string {
  if (!t) return '';
  return t.url ? ` [${t.label}](${t.url})` : ` (${t.label})`;
}

/** Keep model text from breaking list/heading structure. */
function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, ' ').trim();
}

/** Normalize `\[…\]` / `$…$` so formulas always round-trip as display math. */
export function displayMath(latex: string): string {
  const inner = latex.trim().replace(/^\$\$?|\$\$?$/g, '').replace(/^\\\[|\\\]$/g, '').trim();
  return `$$\n${inner}\n$$`;
}

export function blocksToMarkdown(title: string, subtitle: string, blocks: StudyPdfBlock[], t: (s: string) => string = (s) => s): string {
  const out: string[] = [`# ${oneLine(title)}`];
  if (subtitle) out.push(`_${oneLine(subtitle)}_`);
  for (const b of blocks) {
    switch (b.type) {
      case 'heading':
        out.push(`${'#'.repeat(b.level)} ${oneLine(b.text)}${mdTimestamp(b.timestamp)}`);
        break;
      case 'paragraph':
        out.push(b.provenance === 'ai' ? `> **${t('AI explanation')}:** ${b.text.trim().replace(/\n+/g, '\n> ')}` : b.text.trim());
        break;
      case 'list':
        out.push(b.items.map((item, i) => `${b.ordered ? `${i + 1}.` : '-'} ${oneLine(item.text)}${mdTimestamp(item.timestamp)}`).join('\n'));
        break;
      case 'equation':
        out.push([displayMath(b.latex), b.caption ? `${oneLine(b.caption)}${mdTimestamp(b.timestamp)}` : mdTimestamp(b.timestamp).trim()].filter(Boolean).join('\n\n'));
        break;
      case 'definition':
        out.push(`- **${oneLine(b.term)}** — ${oneLine(b.definition)}${mdTimestamp(b.timestamp)}`);
        break;
      case 'quiz':
        out.push([
          `**${oneLine(b.question)}**${mdTimestamp(b.timestamp)}`,
          b.options.map((o, i) => `${String.fromCharCode(65 + i)}. ${oneLine(o)}`).join('\n'),
          `_${t('Answer')}: ${String.fromCharCode(65 + b.answerIndex)}${b.explanation ? ` — ${oneLine(b.explanation)}` : ''}_`,
        ].join('\n\n'));
        break;
      case 'flashcard':
        out.push(`- **${oneLine(b.front)}** — ${oneLine(b.back)}${mdTimestamp(b.timestamp)}`);
        break;
      case 'callout':
        out.push(`> ${b.tone === 'warning' ? '⚠️ ' : ''}${oneLine(b.text)}`);
        break;
    }
  }
  return `${out.join('\n\n')}\n`;
}

/** Markdown for "Copy notes" (notes only, no practice appendix). */
export function studyNotesMarkdown(entry: StudyEntry, t?: (s: string) => string): string {
  return toStudyPdfDocument(entry, { includePractice: false, t }).markdown;
}
