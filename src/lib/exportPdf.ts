import { createElement } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import { parseFragment, serialize } from 'parse5';
import type { DefaultTreeAdapterTypes as P5 } from 'parse5';
import type { Message } from '../types';
import { normalizeMathDelimiters } from './markdown';
import { normalizeTaskLists } from './documentEdit';
import { safeHref, safeImgSrc } from './url';
import { sanitizeHtmlStyles, sanitizeTableHeaderContrast } from './sanitizeCss';

type ExportMessage = Pick<Message, 'role' | 'content' | 'model_name' | 'model'>;

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Named HTML entities decoded for plain-text extraction (titles, filenames). */
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ',
  hellip: '…', mdash: '—', ndash: '–', copy: '©', reg: '®', trade: '™',
  times: '×', divide: '÷', plusmn: '±', deg: '°', euro: '€', pound: '£',
  yen: '¥', cent: '¢', sect: '§', para: '¶', laquo: '«', raquo: '»',
  bull: '•', middot: '·', lsquo: '‘', rsquo: '’',
  ldquo: '“', rdquo: '”',
};

/**
 * Decode HTML entities to plain text for text extraction (titles, headings).
 *
 * Handles named entities (`&amp;`, `&nbsp;`, …) and numeric entities
 * (`&#39;`, `&#x27;`). Unknown named entities are left untouched rather than
 * dropped, so unusual markup is never silently mangled. A single pass is
 * applied: `&amp;lt;` decodes to `&lt;` (the literal text the source meant),
 * never to `<`.
 */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, body: string) => {
    if (body.startsWith('#')) {
      const hex = body.startsWith('#x') || body.startsWith('#X');
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff || Number.isNaN(code)) return m;
      try {
        return String.fromCodePoint(code);
      } catch {
        return m;
      }
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named !== undefined ? named : m;
  });
}

/**
 * URL transform for react-markdown.
 *
 * The default transform only allows `http:`/`https:`/`mailto:`/`tel:`/`ftp:`
 * and strips everything else — including `data:` image URLs, which is how
 * images are inserted into documents (uploads, rendered diagrams). Allowing
 * `data:` here is safe because `rehype-sanitize` (below) still strips
 * `javascript:` URLs and event handlers, and `safeImgSrc` re-checks every
 * rendered `<img src>`.
 *
 * Uses an explicit protocol check (not a complex regex) so the allow-list is
 * readable and CodeQL can verify it: a URL is kept only when its protocol
 * (the part before the first `:`) is one of the allowed schemes, or when it
 * has no protocol at all (relative URL, fragment, query-only).
 */
const ALLOWED_URL_PROTOCOLS = new Set(['http', 'https', 'mailto', 'tel', 'ftp', 'data']);

export function pdfUrlTransform(value: string): string {
  const colon = value.indexOf(':');
  // No colon: relative URL, fragment, or query-only — keep as-is.
  if (colon === -1) return value;
  // The colon must appear before any `/`, `?`, or `#` (i.e. it's a protocol,
  // not a path/query/fragment separator).
  const questionMark = value.indexOf('?');
  const numberSign = value.indexOf('#');
  const slash = value.indexOf('/');
  if ((slash !== -1 && colon > slash) || (questionMark !== -1 && colon > questionMark) || (numberSign !== -1 && colon > numberSign)) {
    return value;
  }
  // Validate the protocol against the explicit allow-list.
  const protocol = value.slice(0, colon).toLowerCase();
  return ALLOWED_URL_PROTOCOLS.has(protocol) ? value : '';
}

/**
 * Sanitization schema for pasted/model HTML.
 *
 * The default schema already allow-lists the structural tags users paste from
 * ChatGPT/web (p, div, b, strong, em, ul, ol, li, table, h1-h6, blockquote,
 * code, pre, a, img, br, hr, …) and strips scripts, handlers and unsafe
 * protocols. We widen `src` to also accept `data:` so inline images survive —
 * `safeImgSrc` re-validates the final value on render.
 */
const SANITIZE_SCHEMA = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    src: ['http', 'https', 'data'],
  },
  // Allow inline style attributes so sanitized typography (font-size, color,
  // etc.) from pasted HTML survives. The paste handler (sanitizeHtmlStyles)
  // pre-cleans all style values; this schema entry prevents rehype-sanitize
  // from stripping the attribute entirely. Styles are also re-validated here
  // as defense-in-depth: only allow-listed CSS properties pass.
  attributes: {
    ...defaultSchema.attributes,
    '*': [...(defaultSchema.attributes?.['*'] || []), 'style'],
  },
  style: {
    'font-family': true,
    'font-size': true,
    'font-weight': true,
    'font-style': true,
    'color': true,
    'background-color': true,
    'text-align': true,
    'text-indent': true,
    'vertical-align': true,
    'line-height': true,
    'margin': true,
    'padding': true,
    'border': true,
    'text-decoration': true,
    'white-space': true,
    'width': true,
    'max-width': true,
  },
};

const PRINT_CSS = `
@page { size: A4; margin: 0; }
* { box-sizing: border-box; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { margin: 0; color: #1a1a1a; background: #fff; font: 11pt/1.6 system-ui, -apple-system, 'Segoe UI', 'Noto Sans', 'Noto Sans Devanagari', 'Nirmala UI', Mangal, Arial, sans-serif; overflow-wrap: anywhere; }
.print-document { padding: 16mm 14mm; -webkit-box-decoration-break: clone; box-decoration-break: clone; }
h1 { font-size: 20pt; margin: 0 0 4pt; line-height: 1.25; }
.meta { color: #666; font-size: 9pt; margin: 0 0 14pt; padding-bottom: 8pt; border-bottom: 1px solid #ddd; }
.msg { margin: 0 0 12pt; }
.msg > h2 { font-size: 9pt; letter-spacing: .06em; text-transform: uppercase; color: #666; margin: 0 0 3pt; }
.msg.user > .body { background: #f3f1ee; border-radius: 8px; padding: 6pt 10pt; white-space: pre-wrap; }
.body > :first-child { margin-top: 0; } .body > :last-child { margin-bottom: 0; }
h3, h4, h5, h6 { margin: 12pt 0 4pt; line-height: 1.3; }
.body h1 { font-size: 15pt; margin: 12pt 0 4pt; } .body h2 { font-size: 13pt; margin: 12pt 0 4pt; text-transform: none; letter-spacing: 0; color: inherit; }
p, ul, ol { margin: 0 0 7pt; } li { margin: 2pt 0; }
a { color: #0b57d0; text-decoration: underline; }
blockquote { margin: 7pt 0; padding: 2pt 0 2pt 10pt; border-left: 3px solid #c9c9c9; color: #444; }
code { font-family: Consolas, Menlo, 'Courier New', monospace; font-size: 90%; background: #f2f2f2; padding: 0 3px; border-radius: 3px; }
pre { background: #f6f8fa; border: 1px solid #ddd; border-radius: 6px; padding: 8pt 10pt; margin: 7pt 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 9.5pt; line-height: 1.45; }
pre code { background: none; padding: 0; font-size: inherit; }
table { border-collapse: collapse; width: 100%; margin: 8pt 0; font-size: 10pt; }
th, td { border: 1px solid #bbb; padding: 4pt 7pt; text-align: left; vertical-align: top; }
th { background: #f0f0f0; font-weight: 600; }
tr, img, pre, blockquote { break-inside: avoid; } thead { display: table-header-group; } h1, h2, h3, h4 { break-after: avoid; }
img { max-width: 100%; height: auto; }
hr { border: 0; border-top: 1px solid #ccc; margin: 10pt 0; }
/* overflow stays visible: KaTeX clips wide display math itself; hiding it here would silently cut long equations. */
.katex-display { margin: 8pt 0; }
`;

/**
 * Extract every `$…$` / `$$…$$` math segment from text, replacing each with a
 * unique placeholder token. Returns the rewritten text plus the segments.
 *
 * remark-math only processes math inside markdown text nodes — math embedded
 * in raw HTML (ChatGPT/web copy like `<p>The root is $x=2$</p>`) is never seen
 * by it and renders as literal `$x=2$`. Extracting before the markdown pipeline
 * and substituting rendered KaTeX HTML afterwards makes math work everywhere:
 * markdown, HTML, or plain text.
 *
 * Fenced code blocks and inline code spans are masked so code containing `$`
 * is never mistaken for math (matching remark-math's own behaviour).
 */
export interface ExtractedMathSegment {
  display: boolean;
  tex: string;
}

export function extractMathSegments(
  text: string,
  token: string,
): { text: string; segments: ExtractedMathSegment[] } {
  const segments: ExtractedMathSegment[] = [];

  // Mask fenced code blocks first so math inside them is never extracted.
  const fences: string[] = [];
  const masked = text.replace(/(```|~~~)([\s\S]*?)\1/g, (m) => {
    fences.push(m);
    return `@@PDFF${fences.length - 1}@@`;
  });

  // Split on inline code spans (same masking approach as normalizeMathDelimiters).
  const parts = masked.split(/(`+[^`]*?`+)/g);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (i % 2 === 1) { out.push(part); continue; }
    let p = part;
    // Display math $$…$$ (may span lines).
    p = p.replace(/(?<!\\)\$\$([\s\S]+?)\$\$/g, (_m, inner: string) => {
      const idx = segments.length;
      segments.push({ display: true, tex: inner.trim() });
      return `${token}_${idx}`;
    });
    // Inline math $…$ (no leading/trailing space, not escaped, single line).
    p = p.replace(/(?<!\\)\$(?=\S)([^$\n]+?)(?<=\S)\$/g, (_m, inner: string) => {
      const idx = segments.length;
      segments.push({ display: false, tex: inner.trim() });
      return `${token}_${idx}`;
    });
    out.push(p);
  }

  let result = out.join('');
  // Restore fenced code blocks.
  result = result.replace(/@@PDFF(\d+)@@/g, (_m, i: string) => fences[Number(i)]);
  return { text: result, segments };
}

/**
 * Extract every markdown image `![alt](src)` from text, replacing each with a
 * unique placeholder token. Returns the rewritten text plus the segments.
 *
 * CommonMark HTML blocks (e.g. `<p>text</p>`) consume all following lines
 * until a blank line, so markdown images, tables and other constructs placed
 * right after pasted HTML render as literal text. Pre-extracting images and
 * substituting proper `<img>` tags afterwards makes them render everywhere.
 *
 * Fenced code blocks and inline code spans are masked (same as math).
 */
export interface ExtractedImageSegment {
  alt: string;
  src: string;
}

export function extractImageSegments(
  text: string,
  token: string,
): { text: string; segments: ExtractedImageSegment[] } {
  const segments: ExtractedImageSegment[] = [];

  // Mask fenced code blocks.
  const fences: string[] = [];
  const masked = text.replace(/(```|~~~)([\s\S]*?)\1/g, (m) => {
    fences.push(m);
    return `@@PDFF${fences.length - 1}@@`;
  });

  // Split on inline code spans.
  const parts = masked.split(/(`+[^`]*?`+)/g);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (i % 2 === 1) { out.push(part); continue; }
    // Markdown image ![alt](src) — src may contain data: URLs.
    const p = part.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, alt: string, src: string) => {
      const idx = segments.length;
      segments.push({ alt, src });
      return `${token}_${idx}`;
    });
    out.push(p);
  }

  let result = out.join('');
  result = result.replace(/@@PDFF(\d+)@@/g, (_m, i: string) => fences[Number(i)]);
  return { text: result, segments };
}

/**
 * Insert a blank line after HTML block elements so that markdown content
 * (tables, lists, images, etc.) following pasted HTML is not swallowed by
 * the HTML block. CommonMark HTML blocks continue until a blank line; without
 * this, everything after `<p>…</p>` on the next line is treated as raw HTML.
 */
export function ensureHtmlBlockBreaks(text: string): string {
  // After a line that closes a block-level HTML tag, insert a blank line if
  // the next line is not already blank and is not itself HTML.
  const blockClose = /<\/(?:p|div|h[1-6]|ul|ol|li|table|tr|td|th|blockquote|pre|section|article|header|footer|figure|figcaption|br|hr)\s*>/i;
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    const next = lines[i + 1];
    if (next !== undefined && blockClose.test(lines[i]) && next.trim() !== '' && !/^\s*</.test(next)) {
      out.push('');
    }
  }
  return out.join('\n');
}

/**
 * Strip clipboard boundary markers from pasted HTML.
 *
 * Word, Gmail, Outlook and other rich-text editors wrap copied content in
 * `<!--StartFragment-->` / `<!--EndFragment-->` (or
 * `<!--Start of Selected Content-->` / `<!--End of Selected Content-->`)
 * comments. These are clipboard bookkeeping, not document content, but they
 * can survive into the document text and, when the document text is used to
 * derive a title or is re-parsed, leak into the visible output. This removes
 * well-formed markers and cleans up malformed remnants (e.g. an unterminated
 * `<!--StartFragment` that would otherwise swallow the rest of the document
 * as an HTML comment). Legitimate content is never removed — only the
 * boundary comments themselves.
 */
export function stripClipboardFragmentMarkers(html: string): string {
  let out = html;
  // Marker comments that wrap content: a malformed/unterminated marker gets
  // closed by the browser (e.g. `<!--StartFragment\n<content>-->`), trapping
  // the real content inside the comment. Unwrap these by keeping the inner
  // content. Well-formed markers match with an empty capture and are simply
  // removed. The lazy `([\s\S]*?)` stops at the first `-->`, so content that
  // legitimately contains `-->` is never swallowed.
  out = out.replace(
    /<!--\s*(?:Start|End)\s*(?:Fragment|of\s+Selected\s+Content)\b([\s\S]*?)-->/gi,
    (_m, inner: string) => inner,
  );
  // Malformed remnants: a marker with no closing `-->` at all (e.g.
  // `<!--StartFragment` at the very end). These would open an HTML comment
  // that swallows the rest of the document, so strip the marker text itself
  // without eating the content that follows.
  out = out.replace(
    /<!--\s*(?:Start|End)\s*(?:Fragment|of\s+Selected\s+Content)\b\s*(?:--?)?(?!>)/gi,
    '',
  );
  return out;
}

/**
 * Sanitize untrusted HTML using a DOMParser allow-list approach.
 *
 * DOMParser with 'text/html' parses input through the browser's HTML parser,
 * which can reinterpret markup: elements in foreign namespaces (SVG, MathML)
 * are created in their own namespaces, and `querySelectorAll('script')` only
 * matches HTML-namespace elements. A `<svg><script>` would therefore survive
 * tag-based removal and be re-serialized via innerHTML — a reinterpretation
 * bypass.
 *
 * This function uses an allow-list: only elements with known-safe tag names
 * in the HTML namespace are kept. All other elements (including foreign-
 * namespace elements) are removed. Event-handler attributes (on*) and
 * attributes not in the safe allow-list are stripped. The output is
 * deterministic and does not depend on DOMParser's parsing quirks.
 *
 * rehype-sanitize runs afterwards as defense-in-depth with its own schema.
 */
export function stripUnsafeHtmlElements(html: string): string {
  // Use parse5 (a pure-JS HTML parser) instead of DOMParser. DOMParser fires
  // browser CSP `script-src-attr inline` violations while parsing markup that
  // contains inline event handlers — even though the parsed document is inert
  // and the allow-list below would remove the attributes anyway. parse5 runs
  // in JS without invoking the browser's HTML parser, so no CSP violations
  // are triggered. It also avoids the DOMParser reinterpretation concern
  // (foreign-namespace elements) because parse5 tracks namespaceURI explicitly.
  const fragment = parseFragment(html);

  // Allow-list of safe HTML elements (aligned with rehype-sanitize default schema).
  const SAFE_TAGS = new Set([
    'a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'cite', 'code',
    'col', 'colgroup', 'dd', 'del', 'details', 'div', 'dl', 'dt', 'em',
    'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
    'i', 'img', 'li', 'ol', 'p', 'pre', 'q', 's', 'sup', 'sub',
    'strong', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr',
    'u', 'ul', 'span',
  ]);

  // Attributes that are safe to keep (style is handled by sanitizeHtmlStyles).
  const SAFE_ATTRS = new Set([
    'href', 'src', 'alt', 'title', 'colspan', 'rowspan', 'width', 'height',
    'align', 'valign', 'class',
  ]);

  const XHTML_NS = 'http://www.w3.org/1999/xhtml';

  // Elements whose entire content (including text) must be removed — they
  // carry executable or non-displayable payloads, not displayable text.
  const DANGEROUS_TAGS = new Set([
    'script', 'style', 'iframe', 'object', 'embed', 'applet', 'link',
    'meta', 'base', 'form', 'input', 'button', 'textarea', 'select',
    'option', 'audio', 'video', 'source', 'track', 'canvas', 'noscript',
    'template',
  ]);

  // Extract the concatenation of all #text node values in a subtree.
  const extractTextContent = (node: { childNodes?: unknown[] }): string => {
    let text = '';
    for (const child of node.childNodes ?? []) {
      const c = child as { nodeName: string; value?: string; childNodes?: unknown[] };
      if (c.nodeName === '#text') {
        text += c.value ?? '';
      } else if (c.childNodes) {
        text += extractTextContent(c);
      }
    }
    return text;
  };

  // Walk the tree and sanitize. Returns the list of nodes to keep in place
  // of the original childNodes array (mutating the tree in place for kept
  // elements, returning replacement nodes for removed elements).
  const sanitizeChildren = (children: P5.ChildNode[]): P5.ChildNode[] => {
    const result: P5.ChildNode[] = [];
    for (const child of children) {
      const node = child as unknown as { nodeName: string; tagName?: string; namespaceURI?: string; attrs?: { name: string; value: string }[]; childNodes?: P5.ChildNode[] };
      if (node.nodeName === '#text') {
        result.push(child);
        continue;
      }
      if (!node.tagName) continue; // comments, processing instructions, etc.

      const tagName = node.tagName.toLowerCase();
      const isForeign = node.namespaceURI && node.namespaceURI !== XHTML_NS;

      // Foreign-namespace elements (SVG, MathML) are parsing vectors —
      // remove entirely, including text content.
      if (isForeign) {
        continue;
      }
      // Dangerous elements (script, style, …) are removed entirely.
      if (DANGEROUS_TAGS.has(tagName)) {
        continue;
      }
      // Elements not in the safe allow-list are unwrapped: the tag is
      // dropped but its text content is preserved. This prevents malformed
      // tags (e.g. <scr<b>ipt>) from swallowing subsequent content.
      if (!SAFE_TAGS.has(tagName)) {
        const text = extractTextContent(node);
        if (text) {
          const textNode: P5.TextNode = {
            nodeName: '#text',
            parentNode: null,
            value: text,
          };
          result.push(textNode);
        }
        continue;
      }
      // Safe element: strip unsafe attributes (on* and non-allow-list),
      // keeping style (validated separately by sanitizeHtmlStyles).
      if (node.attrs) {
        node.attrs = node.attrs.filter(attr => {
          const name = attr.name.toLowerCase();
          return !name.startsWith('on') && (SAFE_ATTRS.has(name) || name === 'style');
        });
      }
      // Recurse into children.
      node.childNodes = sanitizeChildren(node.childNodes ?? []);
      result.push(child);
    }
    return result;
  };

  // Sanitize top-level children.
  const sanitizedChildren = sanitizeChildren(fragment.childNodes);

  // Rebuild the fragment with sanitized children and serialize.
  fragment.childNodes = sanitizedChildren;
  return serialize(fragment);
}

/**
 * Pre-sanitize pasted HTML before the markdown pipeline:
 *   - Strip clipboard boundary markers (StartFragment/EndFragment, etc.).
 *   - Strip <style> tag content entirely (CSS text becomes document text
 *     if only the tag is removed — the content must be removed too).
 *   - Strip <script>, <meta>, <link>, <form> and form-control elements
 *     entirely (DOM-based, not regex — see stripUnsafeHtmlElements).
 *   - Sanitize all inline style attributes to the safe allow-list.
 *   - Enforce readable table-header foreground contrast.
 *
 * Fenced code blocks are masked before sanitization so HTML examples inside
 * code fences (e.g. `<style>...</style>` as documentation) are preserved
 * rather than stripped as live HTML.
 *
 * rehype-sanitize handles tag-level stripping (script, iframe, on* handlers),
 * but it does not validate CSS values inside style attributes — only property
 * names. This pre-processing ensures dangerous CSS values are removed before
 * the pipeline ever sees them.
 */
function preSanitizeHtml(html: string): string {
  const withoutMarkers = stripClipboardFragmentMarkers(html);
  // Mask fenced code blocks so HTML examples inside them are not treated as
  // live markup during sanitization.
  const fences: string[] = [];
  const masked = withoutMarkers.replace(/(```|~~~)([\s\S]*?)\1/g, (m) => {
    fences.push(m);
    return `@@PDFFENCE${fences.length - 1}@@`;
  });
  const stripped = stripUnsafeHtmlElements(masked);
  // Restore fenced code blocks (they were masked, not sanitized).
  const result = stripped.replace(/@@PDFFENCE(\d+)@@/g, (_m, i: string) => fences[Number(i)]);
  // Sanitize inline style attributes with the shared allow-list sanitizer
  // (quote-aware, single implementation — no conflicting sanitizers).
  const sanitized = sanitizeHtmlStyles(result);
  // Table headers with invisible foreground colors get a readable fallback.
  return sanitizeTableHeaderContrast(sanitized);
}

/**
 * Normalize standalone source-count suffixes copied from AI/web chat citations.
 * A suffix such as +1 or +3 is a collapsed source-group counter, not part of
 * the source label. Preserve the readable label as an explicit attribution.
 *
 * This is deliberately conservative: code fences, blockquotes, lists, headings,
 * tables, inline code and ordinary sentences are not rewritten. It only changes
 * the rendered export; the editor's pasted source remains untouched.
 */
export function normalizeStandaloneSourceCountArtifacts(markdown: string): string {
  const lines = String(markdown ?? '').split('\n');
  const backtick = String.fromCharCode(96);
  let fence: { char: string; length: number } | null = null;

  return lines.map((line) => {
    const leading = line.match(/^\s{0,3}/)?.[0] ?? '';
    const rest = line.slice(leading.length);
    let fenceMarker: string | null = null;
    if (rest.startsWith(backtick)) {
      let count = 0;
      while (rest[count] === backtick) count++;
      if (count >= 3) fenceMarker = backtick.repeat(count);
    } else {
      fenceMarker = rest.match(/^~{3,}/)?.[0] ?? null;
    }

    if (fence) {
      if (fenceMarker && fenceMarker[0] === fence.char && fenceMarker.length >= fence.length) {
        fence = null;
      }
      return line;
    }
    if (fenceMarker) {
      fence = { char: fenceMarker[0], length: fenceMarker.length };
      return line;
    }

    // Markdown indented code blocks (four spaces or a tab) are literal code too.
    if (/^(?: {4,}|\\t)/.test(line)) return line;

    const match = line.match(/^(\s{0,3})([^\n]{2,120}?)\s*\+([1-9]\d?)\s*$/);
    if (!match) return line;
    const indent = match[1];
    const label = match[2].trim();
    if (!label || /^[#>*+|-]/.test(label) || /^\d+[.)]/.test(label) ||
        label.includes(backtick) || label.includes('<') || label.includes('>')) return line;

    const isDomain = /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+\.?$/i.test(label);
    const words = label.split(/\s+/);
    const connectors = new Set(['and', 'of', 'the', 'for', 'in', 'on', 'at', 'to', 'by']);
    const isTitleCasedSource = words.length >= 3 && words.length <= 12 &&
      words.every((word) => connectors.has(word.toLowerCase()) ||
        /^[A-Z][\p{L}\p{N}'’&().-]*$/u.test(word));

    if (!isDomain && !isTitleCasedSource) return line;
    return indent + '**Source:** ' + label;
  }).join('\n');
}

export async function renderMarkdownToHtml(markdown: string): Promise<string> {
  // Only the server renderer and KaTeX are loaded on demand; the rest is already in the app bundle.
  const [{ renderToStaticMarkup }, { default: rehypeKatex }, { default: katex }] = await Promise.all([
    import('react-dom/server'),
    import('rehype-katex'),
    import('katex'),
  ]);

  // Unique per-render tokens so placeholders never collide with user text.
  const mathToken = `M${Math.random().toString(36).slice(2, 8)}`;
  const imgToken = `I${Math.random().toString(36).slice(2, 8)}`;

  // Ensure HTML blocks (from ChatGPT/web paste) don't swallow subsequent
  // markdown content (tables, images, lists) by inserting blank lines after
  // block-level closing tags.
  const cleanSourceAttributions = normalizeStandaloneSourceCountArtifacts(markdown);
  const withBreaks = ensureHtmlBlockBreaks(cleanSourceAttributions);
  const preSanitized = preSanitizeHtml(withBreaks);
  // GFM task lists (`- [ ]`) are normalized to visible checkbox characters so
  // the checkbox survives rendering and the WYSIWYG DOM→markdown round-trip.
  const normalized = normalizeTaskLists(normalizeMathDelimiters(preSanitized));
  const mathResult = extractMathSegments(normalized, mathToken);
  const imgResult = extractImageSegments(mathResult.text, imgToken);
  const { text: withPlaceholders } = imgResult;
  const segments = mathResult.segments;
  const images = imgResult.segments;

  const html = renderToStaticMarkup(
    createElement(ReactMarkdown, {
      remarkPlugins: [remarkGfm, remarkMath],
      // rehype-raw parses pasted HTML (ChatGPT/web copy) so formatting survives;
      // rehype-sanitize strips scripts, handlers and unsafe URLs; rehype-katex
      // renders any math left in markdown text (extracted math is substituted
      // below). Order matters: raw → sanitize → katex.
      rehypePlugins: [rehypeRaw, [rehypeSanitize, SANITIZE_SCHEMA], [rehypeKatex, { strict: false, errorColor: '#c62828' }]],
      urlTransform: pdfUrlTransform,
      components: {
        a: ({ href, children }) => createElement('a', { href: safeHref(href) }, children),
        img: ({ src, alt }) => {
          const safe = safeImgSrc(src);
          return safe ? createElement('img', { src: safe, alt: alt || '' }) : null;
        },
      },
    }, withPlaceholders),
  );

  // Substitute placeholders: math → KaTeX HTML, images → <img> tags.
  // Math is wrapped in a `.pdf-math-*` span carrying the original LaTeX in
  // `data-tex` so the WYSIWYG editor can serialize edited equations back to
  // `$…$` / `$$…$$` markdown (the rendered KaTeX HTML alone cannot be
  // converted back to LaTeX).
  let result = html;
  if (segments.length) {
    const mathRe = new RegExp(mathToken + "_(\\d+)", "g");
    result = result.replace(mathRe, (_m, idx: string) => {
      const seg = segments[Number(idx)];
      const katexHtml = katex.renderToString(seg.tex, { displayMode: seg.display, throwOnError: false });
      const cls = seg.display ? 'pdf-math-display' : 'pdf-math-inline';
      return `<span class="${cls}" data-tex="${escapeHtml(seg.tex)}">${katexHtml}</span>`;
    });
  }
  if (images.length) {
    const imgRe = new RegExp(imgToken + "_(\\d+)", "g");
    result = result.replace(imgRe, (_m, idx: string) => {
      const img = images[Number(idx)];
      const safe = safeImgSrc(img.src);
      return safe ? `<img src="${escapeHtml(safe)}" alt="${escapeHtml(img.alt)}" />` : '';
    });
  }
  return result;
}

/** A self-contained, print-ready HTML document for a whole conversation. */
export async function buildPrintableHtml(
  title: string | null,
  messages: ExportMessage[],
  opts: { katexCssUrl?: string; lang?: string; now?: Date } = {},
): Promise<string> {
  const heading = (title || 'Chat').replace(/\s+/g, ' ').trim();
  const sections: string[] = [];
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = m.content.trim();
    if (!text) continue;
    if (m.role === 'user') {
      sections.push(`<section class="msg user"><h2>You</h2><div class="body">${escapeHtml(text)}</div></section>`);
    } else {
      const who = `Solo AI${m.model_name || m.model ? ` · ${escapeHtml(String(m.model_name || m.model))}` : ''}`;
      sections.push(`<section class="msg assistant"><h2>${who}</h2><div class="body">${await renderMarkdownToHtml(text)}</div></section>`);
    }
  }
  const date = (opts.now ?? new Date()).toISOString().slice(0, 10);
  const css = opts.katexCssUrl ? `<link rel="stylesheet" href="${escapeHtml(opts.katexCssUrl)}">` : '';
  return `<!doctype html><html lang="${escapeHtml(opts.lang ?? 'en')}"><head><meta charset="utf-8"><title>${escapeHtml(heading)}</title>${css}<style>${PRINT_CSS}</style></head><body><main class="print-document"><h1>${escapeHtml(heading)}</h1><p class="meta">Solo AI · ${date}</p>${sections.join('')}</main></body></html>`;
}

/**
 * Open the browser's print dialog for the conversation (choose "Save as PDF").
 * Uses a hidden same-origin iframe, so the text stays selectable and Hindi,
 * tables and math print exactly as rendered. Nothing is uploaded anywhere.
 */
export async function printConversation(title: string | null, messages: ExportMessage[], lang = 'en'): Promise<void> {
  let katexCssUrl: string | undefined;
  try {
    katexCssUrl = new URL((await import('katex/dist/katex.min.css?url')).default, window.location.href).href;
  } catch { /* math will print without its stylesheet */ }
  const html = await buildPrintableHtml(title, messages, { katexCssUrl, lang });

  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.tabIndex = -1;
  iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;';
  const previousTitle = document.title;
  const cleanup = () => { document.title = previousTitle; iframe.remove(); };

  await new Promise<void>((resolve, reject) => {
    iframe.onload = () => {
      const win = iframe.contentWindow;
      if (!win) { cleanup(); reject(new Error('print frame unavailable')); return; }
      // Chrome names the PDF after the page title; restore it afterwards.
      document.title = (title || 'Chat').replace(/\s+/g, ' ').trim();
      win.addEventListener('afterprint', cleanup, { once: true });
      window.setTimeout(cleanup, 120_000);
      Promise.resolve(win.document.fonts?.ready).catch(() => {}).then(() => {
        try { win.focus(); win.print(); resolve(); } catch (err) { cleanup(); reject(err); }
      });
    };
    iframe.srcdoc = html;
    document.body.appendChild(iframe);
  });
}
