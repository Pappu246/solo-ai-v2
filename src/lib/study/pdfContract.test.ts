import { describe, expect, it, vi } from 'vitest';

vi.mock('../supabase', () => ({ SUPABASE_URL: 'https://x.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'pk', supabase: { auth: { getSession: vi.fn() } } }));

import { blocksToMarkdown, displayMath, formatClock, studyNotesMarkdown, toStudyPdfDocument } from './pdfContract';
import type { StudyEntry } from './types';

function entry(overrides: Partial<StudyEntry> = {}): StudyEntry {
  return {
    version: 2, key: 'dQw4w9WgXcQ:english', videoId: 'dQw4w9WgXcQ', title: 'Physics lecture', language: 'English',
    createdAt: 0, updatedAt: Date.UTC(2026, 11, 1),
    guide: {
      title: 'Newtonian mechanics', mainTopic: 'Forces and motion', overview: 'How forces change motion.', revisionSummary: ['F = ma', 'Inertia'], synthesis: 'model',
      sections: [{ id: 's-0-0', heading: 'Second law', timestamp: 125, points: ['Force equals mass times acceleration', 'Units are newtons'], explanation: 'Think of pushing a cart.', examples: ['A 2 kg cart'], chunkIndexes: [0] }],
      definitions: [{ term: 'Inertia', definition: 'resistance to change in motion', timestamp: 3725, chunkIndex: 0 }],
      keyConcepts: [{ text: 'Net force', timestamp: 130, chunkIndex: 0 }],
      facts: [{ text: 'g ≈ 9.8 m/s²', timestamp: null, chunkIndex: 0 }],
      formulas: [{ latex: '\\[ F = ma \\]', meaning: 'Newton II', timestamp: 140, chunkIndex: 0 }],
      quiz: [{ question: 'Unit of force?', options: ['joule', 'newton'], answerIndex: 1, explanation: 'SI unit', timestamp: 150 }],
      flashcards: [{ front: 'F', back: 'ma', timestamp: null }],
    },
    coverage: {
      status: 'complete', source: 'youtube', timed: true, totalSegments: 10, processedSegments: 10, totalChunks: 1, processedChunks: 1,
      failedChunks: [], missingRanges: [], transcriptStart: 0, transcriptEnd: 4000, videoDuration: 4000, captionKind: 'manual', captionLanguage: 'en',
    },
    chunks: [], input: { url: 'dQw4w9WgXcQ' },
    ...overrides,
  };
}

describe('PDF Studio contract', () => {
  it('formats clocks with hours when needed', () => {
    expect(formatClock(5)).toBe('0:05');
    expect(formatClock(125)).toBe('2:05');
    expect(formatClock(3725)).toBe('1:02:05');
  });

  it('produces a versioned structured document preserving headings, lists, equations and timestamps', () => {
    const doc = toStudyPdfDocument(entry(), { now: new Date(Date.UTC(2026, 11, 1)) });
    expect(doc.contract).toBe('solo-ai/study-notes');
    expect(doc.version).toBe(1);
    expect(doc.source).toEqual({ kind: 'youtube', videoId: 'dQw4w9WgXcQ', url: 'https://youtu.be/dQw4w9WgXcQ' });
    expect(doc.generatedAt).toBe('2026-12-01T00:00:00.000Z');
    const heading = doc.blocks.find((b) => b.type === 'heading' && b.text === 'Second law');
    expect(heading).toMatchObject({ level: 3, anchor: 's-0-0', timestamp: { seconds: 125, label: '2:05', url: 'https://youtu.be/dQw4w9WgXcQ?t=125' } });
    expect(doc.blocks).toContainEqual({ type: 'list', ordered: false, items: [{ text: 'Force equals mass times acceleration' }, { text: 'Units are newtons' }], provenance: 'transcript' });
    expect(doc.blocks).toContainEqual({ type: 'paragraph', text: 'Think of pushing a cart.', provenance: 'ai' });
    expect(doc.blocks.find((b) => b.type === 'equation')).toMatchObject({ latex: '\\[ F = ma \\]', display: true, caption: 'Newton II' });
    expect(doc.blocks.find((b) => b.type === 'quiz')).toMatchObject({ answerIndex: 1 });
  });

  it('serializes to editable Markdown with display math and timestamp links', () => {
    const md = toStudyPdfDocument(entry()).markdown;
    expect(md.startsWith('# Newtonian mechanics\n')).toBe(true);
    expect(md).toContain('### Second law [2:05](https://youtu.be/dQw4w9WgXcQ?t=125)');
    expect(md).toContain('- Force equals mass times acceleration\n- Units are newtons');
    expect(md).toContain('$$\nF = ma\n$$');
    expect(md).toContain('- **Inertia** — resistance to change in motion [1:02:05](https://youtu.be/dQw4w9WgXcQ?t=3725)');
    expect(md).toContain('> **AI explanation:** Think of pushing a cart.');
    expect(md).toContain('1. F = ma\n2. Inertia');
    expect(md).toContain('_Answer: B — SI unit_');
    expect(md).not.toContain('undefined');
  });

  it('states partial coverage in the document', () => {
    const partial = entry({ coverage: { ...entry().coverage, status: 'partial', processedSegments: 6 } });
    const doc = toStudyPdfDocument(partial);
    expect(doc.blocks[0]).toMatchObject({ type: 'callout', tone: 'warning' });
    expect(doc.markdown).toContain('Partial coverage: 6/10');
  });

  it('omits timestamps for untimed imports and links nowhere without a video', () => {
    const imported = entry({ videoId: null, coverage: { ...entry().coverage, source: 'import', timed: false } });
    const md = toStudyPdfDocument(imported).markdown;
    expect(md).not.toMatch(/youtu\.be/);
    expect(md).not.toMatch(/\[\d+:\d\d\]/);
    const timedImport = entry({ videoId: null, coverage: { ...entry().coverage, source: 'import', timed: true } });
    expect(toStudyPdfDocument(timedImport).markdown).toContain('### Second law (2:05)');
  });

  it('copy-notes markdown excludes the practice appendix', () => {
    const md = studyNotesMarkdown(entry());
    expect(md).not.toContain('Unit of force?');
    expect(md).toContain('## Revision summary');
  });

  it('normalizes math delimiters', () => {
    expect(displayMath('$x^2$')).toBe('$$\nx^2\n$$');
    expect(displayMath('$$E=mc^2$$')).toBe('$$\nE=mc^2\n$$');
    expect(displayMath('\\[a+b\\]')).toBe('$$\na+b\n$$');
  });

  it('keeps multi-line model text from breaking list structure', () => {
    const md = blocksToMarkdown('T', '', [{ type: 'list', ordered: false, items: [{ text: 'line one\n# not a heading' }], provenance: 'transcript' }]);
    expect(md).toContain('- line one # not a heading');
  });
});
