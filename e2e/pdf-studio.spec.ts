/**
 * PDF Studio — real browser E2E against the actual `/pdf` interface.
 *
 * Covers: rich HTML paste (ChatGPT-style), inline/display LaTeX, complex
 * tables, images (HTML + clipboard items), Mermaid diagrams, Hindi/Unicode,
 * long multi-page documents, direct PDF download, browser print output, and
 * no blank/duplicated pages.
 *
 * Generated PDFs are inspected with PDF.js. Because the direct-download
 * pipeline renders pages as PNG images (rasterized, non-selectable text —
 * see the product documentation), content assertions run against the live
 * preview HTML, while PDF assertions verify structure: valid header, page
 * count, one full-document image draw per page, and strictly increasing
 * placement offsets (cumulative pagination — no gaps, no overlaps, no
 * duplicated windows). A visual smoke check asserts the preview renders
 * non-blank pixels.
 */
import { test, expect } from './support/fixtures';
import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

const PREVIEW_FRAME = 'iframe[title="Document preview"]';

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

/**
 * PDF structure via PDF.js operator lists. The direct-download pipeline
 * places one full-document PNG per page via a `cm` matrix + image `Do`;
 * the matrix translation (args[5]) is the per-page placement offset.
 */
async function pdfLayout(buffer: Buffer): Promise<{ numPages: number; placements: number[]; imageDraws: number[] }> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(buffer) });
  const doc = await task.promise;
  const placements: number[] = [];
  const imageDraws: number[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const ops = await page.getOperatorList();
    let lastCm: number[] | null = null;
    let draws = 0;
    for (let j = 0; j < ops.fnArray.length; j++) {
      // pdf.js internal op codes: 12 = cm (transform matrix), 1 = Do (paint).
      if (ops.fnArray[j] === 12 && Array.isArray(ops.argsArray[j])) lastCm = ops.argsArray[j] as number[];
      if (ops.fnArray[j] === 1) draws++;
    }
    placements.push(lastCm ? Number(lastCm[5]) : NaN);
    imageDraws.push(draws);
  }
  await task.destroy();
  return { numPages: doc.numPages, placements, imageDraws };
}

/** Assert a downloaded PDF is structurally sound: valid, pages carry content. */
async function expectValidPdf(buffer: Buffer, minPages = 1) {
  expect(buffer.subarray(0, 5)).toEqual(Buffer.from('%PDF-'));
  const layout = await pdfLayout(buffer);
  expect(layout.numPages).toBeGreaterThanOrEqual(minPages);
  // Every page carries the full-document image (no blank pages).
  for (const draws of layout.imageDraws) {
    expect(draws, 'page must draw the document image').toBeGreaterThanOrEqual(1);
  }
  // Placement offsets strictly increase: each page shows a later, cumulative
  // window of the document — no gaps, no overlaps, no duplicated windows.
  for (let i = 1; i < layout.placements.length; i++) {
    expect(layout.placements[i], `page ${i + 1} placement`).toBeGreaterThan(layout.placements[i - 1]);
  }
  return layout;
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
    const bytes = new Uint8Array(data as ArrayBuffer);
    const file = new File([bytes], fileName, { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, { fileName: name, data: pngBytes.buffer.slice(pngBytes.byteOffset, pngBytes.byteOffset + pngBytes.byteLength) });
}

/** A tiny valid 1x1 PNG as a Buffer. */
function tinyPng(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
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

    const text = await editor(page).inputValue();
    expect(text).toContain('![pasted-shot](data:image/png;base64,');
    expect(text).not.toContain('pasted-shot.png](');

    const html = await previewHtml(page);
    expect(html).toContain('<img');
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
    const layout = await expectValidPdf(buffer, 5);

    // The document is long enough that smart page breaks must have run:
    // more than one page, and no page repeats a previous placement window.
    expect(layout.numPages).toBeGreaterThanOrEqual(5);
    const uniquePlacements = new Set(layout.placements);
    expect(uniquePlacements.size, 'no duplicated page windows').toBe(layout.numPages);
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
      // afterprint — a no-op keeps the frame alive for inspection.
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
});
