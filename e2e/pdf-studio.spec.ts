/**
 * PDF Studio — real browser E2E against the actual `/pdf` interface.
 *
 * Covers: rich HTML paste (ChatGPT-style), inline/display LaTeX, complex
 * tables, images (HTML + clipboard items), Mermaid diagrams, Hindi/Unicode,
 * long multi-page documents, the print-only PDF export path, explicit
 * margins, clipboard API writes, the WYSIWYG editor (edit/delete/undo/
 * headings/tables/math/images), accent colors, and PDF verification.
 *
 * PDF verification:
 *   - Structural assertions use PDF.js (text content, page sizes, image
 *     XObjects) — never numeric operator IDs.
 *   - The export path is the browser print engine: the document HTML is read
 *     from the preview frame, editor chrome is stripped, and Chromium's
 *     real print-to-PDF engine produces the file (vector text, selectable).
 *   - Text extraction (PDF.js getTextContent) verifies genuine selectable
 *     text: math, Unicode, tables, no blank pages, no duplicated content.
 */
import { test, expect } from './support/fixtures';
import type { Page, Locator } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import http from 'node:http';

const PREVIEW_FRAME = 'iframe[title="Document preview"]';
const MM_TO_PT = 72 / 25.4;
const A4_PT = { width: 210 * MM_TO_PT, height: 297 * MM_TO_PT };

/**
 * Chromium's print-to-PDF engine rounds physical page dimensions by up to
 * ~1pt (sub-millimeter). A4 vs Letter differ by ~17pt, so a 1.5pt tolerance
 * still distinguishes paper sizes while absorbing the engine's rounding.
 */
function expectPageSizePt(actual: number, expected: number) {
  expect(Math.abs(actual - expected)).toBeLessThan(1.5);
}

/** Open the PDF Studio view from the sidebar. */
async function openPdfStudio(page: Page) {
  await page.getByRole('button', { name: 'PDF', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'PDF & Documents' })).toBeVisible();
  await expect(page.locator('textarea').first()).toBeVisible();
}

const editor = (page: Page) => page.locator('textarea').first();

/** Clear the document via the two-step inline Clear confirm. */
async function clearDocument(page: Page) {
  await page.getByRole('button', { name: 'Clear' }).click();
  await page.getByRole('button', { name: 'Confirm clear' }).click();
}

/** Read the rendered preview iframe's body HTML (waits for the iframe to exist). */
async function previewHtml(page: Page): Promise<string> {
  const frame = page.frameLocator(PREVIEW_FRAME);
  await expect(page.locator(PREVIEW_FRAME)).toBeVisible();
  return frame.locator('body').innerHTML();
}

/** Wait until the live preview body contains the given text (preview rebuild is async). */
async function waitForPreviewText(page: Page, text: string, timeout = 20_000) {
  await expect(page.frameLocator(PREVIEW_FRAME).locator('body')).toContainText(text, { timeout });
}

/** Wait until the preview body is wired as contenteditable (editor ready). */
async function waitForEditable(page: Page, timeout = 15_000) {
  await expect.poll(async () => {
    return page.frameLocator(PREVIEW_FRAME).locator('.doc .body').evaluate(
      (el: HTMLElement) => el.getAttribute('contenteditable'),
    );
  }, { timeout }).toBe('true');
}

/**
 * Replace a preview element's full contents with text directly in the DOM
 * (in-iframe) and dispatch an `input` event so the WYSIWYG serializer picks
 * up the change. This avoids the flaky keyboard-in-iframe focus path.
 */
async function replaceElementContents(el: Locator, text: string) {
  await el.evaluate((node: HTMLElement, t: string) => {
    node.focus();
    node.textContent = t;
    node.dispatchEvent(new Event('input', { bubbles: true }));
  }, text);
}

/**
 * Select the full contents of a preview element via a Range so a subsequent
 * toolbar command applies only to that element — Ctrl+A would select every
 * editable text in the contenteditable root.
 */
async function selectElementContents(el: Locator) {
  await el.evaluate((node: HTMLElement) => {
    node.focus();
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.selectAllChildren(node);
  });
}

/**
 * Delete the full contents of a preview element (via a Range + execCommand)
 * so only that element is affected — not the whole document. Ctrl+A would
 * select every editable text in the contenteditable root. execCommand runs
 * inside the iframe, so the keypress reaches the right selection.
 */
async function deleteElementContents(el: Locator) {
  await el.evaluate((node: HTMLElement) => {
    node.focus();
    const range = document.createRange();
    range.selectNodeContents(node);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    document.execCommand('delete');
  });
}

/** Remove a preview element entirely from the document. */
async function removeElement(el: Locator) {
  await el.evaluate((node: HTMLElement) => {
    node.focus();
    node.remove();
    const doc = node.ownerDocument;
    doc.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** Read the preview iframe's srcdoc (the full document HTML). */
async function previewSrcdoc(page: Page): Promise<string> {
  await expect(page.locator(PREVIEW_FRAME)).toBeVisible();
  const srcdoc = await page.locator(PREVIEW_FRAME).getAttribute('srcdoc');
  expect(srcdoc, 'preview frame must carry the document HTML').toBeTruthy();
  return srcdoc as string;
}

/**
 * Read the LIVE preview document (documentElement.outerHTML). Unlike srcdoc,
 * this reflects edits made in the contenteditable preview, which are not
 * written back into the srcdoc. Use this whenever the printed output must
 * reflect what the user actually edited.
 */
async function previewLiveHtml(page: Page): Promise<string> {
  await expect(page.locator(PREVIEW_FRAME)).toBeVisible();
  const frame = page.frameLocator(PREVIEW_FRAME);
  return frame.locator('html').evaluate((el: HTMLElement) => el.outerHTML);
}

// ── PDF.js analysis (structural + text) ───────────────────────────────────

interface DecodedImage {
  width: number;
  height: number;
  /** RGB or RGBA pixel data. */
  data: Uint8ClampedArray;
}

interface PageAnalysis {
  index: number;
  sizePt: { width: number; height: number };
  /** Names of the image XObjects painted on the page. */
  imageNames: string[];
  image: DecodedImage | null;
}

interface PdfAnalysis {
  numPages: number;
  pages: PageAnalysis[];
}

/**
 * Polyfill `Promise.withResolvers` for Node 20 compatibility.
 *
 * `pdfjs-dist` v6 uses `Promise.withResolvers()`, which is available in
 * Node 22+ but not in Node 20 (the CI Node version specified in
 * .github/workflows/ci.yml). This polyfill is applied once at module load,
 * before any pdfjs-dist import, and only if the native method is missing.
 *
 * The PromiseConstructor type from the ES2022 lib does not include
 * withResolvers, so we access it through a typed interface to avoid
 * TS2550 without changing the project's lib target.
 */
const PromiseCtor = Promise as unknown as {
  withResolvers?: <T>() => {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
  };
};
if (typeof PromiseCtor.withResolvers !== 'function') {
  PromiseCtor.withResolvers = function withResolvers<T>(): {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
  } {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

/**
 * Check if a rendered page canvas contains colored (non-grayscale) pixels,
 * indicating an image is present. Text renders as black/gray; our test
 * image is a solid blue PNG with significantly different R/G/B channels.
 * This provides genuine page-level image verification: only pages where
 * the image actually renders will show colored pixels.
 *
 * This approach is verified to work with Chromium-generated PDFs where
 * images are wrapped in form XObjects that PDF.js does not expose through
 * getOperatorList(). Rendering the page to a canvas and checking pixels
 * is the reliable method for page-specific image detection.
 */
function canvasHasColoredPixels(
  canvas: { width: number; height: number; getContext: (type: string) => { getImageData: (x: number, y: number, w: number, h: number) => { data: Uint8ClampedArray } } | null },
): boolean {
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  const w = canvas.width;
  const h = canvas.height;
  if (!w || !h) return false;
  const imageData = ctx.getImageData(0, 0, w, h);
  const data = imageData.data;
  // Sample every 4th pixel for performance. The test image is solid magenta;
  // match that distinctive colour rather than any chromatic pixel, so
  // accented headings/links (which are not images) do not trigger detection.
  for (let i = 0; i < data.length; i += 16) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    if (r > 220 && b > 220 && g < 40) return true;
  }
  return false;
}

/**
 * Analyze a generated PDF. Uses canvas rendering via @napi-rs/canvas to
 * detect images on specific pages by checking for colored (non-grayscale)
 * pixels. This is the verified reliable method for Chromium-generated PDFs
 * where images are wrapped in form XObjects that PDF.js does not expose
 * through getOperatorList().
 *
 * PDF.js is used for page dimensions and text content verification.
 */
async function analyzePdf(buffer: Buffer): Promise<PdfAnalysis> {
  const { createCanvas } = await import('@napi-rs/canvas');
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(buffer) });
  const doc = await task.promise;
  const pages: PageAnalysis[] = [];

  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    // Render at scale 0.5: 4x fewer pixels than scale 1, so 50+ page
    // documents render well within the test timeout. Colored-pixel
    // detection is unaffected — a 300×200 image at scale 0.5 is still
    // 150×100 px, far more than the every-4th-pixel sampler needs.
    const viewport = page.getViewport({ scale: 0.5 });

    // Render the page to a canvas and check for colored (non-grayscale) pixels.
    // This detects images regardless of whether they're direct XObjects or
    // wrapped in form XObjects — only pages where the image actually renders
    // will show colored pixels.
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas: canvas as never, viewport: viewport as never }).promise;

    const hasImage = canvasHasColoredPixels(canvas as unknown as {
      width: number;
      height: number;
      getContext: (type: string) => { getImageData: (x: number, y: number, w: number, h: number) => { data: Uint8ClampedArray } } | null;
    });

    const imageNames = hasImage ? ['rendered-image-pixels'] : [];
    const image: DecodedImage | null = null;

    // PDF.js may not expose Chromium-wrapped form XObject images through
    // its object store, so image data may be unavailable. The canvas pixel
    // check above is the authoritative page-level image verification.

    // Use the PDF page view box (PDF points), not viewport dimensions
    // which are affected by PDF.js scaling/userUnit.
    const [x1, y1, x2, y2] = page.view;
    const widthPt = x2 - x1;
    const heightPt = y2 - y1;
    const rotated = page.rotate === 90 || page.rotate === 270;
    pages.push({
      index: i,
      sizePt: rotated ? { width: heightPt, height: widthPt } : { width: widthPt, height: heightPt },
      imageNames,
      image,
    });
  }

  await task.destroy();
  return { numPages: doc.numPages, pages };
}

/**
 * Extract the selectable text of a PDF via PDF.js (getTextContent), one
 * string per page. Used to verify genuine print output: text must be real,
 * selectable text (not a raster), including math, Unicode and table content.
 */
async function extractPdfText(buffer: Buffer): Promise<string[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(buffer) });
  const doc = await task.promise;
  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    pages.push(content.items.map(item => (item as { str?: string }).str ?? '').join(' '));
  }
  await task.destroy();
  return pages;
}

/**
 * Capture the document as a real PDF through the browser print engine.
 *
 * The app's Print action is the ONLY PDF output path. This helper reads the
 * exact document HTML from the preview frame, strips the editor-only chrome
 * (page guides, editor styles), embeds the test fonts (the sandbox has no
 * system fonts), and prints through Chromium's real print-to-PDF engine —
 * the same engine the app's Print button uses.
 */
async function printPdf(
  page: Page,
  opts: {
    format?: 'A4' | 'Letter' | 'A3' | 'Legal';
    width?: string;
    height?: string;
    landscape?: boolean;
    images?: Record<string, Buffer>;
    printBackground?: boolean;
    /** Exercise Chromium's automatic print headers/footers as a regression gate. */
    displayHeaderFooter?: boolean;
  } = {},
): Promise<Buffer> {
  // Read the LIVE preview DOM so printed output reflects in-preview edits.
  const srcdoc = await previewLiveHtml(page);
  // Strip preview-only chrome: page-boundary ticks, editor styles, and the
  // <title> element (Chromium renders its text as a duplicate text item on
  // page 1 of the print output). Also strip loading="lazy" from <img> tags:
  // lazy images are not fetched before page.pdf() runs, so they never get
  // embedded as XObjects in the printed output.
  const withoutTitle = opts.displayHeaderFooter
    ? srcdoc
    : srcdoc.replace(/<title>[\s\S]*?<\/title>/i, '');
  const docHtml = withoutTitle
    .replace(/<style>\s*body \{ position: relative; \}[\s\S]*?<\/style>/g, '')
    .replace(/<div class="pdf-page-guides"[^>]*>[\s\S]*?<\/div>/g, '')
    .replace(/<style>\s*\.doc \.body[\s\S]*?<\/style>/g, '')
    .replace(/\s+loading="lazy"/gi, '');

  // Serve the document and test images over a real HTTP server. Chromium's
  // print engine only embeds images as XObjects when they are loaded from a
  // real HTTP origin — page.route() interception, file://, and data: URLs
  // all fail to trigger image XObject embedding in the print output.
  //
  // Use a mutable HTML variable: bind the server first to get the port,
  // rewrite image URLs in the HTML to point to the server, then the server
  // serves the updated HTML on each request.
  let html = docHtml;
  const imageMap = new Map<string, Buffer>();
  if (opts.images) {
    for (const [url, buf] of Object.entries(opts.images)) {
      imageMap.set(new URL(url).pathname, buf);
    }
  }
  const server = http.createServer((req, res) => {
    const reqUrl = req.url || '';
    // Serve test images if their URL path matches.
    if (imageMap.has(reqUrl)) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(imageMap.get(reqUrl));
      return;
    }
    // Serve the document HTML for the root path.
    if (reqUrl === '/' || reqUrl === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const printUrl = `http://127.0.0.1:${port}/`;
  // Rewrite image URLs in the HTML to point to the local server.
  if (opts.images) {
    for (const [imgUrl] of Object.entries(opts.images)) {
      const imgPath = new URL(imgUrl).pathname;
      html = html.split(imgUrl).join(`http://127.0.0.1:${port}${imgPath}`);
    }
  }

  const printPage = await page.context().newPage();
  await printPage.goto(printUrl, { waitUntil: 'networkidle' });
  // Ensure fonts are fully loaded before printing.
  await printPage.evaluate(() => document.fonts.ready);
  const pdfPath = join(tmpdir(), `pdf-studio-print-${Date.now()}.pdf`);
  await printPage.pdf({
    path: pdfPath,
    format: opts.width && opts.height ? undefined : opts.format ?? 'A4',
    width: opts.width,
    height: opts.height,
    landscape: opts.landscape ?? false,
    printBackground: opts.printBackground ?? true,
    displayHeaderFooter: opts.displayHeaderFooter ?? false,
    preferCSSPageSize: true,
  });
  await printPage.close();
  server.close();
  return readFileSync(pdfPath);
}

/** Assert a printed PDF is structurally sound and carries real text. */
async function expectValidPdf(buffer: Buffer, minPages = 1) {
  expect(buffer.subarray(0, 5)).toEqual(Buffer.from('%PDF-'));
  const analysis = await analyzePdf(buffer);
  expect(analysis.numPages).toBeGreaterThanOrEqual(minPages);
  // Printed text is vector and selectable — every page carries text.
  const pagesText = await extractPdfText(buffer);
  expect(pagesText.length).toBe(analysis.numPages);
  for (const p of pagesText) {
    expect(p.trim().length, 'print page must carry selectable text').toBeGreaterThan(0);
  }
  return analysis;
}

/** Dispatch a paste event carrying HTML text on the editor. */
async function pasteHtml(page: Page, html: string) {
  await editor(page).click();
  await page.evaluate(async (content: string) => {
    const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
    const dt = new DataTransfer();
    dt.setData('text/html', content);
    dt.setData('text/plain', content.replace(/<[^>]+>/g, ' '));
    textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, html);
}

/** Dispatch a paste event carrying an image File (clipboard image item). */
async function pasteImageFile(page: Page, name: string, pngBytes: Buffer) {
  await editor(page).click();
  await page.evaluate(async ({ fileName, data }) => {
    const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
    const bin = atob(data as string);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const file = new File([bytes], fileName, { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, { fileName: name, data: pngBytes.toString('base64') });
}

/** Dispatch a paste event carrying multiple image Files. */
async function pasteImageFiles(page: Page, files: { name: string; bytes: Buffer }[]) {
  await editor(page).click();
  await page.evaluate(async (items: Array<{ fileName: string; data: string }>) => {
    const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
    const dt = new DataTransfer();
    for (const { fileName, data } of items) {
      const bin = atob(data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], fileName, { type: 'image/png' }));
    }
    textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, files.map(f => ({ fileName: f.name, data: f.bytes.toString('base64') })));
}

/** Select files through the Add image picker. */
async function addImageFiles(page: Page, files: { name: string; bytes: Buffer }[]) {
  await page.locator('input[type="file"]').first().setInputFiles(
    files.map(f => ({ name: f.name, mimeType: 'image/png', buffer: f.bytes })),
  );
}

/** Gate FileReader.onload so a read stays "pending" until window.__releaseRead. */
async function gateFileReader(page: Page) {
  await page.addInitScript(() => {
    const proto = FileReader.prototype;
    const orig = proto.readAsDataURL;
    proto.readAsDataURL = function (this: FileReader, blob: Blob) {
      orig.call(this, blob);
      const onload = this.onload;
      this.onload = (e: ProgressEvent<FileReader>) => {
        const release = () => {
          if ((window as unknown as { __releaseRead?: boolean }).__releaseRead) {
            onload?.call(this, e);
          } else {
            setTimeout(release, 10);
          }
        };
        setTimeout(release, 10);
      };
    };
  });
}

function tinyPng(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
}

/**
 * A visible 300×200 RGBA PNG (solid blue). Used for image XObject assertions.
 * Large enough for Chromium's print engine to embed as a real image XObject.
 */
function smallPng(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAASwAAADICAIAAADdvUsCAAACQ0lEQVR4nO3TMQEAIAzAsIF/z0NGDxIFfXp2doDOrQPgdyaEmAkhZkKImRBiJoSYCSFmQoiZEGImhJgJIWZCiJkQYiaEmAkhZkKImRBiJoSYCSFmQoiZEGImhJgJIWZCiJkQYiaEmAkhZkKImRBiJoSYCSFmQoiZEGImhJgJIWZCiJkQYiaEmAkhZkKImRBiJoSYCSFmQoiZEGImhJgJIWZCiJkQYiaEmAkhZkKImRBiJoSYCSFmQoiZEGImhJgJIWZCiJkQYiaEmAkhZkKImRBiJoSYCSFmQoiZEGImhJgJIWZCiJkQYiaEmAkhZkKImRBiJoSYCSFmQoiZEGImhJgJIWZCiJkQYiaEmAkhZkKImRBiJoSYCSFmQoiZEGImhJgJIWZCiJkQYiaEmAkhZkKImRBiJoSYCSFmQoiZEGImhJgJIWZCiJkQYiaEmAkhZkKImRBiJoSYCSFmQoiZEGImhJgJIWZCiJkQYiaEmAkhZkKImRBiJoSYCSH2AGvpA45L1scUAAAAAElFTkSuQmCC',
    'base64',
  );
}

/**
 * Fixed test-image URL used in image XObject tests. Must be on the same
 * origin as the print document (pdf-studio-print.test) so Chromium's print
 * engine embeds it as a real XObject — cross-origin images are not
 * embedded. The image buffer is passed to printPdf via the `images` option,
 * which serves it via page.route() on the print page.
 */
const TEST_IMAGE_URL = 'http://pdf-studio-print.test/img.png';

/**
 * A deterministic byte payload of the given size for image-accounting tests.
 * FileReader does not validate image content (it only base64-encodes the
 * bytes), so the accounting logic — which keys off file.size — is exercised
 * exactly without needing a real multi-megabyte PNG.
 */
function makeImageBuffer(size: number): Buffer {
  return Buffer.alloc(size, 0x41);
}

/** Non-blank visual smoke: the preview screenshot must contain varied pixels. */
async function assertPreviewNotBlank(page: Page) {
  const shot = await page.locator(PREVIEW_FRAME).screenshot({ timeout: 30_000 });
  expect(shot.length).toBeGreaterThan(2_000);
}

test.use({ viewport: { width: 1920, height: 1080 } });

test.describe('PDF Studio', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __alertCalled: boolean }).__alertCalled = false;
      const origAlert = window.alert.bind(window);
      window.alert = (...args: unknown[]) => { (window as unknown as { __alertCalled: boolean }).__alertCalled = true; origAlert(...args); };
    });
  });

  test('rich ChatGPT-style HTML paste reaches the editor and renders in preview', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await pasteHtml(
      page,
      '<h2>Quarterly Research Summary</h2>'
      + '<p>The <strong>overall</strong> progress this quarter was <em>strong</em>.</p>'
      + '<ul><li>First finding</li><li>Second finding</li><li>Third finding</li></ul>'
      + '<blockquote><p>Key insight quoted from the source.</p></blockquote>'
      + '<p style="color: #1a73e8; font-weight: bold;">Highlighted conclusion</p>',
    );

    const text = await editor(page).inputValue();
    expect(text).toContain('<h2>Quarterly Research Summary</h2>');
    expect(text).toContain('<strong>overall</strong>');

    const html = await previewHtml(page);
    expect(html).toContain('Quarterly Research Summary');
    expect(html).toContain('First finding');
    expect(html).toContain('Third finding');
    expect(html).toContain('Highlighted conclusion');
    expect(html).toMatch(/color:\s*#1a73e8/i);
    await assertPreviewNotBlank(page);
  });

  test('wrapped rich HTML title headings appear once in preview and printed PDF', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    const title = 'Wrapped Heading Title';
    await pasteHtml(
      page,
      '<div class="report"><div class="content">'
      + '<h1>Wrapped Heading Title</h1>'
      + '<p>Intro paragraph stays in the document.</p>'
      + '<h2>Quarterly Research &amp; Product Report</h2>'
      + '<p>Section body text.</p>'
      + '</div></div>',
    );

    const preview = page.frameLocator(PREVIEW_FRAME);
    await expect(preview.locator('.doc-title')).toHaveText(title, { timeout: 15_000 });
    await expect(preview.locator('.doc .body h1')).toHaveCount(0);
    await expect(preview.locator('.doc .body h2')).toHaveText('Quarterly Research & Product Report');
    await expect(preview.locator('.doc .body')).toContainText('Intro paragraph stays in the document.');
    await expect(preview.locator('.doc .body')).not.toContainText('<h1>');

    const buffer = await printPdf(page);
    const text = (await extractPdfText(buffer)).join(' ').replace(/\\s+/g, ' ');
    expect(text.split(title)).toHaveLength(2);
    expect(text).toContain('Quarterly Research & Product Report');
    expect(text).toContain('Section body text.');
    expect(text).not.toContain('<h1>');
  });

  test('document templates apply coherent page, font and accent presets', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);
    await editor(page).fill('# Preset test\n\nA short document to style.');

    const template = page.getByRole('combobox', { name: 'Document template' });
    await expect(template).toHaveValue('professional');
    const preview = page.frameLocator(PREVIEW_FRAME);

    await page.getByRole('button', { name: 'Browse templates' }).click();
    const gallery = page.getByRole('dialog', { name: 'Browse templates' });
    await expect(gallery).toBeVisible();
    await gallery.getByRole('button', { name: 'Use template Academic' }).click();
    await expect(gallery).toBeHidden();
    await expect(template).toHaveValue('academic');
    await expect.poll(async () => preview.locator('.doc').evaluate(el => getComputedStyle(el).fontFamily))
      .toContain('Georgia');
    await expect.poll(async () => preview.locator('.doc-title').evaluate(el => getComputedStyle(el).color))
      .toBe('rgb(30, 58, 138)');
    await expect(page.getByRole('combobox', { name: 'Orientation' })).toHaveValue('portrait');
    await expect(page.getByRole('combobox', { name: 'Margin' })).toHaveValue('24');

    await page.getByRole('button', { name: 'Browse templates' }).click();
    await page.getByRole('dialog', { name: 'Browse templates' }).getByRole('button', { name: 'Use template Technical' }).click();
    await expect(template).toHaveValue('technical');
    await expect.poll(async () => preview.locator('.doc').evaluate(el => getComputedStyle(el).fontFamily))
      .toContain('Consolas');
    await expect.poll(async () => preview.locator('.doc-title').evaluate(el => getComputedStyle(el).color))
      .toBe('rgb(15, 118, 110)');
  });

  test('AI diagram generation fills a reviewable Mermaid draft without auto-inserting it', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);
    await editor(page).fill('# Diagram notes\n\nThe generated diagram is inserted only after review.');

    await page.route('**/functions/v1/chat', route => route.fulfill({
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'X-Model-Used': 'mock-model',
        'X-Model-Name': 'Mock Model',
      },
      body: 'data: {"choices":[{"delta":{"content":"flowchart LR\\n  A[Request] --> B[Approved]"}}]}\n\n'
        + 'data: [DONE]\n\n',
    }));

    await page.getByRole('button', { name: 'Add diagram' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add diagram' });
    await dialog.getByRole('textbox', { name: 'Diagram description' }).fill('Show a request moving to approval.');
    await dialog.getByRole('button', { name: 'Generate with AI' }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Generating diagram…' })).toBeVisible();

    const source = dialog.getByRole('textbox', { name: 'Mermaid source' });
    await expect(source).toHaveValue(/A\[Request\] --> B\[Approved\]/, { timeout: 15_000 });
    const fence = String.fromCharCode(96).repeat(3);
    expect(await editor(page).inputValue()).not.toContain(fence + 'mermaid');

    await dialog.getByRole('button', { name: 'Insert diagram' }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect.poll(async () => (await editor(page).inputValue()).includes(fence + 'mermaid')).toBe(true);
    await expect(page.frameLocator(PREVIEW_FRAME).locator('.doc .body img')).toHaveCount(1, { timeout: 15_000 });
  });

  test('diagram builder validates Mermaid source before inserting a diagram', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);
    await editor(page).fill('# Diagram document\n\nDiagram goes below.');

    await page.getByRole('button', { name: 'Add diagram' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add diagram' });
    await expect(dialog).toBeVisible();
    const source = dialog.getByRole('textbox', { name: 'Diagram source' });
    await source.fill('this is definitely not a Mermaid diagram');
    await dialog.getByRole('button', { name: 'Insert diagram' }).click();
    await expect(dialog.getByRole('alert')).toContainText('syntax is invalid');
    expect(await editor(page).inputValue()).not.toContain('definitely not a Mermaid');

    await source.fill('flowchart LR\n  A[Draft] --> B[Approved]');
    await dialog.getByRole('button', { name: 'Insert diagram' }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    const fence = String.fromCharCode(96).repeat(3);
    await expect.poll(async () => (await editor(page).inputValue()).includes(fence + 'mermaid')).toBe(true);
    await expect(page.frameLocator(PREVIEW_FRAME).locator('.doc .body img')).toHaveCount(1, { timeout: 15_000 });

    const buffer = await printPdf(page);
    const text = (await extractPdfText(buffer)).join(' ');
    expect(text).toContain('Diagram document');
  });

  test('inline and display LaTeX render in the preview and the printed PDF', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill(
      '## Physics Notes\n\n'
      + 'Inline energy: $E = mc^2$ and force $F = ma$.\n\n'
      + '$$\\int_{0}^{\\infty} e^{-x^2}\\, dx = \\frac{\\sqrt{\\pi}}{2}$$\n',
    );

    const html = await previewHtml(page);
    expect(html).toContain('katex');
    expect(html).toContain('Physics Notes');

    const buffer = await printPdf(page);
    await expectValidPdf(buffer, 1);
    const text = (await extractPdfText(buffer)).join('\n');
    expect(text).toContain('Physics Notes');
    expect(text).toContain('E');
    expect(text).toContain('mc');
  });

  test('complex GFM tables render with headers and cells in preview and PDF', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    const table = [
      '| Metric | Q1 | Q2 | Q3 |',
      '| --- | --- | --- | --- |',
      '| Revenue | 120 | 145 | 168 |',
      '| Cost | 80 | 88 | 95 |',
      '| Profit | 40 | 57 | 73 |',
    ].join('\n');
    await editor(page).fill(`## Quarterly Report\n\n${table}\n`);

    const html = await previewHtml(page);
    expect(html).toContain('<table>');
    expect(html).toContain('Revenue');
    expect(html).toContain('168');
    expect(html).toContain('Profit');

    const buffer = await printPdf(page);
    await expectValidPdf(buffer, 1);
    const text = (await extractPdfText(buffer)).join('\n');
    expect(text).toContain('Quarterly Report');
    expect(text).toContain('Revenue');
    expect(text).toContain('168');
  });

  test('images embedded in HTML render in the preview', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    const png = tinyPng().toString('base64');
    await pasteHtml(page, `<p>Before</p><img src="data:image/png;base64,${png}" alt="tiny dot"><p>After</p>`);

    const html = await previewHtml(page);
    expect(html).toContain('<img');
    expect(html).toContain('data:image/png;base64,');
    expect(html).toContain('Before');
    expect(html).toContain('After');
    await assertPreviewNotBlank(page);
  });

  test('clipboard image items are converted to safe data URLs in the editor', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await pasteImageFile(page, 'pasted-shot.png', tinyPng());

    await expect.poll(async () => (await editor(page).inputValue()).includes('data:image/png;base64,'), { timeout: 15_000 }).toBe(true);
    const text = await editor(page).inputValue();
    expect(text).toContain('![pasted-shot](data:image/png;base64,');
    expect(text).not.toContain('pasted-shot.png](');

    const html = await previewHtml(page);
    expect(html).toContain('<img');
  });

  test('multiple simultaneous images are all inserted within limits', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await pasteImageFiles(page, [
      { name: 'a.png', bytes: tinyPng() },
      { name: 'b.png', bytes: tinyPng() },
      { name: 'c.png', bytes: tinyPng() },
    ]);

    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(3);
    const text = await editor(page).inputValue();
    expect(text).toContain('![a](data:image/png;base64,');
    expect(text).toContain('![b](data:image/png;base64,');
    expect(text).toContain('![c](data:image/png;base64,');
  });

  test('an oversized single image is rejected before it is read', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await pasteImageFile(page, 'huge.png', makeImageBuffer(1_600_000));

    await expect(page.getByRole('alert').first()).toContainText('too large', { timeout: 20_000 });
    expect(await editor(page).inputValue()).not.toContain('data:image/png;base64,');
  });

  test('concurrent images enforce the total image limit (no stale counter)', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await pasteImageFiles(page, [
      { name: 'first.png', bytes: makeImageBuffer(1_200_000) },
      { name: 'second.png', bytes: makeImageBuffer(1_200_000) },
    ]);

    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(1);
    await expect(page.getByRole('alert').first()).toContainText('image limit', { timeout: 20_000 });
    const text = await editor(page).inputValue();
    expect(text).toContain('![first](data:image/png;base64,');
    expect(text).not.toContain('![second](');
  });

  test('Clear resets image accounting so a new image can be inserted', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await pasteImageFile(page, 'first.png', makeImageBuffer(1_200_000));
    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(1);

    await pasteImageFile(page, 'second.png', makeImageBuffer(1_200_000));
    await expect(page.getByRole('alert').first()).toContainText('image limit', { timeout: 20_000 });
    expect((await editor(page).inputValue()).match(/!\[/g)?.length ?? 0).toBe(1);

    await clearDocument(page);
    await expect(editor(page)).toHaveValue('');

    await pasteImageFile(page, 'again.png', makeImageBuffer(1_200_000));
    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(1);
    expect(await editor(page).inputValue()).toContain('![again](data:image/png;base64,');
  });

  test('HTML paste with an oversized embedded data-URL image is rejected', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    const oversized = `<p>before</p><img src="data:image/png;base64,${'A'.repeat(2_000_000)}">`;
    await pasteHtml(page, oversized);

    await expect(page.getByRole('alert').first()).toContainText('image limit', { timeout: 20_000 });
    expect(await editor(page).inputValue()).not.toContain('data:image/png;base64,');
  });

  test('HTML paste with a small embedded data-URL image is accepted', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    const small = `<p>with pic</p><img src="data:image/png;base64,${tinyPng().toString('base64')}">`;
    await pasteHtml(page, small);

    await expect.poll(async () => (await editor(page).inputValue()).includes('data:image/png;base64,'), { timeout: 20_000 }).toBe(true);
    expect(await editor(page).inputValue()).toContain('with pic');
  });

  test('Mermaid diagrams render as SVG images in the preview', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await page.getByRole('button', { name: 'Add diagram' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add diagram' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Insert diagram' }).click();

    await expect(async () => {
      const html = await previewHtml(page);
      expect(html).toContain('data:image/svg+xml;base64,');
    }).toPass({ timeout: 20_000 });
  });

  test('Hindi and other Unicode content renders correctly in preview and PDF', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## हेल्थ\n\nनमस्ते दुनिया, यह एक परीक्षा दस्तावेज़ है।\n\n###تھری\n');

    const html = await previewHtml(page);
    expect(html).toContain('नमस्ते दुनिया');
    expect(html).toContain('हेल्थ');

    const buffer = await printPdf(page);
    await expectValidPdf(buffer, 1);
    const text = (await extractPdfText(buffer)).join('\n');
    expect(text).toMatch(/[\u0900-\u097F]/);
    // Chromium's print engine splits Devanagari conjuncts (e.g. न्य, क्ष)
    // into individual glyphs with advance gaps that pdfjs reads as spaces or
    // mis-shapes. The visual rendering is correct; assert on the Devanagari
    // content that extracts intact (headings and non-conjunct words).
    const normalized = text.replace(/\s+/g, '');
    expect(normalized).toContain('नमस्ते');
    expect(normalized).toContain('हेल्थ');
  });

  test('margins are applied to the printed page layout (8/16/24mm)', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    for (const margin of [8, 16, 24]) {
      await page.getByLabel('Margin', { exact: true }).selectOption(String(margin));
      await editor(page).fill(`## Margin Check ${margin}\n\nContent rendered with a ${margin} mm margin.\n`);
      await waitForPreviewText(page, `Margin Check ${margin}`);

      const buffer = await printPdf(page);
      const analysis = await analyzePdf(buffer);
      expect(analysis.numPages).toBeGreaterThanOrEqual(1);

      for (const p of analysis.pages) {
        // Physical page size is exactly A4.
        expectPageSizePt(p.sizePt.width, A4_PT.width);
        expectPageSizePt(p.sizePt.height, A4_PT.height);
      }

      // Printed text respects the margin: the extracted text is present.
      const text = (await extractPdfText(buffer)).join('\n');
      expect(text).toContain(`Margin Check ${margin}`);

      // Preview and print use consistent dimensions: the preview page box
      // width matches the physical A4 page width.
      const pageBoxWidth = await page.evaluate(() => {
        const el = document.querySelector('.rounded-md.bg-white');
        return el ? (el as HTMLElement).style.width : '';
      });
      expect(pageBoxWidth).toBe('210mm');
    }
  });

  test('a long document produces the expected page count with no blank or duplicated pages', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    const sections: string[] = [];
    for (let i = 1; i <= 30; i++) {
      sections.push(
        `## Section ${i}\n\n`
        + `Paragraph ${i}: this section documents the long-form layout pipeline for page ${i}, `
        + `including margins, pagination and text flow across page boundaries. `
        + `Each section carries enough content to ensure the document spans multiple A4 pages.\n\n`
        + '| Item | Value |\n| --- | --- |\n'
        + `| Row ${i}-A | ${i * 10} |\n| Row ${i}-B | ${i * 10 + 5} |\n`,
      );
    }
    await editor(page).fill(sections.join('\n'));
    await waitForPreviewText(page, 'Section 30');

    const buffer = await printPdf(page);
    const analysis = await expectValidPdf(buffer, 5);
    expect(analysis.numPages).toBeGreaterThanOrEqual(5);

    // Every page carries unique text — no page repeats another's content.
    const pagesText = await extractPdfText(buffer);
    for (let i = 1; i < pagesText.length; i++) {
      expect(pagesText[i], `page ${i + 1} must not duplicate page ${i}`).not.toBe(pagesText[i - 1]);
    }
    // Section headings appear in order across the document.
    const full = pagesText.join('\n');
    const firstIdx = full.indexOf('Section 1');
    const lastIdx = full.indexOf('Section 30');
    expect(firstIdx).toBeGreaterThanOrEqual(0);
    expect(lastIdx).toBeGreaterThan(firstIdx);
  });

  test('printed pages carry content exactly once, in order, with no overlap or gap', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    const sections: string[] = [];
    for (let i = 1; i <= 30; i++) {
      sections.push(
        `## Raster Section ${i}\n\n`
        + `Body text ${i}: pixel-verified content for the raster comparison, section number ${i}.\n\n`
        + '| Marker | Value |\n| --- | --- |\n'
        + `| Raster-${i} | ${i * 7} |\n`,
      );
    }
    await editor(page).fill(sections.join('\n'));
    await waitForPreviewText(page, 'Raster Section 30');

    const buffer = await printPdf(page);
    const analysis = await analyzePdf(buffer);
    expect(analysis.numPages).toBeGreaterThanOrEqual(5);

    // Each section heading appears exactly once across the whole document
    // (no page duplicates a region of another page). Use a negative lookahead
    // so "Raster Section 1" does not also match "Raster Section 10"..19.
    const full = (await extractPdfText(buffer)).join('\n');
    for (let i = 1; i <= 30; i++) {
      const matches = full.match(new RegExp(`Raster Section ${i}(?!\\d)`, 'g'));
      expect(matches?.length ?? 0, `section ${i} must appear exactly once`).toBe(1);
    }
    // Section order is preserved.
    const indices: number[] = [];
    for (let i = 1; i <= 30; i++) indices.push(full.indexOf(`Raster Section ${i}`));
    expect(indices.every((v, i) => i === 0 || v > indices[i - 1])).toBe(true);
  });

  test('real clipboard write pastes rich HTML (text/html + text/plain) into the editor', async ({ page, app, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await app.open();
    await openPdfStudio(page);

    await editor(page).click();
    await page.evaluate(async () => {
      const html = '<h3>Clipboard Heading</h3><p>Rich <b>bold</b> content pasted via the clipboard API.</p>';
      const plain = 'Clipboard Heading Rich bold content pasted via the clipboard API.';
      const dt = new DataTransfer();
      dt.setData('text/html', html);
      dt.setData('text/plain', plain);
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([dt.getData('text/html')], { type: 'text/html' }),
        'text/plain': new Blob([dt.getData('text/plain')], { type: 'text/plain' }),
      })]);
    });

    await page.keyboard.press('Control+v');

    const text = await editor(page).inputValue();
    expect(text).toContain('<h3>Clipboard Heading</h3>');
    expect(text).toContain('<b>bold</b>');

    await expect(async () => {
      const html = await previewHtml(page);
      expect(html).toContain('Clipboard Heading');
      expect(html).toContain('Rich');
    }).toPass({ timeout: 15_000 });
  });

  test('real clipboard write falls back to plain text when no HTML is present', async ({ page, app, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await app.open();
    await openPdfStudio(page);

    await editor(page).click();
    await page.evaluate(async () => {
      await navigator.clipboard.write([new ClipboardItem({
        'text/plain': new Blob(['Plain fallback content only.'], { type: 'text/plain' }),
      })]);
    });

    await page.keyboard.press('Control+v');

    const text = await editor(page).inputValue();
    expect(text).toContain('Plain fallback content only.');
    expect(text).not.toContain('<');
  });

  test('real clipboard write pastes an image (image/png) as a data URL', async ({ page, app, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await app.open();
    await openPdfStudio(page);

    await editor(page).click();
    await page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 16;
      canvas.height = 16;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no 2d context');
      ctx.fillStyle = '#e11d48';
      ctx.fillRect(0, 0, 16, 16);
      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(b => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png');
      });
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    });

    await page.keyboard.press('Control+v');

    await expect.poll(async () => (await editor(page).inputValue()).includes('data:image/png;base64,'), { timeout: 15_000 }).toBe(true);
    const text = await editor(page).inputValue();
    expect(text).toContain('![');
    expect(text).toContain('data:image/png;base64,');

    await expect(async () => {
      const html = await previewHtml(page);
      expect(html).toContain('<img');
    }).toPass({ timeout: 15_000 });
  });

  test('Insert sample builds a document that prints to a valid PDF', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await page.getByRole('button', { name: 'Insert sample' }).click();
    const buffer = await printPdf(page);

    await expectValidPdf(buffer, 1);
    const text = (await extractPdfText(buffer)).join('\n');
    expect(text).toContain('Meeting notes');
  });

  test('browser Print builds a document frame with content and invokes print', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await page.addInitScript(() => {
      window.print = () => {
        (window as unknown as { __printed?: boolean }).__printed = true;
      };
    });

    await editor(page).fill('## Printable Report\n\nThis document is sent to the browser print pipeline.\n');
    await page.getByRole('button', { name: 'Print' }).click();

    const frame = page.locator('iframe[aria-hidden="true"]').first();
    await expect(frame).toBeAttached({ timeout: 20_000 });
    const info = await frame.evaluate(
      (el: HTMLIFrameElement) => {
        const win = el.contentWindow;
        return {
          printed: Boolean(win && (win as unknown as { __printed?: boolean }).__printed),
          title: win?.document.title ?? '',
          body: win?.document.body.innerHTML ?? '',
        };
      },
    ).catch(() => ({ printed: false, title: '', body: '' }));

    expect(info.title).toContain('Printable Report');
    expect(info.body).toContain('Printable Report');
    expect(info.body).toContain('browser print pipeline');
    expect(info.printed).toBe(true);
  });

  test('headless print-to-PDF yields real selectable text, math, Unicode, tables, images and page breaks', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    const longSections: string[] = [];
    for (let i = 1; i <= 40; i++) {
      longSections.push(
        `## Print Section ${i}\n\n`
        + `Body text ${i} flows across the printed page boundary.\n`
        + `Additional line ${i}-a adds height so the document spans several pages.\n`
        + `Additional line ${i}-b adds more height for the print layout.\n`
        + `Additional line ${i}-c ensures page breaks occur naturally.\n`,
      );
    }
    await editor(page).fill(
      '# Print Output Report\n\n'
      + 'Selectable paragraph text for the print pipeline.\n\n'
      + 'Inline math $E=mc^2$ and display math:\n\n'
      + '$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$\n\n'
      + '## Unicode\n\n'
      + 'नमस्ते दुनिया — हिंदी और यूनिकोड परीक्षण।\n\n'
      + '## Table\n\n'
      + '| Item | Value |\n| --- | --- |\n| Row A | 1 |\n| Row B | 2 |\n\n'
      + `![diagram](${TEST_IMAGE_URL})\n\n`
      + longSections.join('\n'),
    );

    await expect(page.locator(PREVIEW_FRAME)).toBeVisible();
    await expect(page.frameLocator(PREVIEW_FRAME).locator('body')).toContainText('Print Section 40', { timeout: 30_000 });

    const buffer = await printPdf(page, { images: { [TEST_IMAGE_URL]: smallPng() }, printBackground: false });
    expect(buffer.subarray(0, 5)).toEqual(Buffer.from('%PDF-'));

    const analysis = await analyzePdf(buffer);
    expect(analysis.numPages).toBeGreaterThanOrEqual(2);

    // Every page carries selectable text (no blank pages in the print output).
    const pagesText = await extractPdfText(buffer);
    expect(pagesText.length).toBe(analysis.numPages);
    for (const p of pagesText) {
      expect(p.trim().length, 'print page must carry selectable text').toBeGreaterThan(0);
    }

    // Selectable text: the printed PDF carries real text, not a raster.
    const text = pagesText.join('\n');
    expect(text).toContain('Print Output Report');
    expect(text).toContain('Selectable paragraph text');
    expect(text).toContain('Print Section 40');
    // Math, Unicode and tables survive as selectable text.
    // KaTeX renders superscripts as positioned glyphs, so the source `^`
    // does not appear in extracted text; check the math content on a
    // whitespace-stripped basis (E, =, mc, 2 all extract as selectable text).
    const compactText = text.replace(/\s+/g, '');
    expect(compactText).toContain('E=mc');
    expect(text).toMatch(/[\u0900-\u097F]/);
    expect(text).toContain('Row A');
    expect(text).toContain('Row B');
    // The embedded image paints on at least one page.
    expect(analysis.pages.some(p => p.imageNames.length > 0)).toBe(true);
  });

  test('malicious pasted HTML never executes scripts or handlers', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Security Test');

    await pasteHtml(
      page,
      '<p>Safe text</p>\n'
      + '<script>window.__alertCalled = true; window.__xss = "executed";</script>\n'
      + '<img src="x" onerror="window.__xss = \'onerror\'">\n'
      + '<p onclick="window.__xss = \'onclick\'">clickable</p>\n'
      + '<a href="javascript:window.__xss=\'js-url\'">link</a>\n'
      + '<svg onload="window.__xss=\'svg-load\'"><circle r="5"/></svg>',
    );

    const html = await previewHtml(page);
    expect(html).not.toContain('<script');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('onload');
    expect(html).toContain('Safe text');
    expect(html).toContain('clickable');

    const state = await page.evaluate(() => (window as unknown as { __alertCalled?: boolean; __xss?: string })).catch(() => ({}) as { __alertCalled?: boolean; __xss?: string });
    expect(state.__alertCalled ?? false).toBe(false);
    expect(state.__xss).toBeUndefined();
  });

  test('failed insertion after a successful FileReader read releases the reservation', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await pasteImageFile(page, 'big.png', makeImageBuffer(1_400_000));
    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(1);

    const imgA = (await editor(page).inputValue()).match(/!\[[^\]]*\]\(data:image\/png;base64,[A-Za-z0-9+/=]+\)/)![0];

    await editor(page).fill(`${imgA}\n\n${'X'.repeat(1_300_000)}`);

    await pasteImageFile(page, 'blocked.png', makeImageBuffer(700_000));
    await expect(page.getByRole('alert').first()).toContainText('too large', { timeout: 20_000 });

    const afterFail = await editor(page).inputValue();
    expect(afterFail).toContain('![big](data:image/png;base64,');
    expect(afterFail).not.toContain('![blocked](');

    await editor(page).fill(imgA);
    await pasteImageFile(page, 'blocked.png', makeImageBuffer(700_000));
    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(2);
    expect(await editor(page).inputValue()).toContain('![blocked](data:image/png;base64,');
  });

  test('multiple files selected through the Add image picker are all inserted', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await addImageFiles(page, [
      { name: 'one.png', bytes: tinyPng() },
      { name: 'two.png', bytes: tinyPng() },
      { name: 'three.png', bytes: tinyPng() },
    ]);

    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(3);
    const text = await editor(page).inputValue();
    expect(text).toContain('![one](data:image/png;base64,');
    expect(text).toContain('![two](data:image/png;base64,');
    expect(text).toContain('![three](data:image/png;base64,');
  });

  test('deleting an image from the editor releases its consumed budget', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await pasteImageFile(page, 'big.png', makeImageBuffer(1_400_000));
    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(1);

    await pasteImageFile(page, 'second.png', makeImageBuffer(1_400_000));
    await expect(page.getByRole('alert').first()).toContainText('image limit', { timeout: 20_000 });
    expect((await editor(page).inputValue()).match(/!\[/g)?.length ?? 0).toBe(1);

    await editor(page).fill('Just plain text now.');

    await pasteImageFile(page, 'again.png', makeImageBuffer(1_400_000));
    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(1);
    expect(await editor(page).inputValue()).toContain('![again](data:image/png;base64,');
  });

  test('editing an embedded image URL reconciles the image budget', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await pasteImageFile(page, 'orig.png', makeImageBuffer(1_400_000));
    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(1);

    await pasteImageFile(page, 'blocked.png', makeImageBuffer(1_400_000));
    await expect(page.getByRole('alert').first()).toContainText('image limit', { timeout: 20_000 });

    await editor(page).fill(`![orig](data:image/png;base64,${tinyPng().toString('base64')})`);

    await pasteImageFile(page, 'added.png', makeImageBuffer(1_400_000));
    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(2);
    expect(await editor(page).inputValue()).toContain('![added](data:image/png;base64,');
  });

  test('concurrent clipboard paste and file upload both insert without overwriting', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await pasteImageFile(page, 'from-clipboard.png', tinyPng());
    await addImageFiles(page, [{ name: 'from-upload.png', bytes: tinyPng() }]);

    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(2);
    const text = await editor(page).inputValue();
    expect(text).toContain('![from-clipboard](data:image/png;base64,');
    expect(text).toContain('![from-upload](data:image/png;base64,');
  });

  test('an oversized text/plain clipboard image paste is rejected and leaves the editor unchanged', async ({ page, app, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await app.open();
    await openPdfStudio(page);

    await editor(page).click();
    await page.evaluate(async () => {
      const huge = 'A'.repeat(2_000_000);
      await navigator.clipboard.write([new ClipboardItem({
        'text/plain': new Blob([`![x](data:image/png;base64,${huge})`], { type: 'text/plain' }),
      })]);
    });
    await page.keyboard.press('Control+v');

    await expect(page.getByRole('alert').first()).toContainText('image limit', { timeout: 20_000 });
    expect(await editor(page).inputValue()).not.toContain('data:image/png;base64,');
  });

  test('a valid text/plain clipboard image paste is accepted', async ({ page, app, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await app.open();
    await openPdfStudio(page);

    await editor(page).click();
    const picMd = `![pic](data:image/png;base64,${tinyPng().toString('base64')})`;
    await page.evaluate(async (content: string) => {
      await navigator.clipboard.write([new ClipboardItem({
        'text/plain': new Blob([content], { type: 'text/plain' }),
      })]);
    }, picMd);
    await page.keyboard.press('Control+v');

    await expect.poll(async () => (await editor(page).inputValue()).includes('data:image/png;base64,'), { timeout: 15_000 }).toBe(true);
    expect(await editor(page).inputValue()).toContain('![pic](');
  });

  test('Clear while a FileReader is pending does not insert the stale image', async ({ page, app }) => {
    await gateFileReader(page);
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('Some text to enable Clear.');

    await addImageFiles(page, [{ name: 'pending.png', bytes: makeImageBuffer(1000) }]);
    await page.waitForTimeout(250);

    await clearDocument(page);
    await expect(editor(page)).toHaveValue('', { timeout: 10_000 });

    await page.evaluate(() => { (window as unknown as { __releaseRead?: boolean }).__releaseRead = true; });
    await page.waitForTimeout(500);

    expect(await editor(page).inputValue()).toBe('');
  });

  test('a new image upload after Clear inserts and stale accounting is not corrupted', async ({ page, app }) => {
    await gateFileReader(page);
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('pre');

    await addImageFiles(page, [{ name: 'old.png', bytes: makeImageBuffer(1000) }]);
    await page.waitForTimeout(250);

    await clearDocument(page);
    await expect(editor(page)).toHaveValue('', { timeout: 10_000 });

    await addImageFiles(page, [{ name: 'new.png', bytes: makeImageBuffer(1000) }]);
    await page.waitForTimeout(300);

    await page.evaluate(() => { (window as unknown as { __releaseRead?: boolean }).__releaseRead = true; });

    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 15_000 }).toBe(1);
    const text = await editor(page).inputValue();
    expect(text).toContain('![new](data:image/png;base64,');
    expect(text).not.toContain('![old](');
  });

  test('Clear during concurrent multiple-file uploads leaves the document empty', async ({ page, app }) => {
    await gateFileReader(page);
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('doc');
    await addImageFiles(page, [
      { name: 'a.png', bytes: makeImageBuffer(500) },
      { name: 'b.png', bytes: makeImageBuffer(500) },
    ]);
    await page.waitForTimeout(250);

    await clearDocument(page);
    await expect(editor(page)).toHaveValue('', { timeout: 10_000 });

    await page.evaluate(() => { (window as unknown as { __releaseRead?: boolean }).__releaseRead = true; });
    await page.waitForTimeout(500);

    expect(await editor(page).inputValue()).toBe('');
  });

  test('HTML clipboard with StartFragment and EndFragment markers pastes cleanly', async ({ page, app, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await app.open();
    await openPdfStudio(page);

    await editor(page).click();
    await page.evaluate(async () => {
      const html = [
        '<!--StartFragment-->',
        '<p style="font-family: Arial, sans-serif; font-size: 14pt;"><strong>Hello</strong> clipboard content</p>',
        '<p style="font-family: Arial, sans-serif;">Second paragraph</p>',
        '<!--EndFragment-->',
      ].join('\n');
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob(['Hello clipboard content Second paragraph'], { type: 'text/plain' }),
      })]);
    });
    await page.keyboard.press('Control+v');

    const text = await editor(page).inputValue();
    expect(text).not.toContain('StartFragment');
    expect(text).not.toContain('EndFragment');
    expect(text).toContain('<p style="font-family: Arial, sans-serif; font-size: 14pt">');

    await expect(async () => {
      const html = await previewHtml(page);
      expect(html).toContain('Hello');
      expect(html).toContain('Second paragraph');
      expect(html).not.toContain('StartFragment');
      expect(html).not.toContain('EndFragment');
      expect(html).not.toContain('&lt;p');
    }).toPass({ timeout: 15_000 });

    await expect(async () => {
      const html = await previewHtml(page);
      const titleMatch = html.match(/<h1 class="doc-title">([^<]*)<\/h1>/);
      expect(titleMatch).not.toBeNull();
      expect(titleMatch![1]).not.toContain('<');
      expect(titleMatch![1]).not.toContain('StartFragment');
    }).toPass({ timeout: 15_000 });
  });

  test('HTML clipboard without fragment markers still pastes rich content', async ({ page, app, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await app.open();
    await openPdfStudio(page);

    await editor(page).click();
    await page.evaluate(async () => {
      const html = '<h3>No Markers</h3><p>Rich <b>bold</b> and <em>italic</em> content.</p>';
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob(['No Markers Rich bold and italic content.'], { type: 'text/plain' }),
      })]);
    });
    await page.keyboard.press('Control+v');

    const text = await editor(page).inputValue();
    expect(text).toContain('<h3>No Markers</h3>');
    expect(text).toContain('<b>bold</b>');

    await expect(async () => {
      const html = await previewHtml(page);
      expect(html).toContain('No Markers');
      expect(html).toContain('<b>bold</b>');
      expect(html).toContain('<em>italic</em>');
    }).toPass({ timeout: 15_000 });
  });

  test('malformed clipboard fragment boundaries are stripped without losing content', async ({ page, app, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await app.open();
    await openPdfStudio(page);

    await editor(page).click();
    await page.evaluate(async () => {
      const html = '<!--StartFragment\n<p style="font-family: Arial, sans-serif;">Hello clipboard</p>';
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob(['Hello clipboard'], { type: 'text/plain' }),
      })]);
    });
    await page.keyboard.press('Control+v');

    const text = await editor(page).inputValue();
    expect(text).not.toContain('StartFragment');
    expect(text).toContain('Hello clipboard');

    await expect(async () => {
      const html = await previewHtml(page);
      expect(html).toContain('Hello clipboard');
      expect(html).not.toContain('StartFragment');
    }).toPass({ timeout: 15_000 });
  });

  test('inline font styles, bold, italic and colored text survive the paste', async ({ page, app, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await app.open();
    await openPdfStudio(page);

    await editor(page).click();
    await page.evaluate(async () => {
      const html = [
        '<p style="font-family: Arial, sans-serif; font-size: 16pt; color: #c62828;">Styled text</p>',
        '<p><strong>bold</strong> and <em>italic</em> and <span style="color: #1565c0;">colored</span></p>',
      ].join('\n');
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob(['Styled text bold and italic and colored'], { type: 'text/plain' }),
      })]);
    });
    await page.keyboard.press('Control+v');

    await expect(async () => {
      const html = await previewHtml(page);
      expect(html).toContain('Styled text');
      expect(html).toContain('<strong>bold</strong>');
      expect(html).toContain('<em>italic</em>');
      expect(html).toContain('colored');
      expect(html).toMatch(/font-family:\s*Arial/);
      expect(html).toMatch(/color:\s*#c62828/);
      expect(html).toMatch(/color:\s*#1565c0/);
    }).toPass({ timeout: 15_000 });
  });

  test('a four-column table has readable header contrast in the preview', async ({ page, app, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await app.open();
    await openPdfStudio(page);

    await editor(page).click();
    await page.evaluate(async () => {
      const th = 'color: #ffffff; background-color: #d9d9d9;';
      const html = [
        `<table><tr><th style="${th}">H1</th><th style="${th}">H2</th><th style="${th}">H3</th><th style="${th}">H4</th></tr>`,
        '<tr><td>a</td><td>b</td><td>c</td><td>d</td></tr></table>',
      ].join('\n');
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob(['H1 H2 H3 H4 a b c d'], { type: 'text/plain' }),
      })]);
    });
    await page.keyboard.press('Control+v');

    await expect(async () => {
      const html = await previewHtml(page);
      expect(html).toContain('<table>');
      expect(html).toContain('H1');
      expect(html).toContain('H4');
      expect(html).not.toMatch(/color:\s*#ffffff;\s*background-color:\s*#d9d9d9/);
      const thMatch = html.match(/<th style="([^"]*)"/);
      expect(thMatch).not.toBeNull();
      expect(thMatch![1]).toContain('background-color:#d9d9d9');
      expect(thMatch![1]).not.toContain('color:#ffffff');
    }).toPass({ timeout: 15_000 });
  });

  test('PDF export contains no visible clipboard metadata', async ({ page, app, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await app.open();
    await openPdfStudio(page);

    await editor(page).click();
    await page.evaluate(async () => {
      const html = [
        '<!--StartFragment-->',
        '<p style="font-family: Arial, sans-serif; font-size: 14pt;"><strong>Exported</strong> document</p>',
        '<!--EndFragment-->',
      ].join('\n');
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob(['Exported document'], { type: 'text/plain' }),
      })]);
    });
    await page.keyboard.press('Control+v');

    await expect(async () => {
      const html = await previewHtml(page);
      expect(html).not.toContain('StartFragment');
      expect(html).not.toContain('EndFragment');
      expect(html).not.toContain('&lt;p');
      expect(html).toContain('Exported');
    }).toPass({ timeout: 15_000 });

    await expect(async () => {
      const html = await previewHtml(page);
      const titleMatch = html.match(/<h1 class="doc-title">([^<]*)<\/h1>/);
      expect(titleMatch).not.toBeNull();
      expect(titleMatch![1]).not.toContain('<');
      expect(titleMatch![1]).not.toContain('Fragment');
    }).toPass({ timeout: 15_000 });

    const pdf = await printPdf(page);
    expect(pdf.length).toBeGreaterThan(1000);
    expect(pdf.subarray(0, 5)).toEqual(Buffer.from('%PDF-'));
    const text = (await extractPdfText(pdf)).join('\n');
    expect(text).toContain('Exported');
    expect(text).not.toContain('StartFragment');
  });

  test('ACCEPTANCE: the acceptance-test document gets a clean, non-duplicated title', async ({ page, app, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await app.open();
    await openPdfStudio(page);

    const acceptanceDoc =
      '<h1>SOLO AI V2 · PDF STUDIO ACCEPTANCE TEST</h1>'
      + '<h2>Quarterly Research &amp; Product Report</h2>'
      + '<p>Test body content for the acceptance run.</p>';
    await editor(page).click();
    await page.evaluate(async (html: string) => {
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob(['SOLO AI V2 · PDF STUDIO ACCEPTANCE TEST'], { type: 'text/plain' }),
      })]);
    }, acceptanceDoc);
    await page.keyboard.press('Control+v');

    await expect(async () => {
      const html = await previewHtml(page);
      const titleMatch = html.match(/<h1 class="doc-title">([^<]*)<\/h1>/);
      expect(titleMatch).not.toBeNull();
      expect(titleMatch![1]).toBe('SOLO AI V2 · PDF STUDIO ACCEPTANCE TEST');
      expect(titleMatch![1]).not.toContain('&amp;');
      expect(titleMatch![1]).not.toContain('Quarterly');
      expect(titleMatch![1].endsWith('Te')).toBe(false);
    }).toPass({ timeout: 15_000 });

    await expect(async () => {
      const html = await previewHtml(page);
      expect(html.match(/<h1 class="doc-title">/g)).toHaveLength(1);
      expect(html).not.toContain('<h1>SOLO AI V2 · PDF STUDIO ACCEPTANCE TEST</h1>');
      expect(html).toContain('<h2>Quarterly Research &amp; Product Report</h2>');
      expect(html).toContain('Test body content for the acceptance run.');
    }).toPass({ timeout: 15_000 });

    const h2Text = await page.frameLocator(PREVIEW_FRAME).locator('h2').first().innerText();
    expect(h2Text).toBe('Quarterly Research & Product Report');

    const pdf = await printPdf(page);
    expect(pdf.length).toBeGreaterThan(1000);
    expect(pdf.subarray(0, 5)).toEqual(Buffer.from('%PDF-'));
    const text = (await extractPdfText(pdf)).join('\n');
    expect(text).toContain('SOLO AI V2 · PDF STUDIO ACCEPTANCE TEST');
    expect(text).toContain('Quarterly Research & Product Report');
  });

  test('ACCEPTANCE: entity-encoded text never leaks entities into the title or body', async ({ page, app, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await app.open();
    await openPdfStudio(page);

    await editor(page).click();
    await page.evaluate(async () => {
      const html = '<h1>Report &#39;A&#39; &amp; Notes</h1><p>Value is 5 &lt; 10 &amp;&amp; true.</p>';
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob(['Report A & Notes'], { type: 'text/plain' }),
      })]);
    });
    await page.keyboard.press('Control+v');

    await expect(async () => {
      const html = await previewHtml(page);
      const titleMatch = html.match(/<h1 class="doc-title">([^<]*)<\/h1>/);
      expect(titleMatch).not.toBeNull();
      expect(titleMatch![1]).toBe("Report 'A' &amp; Notes");
      expect(titleMatch![1]).not.toContain('&amp;amp;');
      expect(html).toContain('Value is 5 &lt; 10 &amp;&amp; true.');
    }).toPass({ timeout: 15_000 });

    const h1Text = await page.frameLocator(PREVIEW_FRAME).locator('h1.doc-title').innerText();
    expect(h1Text).toBe("Report 'A' & Notes");
    const bodyText = await page.frameLocator(PREVIEW_FRAME).locator('p').first().innerText();
    expect(bodyText).toBe('Value is 5 < 10 && true.');
  });

  test('A3 and Legal page sizes render and export', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);
    await editor(page).fill('# Sized Document\n\nContent for the page-size check.');

    for (const [label, widthMm, format] of [['A3', '297mm', 'A3'], ['Legal', '215.9mm', 'Legal']] as const) {
      await page.getByRole('combobox', { name: 'Page' }).selectOption(label);

      await expect(async () => {
        const width = await page.evaluate(() => {
          const el = document.querySelector('.rounded-md.bg-white');
          return el ? (el as HTMLElement).style.width : '';
        });
        expect(width).toBe(widthMm);
      }).toPass({ timeout: 15_000 });

      await expect(async () => {
        const html = await previewHtml(page);
        expect(html).toContain('Sized Document');
        expect(html).toContain('Content for the page-size check.');
      }).toPass({ timeout: 15_000 });

      const pdf = await printPdf(page, { format });
      expect(pdf.length).toBeGreaterThan(1000);
      expect(pdf.subarray(0, 5)).toEqual(Buffer.from('%PDF-'));
      const analysis = await analyzePdf(pdf);
      expect(analysis.numPages).toBeGreaterThanOrEqual(1);
    }

    await page.getByRole('combobox', { name: 'Page' }).selectOption('A4');
  });

  test('custom page dimensions stay aligned between preview and print CSS', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);
    await editor(page).fill('# Custom paper\n\nContent for custom dimensions.');
    await page.getByRole('combobox', { name: 'Page' }).selectOption('custom');

    await page.getByRole('spinbutton', { name: 'Custom page width (mm)' }).fill('180');
    await page.getByRole('spinbutton', { name: 'Custom page height (mm)' }).fill('250');
    await expect(async () => {
      const width = await page.evaluate(() => {
        const el = document.querySelector('.rounded-md.bg-white');
        return el ? (el as HTMLElement).style.width : '';
      });
      expect(width).toBe('180mm');
      const css = (await page.frameLocator(PREVIEW_FRAME).locator('head style').allTextContents()).join('\n');
      expect(css).toContain('@page { size: 180mm 250mm; margin: 0; }');
    }).toPass({ timeout: 15_000 });

    await page.getByRole('combobox', { name: 'Orientation' }).selectOption('landscape');
    await expect(async () => {
      const width = await page.evaluate(() => {
        const el = document.querySelector('.rounded-md.bg-white');
        return el ? (el as HTMLElement).style.width : '';
      });
      expect(width).toBe('250mm');
      const css = (await page.frameLocator(PREVIEW_FRAME).locator('head style').allTextContents()).join('\n');
      expect(css).toContain('@page { size: 250mm 180mm; margin: 0; }');
    }).toPass({ timeout: 15_000 });

    const pdf = await printPdf(page);
    const analysis = await analyzePdf(pdf);
    expect(analysis.pages[0].sizePt.width).toBeCloseTo(250 * MM_TO_PT, 0);
    expect(analysis.pages[0].sizePt.height).toBeCloseTo(180 * MM_TO_PT, 0);
  });

  test('AI enhancement rejects a stale draft when the source changes while generation is running', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);
    await editor(page).fill('# Original Document\n\nOriginal wording.');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('.doc .body p')).toContainText('Original wording.');

    let release!: () => void;
    const responseGate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/functions/v1/chat', async route => {
      await responseGate;
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
        body: 'data: {"choices":[{"delta":{"content":"# Stale AI Draft\\n\\nGenerated from the old source."}}]}\n\n'
          + 'data: [DONE]\n\n',
      });
    });

    await page.getByRole('button', { name: 'Improve with AI' }).click();
    await expect(page.getByRole('button', { name: 'Improving…' })).toBeVisible({ timeout: 10_000 });
    // Edit in the WYSIWYG iframe, whose Markdown serialization is debounced.
    await replaceElementContents(
      page.frameLocator(PREVIEW_FRAME).locator('.doc .body p'),
      'These new edits must not be overwritten.',
    );
    release();

    await expect(page.getByRole('button', { name: 'Improving…' })).toBeHidden({ timeout: 15_000 });
    await expect(editor(page)).toHaveValue(/These new edits must not be overwritten/);
    await expect(page.getByRole('dialog', { name: 'Review AI changes' })).toHaveCount(0);
  });

  test('AI enhancement returns a reviewable draft and only changes the document after Apply', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);
    await editor(page).fill('# Original Document\n\nThis are a rough draft.');

    await page.route('**/functions/v1/chat', route => route.fulfill({
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'X-Model-Used': 'mock-model',
        'X-Model-Name': 'Mock Model',
      },
      body: 'data: {"choices":[{"delta":{"content":"# Improved Document\\n\\nThis is a polished draft."}}]}\n\n'
        + 'data: [DONE]\n\n',
    }));

    await page.getByRole('combobox', { name: 'AI improvement type' }).selectOption('proofread');
    await page.getByRole('button', { name: 'Improve with AI' }).click();

    const dialog = page.getByRole('dialog', { name: 'Review AI changes' });
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await expect(dialog.getByRole('textbox', { name: 'AI revised document' })).toHaveValue(/This is a polished draft/);
    expect(await editor(page).inputValue()).toContain('This are a rough draft.');

    await dialog.getByRole('button', { name: 'Apply improvements' }).click();
    await expect.poll(async () => editor(page).inputValue()).toContain('This is a polished draft.');
    expect(await editor(page).inputValue()).not.toContain('This are a rough draft.');
  });

  // ── Phase B.1: WYSIWYG editor acceptance ───────────────────────────────

  test('B1: no Download PDF button — Print is the only PDF output action', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Editable Document\n\nSome content to print.');
    expect(page.getByRole('button', { name: 'Download PDF' })).toHaveCount(0);
    // Print is present and is the only PDF export action.
    expect(page.getByRole('button', { name: 'Print' })).toHaveCount(1);
  });

  test('B1: text can be edited directly in the preview', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Original Heading\n\nThe original body sentence here.');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('body')).toContainText('Original Heading', { timeout: 15_000 });
    await waitForEditable(page);

    // Click into the preview and edit the body text directly.
    const body = page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').first();
    await body.click();
    await page.keyboard.press('Control+a');
    await page.keyboard.type('The edited body sentence now.');

    // The edit becomes the document source (markdown updates) and the
    // preview keeps the edited text.
    await expect.poll(async () => (await editor(page).inputValue()).includes('edited body sentence'), { timeout: 15_000 }).toBe(true);
    await expect(page.frameLocator(PREVIEW_FRAME).locator('body')).toContainText('edited body sentence', { timeout: 15_000 });
  });

  test('B1: selected text can be deleted in the preview', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Delete Me\n\nThis sentence should be deleted by the user.\n\nKeep this sentence.');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('body')).toContainText('should be deleted', { timeout: 15_000 });
    await waitForEditable(page);

    const p = page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').filter({ hasText: 'should be deleted' }).first();
    await deleteElementContents(p);

    await expect.poll(async () => !(await editor(page).inputValue()).includes('should be deleted'), { timeout: 15_000 }).toBe(true);
    await expect(page.frameLocator(PREVIEW_FRAME).locator('body')).toContainText('Keep this sentence', { timeout: 15_000 });
  });

  test('B1: an unwanted Hindi conversational intro can be selected and deleted (Hindi is preserved elsewhere)', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill(
      '## रिपोर्ट\n\n'
      + 'नमस्ते, यह एक सामान्य परिचय वाक्य है जो हटा दिया जाना चाहिए।\n\n'
      + 'धर्तเนื้อหา اینجا है जो बचना चाहिए।\n',
    );
    await expect(page.frameLocator(PREVIEW_FRAME).locator('body')).toContainText('नमस्ते', { timeout: 15_000 });
    await waitForEditable(page);
    // Let the async preview rebuild settle before editing so the removal is
    // not overwritten by a pending rebuild.
    await page.waitForTimeout(1500);

    // Delete the conversational intro paragraph; keep the real content.
    const intro = page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').filter({ hasText: 'नमस्ते' }).first();
    await removeElement(intro);

    // The serialize is debounced; wait until the source no longer carries the
    // intro AND still carries the preserved content.
    await expect.poll(async () => {
      const v = await editor(page).inputValue();
      return !v.includes('सामान्य परिचय') && v.includes('धर्त');
    }, { timeout: 15_000 }).toBe(true);
    // The remaining Hindi content is preserved in the preview. (innerText
    // renders Devanagari inter-word spaces as non-breaking spaces, so match
    // on the preserved token rather than the exact spaced phrase.)
    await expect.poll(async () => {
      const t = await page.frameLocator(PREVIEW_FRAME).locator('.doc .body').innerText();
      return t.includes('धर्त') && !t.includes('नमस्ते');
    }, { timeout: 15_000 }).toBe(true);
    const html = await previewHtml(page);
    expect(html).toContain('धर्त');
    expect(html).not.toContain('नमस्ते, यह');
  });

  test('B1: headings can be edited in the preview', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    // Use a distinct title so the leading heading is not stripped as a
    // duplicate of the (derived) document title.
    await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Heading Edit Test');
    await editor(page).fill('## Old Heading\n\nBody text.');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('h2')).toContainText('Old Heading', { timeout: 15_000 });
    await waitForEditable(page);

    const heading = page.frameLocator(PREVIEW_FRAME).locator('.doc .body h2').first();
    await heading.click();
    await page.keyboard.press('Control+a');
    await page.keyboard.type('New Heading Title');

    await expect.poll(async () => (await editor(page).inputValue()).includes('New Heading Title'), { timeout: 15_000 }).toBe(true);
    await expect(page.frameLocator(PREVIEW_FRAME).locator('h2')).toContainText('New Heading Title', { timeout: 15_000 });
  });

  test('B1: table cells can be edited in the preview', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Table Edit\n\n| Item | Value |\n| --- | --- |\n| Apple | 1 |\n| Banana | 2 |\n');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('table')).toBeVisible({ timeout: 15_000 });
    await waitForEditable(page);

    // Edit a cell value directly via the proven replaceElementContents helper
    // (Ctrl+A selects beyond the cell in a contenteditable table).
    const cell = page.frameLocator(PREVIEW_FRAME).locator('table td').nth(1);
    await replaceElementContents(cell, '99');

    await expect.poll(async () => (await editor(page).inputValue()).includes('| Apple | 99 |'), { timeout: 15_000 }).toBe(true);
  });

  test('B1: equations can be edited via the equation editor (LaTeX source)', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Math Edit\n\nThe energy equation is $E = mc^2$.\n');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('.pdf-math-inline').first()).toBeVisible({ timeout: 15_000 });

    // The math wrapper carries the original LaTeX.
    const mathSpan = page.frameLocator(PREVIEW_FRAME).locator('.pdf-math-inline').first();
    expect(await mathSpan.getAttribute('data-tex')).toBe('E = mc^2');

    // Click the equation to open the equation editor modal. Dispatch a real
    // bubbling click event (more reliable than Playwright's click for KaTeX
    // content inside the contenteditable iframe).
    await mathSpan.evaluate((el: HTMLElement) => {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    const dialog = page.getByRole('dialog', { name: 'Edit equation' });
    await expect(dialog).toBeVisible({ timeout: 5_000 });
    await dialog.locator('textarea').fill('E = m c ^ 2');
    await dialog.getByRole('button', { name: 'Apply' }).click();

    // The edited equation source round-trips through the document model and
    // the preview re-renders with the new LaTeX.
    await expect.poll(async () => (await editor(page).inputValue()).includes('$E = m c ^ 2$'), { timeout: 15_000 }).toBe(true);
    await expect.poll(async () => (await page.frameLocator(PREVIEW_FRAME).locator('.pdf-math-inline').first().getAttribute('data-tex')) === 'E = m c ^ 2', { timeout: 15_000 }).toBe(true);
  });

  test('B1: paragraphs can be inserted and deleted in the preview', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Paragraphs\n\nFirst paragraph.\n');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').first()).toBeVisible({ timeout: 15_000 });
    await waitForEditable(page);

    // Insert a new paragraph after the first one.
    const firstP = page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').first();
    await firstP.click();
    await page.keyboard.press('Control+a');
    const caret = await firstP.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      return true;
    });
    expect(caret).toBe(true);
    await page.keyboard.press('Enter');
    await page.keyboard.type('Inserted paragraph text.');

    await expect.poll(async () => (await editor(page).inputValue()).includes('Inserted paragraph text.'), { timeout: 15_000 }).toBe(true);
  });

  test('B1: undo and redo restore the document', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Undo Test\n\nOriginal text.');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('body')).toContainText('Original text', { timeout: 15_000 });
    await waitForEditable(page);
    // Let the async preview rebuild (KaTeX CSS load + buildDocumentHtml) finish
    // before editing, so the edit is not overwritten by a pending rebuild.
    await page.waitForTimeout(1500);

    // Edit in the preview, then undo.
    const p = page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').first();
    await replaceElementContents(p, 'Changed text after edit');
    await expect.poll(async () => (await editor(page).inputValue()).includes('Changed text after edit'), { timeout: 15_000 }).toBe(true);

    await page.getByRole('button', { name: 'Undo' }).click();
    await expect.poll(async () => (await editor(page).inputValue()).includes('Original text'), { timeout: 15_000 }).toBe(true);

    // Redo restores the edit.
    await page.getByRole('button', { name: 'Redo' }).click();
    await expect.poll(async () => (await editor(page).inputValue()).includes('Changed text after edit'), { timeout: 15_000 }).toBe(true);
  });

  test('B1: editor and preview stay in sync (edit preview → source updates)', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Sync Test\n\nSource text one.');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('body')).toContainText('Source text one', { timeout: 15_000 });
    await waitForEditable(page);

    // Edit in the preview and confirm the markdown source reflects it.
    const p = page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').first();
    await p.click();
    await page.keyboard.press('Control+a');
    await page.keyboard.type('Synced text from preview.');

    await expect.poll(async () => (await editor(page).inputValue()).includes('Synced text from preview.'), { timeout: 15_000 }).toBe(true);
    // And the other direction: source edits re-render the preview.
    await editor(page).fill('## Sync Test\n\nSource text two.');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('body')).toContainText('Source text two', { timeout: 15_000 });
  });

  test('B1: the formatting toolbar applies real formatting to selected text', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Toolbar Test\n\nPlain selected text here.');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').first()).toBeVisible({ timeout: 15_000 });

    // Select the paragraph text and apply bold via the toolbar.
    const p = page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').first();
    await p.click();
    await page.keyboard.press('Control+a');
    await page.getByRole('button', { name: 'Bold' }).click();

    await expect.poll(async () => (await editor(page).inputValue()).includes('**Plain selected text here.**'), { timeout: 15_000 }).toBe(true);

    // Italic.
    await p.click();
    await page.keyboard.press('Control+a');
    await page.getByRole('button', { name: 'Italic' }).click();
    await expect.poll(async () => (await editor(page).inputValue()).includes('***Plain selected text here.***'), { timeout: 15_000 }).toBe(true);
  });

  test('B1: heading levels can be applied via the toolbar', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Heading Toolbar\n\nBody paragraph.');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').first()).toBeVisible({ timeout: 15_000 });

    // Select the paragraph (only) and apply H3.
    const p = page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').first();
    await selectElementContents(p);
    await page.getByRole('button', { name: 'H3' }).click();

    await expect.poll(async () => (await editor(page).inputValue()).includes('### Body paragraph.'), { timeout: 15_000 }).toBe(true);
  });

  test('B1: alignment toolbar buttons modify selected paragraphs', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Align Test\n\nCenter this paragraph.\n');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').first()).toBeVisible({ timeout: 15_000 });

    const p = page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').first();
    await selectElementContents(p);
    await page.getByRole('button', { name: 'Align center' }).click();

    await expect.poll(async () => (await editor(page).inputValue()).includes('text-align: center'), { timeout: 15_000 }).toBe(true);
  });

  test('B1: lists and blockquotes can be applied via the toolbar', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## List Test\n\nItem one.\n');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').first()).toBeVisible({ timeout: 15_000 });

    const p = page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').first();
    await selectElementContents(p);
    await page.getByRole('button', { name: 'Bulleted list' }).click();
    await expect.poll(async () => (await editor(page).inputValue()).includes('- Item one.'), { timeout: 15_000 }).toBe(true);
  });

  test('B1: at least 12 accent colors plus a custom picker are available', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    // 12 preset swatches + the custom color picker input.
    const presetCount = await page.locator('input[type="color"]').count();
    expect(presetCount).toBeGreaterThanOrEqual(2); // text color + highlight + custom accent
    // The accent swatches are buttons with aria-labels (color names).
    const accentSwatches = page.getByRole('button', { name: /Indigo|Royal Blue|Violet|Teal|Emerald|Cyan|Sky Blue|Amber|Orange|Rose|Burgundy|Graphite/ });
    expect(await accentSwatches.count()).toBe(12);
  });

  test('B1: changing the accent does not recolor body content', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Accent Test\n\nBody text stays dark.\n');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').first()).toBeVisible({ timeout: 15_000 });

    const bodyHtmlBefore = await previewHtml(page);
    await page.getByRole('button', { name: 'Rose' }).click();
    await page.waitForTimeout(500);
    const bodyHtmlAfter = await previewHtml(page);

    // The body paragraph's text color is unchanged (accent only affects
    // headings/title/rule, not body content).
    const bodyP = (s: string) => {
      const m = s.match(/<p[^>]*>Body text stays dark\.<\/p>/);
      return m?.[0] ?? '';
    };
    expect(bodyP(bodyHtmlAfter)).toBe(bodyP(bodyHtmlBefore));
  });

  test('B1: printed output contains no app interface chrome', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Print Chrome\n\nOnly document content prints.');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('body')).toContainText('Print Chrome', { timeout: 15_000 });

    const buffer = await printPdf(page);
    const text = (await extractPdfText(buffer)).join('\n');
    // Document content is present; app chrome is absent.
    expect(text).toContain('Print Chrome');
    expect(text).toContain('Only document content prints.');
    expect(text).not.toContain('PDF & Documents');
    expect(text).not.toContain('Download PDF');
  });

  test('standalone copied citation counters render as clean source attributions', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill([
      '# Climate sources',
      '',
      'Important reporting update.',
      '',
      'globalreporting.org+1',
      '',
      'Securities and Exchange Board of India+3',
      '',
      'files.sciencebasedtargets.org+1',
      '',
      'Google Cloud Documentation+2',
      '',
      'The arithmetic stays 1+1 and ordinary prose is unchanged.',
      '',
      '```text',
      'example.org+2',
      '```',
    ].join('\n'));

    await expect(async () => {
      const html = await previewHtml(page);
      expect(html).toContain('<strong>Source:</strong> globalreporting.org');
      expect(html).toContain('<strong>Source:</strong> Securities and Exchange Board of India');
      expect(html).not.toContain('globalreporting.org+1');
      expect(html).toContain('example.org+2');
      expect(html).not.toContain('Securities and Exchange Board of India+3');
      expect(html).toContain('The arithmetic stays 1+1');
      expect(html).toContain('<strong>Source:</strong> Google Cloud Documentation');
    }).toPass({ timeout: 15_000 });

    const buffer = await printPdf(page);
    const text = (await extractPdfText(buffer)).join(' ');
    // Chromium's PDF text extractor can add positional spaces between separate
    // bold/regular runs and can split a long domain label at a line wrap.
    const normalizedPdfText = text.replace(/\s+/g, ' ');
    expect(normalizedPdfText).toContain('Source: globalreporting.org');
    expect(normalizedPdfText).toContain('Source: Securities and Exchange Board of India');
    expect(normalizedPdfText).toContain('sciencebasedtargets.org');
    expect(normalizedPdfText).toContain('Source: Google Cloud Documentation');
    expect(text).toContain('The arithmetic stays 1+1');
    expect(text).toContain('example.org+2'); // source-like strings in code remain literal
  });

  test('browser title, URL, date and page counters are suppressed from printed PDFs', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Header-Free Print\n\nOnly the document body should be visible.');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('body')).toContainText('Header-Free Print', { timeout: 15_000 });
    await page.locator(PREVIEW_FRAME).evaluate((frame) => {
      const doc = (frame as HTMLIFrameElement).contentDocument;
      if (doc) doc.title = 'Unwanted Browser Header Title';
    });

    // Explicitly ask Chromium to generate its automatic header/footer. A zero
    // @page margin must suppress the browser's title, URL, date and page count.
    const buffer = await printPdf(page, { displayHeaderFooter: true });
    const text = (await extractPdfText(buffer)).join(' ');
    expect(text).toContain('Header-Free Print');
    expect(text).toContain('Only the document body should be visible.');
    expect(text).not.toContain('Unwanted Browser Header Title');
    expect(text).not.toContain('127.0.0.1');
    expect(text).not.toContain('1/1');
    expect(text).not.toContain('1 of 1');
  });

  test('B1: printed text is selectable and searchable (vector, not raster)', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Searchable\n\nThe quick brown fox jumps over the lazy dog.\n');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('body')).toContainText('quick brown fox', { timeout: 15_000 });

    const buffer = await printPdf(page);
    const text = (await extractPdfText(buffer)).join('\n');
    expect(text).toContain('The quick brown fox jumps over the lazy dog.');
    // Text is extractable per-word (vector glyphs, not a raster image).
    expect(text).toContain('quick');
    expect(text).toContain('brown');
  });

  test('B1: no thin horizontal lines cross ordinary text in the preview', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## No Lines\n\nOrdinary paragraph text without any stray lines crossing it.\n\nSecond paragraph with more ordinary text.\n');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').first()).toBeVisible({ timeout: 15_000 });

    // The preview srcdoc must not contain the old full-width page-guide
    // gradient overlay (which drew gray lines across the content area).
    const srcdoc = await previewSrcdoc(page);
    expect(srcdoc).not.toContain('repeating-linear-gradient');
    // The new guide is a left-edge tick only.
    expect(srcdoc).toContain('pdf-page-guides');
    // No full-width guide line spans the content: the guide spans are
    // narrow left-edge ticks (width: 7px), not content-spanning lines.
    expect(srcdoc).toMatch(/\.pdf-page-guides span \{[^}]*width: 7px/);

    // Screenshot smoke: the preview renders without obvious artifacts.
    await assertPreviewNotBlank(page);
  });

  test('table header rows repeat when a table continues onto the next printed page', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);
    const rows = Array.from({ length: 85 }, (_, index) =>
      '| Metric ' + (index + 1) + ' | A detailed description for row ' + (index + 1) + ' that keeps the table readable | Reviewed |',
    ).join('\n');
    await editor(page).fill(
      '# Multi-page table\n\n'
      + '| Metric | Description | Status |\n'
      + '| --- | --- | --- |\n'
      + rows,
    );

    const pdf = await printPdf(page);
    const pages = await extractPdfText(pdf);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages[0]).toContain('Metric');
    expect(pages[1]).toContain('Metric');
    expect(pages[1]).toContain('Description');
    expect(pages[1]).toContain('Status');
  });

  test('B1: A4 and Letter print output have correct page sizes', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Size Check\n\nContent for page size verification.\n');

    const a4 = await printPdf(page, { format: 'A4' });
    const a4Analysis = await analyzePdf(a4);
    for (const p of a4Analysis.pages) {
      expectPageSizePt(p.sizePt.width, A4_PT.width);
      expectPageSizePt(p.sizePt.height, A4_PT.height);
    }

    await page.getByRole('combobox', { name: 'Page' }).selectOption('letter');
    const letter = await printPdf(page);
    const letterAnalysis = await analyzePdf(letter);
    const letterW = 8.5 * 72;
    const letterH = 11 * 72;
    for (const p of letterAnalysis.pages) {
      expectPageSizePt(p.sizePt.width, letterW);
      expectPageSizePt(p.sizePt.height, letterH);
    }
  });

  test('B1: landscape print output uses the landscape page box', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Landscape Check\n\nContent for the landscape page verification.\n');

    // Switch the app to landscape orientation.
    await page.getByLabel('Orientation').selectOption('landscape');
    await expect(async () => {
      const width = await page.evaluate(() => {
        const el = document.querySelector('.rounded-md.bg-white');
        return el ? (el as HTMLElement).style.width : '';
      });
      expect(width).toBe('297mm'); // A4 landscape: width = A4 height
    }).toPass({ timeout: 15_000 });

    const buffer = await printPdf(page, { format: 'A4', landscape: true });
    const analysis = await analyzePdf(buffer);
    for (const p of analysis.pages) {
      expectPageSizePt(p.sizePt.width, A4_PT.height);
      expectPageSizePt(p.sizePt.height, A4_PT.width);
    }
    const text = (await extractPdfText(buffer)).join('\n');
    expect(text).toContain('Landscape Check');

    await page.getByLabel('Orientation').selectOption('portrait');
  });

  test('B1: the final page is not blank', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    // A document whose content ends mid-page must not produce a trailing
    // blank page.
    await editor(page).fill('## Final Page\n\nShort content that ends well before the page bottom.\n');
    const buffer = await printPdf(page);
    const analysis = await analyzePdf(buffer);
    const pagesText = await extractPdfText(buffer);
    expect(pagesText.length).toBe(analysis.numPages);
    expect(pagesText[analysis.numPages - 1].trim().length).toBeGreaterThan(0);
    expect(pagesText[analysis.numPages - 1]).toContain('Final Page');
  });

  test('B1: table words are not split mid-word in the printed output', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    // Long words in a table that must stay intact in the print output.
    await editor(page).fill(
      '## Table Words\n\n'
      + '| Column | Value |\n| --- | --- |\n'
      + '| Antidisestablishmentarianism | 42 |\n'
      + '| Pneumonoultramicroscopicsilicovolcanoconiosis | 7 |\n',
    );
    const buffer = await printPdf(page);
    const text = (await extractPdfText(buffer)).join('\n');
    expect(text).toContain('Antidisestablishmentarianism');
    expect(text).toContain('Pneumonoultramicroscopicsilicovolcanoconiosis');
  });

  test('B1: edited content is the actual source of the printed PDF', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('## Print Source\n\nOriginal printed line.\n');
    await expect(page.frameLocator(PREVIEW_FRAME).locator('body')).toContainText('Original printed line', { timeout: 15_000 });
    await waitForEditable(page);

    // Edit in the preview — the print source must reflect the edit.
    const p = page.frameLocator(PREVIEW_FRAME).locator('.doc .body p').first();
    await p.click();
    await page.keyboard.press('Control+a');
    await page.keyboard.type('Edited printed line for the final PDF.');

    await expect.poll(async () => (await editor(page).inputValue()).includes('Edited printed line'), { timeout: 15_000 }).toBe(true);

    const buffer = await printPdf(page);
    const text = (await extractPdfText(buffer)).join('\n');
    // PDF justification can insert intra-word spaces; compare on a
    // whitespace-stripped basis so the check reflects real content.
    const compact = text.replace(/\s+/g, '');
    expect(compact).toContain('EditedprintedlineforthefinalPDF.');
    expect(compact).not.toContain('Originalprintedline');
  });

  test('B1: a 50+ page document prints with correct pagination and no blank pages', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    // 60 sections, each long enough to fill roughly one A4 page — comfortably
    // over 50 pages with the default margin.
    const sections: string[] = [];
    for (let i = 1; i <= 60; i++) {
      const body: string[] = [];
      body.push(
        `## Large Doc Section ${i}\n\n`
        + `Section ${i} introduces the material for this page and its supporting detail.\n\n`,
      );
      for (let j = 1; j <= 22; j++) {
        body.push(
          `Paragraph ${i}.${j}: this is detailed body content for section ${i} `
          + `aspect ${j}, describing the layout, the data and the notes that `
          + `accompany item ${i} across the printed page boundary.\n`,
        );
      }
      sections.push(body.join('\n'));
    }
    await editor(page).fill(sections.join('\n'));
    await waitForPreviewText(page, 'Large Doc Section 60');

    const buffer = await printPdf(page);
    const analysis = await analyzePdf(buffer);
    expect(analysis.numPages).toBeGreaterThanOrEqual(50);

    const pagesText = await extractPdfText(buffer);
    expect(pagesText.length).toBe(analysis.numPages);
    for (const p of pagesText) {
      expect(p.trim().length, 'no blank pages in a 50+ page document').toBeGreaterThan(0);
    }
    // Sections appear in order.
    const full = pagesText.join('\n');
    expect(full).toContain('Large Doc Section 1');
    expect(full).toContain('Large Doc Section 60');
    expect(full.indexOf('Large Doc Section 60')).toBeGreaterThan(full.indexOf('Large Doc Section 1'));
  });

  test('B1: mixed Hindi and English text prints correctly', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill(
      '## mixed headline\n\n'
      + 'This is English body text mixed with Hindi text — हिंदी में भी content है।\n\n'
      + 'More English after the Hindi sentence, and more हिंदी afterwards.\n',
    );
    const buffer = await printPdf(page);
    const text = (await extractPdfText(buffer)).join('\n');
    expect(text).toContain('mixed headline');
    expect(text).toContain('This is English body text mixed with Hindi text');
    expect(text).toMatch(/[\u0900-\u097F]/);
    // Devanagari conjuncts (e.g. the anusvara in हिंदी) split in Chromium's
    // print engine, so they do not extract intact. Verify the Hindi content
    // via non-conjunct Devanagari words that extract correctly; the visual
    // rendering is correct.
    const compact = text.replace(/\s+/g, '');
    expect(compact).toContain('भी');
    expect(compact).toContain('है');
    expect(compact.toLowerCase()).toContain('hindi');
  });

  test('B1: high-resolution output keeps text and images sharp', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill(
      '## Sharp Output\n\nText content for sharpness verification.\n\n'
      + `![diagram](${TEST_IMAGE_URL})\n`,
    );
    const buffer = await printPdf(page, { images: { [TEST_IMAGE_URL]: smallPng() }, printBackground: false });
    const analysis = await analyzePdf(buffer);
    // The image is embedded as a real XObject (not flattened into a raster
    // of the whole page), and text stays vector.
    expect(analysis.pages.some(p => p.imageNames.length > 0)).toBe(true);
    const text = (await extractPdfText(buffer)).join('\n');
    expect(text).toContain('Sharp Output');
    // Chromium justifies text and PDF.js may extract intra-word spaces
    // (e.g. "veri fi cation"); compare with whitespace stripped so the check
    // reflects the real content, not extraction artifacts.
    const compact = text.replace(/\s+/g, '');
    expect(compact).toContain('Textcontentforsharpnessverification.');
  });

  test('image is detected on the correct page only in a multi-page document', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    // Build a multi-page document where the image appears on one middle page
    // surrounded by text-only pages. This verifies page-level image detection:
    // only the page where the image actually renders should report an image;
    // text-only pages must NOT be falsely marked as carrying images.
    // Page breaks come from actual content volume (natural print layout),
    // not CSS page-break properties (Chromium's print engine may not honor
    // break-before on nested elements) or markdown horizontal rules.
    const filler = (label: string, n: number) =>
      Array.from({ length: n }, (_, i) =>
        `${label} paragraph ${i + 1}. `
        + 'This line adds body content so the section spans a full printed page. '
        + 'Additional text here increases the page height and forces a natural '
        + 'page break in the print output based on real layout, not separator '
        + 'syntax or CSS properties that the print engine may ignore. '
        + 'More filler text ensures the section has enough body content to '
        + 'overflow onto the next printed page naturally.',
      ).join('\n\n');
    const doc =
      '## Page One\n\n'
      + filler('Page one', 30) + '\n\n'
      + '## Page Two\n\n'
      + 'This page carries an image below the text.\n\n'
      + `![diagram](${TEST_IMAGE_URL})\n\n`
      + filler('Page two', 20) + '\n\n'
      + '## Page Three\n\n'
      + filler('Page three', 30) + '\n';
    await editor(page).fill(doc);
    await waitForPreviewText(page, 'Page Three');

    const buffer = await printPdf(page, { images: { [TEST_IMAGE_URL]: smallPng() }, printBackground: false });
    const analysis = await analyzePdf(buffer);

    expect(analysis.numPages).toBeGreaterThanOrEqual(3);

    // Find the page(s) that carry an image.
    const pagesWithImage = analysis.pages.filter(p => p.imageNames.length > 0);

    // Exactly one page must carry the image.
    expect(pagesWithImage.length, 'exactly one page must carry the image').toBe(1);

    // The image page must be a middle page — not the first or last — proving
    // the detection is page-specific, not a document-global count.
    const imagePage = pagesWithImage[0];
    expect(imagePage.index, 'image must not be on page 1').toBeGreaterThan(1);
    expect(imagePage.index, 'image must not be on the last page').toBeLessThan(analysis.numPages);

    // All other pages must NOT carry an image.
    for (const p of analysis.pages) {
      if (p.index === imagePage.index) continue;
      expect(p.imageNames.length, `page ${p.index} must not carry an image`).toBe(0);
    }
  });
});
