import { renderMarkdownToHtml, escapeHtml, decodeHtmlEntities, stripClipboardFragmentMarkers } from './exportPdf';
import { parseFragment, serialize } from 'parse5';
import type { DefaultTreeAdapterTypes as P5 } from 'parse5';

export type PdfPage = 'a4' | 'letter' | 'a3' | 'legal' | 'custom';
export type PdfFont = 'sans' | 'serif' | 'mono';

export interface PdfTemplate {
  page: PdfPage;
  /** Page margin in millimetres. */
  margin: number;
  font: PdfFont;
  /** Accent colour used for the title rule, headings and links. */
  accent: string;
  /** Page orientation. Defaults to portrait when omitted. */
  orientation?: 'portrait' | 'landscape';
  /** Custom paper dimensions in millimetres (used only when page is custom). */
  widthMm?: number;
  heightMm?: number;
  title?: string;
  subtitle?: string;
  footer?: string;
}

export const PDF_FONTS: { id: PdfFont; label: string }[] = [
  { id: 'sans', label: 'Sans' },
  { id: 'serif', label: 'Serif' },
  { id: 'mono', label: 'Mono' },
];

export const PDF_PAGES: { id: PdfPage; label: string }[] = [
  { id: 'a4', label: 'A4' },
  { id: 'letter', label: 'Letter' },
  { id: 'a3', label: 'A3' },
  { id: 'legal', label: 'Legal' },
  { id: 'custom', label: 'Custom' },
];

const FONT_STACK: Record<PdfFont, string> = {
  sans: "system-ui, -apple-system, 'Segoe UI', 'Noto Sans', 'Noto Sans Devanagari', 'Nirmala UI', Mangal, Arial, sans-serif",
  serif: "Georgia, 'Times New Roman', 'Noto Serif', 'Noto Serif Devanagari', serif",
  mono: "Consolas, Menlo, 'SF Mono', 'Courier New', monospace",
};

export function buildDocumentCss(t: PdfTemplate): string {
  const PAGE_SIZES: Record<Exclude<PdfPage, 'custom'>, string> = {
    a4: 'A4',
    letter: '8.5in 11in',
    a3: 'A3',
    legal: '8.5in 14in',
  };
  const orient = t.page !== 'custom' && t.orientation === 'landscape' ? ' landscape' : '';
  const size = t.page === 'custom'
    ? t.orientation === 'landscape'
      ? `${clampPageDimension(t.heightMm, 297)}mm ${clampPageDimension(t.widthMm, 210)}mm`
      : `${clampPageDimension(t.widthMm, 210)}mm ${clampPageDimension(t.heightMm, 297)}mm`
    : PAGE_SIZES[t.page];
  return `
@page { size: ${size}${orient}; margin: 0; }
/* Browser-generated print headers/footers (title, URL, date and page count)
   are suppressed by the zero page margin. Keep the document's chosen margin
   inside the printable page instead, and repeat it on fragmented pages. */
@media print {
  .doc {
    padding: ${t.margin}mm;
    -webkit-box-decoration-break: clone;
    box-decoration-break: clone;
  }
}
* { box-sizing: border-box; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body {
  margin: 0;
  color: #1a1a1a;
  background: #fff;
  font: 11pt/1.65 ${FONT_STACK[t.font]};
  overflow-wrap: anywhere;
}
.doc-title { font-size: 22pt; line-height: 1.2; margin: 0 0 4pt; color: ${t.accent}; }
.doc-subtitle { color: #666; font-size: 10.5pt; margin: 0 0 6pt; }
.doc-rule { height: 2px; background: ${t.accent}; opacity: .85; margin: 0 0 16pt; }
h1, h2, h3, h4, h5, h6 { color: ${t.accent}; line-height: 1.25; break-after: avoid; }
.body > :first-child { margin-top: 0; }
.body > :last-child { margin-bottom: 0; }
h1 { font-size: 16pt; margin: 16pt 0 6pt; }
h2 { font-size: 14pt; margin: 14pt 0 5pt; }
h3 { font-size: 12pt; margin: 12pt 0 4pt; }
h4, h5, h6 { font-size: 11pt; margin: 10pt 0 3pt; }
p, ul, ol { margin: 0 0 7pt; }
li { margin: 2pt 0; }
a { color: ${t.accent}; text-decoration: underline; }
blockquote { margin: 8pt 0; padding: 2pt 0 2pt 10pt; border-left: 3px solid ${t.accent}; color: #444; }
code { font-family: ${FONT_STACK.mono}; font-size: 90%; background: #f2f2f2; padding: 0 3px; border-radius: 3px; }
pre { background: #f6f8fa; border: 1px solid #ddd; border-radius: 6px; padding: 8pt 10pt; margin: 8pt 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 9.5pt; line-height: 1.45; break-inside: avoid; }
pre code { background: none; padding: 0; font-size: inherit; }
table { border-collapse: collapse; width: 100%; margin: 8pt 0; font-size: 10pt; }
th, td { border: 1px solid #bbb; padding: 4pt 7pt; text-align: left; vertical-align: top; }
th { background: #f0f0f0; font-weight: 600; }
thead { display: table-header-group; }
tr, img, pre, blockquote { break-inside: avoid; }
img { max-width: 100%; height: auto; }
hr { border: 0; border-top: 1px solid #ccc; margin: 12pt 0; }
/* overflow stays visible: KaTeX clips wide display math itself; hiding it here would silently cut long equations. */
.katex-display { margin: 8pt 0; }
.doc-footer { color: #888; font-size: 8.5pt; margin-top: 18pt; padding-top: 6pt; border-top: 1px solid #eee; }
`;
}

/** Title block + rendered body + footer as inner HTML (used by both preview and PDF). */
export async function buildDocumentBodyHtml(
  markdown: string,
  template: PdfTemplate,
  lang = 'en',
): Promise<string> {
  const title = (template.title || 'Document').replace(/\s+/g, ' ').trim();
  // Trim blank lines only; leading indentation can be meaningful Markdown code.
  const body = (markdown || '').replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, '');
  const header =
    `<h1 class="doc-title">${escapeHtml(title)}</h1>` +
    (template.subtitle ? `<p class="doc-subtitle">${escapeHtml(template.subtitle)}</p>` : '') +
    `<div class="doc-rule"></div>`;
  const renderedBody = body.trim() ? await renderMarkdownToHtml(body) : '';
  // Drop a leading H1 that repeats the title so the title is never printed
  // twice at the top of the document.
  const content = body.trim() ? `<div class="body">${stripLeadingTitleHeading(renderedBody, title)}</div>` : '';
  const footer = template.footer
    ? `<div class="doc-footer">${escapeHtml(template.footer)}</div>`
    : '';
  return `<div class="doc" lang="${escapeHtml(lang)}">${header}${content}${footer}</div>`;
}

/** A self-contained, print-ready HTML document from markdown text and a template. */
export async function buildDocumentHtml(
  markdown: string,
  template: PdfTemplate,
  lang = 'en',
  katexCssUrl?: string,
): Promise<string> {
  const title = (template.title || 'Document').replace(/\s+/g, ' ').trim();
  const css = katexCssUrl ? `<link rel="stylesheet" href="${escapeHtml(katexCssUrl)}">` : '';
  // Render Mermaid diagrams to SVG data URLs so the preview matches the PDF.
  const withDiagrams = await replaceMermaidBlocks(markdown);
  const body = await buildDocumentBodyHtml(withDiagrams, template, lang);
  return `<!doctype html><html lang="${escapeHtml(lang)}"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>${css}<style>${buildDocumentCss(template)}</style></head><body>${body}</body></html>`;
}

/** Turn a title into a safe file name. */
export function documentFilename(title: string, ext = 'pdf'): string {
  return `${(title || 'document').replace(/\s+/g, '-').replace(/[^\w.-]+/g, '').replace(/^-+|-+$/g, '') || 'document'}.${ext}`;
}

/**
 * Inject subtle page-boundary guides into a preview document.
 *
 * The PDF paginates at a content height of (page height − 2×margin), so the
 * preview marks each of those intervals so page boundaries are visible
 * without a second renderer. The guide is a short dashed tick on the LEFT
 * EDGE only — it never spans the content area, so no guide line can ever
 * cross ordinary text. The guide is a pure CSS overlay
 * (pointer-events: none, aria-hidden) and does not alter document content;
 * the printed/PDF output never receives it.
 */
export function withPreviewPageGuides(html: string, page: PdfPage, marginMm: number, orientation: 'portrait' | 'landscape' = 'portrait', custom?: { width: number; height: number }): string {
  const dims = pageDimsMm(page, orientation, custom);
  const contentHeightMm = dims.height - 2 * marginMm;
  const intervalPx = Math.round(contentHeightMm * (96 / 25.4));
  const guide = `<style>
body { position: relative; }
.pdf-page-guides { position: absolute; left: 0; top: 0; width: 0; height: 0;
  pointer-events: none; z-index: 5; }
.pdf-page-guides span { position: absolute; left: 0; width: 7px;
  border-left: 1px dashed #d1d5db; }
</style><div class="pdf-page-guides" aria-hidden="true">${Array.from(
    { length: Math.ceil(100000 / intervalPx) },
    (_v, i) => `<span style="top:${(i + 1) * intervalPx}px"></span>`,
  ).join('')}</div>`;
  return html.replace('</body>', `${guide}</body>`);
}

/**
 * Resolve the KaTeX stylesheet URL for the current document.
 *
 * KaTeX ships its CSS as a Vite asset; importing it with `?url` gives the
 * built URL. Returns undefined when the import fails (math then renders as
 * plain text rather than breaking the document).
 */
export async function loadKatexCssUrl(): Promise<string | undefined> {
  try {
    return new URL((await import('katex/dist/katex.min.css?url')).default, window.location.href).href;
  } catch {
    return undefined;
  }
}

/**
 * Normalize text for title-vs-heading comparison: decode entities, drop tags
 * (with separator), collapse whitespace and case.
 */
function normalizeForCompare(s: string): string {
  return decodeHtmlEntities(s)
    .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Remove a leading `<h1>` from the rendered body when its text is the same
 * as the document title — the title block already renders it, so keeping the
 * heading would duplicate it at the top of the document. Only an exact
 * (normalized) match is removed; a different first heading always stays.
 */
function stripLeadingTitleHeading(bodyHtml: string, title: string): string {
  const normalizedTitle = normalizeForCompare(title);
  if (!normalizedTitle) return bodyHtml;

  type HtmlNode = {
    nodeName: string;
    tagName?: string;
    value?: string;
    childNodes?: HtmlNode[];
  };

  // Parse instead of relying on an anchored regex: copied web/Word content
  // commonly wraps the first heading in one or more layout containers.
  const fragment = parseFragment(bodyHtml) as unknown as HtmlNode;
  const structuralWrappers = new Set(['div', 'main', 'section', 'article', 'header', 'footer']);

  const textContent = (node: HtmlNode): string => {
    if (node.nodeName === '#text') return node.value ?? '';
    return (node.childNodes ?? []).map(textContent).join('');
  };

  const hasVisibleContent = (node: HtmlNode): boolean => {
    if (node.nodeName === '#text') return Boolean((node.value ?? '').trim());
    if (node.nodeName === '#comment') return false;
    const tag = (node.tagName ?? '').toLowerCase();
    if (['img', 'svg', 'canvas', 'video', 'audio', 'iframe', 'object', 'embed', 'hr'].includes(tag)) return true;
    if (tag === 'br' || tag === 'wbr') return false;
    return (node.childNodes ?? []).some(hasVisibleContent);
  };

  const firstMeaningfulNode = (
    parent: HtmlNode,
  ): { parent: HtmlNode; index: number; node: HtmlNode } | null => {
    const children = parent.childNodes ?? [];
    for (let index = 0; index < children.length; index++) {
      const node = children[index];
      if (node.nodeName === '#comment' || !hasVisibleContent(node)) continue;
      const tag = (node.tagName ?? '').toLowerCase();
      if (structuralWrappers.has(tag)) {
        const nested = firstMeaningfulNode(node);
        if (nested) return nested;
        continue;
      }
      return { parent, index, node };
    }
    return null;
  };

  const first = firstMeaningfulNode(fragment);
  const tag = (first?.node.tagName ?? '').toLowerCase();
  if (!first || !/^h[1-6]$/.test(tag)) return bodyHtml;
  if (normalizeForCompare(textContent(first.node)) !== normalizedTitle) return bodyHtml;

  first.parent.childNodes?.splice(first.index, 1);
  // The fragment is still a parse5 DocumentFragment; the narrower local node
  // shape above is used only for safe traversal and mutation.
  return serialize(fragment as unknown as P5.DocumentFragment);
}

/**
 * Truncate to at most `max` characters on a word boundary — never mid-word,
 * so no half-word fragments (e.g. "Te") leak into the visible title.
 */
function truncateWords(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.lastIndexOf(' ', max);
  return (cut > 0 ? s.slice(0, cut) : s.slice(0, max)).trim();
}

/**
 * Remove fenced and indented code from title candidates. Markdown-looking
 * headings inside examples are content, not document titles.
 */
function stripCodeBlocksForTitle(markdown: string): string {
  const kept: string[] = [];
  const tick = String.fromCharCode(96);
  let fence: { char: string; length: number } | null = null;

  for (const line of markdown.split('\n')) {
    const rest = line.replace(/^ {0,3}/, '');
    const marker = rest.match(new RegExp('^(' + tick + '{3,}|~{3,})'))?.[1] ?? null;

    if (fence) {
      if (marker && marker[0] === fence.char && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker) {
      fence = { char: marker[0], length: marker.length };
      continue;
    }
    if (/^(?: {4,}|\t)/.test(line)) continue;
    kept.push(line);
  }

  // HTML comments and code-like elements can contain apparent heading tags too.
  return kept.join('\n')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(pre|script|style|textarea|template|code)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
}

/**
 * Derive a document title from content while ignoring headings inside code
 * samples. Pasted HTML and clipboard fragment markers are supported.
 */
export function deriveTitle(markdown: string, fallback = 'Document'): string {
  // Preserve leading whitespace: it distinguishes indented Markdown code blocks.
  const text = markdown || '';
  if (!text.trim()) return fallback;

  const markerStripped = stripClipboardFragmentMarkers(text);
  const titleSource = stripCodeBlocksForTitle(markerStripped);
  // Candidate sources, best first: markdown heading → HTML heading → first line.
  const mdHeading = titleSource.match(/^\s{0,3}#{1,6}\s+(.+)$/m);
  const htmlHeading = titleSource.match(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i);
  const candidate = mdHeading?.[1] ?? htmlHeading?.[1] ?? titleSource.split('\n').find(l => l.trim()) ?? '';

  const clean = decodeHtmlEntities(candidate)
    // Strip any remaining tags/comments. Tags become spaces so adjacent
    // element text never concatenates without separation.
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
    // Drop markdown emphasis/heading markers that leaked into the candidate.
    .replace(/[#*_\x60>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean ? truncateWords(clean, 80) : fallback;
}
// ── Mermaid diagrams ──────────────────────────────────────────────────────────
const MERMAID_RE = /```mermaid\s*\n([\s\S]*?)```/g;

let mermaidPromise: Promise<typeof import('mermaid').default> | null = null;
function loadMermaid(): Promise<typeof import('mermaid').default> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid')
      .then(m => m.default)
      .then(mermaid => {
        mermaid.initialize({ startOnLoad: false, securityLevel: 'loose' });
        return mermaid;
      })
      .catch(err => { mermaidPromise = null; throw err; });
  }
  return mermaidPromise;
}

/** Render a single Mermaid source string to an SVG. */
export async function renderMermaidToSvg(code: string): Promise<string> {
  const mermaid = await loadMermaid();
  const id = `mmd-${Math.random().toString(36).slice(2, 9)}`;
  const { svg } = await mermaid.render(id, code.trim());
  return svg;
}

/**
 * Replace every ```mermaid block in the markdown with a data-URL image so it
 * renders in both the preview and the exported PDF. Blocks that fail to render
 * are left untouched (shown as code) rather than breaking the whole document.
 */
export async function replaceMermaidBlocks(markdown: string): Promise<string> {
  const matches = [...markdown.matchAll(MERMAID_RE)];
  if (matches.length === 0) return markdown;
  const rendered = await Promise.all(
    matches.map(async m => {
      try {
        const svg = await renderMermaidToSvg(m[1]);
        const data = btoa(unescape(encodeURIComponent(svg)));
        return `![diagram](data:image/svg+xml;base64,${data})`;
      } catch {
        return null;
      }
    }),
  );
  let out = '';
  let last = 0;
  matches.forEach((m, i) => {
    out += markdown.slice(last, m.index);
    out += rendered[i] ?? m[0];
    last = m.index + m[0].length;
  });
  out += markdown.slice(last);
  return out;
}

// ── Real PDF file generation ──────────────────────────────────────────────────

/** Physical page dimensions in millimetres (portrait). */
export const PAGE_DIMS_MM: Record<Exclude<PdfPage, 'custom'>, { width: number; height: number }> = {
  a4: { width: 210, height: 297 },
  letter: { width: 215.9, height: 279.4 },
  a3: { width: 297, height: 420 },
  legal: { width: 215.9, height: 355.6 },
};

/** Clamp a user-provided physical dimension to a printer-friendly range. */
function clampPageDimension(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.round(Math.min(1000, Math.max(100, value as number)) * 10) / 10;
}

/** Effective page dimensions (mm) for a page size and orientation. */
export function pageDimsMm(
  page: PdfPage,
  orientation: 'portrait' | 'landscape',
  custom?: { width: number; height: number },
) {
  const dims = page === 'custom'
    ? { width: clampPageDimension(custom?.width, 210), height: clampPageDimension(custom?.height, 297) }
    : PAGE_DIMS_MM[page];
  return orientation === 'landscape'
    ? { width: dims.height, height: dims.width }
    : dims;
}

/**
 * Open the browser's print dialog for the document (choose "Save as PDF").
 * Uses a hidden same-origin iframe so text stays selectable and Hindi, tables
 * and math print exactly as rendered.
 */
export async function printDocument(
  markdown: string,
  template: PdfTemplate,
  lang = 'en',
): Promise<void> {
  let katexCssUrl: string | undefined;
  try {
    katexCssUrl = new URL((await import('katex/dist/katex.min.css?url')).default, window.location.href).href;
  } catch { /* math prints without its stylesheet */ }
  const withDiagrams = await replaceMermaidBlocks(markdown);
  const html = await buildDocumentHtml(withDiagrams, template, lang, katexCssUrl);
  const title = (template.title || 'Document').replace(/\s+/g, ' ').trim();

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
      document.title = title;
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
