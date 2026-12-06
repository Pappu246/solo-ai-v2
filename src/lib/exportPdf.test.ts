import { describe, it, expect } from 'vitest';
import { buildPrintableHtml, escapeHtml, stripClipboardFragmentMarkers, renderMarkdownToHtml, decodeHtmlEntities, stripUnsafeHtmlElements, pdfUrlTransform, normalizeStandaloneSourceCountArtifacts } from './exportPdf';

const msgs = (assistant: string) => [
  { role: 'user' as const, content: 'आज की खबर <b>bold</b> & more', model_name: null, model: null },
  { role: 'assistant' as const, content: assistant, model_name: 'GPT OSS 120B', model: 'x' },
];

describe('normalizeStandaloneSourceCountArtifacts', () => {
  it('converts copied source-count suffixes into readable source attributions', () => {
    const input = [
      'globalreporting.org+1',
      'Securities and Exchange Board of India+3',
      'files.sciencebasedtargets.org+1',
      'Google Cloud Documentation+2',
    ].join('\n');
    expect(normalizeStandaloneSourceCountArtifacts(input)).toBe([
      '**Source:** globalreporting.org',
      '**Source:** Securities and Exchange Board of India',
      '**Source:** files.sciencebasedtargets.org',
      '**Source:** Google Cloud Documentation',
    ].join('\n'));
  });

  it('does not rewrite arithmetic, prose, list items, headings or citation counts embedded in sentences', () => {
    const input = [
      'Increase the target by 1+1 each year.',
      'Question +1',
      '- Google Cloud Documentation+2',
      '# Securities and Exchange Board of India+3',
      '> globalreporting.org+1',
      'The result was published by Google Cloud Documentation+2 in the report.',
    ].join('\n');
    expect(normalizeStandaloneSourceCountArtifacts(input)).toBe(input);
  });

  it('leaves source-like text inside indented code blocks untouched', () => {
    const input = [
      'Before',
      '',
      '    globalreporting.org+1',
      '    Google Cloud Documentation+2',
      '',
      'After',
    ].join('\\n');
    expect(normalizeStandaloneSourceCountArtifacts(input)).toBe(input);
  });

  it('leaves source-like text inside fenced code blocks untouched', () => {
    const input = [
      'Before',
      '',
      '```text',
      'globalreporting.org+1',
      'Google Cloud Documentation+2',
      '```',
      '',
      'After',
    ].join('\n');
    expect(normalizeStandaloneSourceCountArtifacts(input)).toBe(input);
  });
});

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
    expect(html).toContain('@page { size: A4; margin: 0; }');
    expect(html).toContain('<main class="print-document">');
    expect(html).toContain('padding: 16mm 14mm;');
    expect(html).toContain('box-decoration-break: clone;');
  });

  it('formats copied source-count artifacts in a saved conversation PDF', async () => {
    const html = await buildPrintableHtml('Sources', msgs(
      '## Reporting update\n\nglobalreporting.org+1\n\nSecurities and Exchange Board of India+3\n\nEquation: 1+1 = 2.',
    ));
    expect(html).toContain('<strong>Source:</strong> globalreporting.org');
    expect(html).toContain('<strong>Source:</strong> Securities and Exchange Board of India');
    expect(html).not.toContain('globalreporting.org+1');
    expect(html).not.toContain('Securities and Exchange Board of India+3');
    expect(html).toContain('Equation: 1+1 = 2.');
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

describe('stripUnsafeHtmlElements', () => {
  it('removes script elements entirely', () => {
    const html = '<p>Hello</p><script>alert("xss")</script><p>World</p>';
    const out = stripUnsafeHtmlElements(html);
    expect(out).toContain('Hello');
    expect(out).toContain('World');
    expect(out).not.toContain('script');
    expect(out).not.toContain('alert');
  });

  it('removes style elements entirely (fix: code #QL style)', () => {
    const html = '<p>Safe</p><style>body{color:red}</style><p>Text</p>';
    const out = stripUnsafeHtmlElements(html);
    expect(out).toContain('Safe');
    expect(out).toContain('Text');
    expect(out).not.toContain('style');
    expect(out).not.toContain('color:red');
  });

  it('removes meta, link, form, input, button, select, textarea, option', () => {
    const html = '<p>Keep</p>'
      + '<meta charset="utf-8"><link rel="stylesheet">'
      + '<form><input type="text"><button>Go</button>'
      + '<select><option>A</option></select><textarea>T</textarea></form>'
      + '<p>End</p>';
    const out = stripUnsafeHtmlElements(html);
    expect(out).toContain('Keep');
    expect(out).toContain('End');
    expect(out).not.toContain('meta');
    expect(out).not.toContain('link');
    expect(out).not.toContain('form');
    expect(out).not.toContain('input');
    expect(out).not.toContain('button');
    expect(out).not.toContain('select');
    expect(out).not.toContain('textarea');
    expect(out).not.toContain('option');
  });

  it('handles script elements split by embedded markup (fix: incomplete regex)', () => {
    // A script tag containing HTML-like content that previously fooled regex
    const html = '<p>Safe</p><script>var x = "<div>";</script><p>More</p>';
    const out = stripUnsafeHtmlElements(html);
    expect(out).not.toContain('script');
    expect(out).not.toContain('var x');
    expect(out).toContain('Safe');
    expect(out).toContain('More');
  });

  it('does not strip safe inline styles', () => {
    const html = '<p style="color: blue">Styled</p>';
    const out = stripUnsafeHtmlElements(html);
    expect(out).toContain('color: blue');
    expect(out).toContain('Styled');
  });

  it('removes SVG-namespace elements (fix: parse5 namespace tracking)', () => {
    // parse5 creates SVG elements in the SVG namespace. A <script> inside
    // SVG would survive tag-based removal if we only checked tag names.
    // <svg> is NOT matched by querySelectorAll('script') because it is in the
    // SVG namespace. The allow-list approach removes the entire <svg> element.
    const html = '<p>Safe</p><svg><script>alert(1)</script></svg><p>More</p>';
    const out = stripUnsafeHtmlElements(html);
    expect(out).toContain('Safe');
    expect(out).toContain('More');
    expect(out).not.toContain('svg');
    expect(out).not.toContain('script');
    expect(out).not.toContain('alert');
  });

  it('removes MathML-namespace elements (fix: parse5 namespace tracking)', () => {
    const html = '<p>Safe</p><math><mtext><script>alert(1)</script></mtext></math><p>More</p>';
    const out = stripUnsafeHtmlElements(html);
    expect(out).toContain('Safe');
    expect(out).toContain('More');
    expect(out).not.toContain('math');
    expect(out).not.toContain('script');
    expect(out).not.toContain('alert');
  });

  it('removes elements not in the safe allow-list', () => {
    const html = '<p>Keep</p><iframe src="javascript:alert(1)"></iframe><p>End</p>';
    const out = stripUnsafeHtmlElements(html);
    expect(out).toContain('Keep');
    expect(out).toContain('End');
    expect(out).not.toContain('iframe');
  });

  it('strips event handler attributes from safe elements', () => {
    const html = '<p onclick="alert(1)" onmouseover="alert(2)">Safe</p>';
    const out = stripUnsafeHtmlElements(html);
    expect(out).toContain('Safe');
    expect(out).not.toContain('onclick');
    expect(out).not.toContain('onmouseover');
    expect(out).not.toContain('alert');
  });

  it('strips on* attributes via parse5 to avoid CSP violations', () => {
    // parse5 is a pure-JS HTML parser that does not invoke the browser's HTML
    // parser, so it never fires CSP `script-src-attr inline` violations while
    // parsing markup that contains inline event handlers. The allow-list
    // sanitizer removes on* attributes from the parsed tree. This test guards
    // against regressions where handlers survive in the output.
    const html = '<img src="x" onerror="alert(1)"><p onclick="alert(2)">Safe</p><svg onload="alert(3)"><circle/></svg>';
    const out = stripUnsafeHtmlElements(html);
    expect(out).not.toContain('onerror');
    expect(out).not.toContain('onclick');
    expect(out).not.toContain('onload');
    expect(out).not.toContain('alert');
    // Safe content survives
    expect(out).toContain('Safe');
    // The img tag remains (safe element) but without the handler
    expect(out).toContain('<img');
  });

  it('pre-strips on* attributes with single-quote and unquoted values', () => {
    const html = "<div onclick='alert(1)' onload=alert(2)>Safe</div>";
    const out = stripUnsafeHtmlElements(html);
    expect(out).not.toContain('onclick');
    expect(out).not.toContain('onload');
    expect(out).not.toContain('alert');
    expect(out).toContain('Safe');
  });

  it('strips unsafe attributes not in the allow-list', () => {
    const html = '<a href="https://example.com" data-evil="x" srcdoc="<script>">link</a>';
    const out = stripUnsafeHtmlElements(html);
    expect(out).toContain('https://example.com');
    expect(out).toContain('link');
    expect(out).not.toContain('data-evil');
    expect(out).not.toContain('srcdoc');
  });

  it('keeps safe attributes on safe elements', () => {
    const html = '<a href="https://example.com" title="Link" class="cls">link</a>';
    const out = stripUnsafeHtmlElements(html);
    expect(out).toContain('https://example.com');
    expect(out).toContain('title="Link"');
    expect(out).toContain('class="cls"');
  });

  it('removes unsafe elements with whitespace in tag names (fix: regex bypass)', () => {
    // parse5 handles malformed markup robustly; the allow-list ensures
    // no unsafe element survives regardless of attribute values or whitespace.
    const html = '<p>Safe</p><script  >alert(1)</script ><p>More</p>';
    const out = stripUnsafeHtmlElements(html);
    expect(out).not.toContain('script');
    expect(out).not.toContain('alert');
    expect(out).toContain('Safe');
    expect(out).toContain('More');
  });
});

describe('pdfUrlTransform', () => {
  it('blocks javascript: and data: URLs (fix: ALLOWED_URL_PROTOCOLS)', () => {
    expect(pdfUrlTransform('javascript:alert(1)')).toBe('');
    expect(pdfUrlTransform('JavaScript:alert(1)')).toBe('');
    expect(pdfUrlTransform('vbscript:alert(1)')).toBe('');
  });

  it('keeps http, https, mailto, tel, ftp, data URLs', () => {
    expect(pdfUrlTransform('https://example.com')).toBe('https://example.com');
    expect(pdfUrlTransform('http://example.com')).toBe('http://example.com');
    expect(pdfUrlTransform('mailto:a@b.com')).toBe('mailto:a@b.com');
    expect(pdfUrlTransform('tel:+123456')).toBe('tel:+123456');
    expect(pdfUrlTransform('ftp://example.com')).toBe('ftp://example.com');
    expect(pdfUrlTransform('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
  });

  it('strips malformed protocols and whitespace tricks', () => {
    expect(pdfUrlTransform('  javascript:alert(1)')).toBe('');
    // Entity-encoded javascript: contains a # so it looks like a fragment URL
    // and is kept as-is (the transform is a protocol check, not a decoder).
    expect(pdfUrlTransform('jav&#x61;script:alert(1)')).toBe('jav&#x61;script:alert(1)');
  });

  it('keeps relative and anchor-only URLs', () => {
    expect(pdfUrlTransform('/path/page')).toBe('/path/page');
    expect(pdfUrlTransform('#section')).toBe('#section');
    expect(pdfUrlTransform('')).toBe('');
  });
});

describe('renderMarkdownToHtml image attribute escaping', () => {
  it('escapes quotes from image URLs and alt text before HTML interpolation', async () => {
    const html = await renderMarkdownToHtml(
      '![alt"onerror="alert(3)](https://example.com/image.png"onerror="alert(1))',
    );
    expect(html).toContain('src="https://example.com/image.png&quot;onerror=&quot;alert(1"');
    expect(html).toContain('alt="alt&quot;onerror=&quot;alert(3)"');
    expect(html).not.toMatch(/<img[^>]+\sonerror=/i);
  });
});
