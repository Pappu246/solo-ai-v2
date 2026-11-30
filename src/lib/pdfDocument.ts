import { renderMarkdownToHtml, escapeHtml, decodeHtmlEntities, stripClipboardFragmentMarkers } from './exportPdf';

export type PdfPage = 'a4' | 'letter' | 'a3' | 'legal';
export type PdfFont = 'sans' | 'serif' | 'mono';

export interface PdfTemplate {
  page: PdfPage;
  /** Page margin in millimetres. */
  margin: number;
  font: PdfFont;
  /** Accent colour used for the title rule, headings and links. */
  accent: string;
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
];

/** Screen width (px at 96dpi) of each page, used to size the render canvas. */
export const PAGE_WIDTH_PX: Record<PdfPage, number> = { a4: 794, letter: 816, a3: 1123, legal: 816 };

const FONT_STACK: Record<PdfFont, string> = {
  sans: "system-ui, -apple-system, 'Segoe UI', 'Noto Sans', 'Noto Sans Devanagari', 'Nirmala UI', Mangal, Arial, sans-serif",
  serif: "Georgia, 'Times New Roman', 'Noto Serif', 'Noto Serif Devanagari', serif",
  mono: "Consolas, Menlo, 'SF Mono', 'Courier New', monospace",
};

export function buildDocumentCss(t: PdfTemplate): string {
  const PAGE_SIZES: Record<PdfPage, string> = {
    a4: 'A4',
    letter: '8.5in 11in',
    a3: 'A3',
    legal: '8.5in 14in',
  };
  const size = PAGE_SIZES[t.page];
  return `
@page { size: ${size}; margin: ${t.margin}mm; }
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
  const body = (markdown || '').trim();
  const header =
    `<h1 class="doc-title">${escapeHtml(title)}</h1>` +
    (template.subtitle ? `<p class="doc-subtitle">${escapeHtml(template.subtitle)}</p>` : '') +
    `<div class="doc-rule"></div>`;
  const renderedBody = body ? await renderMarkdownToHtml(body) : '';
  // Drop a leading H1 that repeats the title so the title is never printed
  // twice at the top of the document.
  const content = body ? `<div class="body">${stripLeadingTitleHeading(renderedBody, title)}</div>` : '';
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
 * Inject a subtle page-boundary guide into a preview document.
 *
 * The PDF paginates at a content height of (page height − 2×margin), so the
 * preview draws a faint dashed line at each of those intervals to make page
 * boundaries visible without a second renderer or editor. The guide is a pure
 * CSS overlay (pointer-events: none) and does not alter the document content.
 * Only the preview uses this; the printed/PDF output is unaffected.
 */
export function withPreviewPageGuides(html: string, page: PdfPage, marginMm: number): string {
  const contentHeightMm = PAGE_DIMS_MM[page].height - 2 * marginMm;
  const intervalPx = Math.round(contentHeightMm * (96 / 25.4));
  const guide = `<style>
body { position: relative; }
.pdf-page-guides { position: absolute; inset: 0; pointer-events: none; z-index: 5;
  background-image: repeating-linear-gradient(to bottom,
    transparent 0, transparent calc(${intervalPx}px - 1px),
    #d1d5db calc(${intervalPx}px - 1px), #d1d5db ${intervalPx}px);
}
</style><div class="pdf-page-guides" aria-hidden="true"></div>`;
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
  const m = bodyHtml.match(/^\s*<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  if (!m || normalizeForCompare(m[1]) !== normalizedTitle) return bodyHtml;
  return bodyHtml.slice(m[0].length).replace(/^\s+/, '');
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
 * Derive a document title from its content when the user leaves the title
 * blank: the first markdown heading, then the first HTML heading, then the
 * first non-empty line, truncated to a readable length.
 *
 * Pasted HTML (ChatGPT/web/Word copy, possibly wrapped in clipboard fragment
 * markers) is handled carefully so raw markup never becomes the visible title:
 *   - The first HTML heading's *text* is used — not the raw markup — so
 *     adjacent elements never concatenate without separation.
 *   - HTML entities are decoded (`&amp;` → `&`) so the title never shows
 *     encoded markup.
 *   - Truncation happens on a word boundary, never mid-word.
 */
export function deriveTitle(markdown: string, fallback = 'Document'): string {
  const text = (markdown || '').trim();
  if (!text) return fallback;

  // Candidate sources, best first: markdown heading → HTML heading → first line.
  const mdHeading = text.match(/^\s{0,3}#{1,6}\s+(.+)$/m);
  const markerStripped = stripClipboardFragmentMarkers(text);
  const htmlHeading = markerStripped.match(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i);
  const candidate = mdHeading?.[1] ?? htmlHeading?.[1] ?? text.split('\n').find(l => l.trim()) ?? '';

  const clean = decodeHtmlEntities(candidate)
    // Strip any remaining tags/comments. Tags become spaces so adjacent
    // element text never concatenates without separation.
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
    // Drop markdown emphasis/heading markers that leaked into the candidate.
    .replace(/[#*_`>]+/g, ' ')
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
export const PAGE_DIMS_MM: Record<PdfPage, { width: number; height: number }> = {
  a4: { width: 210, height: 297 },
  letter: { width: 215.9, height: 279.4 },
  a3: { width: 297, height: 420 },
  legal: { width: 215.9, height: 355.6 },
};

/** CSS pixels per millimetre at 96dpi — the unit bridge between screen and PDF. */
const MM_TO_CSS_PX = 96 / 25.4;

/** Content box of a page in millimetres, given the page size and margin. */
export function contentBoxMm(page: PdfPage, marginMm: number) {
  const { width, height } = PAGE_DIMS_MM[page];
  return {
    pageWidthMm: width,
    pageHeightMm: height,
    marginMm,
    contentWidthMm: width - 2 * marginMm,
    contentHeightMm: height - 2 * marginMm,
  };
}

/**
 * Elements whose contents should not be split across a page boundary when a
 * reasonable break point exists (tables, diagrams, images, equations,
 * headings, block-level body children). Long paragraphs that exceed a page
 * still flow, because no break point can keep them whole.
 */
const BREAK_SENSITIVE_SELECTOR =
  '.doc > *, .body > *, table, pre, blockquote, img, hr, .katex-display, svg, ' +
  'h1, h2, h3, h4, h5, h6';

/** A vertical band of content in full-capture-canvas bitmap pixels. */
export interface PageSlice {
  /** 1-based physical page number. */
  index: number;
  /** Slice start, inclusive, in canvas bitmap pixels. */
  startPx: number;
  /** Slice end, exclusive, in canvas bitmap pixels. */
  endPx: number;
}

/**
 * Plan per-page content slices for a rasterized document.
 *
 * All coordinates are in full-capture-canvas bitmap pixels (the html2canvas
 * output). The document is divided into disjoint, contiguous slices: slice N
 * covers [startPx, endPx) and slice N+1 starts exactly at slice N's end, so
 * every document region appears exactly once — no overlap, no gap, no
 * duplicated band.
 *
 * Break selection per page:
 *   1. If a break-sensitive block straddles the natural page end and its top
 *      is at least 25% down the page, break at the block's top so the whole
 *      block moves to the next page (keeps tables/diagrams/images/equations/
 *      headings together where possible).
 *   2. Otherwise, if a content boundary falls past 60% of the page span,
 *      break there (avoids large blank areas at page bottoms).
 *   3. Otherwise cut at the exact page end — long paragraphs flow across
 *      pages, and blocks taller than a page are split as CSS would.
 *
 * Pure function — unit-testable without a DOM.
 */
export function planPageSlices(opts: {
  docHeightPx: number;
  contentHeightPx: number;
  /** Tops of all block-level content boundaries, canvas bitmap px. */
  boundariesPx: number[];
  /** Top/bottom bands of break-sensitive blocks, canvas bitmap px. */
  blocksPx: Array<{ top: number; bottom: number }>;
}): PageSlice[] {
  const { docHeightPx, contentHeightPx, boundariesPx, blocksPx } = opts;
  const slices: PageSlice[] = [];
  let pageStart = 0;
  let pageNumber = 1;

  while (pageStart < docHeightPx - 0.5) {
    const pageEnd = Math.min(pageStart + contentHeightPx, docHeightPx);
    const span = pageEnd - pageStart;

    // 1. Largest boundary past 60% of the page span.
    let best60 = 0;
    for (const b of boundariesPx) {
      if (b > pageStart && b <= pageEnd && b - pageStart > span * 0.6 && b > best60) {
        best60 = b;
      }
    }

    // 2. Break-sensitive block straddling the page end — keep it whole on
    //    the next page when its top is at least a quarter-page down.
    let straddleCut = 0;
    for (const block of blocksPx) {
      if (block.top > pageStart && block.top <= pageEnd && block.bottom > pageEnd) {
        const cut = block.top - pageStart;
        if (cut >= span * 0.25 && (straddleCut === 0 || block.top < straddleCut)) {
          straddleCut = block.top;
        }
      }
    }

    const candidates = [best60, straddleCut].filter(v => v > 0);
    // Round the cut to whole canvas pixels so adjacent slices are exactly
    // contiguous at the pixel level (no sub-pixel seams or dropped rows).
    const cut = candidates.length ? Math.round(Math.min(...candidates)) : Math.round(pageEnd);

    slices.push({ index: pageNumber, startPx: pageStart, endPx: cut });
    pageNumber++;
    pageStart = cut;
  }
  return slices;
}

/**
 * Render the document to a real, downloadable PDF file using html2canvas + jsPDF.
 * Works fully client-side (no server, no API key) and handles text, images and
 * Mermaid diagrams. Falls back to the browser print dialog if the PDF stack
 * cannot initialise.
 *
 * Each physical PDF page is a cropped slice of the captured document canvas,
 * drawn exactly once at the page's content-area origin. Page geometry and
 * margins are applied explicitly here (width/height, margin box, content-area
 * dimensions and content positioning) — the download never relies on @page
 * CSS during a screen capture.
 */
export async function downloadPdf(
  markdown: string,
  template: PdfTemplate,
  filename: string,
  lang = 'en',
): Promise<void> {
  const withDiagrams = await replaceMermaidBlocks(markdown);
  const css = buildDocumentCss(template);

  // Explicit page geometry (item: real margins). The capture canvas is the
  // page's content area only — the same box the PDF places content in — so
  // what is captured maps 1:1 onto the content area of each physical page.
  const box = contentBoxMm(template.page, template.margin);
  const contentWidthPx = Math.round(box.contentWidthMm * MM_TO_CSS_PX);

  // KaTeX CSS is required for math formulas to render. Load it as a URL and
  // inject a <link> into the capture document so html2canvas sees the styles.
  let katexCssUrl: string | undefined;
  try {
    katexCssUrl = new URL((await import('katex/dist/katex.min.css?url')).default, window.location.href).href;
  } catch { /* math renders as plain text without the stylesheet */ }

  const body = await buildDocumentBodyHtml(withDiagrams, template, lang);

  // Capture inside an isolated same-origin iframe. The app shell's global
  // stylesheet uses oklch() colors, which html2canvas 1.x cannot parse
  // ("Attempting to parse an unsupported color function oklch") and the
  // stylesheet would otherwise leak into the PDF's computed styles. The
  // iframe document carries only the document's own CSS.
  const html = `<!doctype html><html lang="${escapeHtml(lang)}"><head><meta charset="utf-8">`
    + (katexCssUrl ? `<link rel="stylesheet" href="${escapeHtml(katexCssUrl)}">` : '')
    + `<style>${css}</style></head><body>${body}</body></html>`;

  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.tabIndex = -1;
  iframe.style.cssText = 'position:fixed;left:-99999px;top:0;width:' + contentWidthPx + 'px;border:0;';
  document.body.appendChild(iframe);

  try {
    await new Promise<void>((resolve, reject) => {
      iframe.onload = () => resolve();
      iframe.onerror = () => reject(new Error('capture frame failed to load'));
      iframe.srcdoc = html;
    });

    const [{ default: html2canvas }, { default: jsPDF }] = await Promise.all([
      import('html2canvas'),
      import('jspdf'),
    ]);

    const doc = iframe.contentDocument;
    if (!doc) throw new Error('capture frame unavailable');
    const container = doc.body;

    // Wait for the stylesheet (if any) and any images to finish loading.
    await Promise.all([
      ...(katexCssUrl ? [new Promise<void>(res => {
        const links = [...container.querySelectorAll('link')];
        if (!links.length) { res(); return; }
        let remaining = links.length;
        const done = () => { if (--remaining <= 0) res(); };
        links.forEach(l => {
          if (l.sheet) { done(); return; }
          l.addEventListener('load', done, { once: true });
          l.addEventListener('error', done, { once: true });
        });
      })] : []),
      ...[...container.querySelectorAll('img')].map(img =>
        img.complete && (img as HTMLImageElement).naturalWidth > 0
          ? Promise.resolve()
          : new Promise<void>(res => { img.addEventListener('load', () => res(), { once: true }); img.addEventListener('error', () => res(), { once: true }); }),
      ),
    ]);

    const canvas = await html2canvas(container, {
      scale: 3,
      useCORS: true,
      allowTaint: false,
      backgroundColor: '#ffffff',
      logging: false,
      windowWidth: container.scrollWidth,
      windowHeight: container.scrollHeight,
    });

    const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: template.page });
    const pdfWidth = pdf.internal.pageSize.getWidth();
    const pdfHeight = pdf.internal.pageSize.getHeight();

    // The capture canvas maps onto the page's content area. bitmapPxPerMm
    // converts canvas bitmap pixels to millimetres of PDF content area.
    const bitmapPxPerMm = canvas.width / box.contentWidthMm;
    const contentHeightPx = Math.round(box.contentHeightMm * bitmapPxPerMm);

    // Content boundaries and break-sensitive blocks, measured in FULL-CAPTURE-
    // CANVAS coordinates: CSS pixels relative to the capture root (the iframe
    // <body>, whose only child is .doc), converted to canvas bitmap pixels
    // with the actual html2canvas scale (canvas.width / container.offsetWidth).
    // Title, subtitle, rule, body and footer all participate in the
    // page-coordinate calculations.
    const captureRect = container.getBoundingClientRect();
    const toCanvasPx = (cssPx: number) => cssPx * (canvas.width / container.offsetWidth);
    const boundaryEls = Array.from(container.querySelectorAll('.doc > *, .body > *'));
    const boundariesPx = boundaryEls.map(el => {
      const r = (el as HTMLElement).getBoundingClientRect();
      return toCanvasPx(r.top - captureRect.top);
    });
    const blocksPx = Array.from(container.querySelectorAll(BREAK_SENSITIVE_SELECTOR))
      .map(el => {
        const r = (el as HTMLElement).getBoundingClientRect();
        return { top: toCanvasPx(r.top - captureRect.top), bottom: toCanvasPx(r.bottom - captureRect.top) };
      });

    // Plan disjoint, contiguous per-page slices covering the whole document.
    const slices = planPageSlices({
      docHeightPx: canvas.height,
      contentHeightPx,
      boundariesPx,
      blocksPx,
    });

    for (const slice of slices) {
      // Each page beyond the first needs an explicit new page — jsPDF does
      // not auto-paginate when images are placed at the top of a page.
      if (slice.index > 1) pdf.addPage();
      const sliceHeightPx = slice.endPx - slice.startPx;
      if (sliceHeightPx < 1) continue;

      // Crop this page's band out of the source canvas. Each document region
      // is rendered exactly once on exactly one physical page, so pages can
      // never overlap, leave gaps, or duplicate content.
      const pageCanvas = document.createElement('canvas');
      pageCanvas.width = canvas.width;
      pageCanvas.height = sliceHeightPx;
      const pageCtx = pageCanvas.getContext('2d');
      if (!pageCtx) continue;
      pageCtx.drawImage(canvas, 0, slice.startPx, canvas.width, sliceHeightPx,
        0, 0, canvas.width, sliceHeightPx);

      // PNG is lossless — text stays sharp with no JPEG compression artifacts.
      const sliceDataUrl = pageCanvas.toDataURL('image/png');

      // Place the slice at the content-area origin: explicit left/top margin
      // offset, content width/height, on the full physical page from jsPDF.
      const sliceHeightMm = sliceHeightPx / bitmapPxPerMm;
      pdf.addImage(sliceDataUrl, 'PNG', box.marginMm, box.marginMm, box.contentWidthMm, sliceHeightMm);
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(8);
      pdf.setTextColor(150, 150, 150);
      pdf.text(String(slice.index), pdfWidth / 2, pdfHeight - 6, { align: 'center' });
    }
    pdf.save(filename);
  } finally {
    iframe.remove();
  }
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
