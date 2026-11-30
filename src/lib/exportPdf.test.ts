import { describe, it, expect } from 'vitest';
import { buildPrintableHtml, escapeHtml, stripClipboardFragmentMarkers, renderMarkdownToHtml, decodeHtmlEntities } from './exportPdf';

const msgs = (assistant: string) => [
  { role: 'user' as const, content: 'आज की खबर <b>bold</b> & more', model_name: null, model: null },
  { role: 'assistant' as const, content: assistant, model_name: 'GPT OSS 120B', model: 'x' },
];

describe('buildPrintableHtml', () => {
  it('renders headings, tables, lists and code as real HTML', async () => {
    const html = await buildPrintableHtml('Today news', msgs('## Highlights\n\n| Topic | Source |\n|---|---|\n| Cricket | [1] |\n\n- one\n- two\n\n```ts\nconst a = 1 < 2;\n```'));
    expect(html).toContain('<title>Today news</title>');
    expect(html).toMatch(/<h2[^>]*>Highlights<\/h2>/);
    expect(html).toContain('<table>');
    expect(html).toContain('<th>Topic</th>');
    expect(html).toContain('<li>one</li>');
    expect(html).toContain('<pre><code class="language-ts">const a = 1 &lt; 2;');
    expect(html).toContain('Solo AI · GPT OSS 120B');
    expect(html).toContain('@page');
  });

  it('keeps Hindi text intact and escapes the user message', async () => {
    const html = await buildPrintableHtml('चैट', msgs('यह **जवाब** है'));
    expect(html).toContain('आज की खबर &lt;b&gt;bold&lt;/b&gt; &amp; more');
    expect(html).toContain('<strong>जवाब</strong>');
    expect(html).toContain('<meta charset="utf-8">');
  });

  it('renders math with KaTeX', async () => {
    const html = await buildPrintableHtml('m', msgs('Energy: $E=mc^2$'));
    expect(html).toContain('class="katex"');
  });

  it('strips scripts and handlers from pasted HTML', async () => {
    const raw = await buildPrintableHtml('x', msgs('<script>alert(1)</script> <img src=x onerror=alert(3)>'));
    expect(raw).not.toMatch(/<script/i);
    expect(raw).not.toMatch(/onerror/i);
  });

  it('strips javascript: URLs from markdown links and images', async () => {
    const links = await buildPrintableHtml('x', msgs('[click](javascript:alert(1))\n\n![i](javascript:alert(2))\n\n[ok](https://example.com)'));
    expect(links).not.toMatch(/href="javascript:/i);
    expect(links).not.toMatch(/src="javascript:/i);
    expect(links).toContain('href="https://example.com"');
  });

  it('keeps pasted HTML formatting from ChatGPT-style copy', async () => {
    const html = await buildPrintableHtml('x', msgs('<p>Hello <b>bold</b> and <em>italic</em></p>'));
    expect(html).toContain('<b>bold</b>');
    expect(html).toContain('<em>italic</em>');
  });

  it('keeps data: image URLs (uploads and diagrams)', async () => {
    const html = await buildPrintableHtml('x', msgs('![diagram](data:image/png;base64,iVBORw0KGgo=)'));
    expect(html).toMatch(/src="data:image\/png;base64,iVBORw0KGgo="/);
  });

  it('renders inline and display math with KaTeX', async () => {
    const html = await buildPrintableHtml('x', msgs('Inline $E=mc^2$ and display $$\\int_0^1 x\\,dx$$'));
    expect(html).toContain('class="katex"');
  });

  it('escapes the title and skips empty or system messages', async () => {
    const html = await buildPrintableHtml('</title><script>x</script>', [
      { role: 'system' as never, content: 'secret', model_name: null, model: null },
      { role: 'assistant', content: '   ', model_name: null, model: null },
    ]);
    expect(html).not.toContain('<script>x');
    expect(html).not.toContain('secret');
    expect(html).not.toContain('class="msg');
  });

  it('escapeHtml covers quotes', () => {
    expect(escapeHtml(`"'<>&`)).toBe('&quot;&#39;&lt;&gt;&amp;');
  });
});

describe('stripClipboardFragmentMarkers', () => {
  it('removes StartFragment and EndFragment markers', () => {
    const html = '<!--StartFragment--><p>Hello</p><!--EndFragment-->';
    expect(stripClipboardFragmentMarkers(html)).toBe('<p>Hello</p>');
  });

  it('removes markers on separate lines and with internal whitespace', () => {
    const html = '<!-- StartFragment -->\n<p>Hello</p>\n<!-- EndFragment -->';
    const result = stripClipboardFragmentMarkers(html);
    expect(result.trim()).toBe('<p>Hello</p>');
    expect(result).not.toContain('StartFragment');
    expect(result).not.toContain('EndFragment');
  });

  it('removes selected-content markers', () => {
    const html = '<!--Start of Selected Content--><p>Hello</p><!--End of Selected Content-->';
    expect(stripClipboardFragmentMarkers(html)).toBe('<p>Hello</p>');
  });

  it('removes markers case-insensitively', () => {
    const html = '<!--STARTFRAGMENT--><p>Hello</p><!--ENDFRAGMENT-->';
    expect(stripClipboardFragmentMarkers(html)).toBe('<p>Hello</p>');
  });

  it('removes malformed unterminated markers without eating content', () => {
    // An unterminated `<!--StartFragment` would otherwise open an HTML
    // comment that swallows the rest of the document.
    const html = '<!--StartFragment<p>Hello</p>';
    expect(stripClipboardFragmentMarkers(html)).toBe('<p>Hello</p>');
  });

  it('removes a marker missing its closing bracket', () => {
    const html = '<!--StartFragment--<p>Hello</p>';
    expect(stripClipboardFragmentMarkers(html)).toBe('<p>Hello</p>');
  });

  it('unwraps content the browser trapped inside a closed marker comment', () => {
    // Chromium auto-closes an unterminated marker comment, trapping the real
    // content inside it: `<!--StartFragment\n<p>Hello</p>-->`.
    const html = '<!--StartFragment\n<p style="font-family: Arial, sans-serif;">Hello</p>-->';
    const result = stripClipboardFragmentMarkers(html);
    expect(result).toContain('<p style="font-family: Arial, sans-serif;">Hello</p>');
    expect(result).not.toContain('StartFragment');
    expect(result).not.toContain('-->');
  });

  it('keeps content containing --> inside a well-formed marker pair', () => {
    const html = '<!--StartFragment-->\n<p>a --> b</p>\n<!--EndFragment-->';
    const result = stripClipboardFragmentMarkers(html);
    expect(result).toContain('a --> b');
  });

  it('leaves content without markers untouched', () => {
    const html = '<p>Hello <b>world</b></p>';
    expect(stripClipboardFragmentMarkers(html)).toBe(html);
  });

  it('does not strip unrelated comments', () => {
    const html = '<!-- a normal comment --><p>Hello</p>';
    expect(stripClipboardFragmentMarkers(html)).toBe(html);
  });
});

describe('fragment markers in the render pipeline', () => {
  it('renders fragment-marker HTML without leaking markers or raw markup', async () => {
    const md = [
      '<!--StartFragment-->',
      '<p style="font-family: Arial, sans-serif; font-size: 14pt;"><strong>Hello</strong> clipboard</p>',
      '<!--EndFragment-->',
    ].join('\n');
    const html = await renderMarkdownToHtml(md);
    expect(html).not.toContain('StartFragment');
    expect(html).not.toContain('EndFragment');
    expect(html).not.toContain('&lt;p');
    expect(html).toContain('<strong>Hello</strong>');
  });

  it('renders a single-line fragment marker payload cleanly', async () => {
    const md = '<!--StartFragment--><p style="font-family: Arial, sans-serif;">Hello</p><!--EndFragment-->';
    const html = await renderMarkdownToHtml(md);
    expect(html).not.toContain('Fragment');
    expect(html).toContain('Hello');
  });

  it('renders malformed unterminated markers without losing content', async () => {
    const md = '<!--StartFragment\n<p style="font-family: Arial, sans-serif;">Hello clipboard</p>';
    const html = await renderMarkdownToHtml(md);
    expect(html).toContain('Hello clipboard');
    expect(html).not.toContain('StartFragment');
  });
});

describe('decodeHtmlEntities', () => {
  it('decodes common named entities', () => {
    expect(decodeHtmlEntities('Research &amp; Development')).toBe('Research & Development');
    expect(decodeHtmlEntities('a &lt; b &gt; c')).toBe('a < b > c');
    expect(decodeHtmlEntities('say &quot;hi&quot;')).toBe('say "hi"');
    expect(decodeHtmlEntities('it&#39;s')).toBe("it's");
    expect(decodeHtmlEntities('a&nbsp;b')).toBe('a b');
  });

  it('decodes numeric entities (decimal and hex)', () => {
    expect(decodeHtmlEntities('&#8212; end')).toBe('— end');
    expect(decodeHtmlEntities('&#x2014; end')).toBe('— end');
  });

  it('leaves unknown entities untouched', () => {
    expect(decodeHtmlEntities('&unknownentity;')).toBe('&unknownentity;');
  });

  it('decodes exactly one pass (no double decoding)', () => {
    expect(decodeHtmlEntities('&amp;lt;')).toBe('&lt;');
  });

  it('leaves a bare ampersand without a semicolon alone', () => {
    expect(decodeHtmlEntities('A & B')).toBe('A & B');
  });
});
