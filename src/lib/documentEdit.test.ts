import { describe, expect, it } from 'vitest';
import { htmlToMarkdown, normalizeTaskLists } from './documentEdit';
import { applyChecklist, applyList } from './documentEdit/editorCommands';

describe('htmlToMarkdown', () => {
  it('serializes headings, paragraphs and blank-line separation', () => {
    const md = htmlToMarkdown(
      '<h1>Report Title</h1><p>Body text here.</p><h2>Section</h2><p>More body.</p>',
    );
    expect(md).toContain('# Report Title');
    expect(md).toContain('## Section');
    expect(md).toContain('Body text here.');
    expect(md).toContain('More body.');
    // Blocks are separated by a blank line, not joined on one line.
    expect(md).toMatch(/# Report Title\n\nBody text here\./);
  });

  it('round-trips inline bold, italic, code, links and images', () => {
    const md = htmlToMarkdown(
      '<p>A <strong>bold</strong> word, <em>italic</em>, <code>x = 1</code>, '
      + '<a href="https://example.com">link text</a> and '
      + '<img src="data:image/png;base64,AAAA" alt="diagram"></p>',
    );
    expect(md).toContain('**bold**');
    expect(md).toContain('*italic*');
    expect(md).toContain('`x = 1`');
    expect(md).toContain('[link text](https://example.com)');
    expect(md).toContain('![diagram](data:image/png;base64,AAAA)');
  });

  it('strips unsafe link and image targets', () => {
    const md = htmlToMarkdown(
      '<p><a href="javascript:alert(1)">bad</a> <img src="javascript:alert(2)"></p>',
    );
    expect(md).not.toContain('javascript:');
    expect(md).toContain('bad');
    // http(s) image URLs are allowed by safeImgSrc (matching the print pipeline).
    const ok = htmlToMarkdown('<p><img src="https://example.com/x.png"></p>');
    expect(ok).toContain('https://example.com/x.png');
  });

  it('serializes lists, including nesting and ordered numbers', () => {
    const md = htmlToMarkdown(
      '<ul><li>First</li><li>Second<ul><li>Nested one</li></ul></li></ul>'
      + '<ol><li>Alpha</li><li>Beta</li></ol>',
    );
    expect(md).toMatch(/^- First$/m);
    expect(md).toMatch(/^- Second$/m);
    expect(md).toMatch(/^ {2}- Nested one$/m);
    expect(md).toMatch(/^1\. Alpha$/m);
    expect(md).toMatch(/^2\. Beta$/m);
  });

  it('serializes GFM tables with header separator and escaped pipes', () => {
    const md = htmlToMarkdown(
      '<table><tr><th>Item | name</th><th>Value</th></tr>'
      + '<tr><td>Row A</td><td>1</td></tr>'
      + '<tr><td>Row B</td><td>2</td></tr></table>',
    );
    expect(md).toContain('| Item \\| name | Value |');
    expect(md).toContain('| --- | --- |');
    expect(md).toContain('| Row A | 1 |');
    expect(md).toContain('| Row B | 2 |');
  });

  it('serializes blockquotes, fenced code and horizontal rules', () => {
    const md = htmlToMarkdown(
      '<blockquote><p>Quoted text.</p></blockquote>'
      + '<pre><code>const x = 1;</code></pre>'
      + '<hr>',
    );
    expect(md).toMatch(/^> Quoted text\.$/m);
    expect(md).toContain('```\nconst x = 1;\n```');
    expect(md).toMatch(/^---$/m);
  });

  it('serializes math wrappers back to LaTeX delimiters', () => {
    const md = htmlToMarkdown(
      '<p>Inline <span class="pdf-math-inline" data-tex="E=mc^2">math</span> and '
      + '<span class="pdf-math-display" data-tex="\\int_0^1 x">display</span></p>',
    );
    expect(md).toContain('$E=mc^2$');
    expect(md).toContain('$$\\int_0^1 x$$');
  });

  it('serializes inline styled spans to HTML (underline, color, highlight, sup/sub)', () => {
    const md = htmlToMarkdown(
      '<p><u>under</u> <span style="color: rgb(200, 0, 0)">red</span> '
      + '<mark>hi</mark> <sup>up</sup> <sub>down</sub></p>',
    );
    expect(md).toContain('<u>under</u>');
    expect(md).toContain('<span style="color: rgb(200, 0, 0)">red</span>');
    expect(md).toContain('<mark>hi</mark>');
    expect(md).toContain('<sup>up</sup>');
    expect(md).toContain('<sub>down</sub>');
  });

  it('serializes paragraph-level style to an HTML block tag', () => {
    const md = htmlToMarkdown(
      '<p style="text-align: center; line-height: 1.6">Centered text.</p>',
    );
    expect(md).toContain('<p style="text-align: center; line-height: 1.6">Centered text.</p>');
  });

  it('maps legacy font tags from execCommand to styled spans', () => {
    const md = htmlToMarkdown(
      '<p><font face="Georgia" size="4">Fancy text</font></p>',
    );
    expect(md).toContain('font-family: Georgia');
    expect(md).toContain('font-size: 14pt');
    expect(md).toContain('Fancy text');
  });

  it('escapes markdown-significant characters in text', () => {
    const md = htmlToMarkdown('<p>Cost is $5, a * b _ c [x]</p>');
    expect(md).toContain('\\$5');
    expect(md).toContain('\\*');
    expect(md).toContain('\\_');
    expect(md).toContain('\\[');
  });

  it('serializes task list items with checkbox characters', () => {
    const md = htmlToMarkdown('<ul><li>☐ First task</li><li>☑ Done task</li></ul>');
    expect(md).toMatch(/^- ☐ First task$/m);
    expect(md).toMatch(/^- ☑ Done task$/m);
  });

  it('produces empty output for empty html', () => {
    expect(htmlToMarkdown('')).toBe('');
    expect(htmlToMarkdown('<p>  </p>')).toBe('');
  });

  it('preserves paragraph bottom margins (fix: margin-bottom serialization)', () => {
    const md = htmlToMarkdown(
      '<p style="margin-bottom: 12pt;">Spacing test paragraph.</p>',
    );
    // margin-bottom must survive serialization as a styled block tag.
    expect(md).toContain('margin-bottom: 12pt');
  });

  it('preserves resized image width (fix: image width serialization)', () => {
    // Width attribute becomes the markdown title
    const md1 = htmlToMarkdown('<img src="data:image/png;base64,AAAA" alt="pic" width="300">');
    expect(md1).toContain('"300"');
    // Inline style width wraps the image in a span
    const md2 = htmlToMarkdown('<img src="data:image/png;base64,AAAA" alt="pic" style="width: 250px">');
    expect(md2).toContain('width:250px');
  });

  it('preserves hard line breaks (fix: <br> serialization)', () => {
    const md = htmlToMarkdown('<p>Line one<br>Line two</p>');
    // Markdown hard break: two trailing spaces + newline
    expect(md).toMatch(/Line one {2}\nLine two/);
  });

  it('preserves table column alignment (fix: alignment separator)', () => {
    const md = htmlToMarkdown(
      '<table><tr><th style="text-align:left">L</th>'
      + '<th style="text-align:center">C</th>'
      + '<th style="text-align:right">R</th></tr>'
      + '<tr><td>1</td><td>2</td><td>3</td></tr></table>',
    );
    expect(md).toContain('| --- | :---: | ---: |');
  });

  it('preserves backslashes literally in inline code (fix: CodeQL code-span)', () => {
    // Backslashes inside a code span are literal — they must NOT be escaped.
    // Escaping them would break the round-trip: \\ in a code span renders
    // as two backslashes, not one.
    const md = htmlToMarkdown('<p><code>a\\b</code></p>');
    expect(md).toContain('`a\\b`');
    expect(md).not.toContain('`a\\\\b`');
  });

  it('uses double-backtick delimiter for code with embedded backticks (fix: CodeQL)', () => {
    // A code span containing a backtick must use double-backtick delimiters.
    // Single-backtick with \\` is NOT a valid escape inside a code span.
    const md = htmlToMarkdown('<p><code>a`b</code></p>');
    expect(md).toContain('``a`b``');
    expect(md).not.toContain('`a\\`b`');
  });

  it('pads double-backtick code spans that start or end with a backtick', () => {
    // If content starts/ends with a backtick, pad with spaces so the
    // double-backtick delimiter does not collide with the content.
    const md1 = htmlToMarkdown('<p><code>`code`</code></p>');
    expect(md1).toContain('`` `code` ``');

    const md2 = htmlToMarkdown('<p><code>code`</code></p>');
    expect(md2).toContain('`` code` ``');
  });

  it('escapes backslashes in table cells (fix: security escaping)', () => {
    const md = htmlToMarkdown(
      '<table><tr><th>Path</th></tr><tr><td>C:\\temp\\file</td></tr></table>',
    );
    // Backslashes must be doubled in the GFM output so they render literally.
    // Count the doubled-backslash pairs — there should be at least 2.
    const pairs = (md.match(/\\/g) || []).length;
    expect(pairs).toBeGreaterThanOrEqual(2);
    // The raw single-backslash path must not appear unescaped in the table.
    expect(md).not.toContain('C:\\\\temp\\\\file');
  });
});

describe('normalizeTaskLists', () => {
  it('converts GFM task list syntax to checkbox characters', () => {
    const md = normalizeTaskLists('- [ ] todo\n- [x] done');
    expect(md).toContain('- ☐ todo');
    expect(md).toContain('- ☑ done');
  });

  it('leaves code blocks untouched', () => {
    const md = normalizeTaskLists('```\n- [ ] inside code\n```\n- [ ] real task');
    expect(md).toContain('- [ ] inside code');
    expect(md).toContain('- ☐ real task');
  });

  it('preserves nested indentation', () => {
    const md = normalizeTaskLists('- [ ] top\n  - [ ] nested');
    expect(md).toContain('- ☐ top');
    expect(md).toContain('  - ☐ nested');
  });
});


describe('PDF Studio editor list commands', () => {
  function selectAcross(root: HTMLElement) {
    const blocks = [...root.querySelectorAll('p, li')] as HTMLElement[];
    const first = blocks[0];
    const last = blocks[blocks.length - 1];
    const range = document.createRange();
    range.setStart(first.firstChild ?? first, 0);
    const lastNode = last.lastChild ?? last;
    range.setEnd(lastNode, lastNode.textContent?.length ?? 0);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  it('groups selected paragraphs into one sequential ordered list', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>First</p><p>Second</p><p>Third</p>';
    document.body.appendChild(root);
    try {
      selectAcross(root);
      expect(applyList(document, window, 'ol')).toBe(true);
      const lists = root.querySelectorAll(':scope > ol');
      expect(lists).toHaveLength(1);
      expect([...lists[0].querySelectorAll(':scope > li')].map(li => li.textContent)).toEqual([
        'First', 'Second', 'Third',
      ]);
    } finally {
      window.getSelection()?.removeAllRanges();
      root.remove();
    }
  });

  it('keeps already-existing unordered-list items when applying checklist to a mixed selection', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>New task</p><ul><li>Existing task</li></ul>';
    document.body.appendChild(root);
    try {
      selectAcross(root);
      expect(applyChecklist(document, window)).toBe(true);
      expect(root.textContent).toContain('New task');
      expect(root.textContent).toContain('Existing task');
      expect(root.querySelectorAll('li')).toHaveLength(2);
    } finally {
      window.getSelection()?.removeAllRanges();
      root.remove();
    }
  });
});
