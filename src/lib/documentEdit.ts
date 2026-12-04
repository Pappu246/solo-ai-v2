/**
 * DOM → Markdown serialization for the WYSIWYG PDF Studio editor.
 *
 * The preview iframe renders the document from the markdown source (the single
 * source of truth for print output). Editing happens directly in the rendered
 * preview (contenteditable); this module converts the edited DOM back into
 * markdown so the edits become the actual source of the printed document.
 *
 * Round-trip contract (markdown → render → serialize → markdown):
 *   - Headings, paragraphs, lists (nested), task lists, blockquotes, fenced
 *     code, tables, links, images and horizontal rules map to their markdown
 *     equivalents.
 *   - Inline formatting that markdown cannot express (underline, color,
 *     highlight, super/subscript, font family/size) is emitted as inline HTML
 *     that the existing rehype-raw + rehype-sanitize pipeline preserves.
 *   - Math is carried as `$…$` / `$$…$$` via the `.pdf-math-*` wrapper spans
 *     injected by renderMarkdownToHtml (their `data-tex` attribute holds the
 *     original LaTeX), so equations survive the round-trip as real math.
 */

import { safeHref, safeImgSrc } from './url';

/** Characters that would change meaning if left raw in markdown text. */
function escapeText(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/\$/g, '\\$')
    .replace(/\*/g, '\\*')
    .replace(/_/g, '\\_')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, '\\`')
    .replace(/~/g, '\\~');
}

/** Escape a cell value for a GFM table (backslashes, pipes and newlines).
 *  Backslashes are escaped because GFM uses `\|` as an escaped pipe — a
 *  literal `\` would otherwise be interpreted as the start of an escape. */
function escapeCell(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** Escape a value for use inside a double-quoted HTML style attribute. */
function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** HTML font-size attribute → pt (Chromium's execCommand('fontSize') values). */
const FONT_SIZE_PT: Record<string, string> = {
  '1': '9pt', '2': '10.5pt', '3': '12pt', '4': '14pt',
  '5': '16pt', '6': '20pt', '7': '24pt',
};

/** CSS properties that may be carried on a block element (serialized as HTML).
 *  Includes margin-top/margin-bottom explicitly: `style.getPropertyValue('margin')`
 *  returns '' when only a sub-property (e.g. margin-bottom) is set, so the
 *  sub-properties must be listed for paragraph spacing to survive serialization. */
const BLOCK_STYLE_PROPS = [
  'text-align', 'line-height', 'margin', 'margin-top', 'margin-bottom', 'text-indent', 'padding',
] as const;

/** CSS properties that may be carried on an inline span. */
const INLINE_STYLE_PROPS = [
  'color', 'background-color', 'font-family', 'font-size', 'font-weight',
  'font-style', 'text-decoration', 'line-height', 'text-align', 'vertical-align',
  'white-space', 'width', 'max-width', 'margin', 'padding', 'border',
] as const;

/** Extract the given CSS properties from an element's inline style. */
function pickStyle(el: Element, props: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const style = (el as HTMLElement).style;
  if (!style) return out;
  for (const prop of props) {
    const value = style.getPropertyValue(prop);
    if (value) out[prop] = value;
  }
  return out;
}

function styleString(styles: Record<string, string>): string {
  return Object.entries(styles)
    .map(([k, v]) => `${k}: ${v}`)
    .join('; ');
}

/** Serialize the inline content of an element (text + inline markup). */
function inlineContent(node: Node): string {
  let out = '';
  node.childNodes.forEach(child => {
    out += inlineNode(child);
  });
  // HTML collapses whitespace runs; markdown preserves them literally.
  // Preserve trailing spaces before newlines — they are markdown hard breaks
  // (emitted by <br>); collapsing them would turn them into soft breaks.
  out = out.replace(/[ \t]{2,}(?!\n)/g, ' ');
  return out;
}

function inlineNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return escapeText((node.textContent || '').replace(/\s+/g, ' '));
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();
  const inner = inlineContent(el);

  // Math wrapper spans injected by renderMarkdownToHtml.
  if (el.classList.contains('pdf-math-inline') || el.classList.contains('pdf-math-display')) {
    const tex = el.getAttribute('data-tex') || '';
    return el.classList.contains('pdf-math-display') ? `$$${tex}$$` : `$${tex}$`;
  }

  switch (tag) {
    case 'strong':
    case 'b':
      return inner ? `**${inner}**` : '';
    case 'em':
    case 'i':
      return inner ? `*${inner}*` : '';
    case 'u':
      return inner ? `<u>${inner}</u>` : '';
    case 's':
    case 'strike':
    case 'del':
      return inner ? `<s>${inner}</s>` : '';
    case 'sup':
      return inner ? `<sup>${inner}</sup>` : '';
    case 'sub':
      return inner ? `<sub>${inner}</sub>` : '';
    case 'mark':
      return inner ? `<mark>${inner}</mark>` : '';
    case 'code': {
      // CommonMark code-span escaping. Backslashes are literal inside a
      // code span - they must NOT be escaped (escaping would break the
      // round-trip: \ in a code span renders as two backslashes). Embedded
      // backticks require a double-backtick delimiter; single-backtick
      // delimiters with \` are NOT a valid escape inside a code span.
      const codeText = el.textContent || '';
      if (codeText.includes('`')) {
        // Content contains a backtick: use double-backtick delimiter.
        // Pad with spaces if the content starts/ends with a backtick so
        // the delimiter does not collide with the content.
        const padded = (codeText.startsWith('`') || codeText.endsWith('`'))
          ? ` ${codeText} `
          : codeText;
        return `\`\`${padded}\`\``;
      }
      return `\`${codeText}\``;
    }
    case 'br':
      // Markdown hard break: two trailing spaces + newline preserves the
      // line break through the markdown → render → serialize round-trip.
      return '  \n';
    case 'img': {
      const src = el.getAttribute('src') || '';
      const safe = safeImgSrc(src);
      if (!safe) return '';
      const width = el.getAttribute('width');
      const styleWidth = el.style.width;
      // Preserve a resized width: as a width attribute (preferred) or an
      // inline style span wrapper so the resize survives serialization.
      if (width) return `![${el.getAttribute('alt') || ''}](${safe} "${width}")`;
      if (styleWidth) return `<span style="width:${escapeAttr(styleWidth)}">![${el.getAttribute('alt') || ''}](${safe})</span>`;
      return `![${el.getAttribute('alt') || ''}](${safe})`;
    }
    case 'a': {
      const href = safeHref(el.getAttribute('href'));
      return href && inner ? `[${inner}](${href})` : inner;
    }
    case 'font': {
      // Legacy <font face size> produced by execCommand; map to styled spans.
      const styles: Record<string, string> = {};
      const face = el.getAttribute('face');
      if (face) styles['font-family'] = face;
      const size = el.getAttribute('size');
      if (size && FONT_SIZE_PT[size]) styles['font-size'] = FONT_SIZE_PT[size];
      const s = styleString(styles);
      return inner && s ? `<span style="${escapeAttr(s)}">${inner}</span>` : inner;
    }
    case 'span': {
      const styles = pickStyle(el, INLINE_STYLE_PROPS);
      const s = styleString(styles);
      return inner && s ? `<span style="${escapeAttr(s)}">${inner}</span>` : inner;
    }
    default:
      // Unknown inline element: keep its text content.
      return inner;
  }
}

/** Serialize one block-level element to markdown. */
function blockContent(el: Element): string {
  const tag = el.tagName.toLowerCase();

  if (tag === 'hr') return '---';

  if (tag === 'img') {
    const src = el.getAttribute('src') || '';
    const safe = safeImgSrc(src);
    if (!safe) return '';
    const width = el.getAttribute('width');
    const styleWidth = (el as HTMLElement).style?.width;
    if (width) return `![${el.getAttribute('alt') || ''}](${safe} "${width}")`;
    if (styleWidth) return `<span style="width:${escapeAttr(styleWidth)}">![${el.getAttribute('alt') || ''}](${safe})</span>`;
    return `![${el.getAttribute('alt') || ''}](${safe})`;
  }

  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    const text = inlineContent(el);
    const styles = pickStyle(el, BLOCK_STYLE_PROPS);
    const s = styleString(styles);
    if (s && text) return `<${tag} style="${escapeAttr(s)}">${text}</${tag}>`;
    return text ? `${'#'.repeat(level)} ${text}` : '';
  }

  if (tag === 'pre') {
    return `\`\`\`\n${(el.textContent || '').replace(/\n$/, '')}\n\`\`\``;
  }

  if (tag === 'blockquote') {
    const inner = blocksFrom(el).join('\n\n');
    return inner
      ? inner.split('\n').map(l => (l.trim() ? `> ${l}` : '>')).join('\n')
      : '';
  }

  if (tag === 'table') {
    return tableToMarkdown(el);
  }

  if (tag === 'ul' || tag === 'ol') {
    return listToMarkdown(el, 0, tag === 'ol');
  }

  if (tag === 'p' || tag === 'div' || tag === 'section' || tag === 'article' || tag === 'figure') {
    // A div holding only an image or math wrapper behaves like a paragraph.
    const blockChildren = [...el.children].filter(
      c => /^(p|div|ul|ol|table|blockquote|pre|hr|h[1-6]|section|article|figure)$/i.test(c.tagName),
    );
    if (blockChildren.length > 0) {
      // Container element: serialize children as blocks.
      return blocksFrom(el).join('\n\n');
    }
    const text = inlineContent(el);
    const styles = pickStyle(el, BLOCK_STYLE_PROPS);
    const s = styleString(styles);
    if (s && text) return `<${tag} style="${escapeAttr(s)}">${text}</${tag}>`;
    return text;
  }

  // Unknown block: fall back to its inline text.
  return inlineContent(el);
}

/** Serialize a GFM table. */
function tableToMarkdown(table: Element): string {
  const rows = [...table.querySelectorAll('tr')];
  if (rows.length === 0) return '';
  const cellText = (cell: Element): string => escapeCell(inlineContent(cell)).trim();
  const headCells = [...(rows[0].querySelectorAll('th,td'))].map(cellText);
  if (headCells.length === 0) return '';
  // Preserve column alignment: GFM supports `:---` (left), `:---:` (center),
  // `---:` (right). Read the rendered cell's text-align to emit the right
  // separator so alignment survives the DOM→markdown round-trip.
  const headAlignCells = [...(rows[0].querySelectorAll('th,td'))] as HTMLElement[];
  const seps = headAlignCells.map((cell: HTMLElement) => {
    const align = (cell.style.textAlign || cell.getAttribute('align') || '').toLowerCase().trim();
    if (align === 'center') return ':---:';
    if (align === 'right') return '---:';
    return '---';
  });
  const lines: string[] = [];
  lines.push(`| ${headCells.join(' | ')} |`);
  lines.push(`| ${seps.join(' | ')} |`);
  for (const row of rows.slice(1)) {
    const cells = [...row.querySelectorAll('th,td')].map(cellText);
    // Pad short rows so the table stays rectangular.
    while (cells.length < headCells.length) cells.push('');
    lines.push(`| ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
}

/** Serialize a list, tracking nesting depth. */
function listToMarkdown(list: Element, depth: number, ordered: boolean): string {
  const items = [...list.children].filter(c => c.tagName.toLowerCase() === 'li');
  const indent = '  '.repeat(depth);
  const lines: string[] = [];
  items.forEach((li, i) => {
    // Nested lists are serialized separately below — exclude their text from
    // the item's own inline content.
    const ownContent = li.cloneNode(true) as HTMLElement;
    // Remove the nested list from the clone (the clone's nodes differ from
    // the original's) and serialize it separately below.
    const nestedClone = [...ownContent.children].find(
      c => (c.tagName.toLowerCase() === 'ul' || c.tagName.toLowerCase() === 'ol'),
    );
    const nested = nestedClone
      ? ([...li.children].find(
        c => (c.tagName.toLowerCase() === 'ul' || c.tagName.toLowerCase() === 'ol'),
      ) as HTMLElement)
      : null;
    if (nestedClone) ownContent.removeChild(nestedClone);
    const text = inlineContent(ownContent).trim();
    // Task-list items carry a ☐/☑ marker in their text (toolbar convention).
    let marker = ordered ? `${i + 1}.` : '-';
    let body = text;
    if (!ordered && text.startsWith('☐ ')) { marker = '- ☐'; body = text.slice(2); }
    else if (!ordered && text.startsWith('☑ ')) { marker = '- ☑'; body = text.slice(2); }
    lines.push(`${indent}${marker} ${body}`.replace(/\s+$/, ''));
    if (nested) {
      lines.push(listToMarkdown(nested, depth + 1, nested.tagName.toLowerCase() === 'ol'));
    }
  });
  return lines.join('\n');
}

/** Serialize all block-level children of an element. */
function blocksFrom(el: Element): string[] {
  const out: string[] = [];
  el.childNodes.forEach(child => {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const block = blockContent(child as Element);
      if (block) out.push(block);
    } else if (child.nodeType === Node.TEXT_NODE && (child.textContent || '').trim()) {
      out.push(escapeText((child.textContent || '').trim()));
    }
  });
  return out;
}

/**
 * Convert a rendered document fragment (the `.body` inner HTML of the
 * preview) back into markdown. Blocks are separated by blank lines; list
 * items within one list stay on consecutive lines.
 */
export function htmlToMarkdown(html: string): string {
  const doc = new DOMParser().parseFromString(`<div id="root">${html}</div>`, 'text/html');
  const root = doc.getElementById('root');
  if (!root) return '';
  return blocksFrom(root).join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Normalize markdown task-list syntax to visible checkbox characters so the
 * checkbox survives rendering and the DOM→markdown round-trip unchanged:
 *   `- [ ] text` → `- ☐ text`, `- [x] text` → `- ☑ text`
 * (remark-gfm would otherwise consume the marker and drop the checkbox.)
 * Lines inside fenced code blocks are left untouched.
 */
export function normalizeTaskLists(markdown: string): string {
  const lines = markdown.split('\n');
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (fence === null) {
        fence = marker;
      } else if (fence === marker) {
        fence = null;
      }
      continue;
    }
    if (fence !== null) continue;
    // GFM: 4+ leading spaces start an indented code block — skip those.
    const task = line.match(/^(\s{0,3})[-*+]\s+\[( |x|X)\]\s+(.*)$/);
    if (task) {
      lines[i] = `${task[1]}- ${task[2] === ' ' ? '☐' : '☑'} ${task[3]}`;
    }
  }
  return lines.join('\n');
}
