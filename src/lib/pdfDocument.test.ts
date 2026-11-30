/**
 * Unit tests for the PDF pagination planner and page geometry.
 *
 * These verify the core Phase 2.1 correctness property directly: the
 * document is divided into disjoint, contiguous per-page slices, so every
 * region appears exactly once — no overlap, no gap, no duplicated band.
 */
import { describe, expect, it } from 'vitest';
import {
  contentBoxMm,
  planPageSlices,
  PAGE_DIMS_MM,
  deriveTitle,
  buildDocumentBodyHtml,
} from './pdfDocument';

describe('contentBoxMm', () => {
  it('computes the content area from the page size and margin', () => {
    expect(PAGE_DIMS_MM.a4).toEqual({ width: 210, height: 297 });
    expect(PAGE_DIMS_MM.letter).toEqual({ width: 215.9, height: 279.4 });

    const box = contentBoxMm('a4', 16);
    expect(box.pageWidthMm).toBe(210);
    expect(box.pageHeightMm).toBe(297);
    expect(box.marginMm).toBe(16);
    expect(box.contentWidthMm).toBe(210 - 32); // 178
    expect(box.contentHeightMm).toBe(297 - 32); // 265
  });

  it('respects 8mm and 24mm margins explicitly', () => {
    expect(contentBoxMm('a4', 8).contentWidthMm).toBe(194);
    expect(contentBoxMm('a4', 8).contentHeightMm).toBe(281);
    expect(contentBoxMm('a4', 24).contentWidthMm).toBe(162);
    expect(contentBoxMm('a4', 24).contentHeightMm).toBe(249);
    expect(contentBoxMm('letter', 16).contentWidthMm).toBe(215.9 - 32);
    expect(contentBoxMm('letter', 16).contentHeightMm).toBe(279.4 - 32);
  });

  it('supports A3 and Legal page sizes', () => {
    expect(PAGE_DIMS_MM.a3).toEqual({ width: 297, height: 420 });
    expect(PAGE_DIMS_MM.legal).toEqual({ width: 215.9, height: 355.6 });
    expect(contentBoxMm('a3', 16).contentWidthMm).toBe(297 - 32);
    expect(contentBoxMm('a3', 16).contentHeightMm).toBe(420 - 32);
    expect(contentBoxMm('legal', 16).contentWidthMm).toBe(215.9 - 32);
    expect(contentBoxMm('legal', 16).contentHeightMm).toBe(355.6 - 32);
  });
});

describe('planPageSlices', () => {
  /** Assert slices are disjoint, contiguous and exactly cover the document. */
  function assertExactCoverage(slices: ReturnType<typeof planPageSlices>, docHeightPx: number) {
    expect(slices.length).toBeGreaterThan(0);
    expect(slices[0].startPx).toBe(0);
    for (let i = 0; i < slices.length; i++) {
      const s = slices[i];
      expect(s.index).toBe(i + 1);
      expect(s.endPx).toBeGreaterThan(s.startPx);
      if (i > 0) {
        // Contiguous: next slice starts exactly where the previous ended —
        // no overlap, no gap, no duplicated band.
        expect(s.startPx).toBe(slices[i - 1].endPx);
      }
    }
    expect(slices[slices.length - 1].endPx).toBe(docHeightPx);
  }

  it('splits a multi-page document with no overlap, gap or duplication', () => {
    // 2.5 pages of content, no smart boundaries — plain flow.
    const slices = planPageSlices({
      docHeightPx: 2500,
      contentHeightPx: 1000,
      boundariesPx: [],
      blocksPx: [],
    });
    assertExactCoverage(slices, 2500);
    expect(slices.map(s => s.endPx - s.startPx)).toEqual([1000, 1000, 500]);
  });

  it('breaks at a content boundary past 60% of the page span', () => {
    // Content boundary at 700 of a 1000px page → break at 700, not 1000.
    const slices = planPageSlices({
      docHeightPx: 1400,
      contentHeightPx: 1000,
      boundariesPx: [700],
      blocksPx: [],
    });
    assertExactCoverage(slices, 1400);
    expect(slices[0].endPx).toBe(700);
    expect(slices[0].startPx).toBe(0);
    // Second page flows to the end.
    expect(slices[1].endPx).toBe(1400);
  });

  it('ignores boundaries before 60% of the page span (no large blank areas)', () => {
    const slices = planPageSlices({
      docHeightPx: 1000,
      contentHeightPx: 1000,
      boundariesPx: [300, 400],
      blocksPx: [],
    });
    assertExactCoverage(slices, 1000);
    // Neither boundary is past 600 (60% of 1000), so the page is filled.
    expect(slices).toHaveLength(1);
    expect(slices[0].endPx).toBe(1000);
  });

  it('keeps a straddling block whole on the next page', () => {
    // A table starts at 800 (80% down a 1000px page) and extends past the
    // page end → break at 800 so the whole table lands on page 2.
    const slices = planPageSlices({
      docHeightPx: 1800,
      contentHeightPx: 1000,
      boundariesPx: [200, 400, 600],
      blocksPx: [{ top: 800, bottom: 1200 }],
    });
    assertExactCoverage(slices, 1800);
    expect(slices[0].endPx).toBe(800);
    // The table (800–1200) is fully inside page 2 (800–1800).
    const page2 = slices[1];
    expect(page2.startPx).toBe(800);
    expect(page2.endPx).toBe(1800);
  });

  it('breaks at the earliest qualifying straddling block top', () => {
    // Two straddling blocks: one at 700, one at 900. Break at 700 so both
    // fit on the following page.
    const slices = planPageSlices({
      docHeightPx: 2000,
      contentHeightPx: 1000,
      boundariesPx: [300],
      blocksPx: [
        { top: 700, bottom: 1100 },
        { top: 900, bottom: 1300 },
      ],
    });
    assertExactCoverage(slices, 2000);
    expect(slices[0].endPx).toBe(700);
    expect(slices[1].startPx).toBe(700);
    expect(slices[1].endPx).toBe(1700);
    expect(slices[2].startPx).toBe(1700);
    expect(slices[2].endPx).toBe(2000);
  });

  it('does not break for a straddling block starting before 25% of the page', () => {
    // A giant table starting at 100 (10% down) and taller than a page cannot
    // be kept whole — it flows/splits instead of leaving a 90% blank page.
    const slices = planPageSlices({
      docHeightPx: 1000,
      contentHeightPx: 1000,
      boundariesPx: [],
      blocksPx: [{ top: 100, bottom: 2000 }],
    });
    assertExactCoverage(slices, 1000);
    expect(slices).toHaveLength(1);
    expect(slices[0].endPx).toBe(1000);
  });

  it('keeps a straddling block whole when its top is exactly 25% down', () => {
    const slices = planPageSlices({
      docHeightPx: 1500,
      contentHeightPx: 1000,
      boundariesPx: [],
      blocksPx: [{ top: 250, bottom: 1300 }],
    });
    assertExactCoverage(slices, 1500);
    expect(slices[0].endPx).toBe(250);
  });

  it('handles content exactly one page tall', () => {
    const slices = planPageSlices({
      docHeightPx: 1000,
      contentHeightPx: 1000,
      boundariesPx: [500],
      blocksPx: [],
    });
    assertExactCoverage(slices, 1000);
    expect(slices).toHaveLength(1);
  });

  it('handles content shorter than one page', () => {
    const slices = planPageSlices({
      docHeightPx: 400,
      contentHeightPx: 1000,
      boundariesPx: [100, 200],
      blocksPx: [],
    });
    assertExactCoverage(slices, 400);
    expect(slices).toHaveLength(1);
    expect(slices[0].endPx).toBe(400);
  });

  it('never duplicates or drops regions across many pages', () => {
    // A long document with dense boundaries — verify global exact coverage.
    const docHeightPx = 5000;
    const boundariesPx = Array.from({ length: 40 }, (_, i) => 100 + i * 120);
    const blocksPx = [
      { top: 1300, bottom: 1700 },
      { top: 2900, bottom: 3300 },
    ];
    const slices = planPageSlices({
      docHeightPx,
      contentHeightPx: 1000,
      boundariesPx,
      blocksPx,
    });
    assertExactCoverage(slices, docHeightPx);
    // Every slice is a positive-height band, in order.
    for (let i = 1; i < slices.length; i++) {
      expect(slices[i].startPx).toBeGreaterThan(slices[i - 1].startPx);
    }
    // Total coverage equals the document height exactly.
    const total = slices.reduce((sum, s) => sum + (s.endPx - s.startPx), 0);
    expect(total).toBe(docHeightPx);
  });
});

describe('deriveTitle', () => {
  it('uses the first markdown heading when present', () => {
    expect(deriveTitle('## Meeting notes\n\nbody')).toBe('Meeting notes');
  });

  it('falls back to the first non-empty line for plain text', () => {
    expect(deriveTitle('Hello world\nmore')).toBe('Hello world');
  });

  it('strips clipboard fragment markers from the title', () => {
    const md = '<!--StartFragment--><p style="font-family: Arial, sans-serif;">Hello clipboard</p><!--EndFragment-->';
    const title = deriveTitle(md);
    expect(title).not.toContain('StartFragment');
    expect(title).not.toContain('EndFragment');
    expect(title).not.toContain('<');
    expect(title).toContain('Hello clipboard');
  });

  it('strips HTML tags so pasted markup never becomes the title', () => {
    const title = deriveTitle('<p style="font-family: Arial, sans-serif; font-size: 14pt;"><strong>Hello</strong> clipboard</p>');
    expect(title).not.toContain('<');
    expect(title).not.toContain('>');
    expect(title).toContain('Hello');
    expect(title).toContain('clipboard');
  });

  it('falls back when the content is only markup', () => {
    expect(deriveTitle('<!--StartFragment--><!--EndFragment-->')).toBe('Document');
  });

  it('returns the fallback for empty input', () => {
    expect(deriveTitle('')).toBe('Document');
    expect(deriveTitle('   ')).toBe('Document');
  });

  it('ACCEPTANCE: derives the first HTML heading, not a tag-stripped concatenation', () => {
    // The exact acceptance-test document: one-line pasted HTML. The old
    // implementation stripped tags with no separator and produced
    // "SOLO AI V2 · PDF STUDIO ACCEPTANCE TESTQuarterly Research &amp; Product ReportTe".
    const doc = '<h1>SOLO AI V2 · PDF STUDIO ACCEPTANCE TEST</h1><h2>Quarterly Research &amp; Product Report</h2><p>Test body content.</p>';
    const title = deriveTitle(doc);
    expect(title).toBe('SOLO AI V2 · PDF STUDIO ACCEPTANCE TEST');
    expect(title).not.toContain('Quarterly');
    expect(title).not.toContain('&amp;');
    expect(title).not.toContain('Te');
  });

  it('ACCEPTANCE: decodes HTML entities in the derived title', () => {
    const title = deriveTitle('# Research &amp; Development\n\nbody');
    expect(title).toBe('Research & Development');
    expect(title).not.toContain('&amp;');
  });

  it('decodes numeric entities in the derived title', () => {
    const title = deriveTitle('# Section &#39;A&#39; &amp; &#8212; Part&#x27;B&#x27;');
    expect(title).toContain('Section \'A\' & — Part\'B\'');
  });

  it('keeps adjacent elements separated when falling back to the first line', () => {
    const title = deriveTitle('<p>Hello</p><p>World</p>');
    expect(title).toBe('Hello World');
  });

  it('truncates on a word boundary, never mid-word', () => {
    const long = 'word '.repeat(30).trim(); // 145 chars
    const title = deriveTitle(`# ${long}`);
    expect(title.length).toBeLessThanOrEqual(80);
    expect(title).toMatch(/^word( word)*$/);
    expect(title.endsWith('Te')).toBe(false);
  });
});

describe('buildDocumentBodyHtml title de-duplication', () => {
  const template = (title: string) =>
    ({ page: 'a4' as const, margin: 16, font: 'sans' as const, accent: '#4f46e5', title });

  it('removes a leading H1 that repeats the title', async () => {
    const html = await buildDocumentBodyHtml('# Quarterly Research & Product Report\n\nBody paragraph.', template('Quarterly Research & Product Report'));
    expect(html).toContain('<h1 class="doc-title">Quarterly Research &amp; Product Report</h1>');
    // The body heading is gone — the title appears exactly once.
    expect(html).not.toContain('<h1>Quarterly Research &amp; Product Report</h1>');
    expect(html).toContain('Body paragraph.');
  });

  it('keeps a different first heading', async () => {
    const html = await buildDocumentBodyHtml('# Actual Heading\n\nBody.', template('Some Title'));
    expect(html).toContain('<h1 class="doc-title">Some Title</h1>');
    expect(html).toContain('<h1>Actual Heading</h1>');
  });

  it('does not de-duplicate a heading whose text only partially matches the title', async () => {
    const html = await buildDocumentBodyHtml('# Quarterly Report\n\nBody.', template('Quarterly Research Report'));
    expect(html).toContain('<h1>Quarterly Report</h1>');
  });
});
