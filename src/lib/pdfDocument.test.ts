/**
 * Unit tests for the print-first PDF document pipeline.
 *
 * Covers page geometry, title derivation and title de-duplication — the
 * behaviors that survive the print-only export path (the rasterized
 * download pipeline was removed in favor of the browser print engine).
 */
import { describe, expect, it } from 'vitest';
import {
  PAGE_DIMS_MM,
  buildDocumentCss,
  deriveTitle,
  buildDocumentBodyHtml,
  pageDimsMm,
} from './pdfDocument';

describe('page geometry', () => {
  it('uses custom physical dimensions in portrait and landscape orientation', () => {
    expect(pageDimsMm('custom', 'portrait', { width: 180, height: 250 })).toEqual({ width: 180, height: 250 });
    expect(pageDimsMm('custom', 'landscape', { width: 180, height: 250 })).toEqual({ width: 250, height: 180 });
  });

  it('clamps custom dimensions to safe physical bounds', () => {
    expect(pageDimsMm('custom', 'portrait', { width: 20, height: 5000 })).toEqual({ width: 100, height: 1000 });
  });

  it('exposes physical page dimensions in millimetres', () => {
    expect(PAGE_DIMS_MM.a4).toEqual({ width: 210, height: 297 });
    expect(PAGE_DIMS_MM.letter).toEqual({ width: 215.9, height: 279.4 });
    expect(PAGE_DIMS_MM.a3).toEqual({ width: 297, height: 420 });
    expect(PAGE_DIMS_MM.legal).toEqual({ width: 215.9, height: 355.6 });
  });
});

describe('print page layout', () => {
  const base = { page: 'a4' as const, margin: 16, font: 'sans' as const, accent: '#4f46e5' };

  it('suppresses browser headers and footers while preserving the selected content margin', () => {
    const css = buildDocumentCss(base);
    expect(css).toContain('@page { size: A4; margin: 0; }');
    expect(css).toContain('@media print');
    expect(css).toContain('.doc {');
    expect(css).toContain('padding: 16mm;');
    expect(css).toContain('-webkit-box-decoration-break: clone;');
    expect(css).toContain('box-decoration-break: clone;');
  });

  it('keeps display math overflow visible so wide equations are not silently clipped', () => {
    const css = buildDocumentCss(base);
    expect(css).toContain('.katex-display { margin: 8pt 0; }');
    expect(css).not.toMatch(/\.katex-display[^}]*overflow:\s*hidden/i);
  });

  it('prints exact custom dimensions and respects landscape orientation', () => {
    const portrait = buildDocumentCss({ ...base, page: 'custom', widthMm: 180, heightMm: 250 });
    expect(portrait).toContain('@page { size: 180mm 250mm; margin: 0; }');

    const landscape = buildDocumentCss({ ...base, page: 'custom', widthMm: 180, heightMm: 250, orientation: 'landscape' });
    expect(landscape).toContain('@page { size: 250mm 180mm; margin: 0; }');
  });

  it('keeps the selected page size and orientation with zero browser margins', () => {
    const css = buildDocumentCss({ ...base, page: 'letter', margin: 24, orientation: 'landscape' });
    expect(css).toContain('@page { size: 8.5in 11in landscape; margin: 0; }');
    expect(css).toContain('padding: 24mm;');
  });
});

describe('deriveTitle', () => {
  it('derives the first markdown heading', () => {
    expect(deriveTitle('# Quarterly Report\n\nBody text.')).toBe('Quarterly Report');
  });

  it('strips clipboard fragment markers from the title', () => {
    expect(deriveTitle('<!--StartFragment--># Clean Title\n\nBody.')).toBe('Clean Title');
  });

  it('strips HTML tags so pasted markup never becomes the title', () => {
    expect(deriveTitle('<h2>Tagged Title</h2>\n\nBody.')).toBe('Tagged Title');
  });

  it('falls back when the content is only markup', () => {
    expect(deriveTitle('<!--StartFragment--><!--EndFragment-->', 'Fallback')).toBe('Fallback');
  });

  it('returns the fallback for empty input', () => {
    expect(deriveTitle('', 'Document')).toBe('Document');
    expect(deriveTitle('   ', 'Document')).toBe('Document');
  });

  it('ACCEPTANCE: derives the first HTML heading, not a tag-stripped concatenation', () => {
    const md = '<h1>First Heading</h1>\n\n<p>Second block</p>';
    expect(deriveTitle(md)).toBe('First Heading');
  });

  it('ACCEPTANCE: decodes HTML entities in the derived title', () => {
    expect(deriveTitle('# Research &amp; Development')).toBe('Research & Development');
  });

  it('decodes numeric entities in the derived title', () => {
    expect(deriveTitle('# Report &#39;Q1&#39;')).toBe("Report 'Q1'");
  });

  it('keeps adjacent elements separated when falling back to the first line', () => {
    // Two adjacent inline elements must not concatenate without separation.
    expect(deriveTitle('<strong>Bold</strong><em>Italic</em>\n\nBody.')).toBe('Bold Italic');
  });

  it('ignores markdown headings inside fenced code when deriving the title', () => {
    const source = [
      '```markdown',
      '# Example Heading',
      '```',
      '',
      '# Actual Document Title',
      '',
      'Body text.',
    ].join('\n');
    expect(deriveTitle(source)).toBe('Actual Document Title');
  });

  it('ignores indented code headings before the actual document heading', () => {
    const source = [
      '    # Code Sample Heading',
      '',
      '# Actual Document Title',
      '',
      'Body text.',
    ].join('\n');
    expect(deriveTitle(source)).toBe('Actual Document Title');
  });

  it('ignores fake headings inside HTML comments, scripts, styles and inline code', () => {
    const source = [
      '<!-- <h1>Commented Heading</h1> -->',
      '<script>const sample = "<h1>Script Heading</h1>";</script>',
      '<style>/* <h1>Style Heading</h1> */</style>',
      '<code><h1>Inline Code Heading</h1></code>',
      '<h2>Actual Document Title</h2>',
    ].join('\n');
    expect(deriveTitle(source)).toBe('Actual Document Title');
  });

  it('ignores HTML headings inside preformatted code samples', () => {
    const source = '<pre><code><h1>Example Heading</h1></code></pre>\n<h2>Actual Document Title</h2>';
    expect(deriveTitle(source)).toBe('Actual Document Title');
  });

  it('truncates on a word boundary, never mid-word', () => {
    const long = 'Word '.repeat(40).trim();
    const title = deriveTitle(`# ${long}`);
    expect(title.endsWith(' ')).toBe(false);
    expect(title.split(' ').length).toBeLessThanOrEqual(80);
    expect(long.startsWith(title)).toBe(true);
  });
});

describe('buildDocumentBodyHtml preserves Markdown indentation', () => {
  it('keeps a leading indented code block as code instead of trimming it into prose', async () => {
    const html = await buildDocumentBodyHtml('    const value = 1;\n    console.log(value);\n', {
      page: 'a4', margin: 16, font: 'sans', accent: '#4f46e5', title: 'Code Sample',
    });
    expect(html).toContain('<pre><code');
    expect(html).toContain('const value = 1;');
    expect(html).toContain('console.log(value);');
  });
});

describe('buildDocumentBodyHtml title de-duplication', () => {
  it('removes a leading H1 that repeats the title', async () => {
    const html = await buildDocumentBodyHtml('# Same Title\n\nBody text.', {
      page: 'a4', margin: 16, font: 'sans', accent: '#4f46e5', title: 'Same Title',
    });
    // The document title appears once (in .doc-title); the body H1 is dropped.
    const titleCount = (html.match(/Same Title/g) || []).length;
    expect(titleCount).toBe(1);
    expect(html).toContain('Body text.');
  });

  it('removes a duplicate title heading nested inside pasted HTML containers', async () => {
    const source = '<div class="report"><div class="content"><h1>Research &amp; Development</h1><p>Intro paragraph.</p><h2>Quarterly Overview</h2></div></div>';
    const html = await buildDocumentBodyHtml(source, {
      page: 'a4', margin: 16, font: 'sans', accent: '#4f46e5', title: 'Research & Development',
    });

    expect(html).toContain('<h1 class="doc-title">Research &amp; Development</h1>');
    expect(html.match(/Research &amp; Development/g)).toHaveLength(1);
    expect(html.match(/<h1\b/g) ?? []).toHaveLength(1);
    expect(html).toContain('Intro paragraph.');
    expect(html).toContain('<h2>Quarterly Overview</h2>');
  });

  it('skips empty rich-HTML spacer paragraphs before a duplicate title heading', async () => {
    const source = '<div class="report"><p><br></p><p> &nbsp; </p><h1>Research &amp; Development</h1><p>Intro paragraph.</p></div>';
    const html = await buildDocumentBodyHtml(source, {
      page: 'a4', margin: 16, font: 'sans', accent: '#4f46e5', title: 'Research & Development',
    });

    expect(html.match(/Research &amp; Development/g)).toHaveLength(1);
    expect(html.match(/<h1\b/g) ?? []).toHaveLength(1);
    expect(html).toContain('Intro paragraph.');
  });

  it('does not remove a matching heading when meaningful body text comes first', async () => {
    const source = '<div class="report"><p>Intro before the title heading.</p><h1>Research &amp; Development</h1></div>';
    const html = await buildDocumentBodyHtml(source, {
      page: 'a4', margin: 16, font: 'sans', accent: '#4f46e5', title: 'Research & Development',
    });

    expect(html).toContain('Intro before the title heading.');
    expect(html.match(/<h1\b/g) ?? []).toHaveLength(2);
  });

  it('keeps a different first heading inside pasted HTML containers', async () => {
    const source = '<div class="report"><h1>Chapter One</h1><p>Body text.</p></div>';
    const html = await buildDocumentBodyHtml(source, {
      page: 'a4', margin: 16, font: 'sans', accent: '#4f46e5', title: 'Project Report',
    });

    expect(html).toContain('<h1>Chapter One</h1>');
    expect(html).toContain('Project Report');
  });

  it('keeps a different first heading', async () => {
    const html = await buildDocumentBodyHtml('# Different Heading\n\nBody text.', {
      page: 'a4', margin: 16, font: 'sans', accent: '#4f46e5', title: 'Doc Title',
    });
    expect(html).toContain('Different Heading');
    expect(html).toContain('Doc Title');
  });

  it('does not de-duplicate a heading whose text only partially matches the title', async () => {
    const html = await buildDocumentBodyHtml('# Report Overview\n\nBody.', {
      page: 'a4', margin: 16, font: 'sans', accent: '#4f46e5', title: 'Report',
    });
    expect(html).toContain('Report Overview');
  });
});
