/**
 * PDF Studio — real browser E2E against the actual `/pdf` interface.
 *
 * Covers: rich HTML paste (ChatGPT-style), inline/display LaTeX, complex
 * tables, images (HTML + clipboard items), Mermaid diagrams, Hindi/Unicode,
 * long multi-page documents, direct PDF download, browser print output,
 * explicit margins, clipboard API writes, and raster-level PDF verification.
 *
 * PDF verification (Phase 2.1):
 *   - Structural assertions use PDF.js OPS constants (paintImageXObject,
 *     paintInlineImageXObject, paintImageMaskXObject, transform) — never
 *     numeric operator IDs.
 *   - Raster verification: each generated page's embedded image is decoded
 *     to pixels via PDF.js and compared against the source document canvas
 *     (captured with the same html2canvas settings the download uses):
 *     no blank pages, no duplicated regions, correct ordering, exact
 *     contiguity at page boundaries, and pixel-level comparison of page
 *     slices vs the source.
 *   - Margins are verified structurally: the image placement rect on every
 *     page sits at the selected margin with the selected content width.
 */
import { test, expect } from './support/fixtures';
import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const PREVIEW_FRAME = 'iframe[title="Document preview"]';

/** Millimetres → points (1 mm = 72/25.4 pt). */
const MM_TO_PT = 72 / 25.4;
/** CSS pixels per millimetre at 96dpi. */
const MM_TO_CSS_PX = 96 / 25.4;
/** A4 in points. */
const A4_PT = { width: 210 * MM_TO_PT, height: 297 * MM_TO_PT };
/** Band height used for raster hash comparisons. */
const BAND_PX = 256;

test.use({ viewport: { width: 1920, height: 1080 } });

/** Open the PDF Studio view from the sidebar. */
async function openPdfStudio(page: Page) {
  await page.getByRole('button', { name: 'PDF', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'PDF & Documents' })).toBeVisible();
  await expect(page.locator('textarea').first()).toBeVisible();
}

const editor = (page: Page) => page.locator('textarea').first();

/** Read the rendered preview iframe's body HTML (waits for the iframe to exist). */
async function previewHtml(page: Page): Promise<string> {
  const frame = page.frameLocator(PREVIEW_FRAME);
  await expect(page.locator(PREVIEW_FRAME)).toBeVisible();
  return frame.locator('body').innerHTML();
}

/** Download the PDF produced by the Download button and return its bytes. */
async function downloadPdf(page: Page): Promise<Buffer> {
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 120_000 }),
    page.getByRole('button', { name: 'Download PDF' }).click(),
  ]);
  const path = await download.path();
  return readFileSync(path);
}

// ── PDF.js analysis (structural + raster) ────────────────────────────────────

interface DecodedImage {
  width: number;
  height: number;
  /** RGB or RGBA pixel data. */
  data: Uint8ClampedArray;
}

interface PageAnalysis {
  index: number;
  sizePt: { width: number; height: number };
  /** Image-paint op codes (PDF.js OPS constants) seen on the page. */
  imageOps: number[];
  /** Names of the image XObjects painted on the page. */
  imageNames: string[];
  /** Placement rects of painted images, in PDF points (from the cm matrix). */
  rectsPt: Array<{ x: number; y: number; w: number; h: number }>;
  image: DecodedImage | null;
  nonWhiteFraction: number;
}

interface PdfAnalysis {
  numPages: number;
  pages: PageAnalysis[];
}

/**
 * Analyze a generated PDF with PDF.js. Uses OPS constants (never numeric
 * operator IDs) and decodes each page's embedded image to pixels for
 * raster-level verification.
 */
async function analyzePdf(buffer: Buffer): Promise<PdfAnalysis> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { OPS } = pdfjs;
  const task = pdfjs.getDocument({ data: new Uint8Array(buffer) });
  const doc = await task.promise;
  const pages: PageAnalysis[] = [];

  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const viewport = page.getViewport({ scale: 1 });
    const ops = await page.getOperatorList();

    const imageOps: number[] = [];
    const imageNames: string[] = [];
    const rectsPt: PageAnalysis['rectsPt'] = [];
    let lastTransform: number[] | null = null;

    for (let j = 0; j < ops.fnArray.length; j++) {
      const fn = ops.fnArray[j];
      const args = ops.argsArray[j] as unknown;
      if (fn === OPS.transform && Array.isArray(args)) {
        lastTransform = args as number[];
      } else if (
        fn === OPS.paintImageXObject
        || fn === OPS.paintInlineImageXObject
        || fn === OPS.paintImageMaskXObject
      ) {
        imageOps.push(fn);
        const name = Array.isArray(args) ? String(args[0]) : String(args);
        imageNames.push(name);
        // The cm matrix maps the unit image square to the placement rect.
        if (lastTransform) {
          const [a, , , d, e, f] = lastTransform;
          rectsPt.push({ x: e, y: f, w: a, h: d });
        }
      }
    }

    // Decode the page's embedded image to pixels via PDF.js object caches.
    let image: DecodedImage | null = null;
    if (imageNames.length > 0) {
      const name = imageNames[0];
      const objs = page.commonObjs.has(name) ? page.commonObjs : page.objs;
      if (objs.has(name)) {
        const obj = objs.get(name) as unknown as { width?: number; height?: number; data?: Uint8ClampedArray };
        if (obj?.data && obj.width && obj.height) {
          image = { width: obj.width, height: obj.height, data: obj.data };
        }
      }
    }

    let nonWhiteFraction = 0;
    if (image) {
      nonWhiteFraction = nonWhiteFractionOf(image);
    }

    pages.push({
      index: i,
      sizePt: { width: viewport.width, height: viewport.height },
      imageOps,
      imageNames,
      rectsPt,
      image,
      nonWhiteFraction,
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

function channelsOf(img: DecodedImage): number {
  return img.data.length / (img.width * img.height);
}

function nonWhiteFractionOf(img: DecodedImage): number {
  const c = channelsOf(img);
  let nonWhite = 0;
  const total = img.width * img.height;
  for (let i = 0; i < total; i++) {
    const r = img.data[i * c];
    const g = img.data[i * c + 1];
    const b = img.data[i * c + 2];
    if (r < 250 || g < 250 || b < 250) nonWhite++;
  }
  return nonWhite / total;
}

interface BandHash {
  hash: number;
  nonWhite: number;
  rows: number;
}

/** Stable band hash over sampled pixels — identical regions hash identically. */
function bandHashes(img: DecodedImage, bandHeight = BAND_PX): BandHash[] {
  const c = channelsOf(img);
  const bands: BandHash[] = [];
  for (let y = 0; y < img.height; y += bandHeight) {
    let hash = 0;
    let nonWhite = 0;
    const yEnd = Math.min(y + bandHeight, img.height);
    for (let yy = y; yy < yEnd; yy += 2) {
      for (let x = 0; x < img.width; x += 4) {
        const i = (yy * img.width + x) * c;
        const r = img.data[i];
        const g = img.data[i + 1];
        const b = img.data[i + 2];
        if (r < 250 || g < 250 || b < 250) nonWhite++;
        hash = (hash * 31 + ((r << 16) | (g << 8) | b)) | 0;
      }
    }
    bands.push({ hash, nonWhite, rows: yEnd - y });
  }
  return bands;
}

/**
 * Capture the source document canvas with the exact settings the download
 * pipeline uses (same 96dpi content width, scale 3), and return band hashes
 * plus salted hashes for requested pixel strips. The document HTML is taken
 * from the preview frame's srcdoc so the source is byte-identical to what
 * the PDF was built from.
 */
async function captureSource(
  page: Page,
  contentWidthPx: number,
  strips: Array<{ start: number; rows: number }>,
): Promise<{
  width: number;
  height: number;
  bands: BandHash[];
  stripHashes: Array<[number, number, number]>;
}> {
  // Serve the html2canvas UMD bundle from node_modules through a route so
  // the browser can capture the source canvas with the production library.
  await page.route('**/e2e-html2canvas.js', route =>
    route.fulfill({
      body: readFileSync('node_modules/html2canvas/dist/html2canvas.js', 'utf8'),
      contentType: 'application/javascript',
    }),
  );
  await page.addScriptTag({ url: '/e2e-html2canvas.js' });

  const srcdoc = await page.locator(PREVIEW_FRAME).getAttribute('srcdoc');
  expect(srcdoc, 'preview frame must carry the document HTML').toBeTruthy();

  return page.evaluate(async ({ html, widthPx, strips: stripSpecs }: {
    html: string;
    widthPx: number;
    strips: Array<{ start: number; rows: number }>;
  }) => {
    const iframe = document.createElement('iframe');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.cssText = `position:fixed;left:-99999px;top:0;width:${widthPx}px;border:0;`;
    document.body.appendChild(iframe);
    try {
      await new Promise<void>((resolve, reject) => {
        iframe.onload = () => resolve();
        iframe.onerror = () => reject(new Error('source frame failed'));
        iframe.srcdoc = html;
      });
      const doc = iframe.contentDocument;
      if (!doc) throw new Error('source frame unavailable');
      const body = doc.body;
      await (doc as Document).fonts?.ready;
      await Promise.all(
        Array.from(body.querySelectorAll('img')).map(img =>
          img.complete && (img as HTMLImageElement).naturalWidth > 0
            ? Promise.resolve()
            : new Promise<void>(res => {
              img.addEventListener('load', () => res(), { once: true });
              img.addEventListener('error', () => res(), { once: true });
            }),
        ),
      );
      const h2c = (window as unknown as { html2canvas: (el: HTMLElement, opts: object) => Promise<HTMLCanvasElement> }).html2canvas;
      const canvas = await h2c(body, {
        scale: 3,
        useCORS: true,
        allowTaint: false,
        backgroundColor: '#ffffff',
        logging: false,
        windowWidth: body.scrollWidth,
        windowHeight: body.scrollHeight,
      });
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no 2d context');
      const { width, height } = canvas;

      const full = ctx.getImageData(0, 0, width, height);
      const at = (x: number, y: number): [number, number, number] => {
        const i = (y * width + x) * 4;
        return [full.data[i], full.data[i + 1], full.data[i + 2]];
      };

      // Band hashes over the full canvas.
      const bandHeight = 256;
      const bands: Array<{ hash: number; nonWhite: number; rows: number }> = [];
      for (let y = 0; y < height; y += bandHeight) {
        const yEnd = Math.min(y + bandHeight, height);
        const strip = ctx.getImageData(0, y, width, yEnd - y);
        let hash = 0;
        let nonWhite = 0;
        for (let yy = 0; yy < strip.height; yy += 2) {
          for (let x = 0; x < width; x += 4) {
            const i = (yy * width + x) * 4;
            const r = strip.data[i];
            const g = strip.data[i + 1];
            const b = strip.data[i + 2];
            if (r < 250 || g < 250 || b < 250) nonWhite++;
            hash = (hash * 31 + ((r << 16) | (g << 8) | b)) | 0;
          }
        }
        // Fold the non-white count in, matching the Node-side stitch hash.
        bands.push({ hash: (hash ^ (nonWhite * 2654435761)) | 0, nonWhite, rows: yEnd - y });
      }

      // Salted hashes for the requested strips (top/bottom of each page slice).
      const stripHashes: Array<[number, number, number]> = stripSpecs.map(({ start, rows }) => {
        const y0 = Math.max(0, Math.min(start, height));
        const y1 = Math.min(height, y0 + rows);
        let hash1 = 0;
        let hash2 = 0;
        let nonWhite = 0;
        for (let y = y0; y < y1; y += 2) {
          // Salt with the LOCAL row within the strip, not the absolute canvas
          // row — page strips are compared against source strips at different
          // absolute offsets, so the salt must be position-independent.
          const localY = y - y0;
          for (let x = 0; x < width; x += 4) {
            const [r, g, b] = at(x, y);
            if (r < 250 || g < 250 || b < 250) nonWhite++;
            hash1 = (hash1 * 31 + ((r << 16) | (g << 8) | b)) | 0;
            hash2 = (hash2 * 1009 + ((r << 16) | (g << 8) | b) + localY * 7 + x) | 0;
          }
        }
        return [hash1, hash2, nonWhite];
      });

      return { width, height, bands, stripHashes };
    } finally {
      iframe.remove();
    }
  }, { html: srcdoc as string, widthPx: contentWidthPx, strips });
}

/** Content-area width in CSS px for a page size + margin (matches the app). */
function contentWidthPxFor(page: 'a4' | 'letter', marginMm: number): number {
  const pageWidthMm = page === 'letter' ? 215.9 : 210;
  return Math.round((pageWidthMm - 2 * marginMm) * MM_TO_CSS_PX);
}

/** Assert a downloaded PDF is structurally sound with real OPS constants. */
async function expectValidPdf(buffer: Buffer, minPages = 1) {
  expect(buffer.subarray(0, 5)).toEqual(Buffer.from('%PDF-'));
  const analysis = await analyzePdf(buffer);
  expect(analysis.numPages).toBeGreaterThanOrEqual(minPages);

  // Every page paints its content via a real image-paint OPS constant
  // (the pipeline rasterizes each page slice) — no numeric op IDs.
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const imageOps = new Set([
    pdfjs.OPS.paintImageXObject,
    pdfjs.OPS.paintInlineImageXObject,
    pdfjs.OPS.paintImageMaskXObject,
  ]);
  const allNames: string[] = [];
  for (const p of analysis.pages) {
    expect(p.imageOps.length, `page ${p.index} must paint an image`).toBeGreaterThanOrEqual(1);
    for (const op of p.imageOps) {
      expect(imageOps.has(op), `page ${p.index} image op must be a paint OPS constant`).toBe(true);
    }
    expect(p.nonWhiteFraction, `page ${p.index} must not be blank`).toBeGreaterThan(0.0005);
    expect(p.nonWhiteFraction, `page ${p.index} must not be full-bleed`).toBeLessThan(0.999);
    expect(p.sizePt.width).toBeCloseTo(A4_PT.width, 0);
    expect(p.sizePt.height).toBeCloseTo(A4_PT.height, 0);
    allNames.push(...p.imageNames);
  }
  // Each page carries its own image XObject — no page reuses another
  // page's (or a shared full-document) image.
  expect(new Set(allNames).size, 'image XObjects must be unique per page').toBe(analysis.numPages);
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

/**
 * Dispatch a single paste event carrying multiple image Files at once. This
 * exercises the concurrent-image path: every file reserves its budget
 * synchronously inside one paste handler, so the total-size check cannot be
 * satisfied against a stale counter by racing files.
 */
async function pasteImageFiles(page: Page, files: { name: string; bytes: Buffer }[]) {
  await editor(page).click();
  await page.evaluate(async (items) => {
    const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
    const dt = new DataTransfer();
    for (const it of items) {
      const bin = atob(it.data as string);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], it.name, { type: 'image/png' }));
    }
    textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, files.map(f => ({ name: f.name, data: f.bytes.toString('base64') })));
}

/**
 * Set files on the hidden "Add image" file input (which supports multiple).
 * This exercises the multi-file picker path: each file reserves its budget
 * synchronously and inserts asynchronously, and the insertions must compose
 * on the current document rather than overwrite one another.
 */
async function addImageFiles(page: Page, files: { name: string; bytes: Buffer }[]) {
  await page.locator('input[type="file"]').first().setInputFiles(
    files.map(f => ({ name: f.name, mimeType: 'image/png', buffer: f.bytes })),
  );
}

/**
 * Gate FileReader.onload so a read stays "pending" until window.__releaseRead
 * is set to true. This makes it deterministic to test that Clear() invalidates
 * in-flight image operations: the read completes internally but its onload is
 * held, so Clear can run while the operation is still pending, and the held
 * callback can then be released to verify it is rejected as stale.
 */
async function gateFileReader(page: Page) {
  await page.addInitScript(() => {
    const proto = FileReader.prototype;
    const orig = proto.readAsDataURL;
    proto.readAsDataURL = function (...args: unknown[]) {
      orig.apply(this, args);
      const onload = this.onload;
      this.onload = (e: Event) => {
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

/** A tiny valid 1x1 PNG as a Buffer. */
function tinyPng(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
}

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
  // PNG magic + size sanity: a blank frame compresses to a tiny file.
  expect(shot.length).toBeGreaterThan(2_000);
}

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
    // Inline style survived the allow-list sanitization.
    expect(html).toMatch(/color:\s*#1a73e8/i);
    await assertPreviewNotBlank(page);
  });

  test('inline and display LaTeX render in the preview and the downloaded PDF', async ({ page, app }) => {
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

    const buffer = await downloadPdf(page);
    await expectValidPdf(buffer, 1);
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

    const buffer = await downloadPdf(page);
    await expectValidPdf(buffer, 1);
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

    // The image is inserted via an async FileReader, so wait for the
    // insertion to land before asserting (avoids a timing-sensitive flake).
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

    // Three small images pasted in one event: every file reserves its budget
    // synchronously, so none is falsely rejected by a stale total counter.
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

    // 1,600,000 bytes → estimated data URL ≈ 2,133,368 chars, over the
    // 2,000,000-char per-image cap. The rejection must happen synchronously
    // before FileReader, with clear user feedback and no insertion.
    await pasteImageFile(page, 'huge.png', makeImageBuffer(1_600_000));

    await expect(page.getByRole('alert').first()).toContainText('too large', { timeout: 20_000 });
    expect(await editor(page).inputValue()).not.toContain('data:image/png;base64,');
  });

  test('concurrent images enforce the total image limit (no stale counter)', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    // Two 1,200,000-byte images in one paste: each estimates ≈1,600,032 chars.
    // Together they exceed the 3,000,000-char total cap, so the synchronous
    // reservation must let the first through and reject the second — the old
    // check-then-increment race would have accepted both against a stale 0.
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

    // Fill the image budget to near the total cap.
    await pasteImageFile(page, 'first.png', makeImageBuffer(1_200_000));
    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(1);

    // The second image would be rejected (total cap) before Clear.
    await pasteImageFile(page, 'second.png', makeImageBuffer(1_200_000));
    await expect(page.getByRole('alert').first()).toContainText('image limit', { timeout: 20_000 });
    expect((await editor(page).inputValue()).match(/!\[/g)?.length ?? 0).toBe(1);

    // Clear resets both the document and the image accounting.
    await page.getByRole('button', { name: 'Clear' }).click();
    await expect(editor(page)).toHaveValue('');

    // After Clear the same image is accepted again (counter was reset to 0).
    await pasteImageFile(page, 'again.png', makeImageBuffer(1_200_000));
    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(1);
    expect(await editor(page).inputValue()).toContain('![again](data:image/png;base64,');
  });

  test('HTML paste with an oversized embedded data-URL image is rejected', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    // A data URL whose payload exceeds the per-image character cap.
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

    await expect(async () => {
      const html = await previewHtml(page);
      // Mermaid blocks are rendered to SVG and embedded as data-URL images.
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

    const buffer = await downloadPdf(page);
    await expectValidPdf(buffer, 1);
  });

  test('margins are applied explicitly to the PDF layout (8/16/24mm)', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    for (const margin of [8, 16, 24]) {
      await page.getByLabel('Margin', { exact: true }).selectOption(String(margin));
      await editor(page).fill(`## Margin Check ${margin}\n\nContent rendered with a ${margin} mm margin.\n`);

      const buffer = await downloadPdf(page);
      const analysis = await analyzePdf(buffer);
      expect(analysis.numPages).toBeGreaterThanOrEqual(1);

      const expectedContentPt = (210 - 2 * margin) * MM_TO_PT;
      const contentWidthPx = contentWidthPxFor('a4', margin);

      for (const p of analysis.pages) {
        // Physical page size is exactly A4.
        expect(p.sizePt.width).toBeCloseTo(A4_PT.width, 0);
        expect(p.sizePt.height).toBeCloseTo(A4_PT.height, 0);
        // The page slice is placed at the explicit margin, with the explicit
        // content width — margins are applied by the layout, not @page CSS.
        const rect = p.rectsPt[0];
        expect(rect, `page ${p.index} must place its content`).toBeTruthy();
        expect(rect!.x).toBeCloseTo(margin * MM_TO_PT, 1);
        // PDF user space is bottom-up: the cm matrix's `f` is the image
        // origin's y measured from the page BOTTOM. The image's top in
        // top-down coordinates is pageHeight - (f + h) — that must equal the
        // margin from the top of the page.
        expect(A4_PT.height - (rect!.y + rect!.h)).toBeCloseTo(margin * MM_TO_PT, 1);
        expect(rect!.w).toBeCloseTo(expectedContentPt, 1);
        expect(rect!.h).toBeGreaterThan(0);
        expect(rect!.h).toBeLessThanOrEqual((297 - 2 * margin) * MM_TO_PT + 1);
      }

      // Preview and PDF use consistent dimensions: the preview iframe's
      // content width equals the PDF content width (page − 2×margin).
      const iframeWidthPx = await page.locator(PREVIEW_FRAME).evaluate(el => el.getBoundingClientRect().width);
      expect(iframeWidthPx).toBeCloseTo(contentWidthPx, 0);
    }
  });

  test('a long document produces the expected page count with no blank or duplicated pages', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    // ~20 sections of dense content — comfortably more than 5 A4 pages.
    const sections: string[] = [];
    for (let i = 1; i <= 20; i++) {
      sections.push(
        `## Section ${i}\n\n`
        + `Paragraph ${i}: this section documents the long-form layout pipeline for page ${i}, `
        + `including margins, pagination and text flow across page boundaries.\n\n`
        + '| Item | Value |\n| --- | --- |\n'
        + `| Row ${i}-A | ${i * 10} |\n| Row ${i}-B | ${i * 10 + 5} |\n`,
      );
    }
    await editor(page).fill(sections.join('\n'));

    const buffer = await downloadPdf(page);
    const analysis = await expectValidPdf(buffer, 5);
    expect(analysis.numPages).toBeGreaterThanOrEqual(5);

    // Adjacent pages carry different content — no page repeats a previous
    // slice (the old full-canvas-per-page pipeline duplicated regions).
    for (let i = 1; i < analysis.pages.length; i++) {
      const prev = analysis.pages[i - 1];
      const cur = analysis.pages[i];
      expect(prev.image && cur.image, 'pages must carry decoded pixels').toBeTruthy();
      const prevBands = bandHashes(prev.image!);
      const curBands = bandHashes(cur.image!);
      const same = prevBands.length === curBands.length
        && prevBands.every((b, j) => b.hash === curBands[j].hash);
      expect(same, `page ${cur.index} must not duplicate page ${prev.index}`).toBe(false);
    }
  });

  test('PDF pages rasterize the source document exactly once, in order, with no overlap or gap', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    // Long document with identifiable section headings and table markers.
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

    const margin = 16;
    const contentWidthPx = contentWidthPxFor('a4', margin);

    const buffer = await downloadPdf(page);
    const analysis = await analyzePdf(buffer);
    expect(analysis.numPages).toBeGreaterThanOrEqual(5);

    // Every page must carry a decoded raster for comparison.
    for (const p of analysis.pages) {
      expect(p.image, `page ${p.index} must carry a decoded image`).toBeTruthy();
    }

    // Capture the source document canvas with the download's exact settings.
    // Strip specs: the top and bottom 32 rows of every page slice.
    const stripSpecs: Array<{ start: number; rows: number }> = [];
    let cumStart = 0;
    for (const p of analysis.pages) {
      const sliceH = p.image?.height ?? 0;
      stripSpecs.push({ start: cumStart, rows: 32 });
      stripSpecs.push({ start: Math.max(0, cumStart + sliceH - 32), rows: 32 });
      cumStart += sliceH;
    }
    const source = await captureSource(page, contentWidthPx, stripSpecs);

    // The PDF page rasters and the source canvas share the exact same
    // width (same 96dpi content width, same html2canvas scale).
    for (const p of analysis.pages) {
      expect(p.image!.width, `page ${p.index} raster width`).toBe(source.width);
    }

    // 1. Global contiguity: the sum of page slice heights equals the source
    //    canvas height (no missing or duplicated bands across the document).
    const totalPageHeight = analysis.pages.reduce((sum, p) => sum + (p.image?.height ?? 0), 0);
    expect(totalPageHeight).toBeGreaterThanOrEqual(source.height - 4);
    expect(totalPageHeight).toBeLessThanOrEqual(source.height + 4);

    // 2. Pixel-level comparison: stitch the page rasters (conceptually) and
    //    compare band hashes against the source bands. A global alignment
    //    tolerance of ±2 bands absorbs sub-pixel seam rounding.
    let bestMatch = 0;
    let bestOffset = 0;
    for (let offset = -2; offset <= 2; offset++) {
      let match = 0;
      for (let b = 0; b < source.bands.length; b++) {
        const src = source.bands[b];
        // Source band b maps to stitch band b + offset; find which page
        // bands cover that stitch band via cumulative page heights.
        const stitchBand = b + offset;
        if (stitchedBandHash(analysis.pages, stitchBand) === src.hash) match++;
      }
      if (match > bestMatch) { bestMatch = match; bestOffset = offset; }
    }
    const matchRatio = bestMatch / source.bands.length;
    expect(matchRatio, `stitched pages must match the source canvas (offset ${bestOffset})`).toBeGreaterThan(0.95);

    // 3. Page-boundary strips: the top of each page matches the source at
    //    the cumulative slice start, and the bottom matches the slice end —
    //    regions appear exactly once, in order, with no overlap or gap.
    cumStart = 0;
    for (let i = 0; i < analysis.pages.length; i++) {
      const p = analysis.pages[i];
      const img = p.image!;
      const sliceH = img.height;
      const end = cumStart + sliceH;

      const topSrc = source.stripHashes[i * 2];
      const bottomSrc = source.stripHashes[i * 2 + 1];
      const topPage = stripHashesOf(img, 0, 32);
      const bottomPage = stripHashesOf(img, Math.max(0, sliceH - 32), 32);

      expect(topPage[0], `page ${p.index} top strip hash A`).toBe(topSrc[0]);
      expect(topPage[1], `page ${p.index} top strip hash B`).toBe(topSrc[1]);
      // The strip's non-white count must match the source exactly — a page
      // that starts in whitespace has a blank top strip in both, so a bare
      // "not blank" check would be wrong; exact equality is the stronger,
      // correct assertion.
      expect(topPage[2], `page ${p.index} top strip non-white count`).toBe(topSrc[2]);
      expect(bottomPage[0], `page ${p.index} bottom strip hash A`).toBe(bottomSrc[0]);
      expect(bottomPage[1], `page ${p.index} bottom strip hash B`).toBe(bottomSrc[1]);
      expect(bottomPage[2], `page ${p.index} bottom strip non-white count`).toBe(bottomSrc[2]);

      cumStart = end;
    }
    expect(cumStart).toBeGreaterThanOrEqual(source.height - 4);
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

    // Real Ctrl+V paste from the system clipboard.
    await page.keyboard.press('Control+v');

    const text = await editor(page).inputValue();
    expect(text).toContain('<h3>Clipboard Heading</h3>');
    expect(text).toContain('<b>bold</b>');

    // The rich content reaches the preview too.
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

    // The image is converted via an async FileReader, so wait for the
    // insertion to land before asserting (avoids a timing-sensitive flake).
    await expect.poll(async () => (await editor(page).inputValue()).includes('data:image/png;base64,'), { timeout: 15_000 }).toBe(true);
    const text = await editor(page).inputValue();
    expect(text).toContain('![');
    expect(text).toContain('data:image/png;base64,');

    // The image reaches the preview.
    await expect(async () => {
      const html = await previewHtml(page);
      expect(html).toContain('<img');
    }).toPass({ timeout: 15_000 });
  });

  test('direct PDF download yields a valid multi-element PDF', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await page.getByRole('button', { name: 'Insert sample' }).click();
    const buffer = await downloadPdf(page);

    await expectValidPdf(buffer, 1);
  });

  test('browser Print builds a document frame with content and invokes print', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await page.addInitScript(() => {
      // Record the print call but do not invoke the real dialog: headless
      // Chromium never completes a real print, and the frame is cleaned up on
      // afterprint — a no-op keeps the frame alive for inspection. This test
      // verifies the print frame is built correctly; it does not verify
      // printed output.
      window.print = () => {
        (window as unknown as { __printed?: boolean }).__printed = true;
      };
    });

    await editor(page).fill('## Printable Report\n\nThis document is sent to the browser print pipeline.\n');
    await page.getByRole('button', { name: 'Print' }).click();

    // The hidden print iframe is built with the document HTML and print() is called.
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

  test('headless print-to-PDF yields real selectable text, math, Unicode, tables, images and page breaks', async ({ page, app, context }) => {
    await app.open();
    await openPdfStudio(page);

    // Content covering every print-verification target. The image is a real
    // embedded data URL so the printed PDF must carry an image XObject.
    const imgDataUrl = `data:image/png;base64,${tinyPng().toString('base64')}`;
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
      + `![diagram](${imgDataUrl})\n\n`
      + longSections.join('\n'),
    );

    // Wait for the preview to render the built document HTML. The srcdoc is
    // set asynchronously after the markdown render completes, so wait for the
    // rendered content to appear inside the frame before reading it.
    await expect(page.locator(PREVIEW_FRAME)).toBeVisible();
    await expect(page.frameLocator(PREVIEW_FRAME).locator('body')).toContainText('Print Section 40', { timeout: 30_000 });
    const srcdoc = await page.locator(PREVIEW_FRAME).getAttribute('srcdoc');
    expect(srcdoc).toBeTruthy();
    // Strip the preview page-guide overlay so the print test exercises the
    // real document HTML, not the preview-only guide.
    let docHtml = srcdoc!
      .replace(/<style>\s*body \{ position: relative; \}[\s\S]*?<\/style>/g, '')
      .replace(/<div class="pdf-page-guides"[^>]*><\/div>/g, '');

    // The sandbox has no system fonts, so embed the Latin and Devanagari
    // faces as data URLs. The document font stack already references
    // 'Noto Sans' (Latin) and 'Noto Sans Devanagari' (Hindi); defining both
    // lets Chromium resolve Latin to the Latin face and Hindi glyphs to the
    // Devanagari face, producing correct selectable text for both.
    const latinFont = readFileSync('/tmp/fonts/fonts/Open_Sans/OpenSans-Regular.ttf').toString('base64');
    const devanagariFont = readFileSync('/tmp/noto-devanagari-400.ttf').toString('base64');
    const fontFace = `<style>@font-face{font-family:'Noto Sans';src:url(data:font/ttf;base64,${latinFont}) format('truetype');font-weight:400;}@font-face{font-family:'Noto Sans Devanagari';src:url(data:font/ttf;base64,${devanagariFont}) format('truetype');font-weight:400;}</style>`;
    docHtml = docHtml.replace('</head>', `${fontFace}</head>`);

    // Print the document through Chromium's real print-to-PDF engine.
    const printPage = await context.newPage();
    await printPage.setContent(docHtml, { waitUntil: 'load' });
    const pdfPath = join(tmpdir(), `pdf-studio-print-${Date.now()}.pdf`);
    await printPage.pdf({ path: pdfPath, format: 'A4', printBackground: true });
    await printPage.close();

    const buffer = readFileSync(pdfPath);
    expect(buffer.subarray(0, 5)).toEqual(Buffer.from('%PDF-'));

    // Structural: valid multi-page PDF (content is long enough to break pages).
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
    expect(text).toContain('Print Section 1');
    expect(text).toContain('Print Section 14');
    // Math, Unicode and table content survive as selectable text.
    expect(text.replace(/\s+/g, '')).toMatch(/E=mc/);
    // Devanagari text is selectable (PDF.js inserts spacing between glyphs,
    // so check for Devanagari-block characters rather than the exact string).
    expect(text).toMatch(/[\u0900-\u097F]/);
    expect(text).toContain('Row A');
    expect(text).toContain('Row B');

    // The embedded image appears as a real image XObject in the print output.
    const hasImage = analysis.pages.some(p => p.imageOps.length > 0);
    expect(hasImage, 'print output must carry the embedded image').toBe(true);
  });

  test('malicious pasted HTML never executes scripts or handlers', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    // Set an explicit title so the pasted blob is not derived into the title.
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

    // Insert a large image first so image budget is already partially used.
    await pasteImageFile(page, 'big.png', makeImageBuffer(1_400_000));
    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(1);

    // Capture the inserted image snippet so the document can be rebuilt with it.
    const imgA = (await editor(page).inputValue()).match(/!\[[^\]]*\]\(data:image\/png;base64,[A-Za-z0-9+/=]+\)/)![0];

    // Grow the document to near the 4M-char cap. The next image's reservation
    // still passes the image caps, but its insertion is rejected by the
    // document cap — exercising the "FileReader succeeded, insertion failed"
    // path with a previously inserted image already present.
    await editor(page).fill(`${imgA}\n\n${'X'.repeat(1_300_000)}`);

    await pasteImageFile(page, 'blocked.png', makeImageBuffer(700_000));
    await expect(page.getByRole('alert').first()).toContainText('too large', { timeout: 20_000 });

    const afterFail = await editor(page).inputValue();
    expect(afterFail).toContain('![big](data:image/png;base64,');
    expect(afterFail).not.toContain('![blocked](');

    // Free document space (keeping image A) and retry the same image. If the
    // failed reservation had lingered, the total-image cap would reject this;
    // since it was released, the image inserts.
    await editor(page).fill(imgA);
    await pasteImageFile(page, 'blocked.png', makeImageBuffer(700_000));
    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(2);
    expect(await editor(page).inputValue()).toContain('![blocked](data:image/png;base64,');
  });

  test('multiple files selected through the Add image picker are all inserted', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    // Three files picked at once: each reserves synchronously and inserts
    // asynchronously. The insertions must compose on the current document,
    // not overwrite each other.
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

    // Insert a large image that uses most of the total image budget.
    await pasteImageFile(page, 'big.png', makeImageBuffer(1_400_000));
    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(1);

    // A second large image is rejected while the first is present.
    await pasteImageFile(page, 'second.png', makeImageBuffer(1_400_000));
    await expect(page.getByRole('alert').first()).toContainText('image limit', { timeout: 20_000 });
    expect((await editor(page).inputValue()).match(/!\[/g)?.length ?? 0).toBe(1);

    // Delete the image from the editor (replace the document with plain text).
    await editor(page).fill('Just plain text now.');

    // The budget was released, so the same large image can be inserted again.
    await pasteImageFile(page, 'again.png', makeImageBuffer(1_400_000));
    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(1);
    expect(await editor(page).inputValue()).toContain('![again](data:image/png;base64,');
  });

  test('a data:image URL in plain-text markdown is accounted for', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    // A markdown image with a large base64 payload, under the per-image cap.
    const dataUrl = `data:image/png;base64,${'A'.repeat(1_100_000)}`;
    // Set the document text directly (bypassing `fill`, which waits on a huge
    // string) and dispatch an input event so React's onChange reconciles the
    // image accounting from the pasted data URL.
    await page.evaluate((val: string) => {
      const ta = document.querySelector('textarea') as HTMLTextAreaElement;
      // Use the native setter so React's controlled-component tracker notices
      // the change (React overrides the value property).
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(ta, val);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }, `Some text\n\n![pasted](${dataUrl})\n`);
    await expect.poll(async () => (await editor(page).inputValue()).includes('![pasted](data:image/png;base64,'), { timeout: 30_000 }).toBe(true);

    // The pasted image is accounted: a 1.46MB image (~1.95M chars) would push
    // the total past 3M and must be rejected.
    await pasteImageFile(page, 'added.png', makeImageBuffer(1_460_000));
    await expect(page.getByRole('alert').first()).toContainText('image limit', { timeout: 20_000 });
    const text = await editor(page).inputValue();
    expect(text).toContain('![pasted](data:image/png;base64,');
    expect(text).not.toContain('![added](');
  });

  test('editing an embedded image URL reconciles the image budget', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    await pasteImageFile(page, 'orig.png', makeImageBuffer(1_400_000));
    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(1);

    // While the large image is present, a second large image is rejected.
    await pasteImageFile(page, 'blocked.png', makeImageBuffer(1_400_000));
    await expect(page.getByRole('alert').first()).toContainText('image limit', { timeout: 20_000 });

    // Edit the embedded image down to a tiny data URL. The budget must shrink
    // (no stale reservation left behind).
    await editor(page).fill(`![orig](data:image/png;base64,${tinyPng().toString('base64')})`);

    // Now the large image fits again — the edit released the stale budget.
    await pasteImageFile(page, 'added.png', makeImageBuffer(1_400_000));
    await expect.poll(async () => (await editor(page).inputValue()).match(/!\[/g)?.length ?? 0, { timeout: 20_000 }).toBe(2);
    expect(await editor(page).inputValue()).toContain('![added](data:image/png;base64,');
  });

  test('concurrent clipboard paste and file upload both insert without overwriting', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);

    // Fire a clipboard image paste and a file-picker upload in the same tick so
    // both FileReaders run concurrently and both insertions must compose.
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

    await editor(page).fill('Keep this text unchanged.');

    // Write plain text containing a Markdown image data URL that exceeds the
    // per-image character cap, then paste it with a real Ctrl+V.
    await editor(page).click();
    await page.evaluate(async () => {
      const dataUrl = `data:image/png;base64,${'A'.repeat(2_000_001)}`;
      const markdown = `Before\n\n![huge](${dataUrl})\n\nAfter`;
      await navigator.clipboard.write([new ClipboardItem({
        'text/plain': new Blob([markdown], { type: 'text/plain' }),
      })]);
    });
    await page.keyboard.press('Control+v');

    // The paste is rejected with a clear error, and the editor is unchanged.
    await expect(page.getByRole('alert').first()).toContainText('image limit', { timeout: 20_000 });
    expect(await editor(page).inputValue()).toBe('Keep this text unchanged.');
  });

  test('a valid text/plain clipboard image paste is accepted', async ({ page, app, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('Before\n\n');
    await editor(page).click();

    // Write plain text with a small Markdown image data URL and paste it.
    await page.evaluate(async (dataUrl: string) => {
      const markdown = `![pic](${dataUrl})\n\nAfter`;
      await navigator.clipboard.write([new ClipboardItem({
        'text/plain': new Blob([markdown], { type: 'text/plain' }),
      })]);
    }, `data:image/png;base64,${tinyPng().toString('base64')}`);
    await page.keyboard.press('Control+v');

    await expect.poll(async () => (await editor(page).inputValue()).includes('data:image/png;base64,'), { timeout: 15_000 }).toBe(true);
    const text = await editor(page).inputValue();
    expect(text).toContain('![pic](data:image/png;base64,');
    expect(text).toContain('Before');
    expect(text).toContain('After');
  });

  test('Clear while a FileReader is pending does not insert the stale image', async ({ page, app }) => {
    await gateFileReader(page);
    await app.open();
    await openPdfStudio(page);

    // Text so Clear is enabled.
    await editor(page).fill('Some text to enable Clear.');

    // Start a real image upload; the read is now pending (onload gated).
    await addImageFiles(page, [{ name: 'pending.png', bytes: makeImageBuffer(1000) }]);
    await page.waitForTimeout(250);

    // Clear the document while the read is still pending.
    await page.getByRole('button', { name: 'Clear' }).click();
    await expect(editor(page)).toHaveValue('', { timeout: 10_000 });

    // Release the pending read — its onload fires now, but it is stale.
    await page.evaluate(() => { (window as unknown as { __releaseRead?: boolean }).__releaseRead = true; });
    await page.waitForTimeout(500);

    // The stale callback must not insert into the cleared document.
    expect(await editor(page).inputValue()).toBe('');
  });

  test('a new image upload after Clear inserts and stale accounting is not corrupted', async ({ page, app }) => {
    await gateFileReader(page);
    await app.open();
    await openPdfStudio(page);

    await editor(page).fill('pre');

    // Start an old upload (read pending).
    await addImageFiles(page, [{ name: 'old.png', bytes: makeImageBuffer(1000) }]);
    await page.waitForTimeout(250);

    // Clear: the old operation becomes stale.
    await page.getByRole('button', { name: 'Clear' }).click();
    await expect(editor(page)).toHaveValue('', { timeout: 10_000 });

    // Start a new upload (fresh generation).
    await addImageFiles(page, [{ name: 'new.png', bytes: makeImageBuffer(1000) }]);
    await page.waitForTimeout(300);

    // Release both reads. The old is stale (rejected), the new is fresh.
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

    await editor(page).fill('pre');

    // Start three concurrent uploads (all reads pending).
    await addImageFiles(page, [
      { name: 'a.png', bytes: makeImageBuffer(1000) },
      { name: 'b.png', bytes: makeImageBuffer(1000) },
      { name: 'c.png', bytes: makeImageBuffer(1000) },
    ]);
    await page.waitForTimeout(300);

    // Clear while all reads are pending.
    await page.getByRole('button', { name: 'Clear' }).click();
    await expect(editor(page)).toHaveValue('', { timeout: 10_000 });

    // Release all pending reads — all are stale and must be rejected.
    await page.evaluate(() => { (window as unknown as { __releaseRead?: boolean }).__releaseRead = true; });
    await page.waitForTimeout(600);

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

    // The markers never enter the document text.
    const text = await editor(page).inputValue();
    expect(text).not.toContain('StartFragment');
    expect(text).not.toContain('EndFragment');
    expect(text).toContain('<p style="font-family: Arial, sans-serif; font-size: 14pt">');

    // The content reaches the preview without raw markup or markers.
    await expect(async () => {
      const html = await previewHtml(page);
      expect(html).toContain('Hello');
      expect(html).toContain('Second paragraph');
      expect(html).not.toContain('StartFragment');
      expect(html).not.toContain('EndFragment');
      expect(html).not.toContain('&lt;p');
    }).toPass({ timeout: 15_000 });

    // The derived title is clean text, not raw clipboard markup.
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
      // Unterminated start marker — would swallow the rest of the document
      // as an HTML comment if left in place.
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
      // The safe inline styles survive sanitization.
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
      // White header text on a light grey background — invisible without a
      // contrast fallback.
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
      // The invisible white-on-light-grey combination is replaced with a
      // readable foreground; the background color is preserved.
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

    // The preview (what the PDF rasterizes) has no markers and no raw markup.
    await expect(async () => {
      const html = await previewHtml(page);
      expect(html).not.toContain('StartFragment');
      expect(html).not.toContain('EndFragment');
      expect(html).not.toContain('&lt;p');
      expect(html).toContain('Exported');
    }).toPass({ timeout: 15_000 });

    // The derived title is clean text, so the PDF's title line is readable.
    await expect(async () => {
      const html = await previewHtml(page);
      const titleMatch = html.match(/<h1 class="doc-title">([^<]*)<\/h1>/);
      expect(titleMatch).not.toBeNull();
      expect(titleMatch![1]).not.toContain('<');
      expect(titleMatch![1]).not.toContain('Fragment');
    }).toPass({ timeout: 15_000 });

    // The downloaded PDF builds successfully with the cleaned document.
    const pdf = await downloadPdf(page);
    expect(pdf.length).toBeGreaterThan(1000);
    expect(pdf.subarray(0, 5)).toEqual(Buffer.from('%PDF-'));
  });

  test('ACCEPTANCE: the acceptance-test document gets a clean, non-duplicated title', async ({ page, app, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await app.open();
    await openPdfStudio(page);

    // The exact acceptance-test document: one-line pasted HTML with an
    // encoded ampersand in the second heading and body text after it.
    const acceptanceDoc =
      '<h1>SOLO AI V2 · PDF STUDIO ACCEPTANCE TEST</h1>' +
      '<h2>Quarterly Research &amp; Product Report</h2>' +
      '<p>Test body content for the acceptance run.</p>';
    await editor(page).click();
    await page.evaluate(async (html: string) => {
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob(['SOLO AI V2 · PDF STUDIO ACCEPTANCE TEST'], { type: 'text/plain' }),
      })]);
    }, acceptanceDoc);
    await page.keyboard.press('Control+v');

    // The derived title is exactly the first heading — no tag-stripped
    // concatenation, no entities, no mid-word truncation.
    await expect(async () => {
      const html = await previewHtml(page);
      const titleMatch = html.match(/<h1 class="doc-title">([^<]*)<\/h1>/);
      expect(titleMatch).not.toBeNull();
      expect(titleMatch![1]).toBe('SOLO AI V2 · PDF STUDIO ACCEPTANCE TEST');
      expect(titleMatch![1]).not.toContain('&amp;');
      expect(titleMatch![1]).not.toContain('Quarterly');
      expect(titleMatch![1].endsWith('Te')).toBe(false);
    }).toPass({ timeout: 15_000 });

    // The title is not duplicated as a body heading, and the body keeps the
    // second heading with the entity rendered as a real ampersand.
    await expect(async () => {
      const html = await previewHtml(page);
      expect(html.match(/<h1 class="doc-title">/g)).toHaveLength(1);
      expect(html).not.toContain('<h1>SOLO AI V2 · PDF STUDIO ACCEPTANCE TEST</h1>');
      expect(html).toContain('<h2>Quarterly Research &amp; Product Report</h2>');
      expect(html).toContain('Test body content for the acceptance run.');
    }).toPass({ timeout: 15_000 });

    // The rendered heading shows a real ampersand (not the literal entity).
    const h2Text = await page.frameLocator('iframe[title="Document preview"]').locator('h2').first().innerText();
    expect(h2Text).toBe('Quarterly Research & Product Report');

    // The exported PDF still builds.
    const pdf = await downloadPdf(page);
    expect(pdf.length).toBeGreaterThan(1000);
    expect(pdf.subarray(0, 5)).toEqual(Buffer.from('%PDF-'));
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
      // The source holds a properly encoded ampersand (never a double-encoded
      // &amp;amp;, which would render as a visible literal entity).
      expect(titleMatch![1]).toBe("Report 'A' &amp; Notes");
      expect(titleMatch![1]).not.toContain('&amp;amp;');
      // The body text keeps the entities encoded exactly once in the source.
      expect(html).toContain('Value is 5 &lt; 10 &amp;&amp; true.');
    }).toPass({ timeout: 15_000 });

    // Rendered text shows the real characters — no visible entities.
    const h1Text = await page.frameLocator('iframe[title="Document preview"]').locator('h1.doc-title').innerText();
    expect(h1Text).toBe("Report 'A' & Notes");
    const bodyText = await page.frameLocator('iframe[title="Document preview"]').locator('p').first().innerText();
    expect(bodyText).toBe('Value is 5 < 10 && true.');
  });

  test('A3 and Legal page sizes render and export', async ({ page, app }) => {
    await app.open();
    await openPdfStudio(page);
    await editor(page).fill('# Sized Document\n\nContent for the page-size check.');

    for (const [label, widthMm] of [['A3', '297mm'], ['Legal', '215.9mm']] as const) {
      await page.getByRole('combobox').first().selectOption(label);

      // The preview page box matches the selected page width.
      await expect(async () => {
        const width = await page.evaluate(() => {
          const el = document.querySelector('.rounded-md.bg-white');
          return el ? (el as HTMLElement).style.width : '';
        });
        expect(width).toBe(widthMm);
      }).toPass({ timeout: 15_000 });

      // The preview renders the document for this page size.
      await expect(async () => {
        const html = await previewHtml(page);
        expect(html).toContain('Sized Document');
        expect(html).toContain('Content for the page-size check.');
      }).toPass({ timeout: 15_000 });

      // The PDF downloads successfully.
      const pdf = await downloadPdf(page);
      expect(pdf.length).toBeGreaterThan(1000);
      expect(pdf.subarray(0, 5)).toEqual(Buffer.from('%PDF-'));
    }

    // Back to A4 for the rest of the suite's assumptions.
    await page.getByRole('combobox').first().selectOption('A4');
  });
});

/** Salted hashes (two salts + non-white count) of a strip of a decoded image. */
function stripHashesOf(img: DecodedImage, startRow: number, rows: number): [number, number, number] {
  const c = channelsOf(img);
  const y0 = Math.max(0, Math.min(startRow, img.height));
  const y1 = Math.min(img.height, y0 + rows);
  let hash1 = 0;
  let hash2 = 0;
  let nonWhite = 0;
  for (let y = y0; y < y1; y += 2) {
    // Salt with the LOCAL row within the strip (same convention as the source
    // strip computation) so strips at different absolute offsets compare.
    const localY = y - y0;
    for (let x = 0; x < img.width; x += 4) {
      const i = (y * img.width + x) * c;
      const r = img.data[i];
      const g = img.data[i + 1];
      const b = img.data[i + 2];
      if (r < 250 || g < 250 || b < 250) nonWhite++;
      hash1 = (hash1 * 31 + ((r << 16) | (g << 8) | b)) | 0;
      hash2 = (hash2 * 1009 + ((r << 16) | (g << 8) | b) + localY * 7 + x) | 0;
    }
  }
  return [hash1, hash2, nonWhite];
}

/**
 * Hash of one band of the conceptually stitched page rasters at the given
 * stitched-band index (bands of BAND_PX rows over the stacked page images).
 */
function stitchedBandHash(
  pages: PageAnalysis[],
  stitchedBand: number,
): number {
  if (stitchedBand < 0) return -1;
  const bandStart = stitchedBand * BAND_PX;
  // Global-row sampling (step 2 from the band start) matches the browser
  // capture's band sampling exactly, including across page seams.
  const segments = pages
    .map(p => ({ start: 0, img: p.image }))
    .map((seg, i) => ({
      ...seg,
      start: pages.slice(0, i).reduce((sum, p) => sum + (p.image?.height ?? 0), 0),
    }));
  let hash = 0;
  let nonWhite = 0;
  let sampled = 0;
  for (let gy = bandStart; gy < bandStart + BAND_PX; gy += 2) {
    const seg = segments.find(s => s.img && gy >= s.start && gy < s.start + s.img.height);
    if (!seg?.img) continue;
    const yy = gy - seg.start;
    const c = channelsOf(seg.img);
    for (let x = 0; x < seg.img.width; x += 4) {
      const i = (yy * seg.img.width + x) * c;
      const r = seg.img.data[i];
      const g = seg.img.data[i + 1];
      const b = seg.img.data[i + 2];
      if (r < 250 || g < 250 || b < 250) nonWhite++;
      hash = (hash * 31 + ((r << 16) | (g << 8) | b)) | 0;
    }
    sampled++;
  }
  if (!sampled) return -1;
  // Fold the non-white count into the hash so blank-vs-content is captured.
  return (hash ^ (nonWhite * 2654435761)) | 0;
}
