import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, Printer, Sparkles, Trash2, FileDown, ImagePlus, Workflow } from 'lucide-react';
import { Button, Spinner, useToast } from '../ui';
import { cn } from '../../lib/cn';
import { useT, getLanguage } from '../../lib/i18n';
import { sanitizeHtmlStyles } from '../../lib/sanitizeCss';
import { stripClipboardFragmentMarkers } from '../../lib/exportPdf';
import {
  MAX_IMAGE_DATA_URL_CHARS,
  MAX_TOTAL_IMAGE_DATA_URL_CHARS,
  estimateDataUrlChars,
  reserveImage,
  dataUrlChars,
  dataUrlImageChars,
} from '../../lib/imageLimits';
import {
  buildDocumentHtml,
  downloadPdf,
  printDocument,
  documentFilename,
  deriveTitle,
  loadKatexCssUrl,
  withPreviewPageGuides,
  PAGE_DIMS_MM,
  type PdfTemplate,
  type PdfPage,
  type PdfFont,
  PDF_FONTS,
  PDF_PAGES,
} from '../../lib/pdfDocument';

const ACCENTS = ['#4f46e5', '#0ea5e9', '#059669', '#dc2626', '#7c3aed', '#b45309', '#111827'];

// Document size cap, including base64 image payloads. Image byte/character
// caps live in imageLimits.ts so they stay consistent with this cap.
const MAX_MARKDOWN_CHARS = 4_000_000;

const SAMPLE = `# Meeting notes

A short **markdown** document to show how the PDF generator handles formatting —
including **math**, tables, code and diagrams.

## Agenda

1. Review the quarterly numbers
2. Plan the next release
3. Confirm owners and deadlines

## Highlights

> Keep this short and factual so the PDF stays readable.

| Item | Owner | Status |
| --- | --- | --- |
| Migration | Priya | Done |
| Launch | Arjun | In progress |

## Math

The energy–mass relation is $E = mc^2$, and the area of a circle is

$$A = \\pi r^2$$

## Code

\`\`\`ts
const total = items.reduce((sum, i) => sum + i.cost, 0);
\`\`\`

The total is ${'$'}{total}. See [the docs](https://example.com) for details.`;

const MERMAID_SAMPLE = '```mermaid\ngraph LR\n  A[Idea] --> B[Write]\n  B --> C{Review?}\n  C -->|Yes| D[Publish]\n  C -->|No| B\n```';

/**
 * A single in-flight image reservation, owned by exactly one async image
 * operation. It carries the document generation it was created in and the
 * exact character amount currently committed for that image, so a stale
 * operation's settle can never release a newer operation's budget and a
 * cleared document can invalidate every pending operation at once.
 */
interface ImageReservation {
  gen: number;
  accounted: number;
}

/** Turn pasted text or markdown into a polished, print-ready PDF. */
export function PdfTool() {
  const tr = useT();
  const { toast } = useToast();
  const [text, setText] = useState('');
  const [title, setTitle] = useState('');
  const [subtitle, setSubtitle] = useState('');
  const [footer, setFooter] = useState('');
  const [page, setPage] = useState<PdfPage>('a4');
  const [margin, setMargin] = useState(16);
  const [font, setFont] = useState<PdfFont>('sans');
  const [accent, setAccent] = useState(ACCENTS[0]);
  const [preview, setPreview] = useState('');
  const [loading, setLoading] = useState(false);
  const previewFrame = useRef<HTMLIFrameElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  // Image data embedded in the document. Always recomputed from the actual
  // document text (plus in-flight reservations) by syncImageBytes(), so the
  // counter can never drift from what is really in the document.
  const imageBytes = useRef(0);

  // Synchronous mirror of the document text and the current selection.
  // Asynchronous insertions (multi-file uploads, clipboard images) read from
  // these refs instead of the render-time `text` closure, so several files
  // resolving in quick succession operate on the *current* document instead
  // of all computing from the same stale value and overwriting one another.
  const textRef = useRef(text);
  const cursorRef = useRef<{ start: number; end: number } | null>(null);
  // Document generation token. Bumped by clearAll() so any image operation
  // started against the previous document becomes stale: its callbacks are
  // ignored and can never insert into (or corrupt the accounting of) the
  // newly cleared document.
  const genRef = useRef(0);
  // In-flight image reservations, one per async operation. Each reservation
  // is owned by its own operation (not a shared aggregate), so a stale
  // settle can only ever release the budget it actually owns.
  const reservationsRef = useRef<Set<ImageReservation>>(new Set());
  // Active FileReaders, so clearAll can abort pending reads.
  const readersRef = useRef<Set<FileReader>>(new Set());

  // Sum of all in-flight reservation amounts (the projected, not-yet-inserted
  // image cost). Derived from the per-operation reservations.
  const inFlightTotal = () => {
    let sum = 0;
    for (const r of reservationsRef.current) sum += r.accounted;
    return sum;
  };

  // Single source of truth for the committed image budget: the actual image
  // data URLs present in the document text, plus any in-flight reservations.
  const syncImageBytes = () => {
    imageBytes.current = dataUrlImageChars(textRef.current).total + inFlightTotal();
  };

  // Create a per-operation reservation for `chars` image characters and a
  // generation-safe settle. A settle only releases the budget when the
  // reservation is still active for the current generation — after a Clear the
  // reservation is gone and settle becomes a no-op, so it can never decrement
  // a newer upload's reservation.
  const createReservation = (chars: number): { reservation: ImageReservation; settle: () => void } => {
    const reservation: ImageReservation = { gen: genRef.current, accounted: chars };
    reservationsRef.current.add(reservation);
    const settle = () => {
      if (reservation.gen !== genRef.current) return; // stale — Clear dropped it
      if (!reservationsRef.current.has(reservation)) return;
      reservationsRef.current.delete(reservation);
      syncImageBytes();
    };
    return { reservation, settle };
  };

  // Apply a document text change (programmatic or user) and reconcile the
  // image budget. Used everywhere the text changes so accounting stays current.
  const applyText = (next: string) => {
    textRef.current = next;
    setText(next);
    syncImageBytes();
  };

  // Insert a snippet at the textarea cursor. Returns true when the content
  // was actually inserted, false when it was rejected (over the document
  // cap). Callers that reserved image budget must settle their reservation
  // after the call — on success the text accounts for the image, on failure
  // the reservation is released.
  const insertAtCursor = (snippet: string): boolean => {
    const base = textRef.current;
    if (base.length + snippet.length > MAX_MARKDOWN_CHARS) {
      toast({ title: tr('That content is too large for the document.'), tone: 'error' });
      return false;
    }
    const ta = textareaRef.current;
    let start: number;
    let end: number;
    if (cursorRef.current) {
      start = cursorRef.current.start;
      end = cursorRef.current.end;
    } else if (ta) {
      start = ta.selectionStart;
      end = ta.selectionEnd;
    } else {
      start = end = base.length;
    }
    const next = base.slice(0, start) + snippet + base.slice(end);
    applyText(next);
    const pos = start + snippet.length;
    cursorRef.current = { start: pos, end: pos };
    requestAnimationFrame(() => {
      if (!ta) return;
      ta.focus();
      ta.selectionStart = ta.selectionEnd = pos;
    });
    return true;
  };

  // Paste handler: prefer the richest clipboard representation.
  // ChatGPT / Claude / Gemini copy produces text/html with full formatting
  // (headings, bold, lists, tables, math, inline styles). Plain text loses
  // all of that. We extract the HTML body, sanitize inline CSS to a safe
  // allow-list, and insert it; the markdown pipeline's rehype-raw +
  // rehype-sanitize handle tag-level parsing and safety.
  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const cd = e.clipboardData;
    if (!cd) return;

    // 1. Try text/html (richest source).
    const html = cd.getData('text/html');
    if (html && html.trim()) {
      e.preventDefault();
      // Strip <html>/<head>/<body> wrappers if present, keep inner content.
      let body = html;
      const bodyMatch = body.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
      if (bodyMatch && bodyMatch[1].trim()) body = bodyMatch[1];
      else if (bodyMatch) {
        // Empty body: the browser may have auto-closed a malformed comment
        // and appended an empty `<html><head></head><body></body></html>`
        // wrapper, with the real content sitting (commented out) in the head.
        const headMatch = body.match(/<head[^>]*>([\s\S]*?)<\/head>/i);
        if (headMatch?.[1]?.trim()) body = headMatch[1];
      }
      // Remove clipboard boundary markers (StartFragment/EndFragment etc.)
      // — they are clipboard bookkeeping, not document content.
      body = stripClipboardFragmentMarkers(body);
      // Remove <script>, <style>, <meta>, <link> tags entirely.
      body = body
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<meta[^>]*>/gi, '')
        .replace(/<link[^>]*>/gi, '');
      // Sanitize inline style attributes: keep only allow-listed CSS
      // properties with safe values (font-size, color, etc.), reject
      // url(), expression(), @import, !important, CSS variables, etc.
      body = sanitizeHtmlStyles(body);
      // Account for base64 images embedded in the pasted HTML with the same
      // per-image and total limits as file uploads / clipboard images.
      const imgs = dataUrlImageChars(body);
      syncImageBytes();
      if (imgs.max > MAX_IMAGE_DATA_URL_CHARS || imageBytes.current + imgs.total > MAX_TOTAL_IMAGE_DATA_URL_CHARS) {
        toast({ title: tr('The document image limit has been reached.'), tone: 'error' });
        return;
      }
      if (imgs.total > 0) {
        // HTML paste is synchronous: insert and let syncImageBytes (called by
        // applyText) reconcile the images from the actual document text. The
        // per-image/total limits were already enforced by the check above.
        insertAtCursor(body);
        return;
      }
      insertAtCursor(body);
      return;
    }

    // 2. Check for clipboard image items (image/png, image/jpeg, image/webp).
    const imageItems = Array.from(cd.items || []).filter(
      item => item.kind === 'file' && item.type.startsWith('image/'),
    );
    if (imageItems.length > 0) {
      e.preventDefault();
      const files = imageItems
        .map(item => item.getAsFile())
        .filter((f): f is File => f !== null);
      // Each file reserves its budget synchronously inside addImageAsDataUrl,
      // so concurrent files cannot all pass the total check against a stale
      // counter. Discard any result that became stale (Clear happened while
      // reading) and settle the rest before inserting so their budget is
      // released on failure or re-counted from the text on success.
      const promises = files.map(file => addImageAsDataUrl(file, true));
      Promise.all(promises).then(results => {
        const valid = results.filter((r): r is { snippet: string; settle: () => void; isStale: () => boolean } => r !== null);
        if (valid.length === 0) return;
        const fresh = valid.filter(r => !r.isStale());
        if (fresh.length === 0) return;
        for (const r of fresh) r.settle();
        const joined = fresh.map(r => r.snippet).join('\n\n');
        insertAtCursor(joined);
      });
      return;
    }

    // 3. Fall back to plain text. Plain-text Markdown can carry embedded
    // data:image base64 payloads, so enforce the same image limits as the
    // HTML route before inserting — otherwise this path would bypass the
    // image-specific checks. Ordinary text (no images, or within limits)
    // still pastes normally.
    const plain = cd.getData('text/plain');
    if (plain) {
      e.preventDefault();
      const imgs = dataUrlImageChars(plain);
      syncImageBytes();
      if (imgs.max > MAX_IMAGE_DATA_URL_CHARS || imageBytes.current + imgs.total > MAX_TOTAL_IMAGE_DATA_URL_CHARS) {
        toast({ title: tr('The document image limit has been reached.'), tone: 'error' });
        return;
      }
      insertAtCursor(plain);
    }
  };

  // Convert an image file to a markdown image snippet with a data URL.
  // Used for clipboard image paste (screenshots, copied images) and for
  // files picked via the Add image button.
  //
  // Budget is reserved SYNCHRONOUSLY, before the async FileReader starts:
  // the per-image and total checks and the increment happen in one block, so
  // concurrent files cannot all pass the total check against a stale counter.
  // The reservation is owned by this operation (per-operation, generation-
  // tagged) and settled by the caller: released on failure, converted to
  // committed text on success. The settle callback subtracts the *exact*
  // amount currently committed for this image — the estimate while it is still
  // reserved, or the actual data-URL length once reconciled — so releasing
  // never under- or over-subtracts. If Clear() runs while the reader is pending,
  // the operation is stale: isStale() is true and the caller discards it, and
  // the reader is aborted so its callbacks can never insert or corrupt the
  // newer document session's accounting.
  const addImageAsDataUrl = (
    file: File,
    showToast: boolean,
  ): Promise<{ snippet: string; settle: () => void; isStale: () => boolean } | null> => {
    return new Promise(resolve => {
      syncImageBytes();
      const estimated = estimateDataUrlChars(file.size);
      if (estimated > MAX_IMAGE_DATA_URL_CHARS) {
        if (showToast) toast({ title: tr('That image is too large for the document.'), tone: 'error' });
        resolve(null);
        return;
      }
      const reserved = reserveImage(imageBytes.current, estimated);
      if (reserved === null) {
        if (showToast) toast({ title: tr('The document image limit has been reached.'), tone: 'error' });
        resolve(null);
        return;
      }
      // Commit the reservation synchronously, owned by this operation.
      imageBytes.current = reserved;
      const { reservation, settle } = createReservation(estimated);
      const reader = new FileReader();
      readersRef.current.add(reader);
      reader.onload = () => {
        readersRef.current.delete(reader);
        // A Clear during the read invalidates this operation: discard the
        // result and do not reconcile or insert.
        if (reservation.gen !== genRef.current) {
          resolve(null);
          return;
        }
        const dataUrl = String(reader.result);
        // Reconcile the reservation to the true data-URL length. The estimate
        // is an upper bound (estimate >= actual), so this only ever reduces the
        // committed amount — never under-reserves.
        reservation.accounted = dataUrlChars(dataUrl);
        const alt = file.name.split('[').join('').split(']').join('').replace(/\.[^.]+$/, '') || 'image';
        resolve({
          snippet: `![${alt}](${dataUrl})`,
          settle,
          isStale: () => reservation.gen !== genRef.current,
        });
      };
      reader.onerror = () => {
        readersRef.current.delete(reader);
        settle();
        if (showToast) toast({ title: tr('Could not read that image.'), tone: 'error' });
        resolve(null);
      };
      reader.onabort = () => {
        readersRef.current.delete(reader);
        settle();
        resolve(null);
      };
      reader.readAsDataURL(file);
    });
  };

  const addImage = (file: File) => {
    if (!file.type.startsWith('image/')) {
      toast({ title: tr('Please choose an image file.'), tone: 'error' });
      return;
    }
    addImageAsDataUrl(file, true).then(result => {
      if (!result) return;
      // Discard results that became stale (Clear ran while reading): they must
      // not insert into the newer, cleared document.
      if (result.isStale()) return;
      // Settle before inserting: on success the text accounts for the image
      // (the reservation is dropped), on failure the reservation is released.
      result.settle();
      insertAtCursor(`\n${result.snippet}\n`);
    });
  };

  // When the title field is blank, derive one from the document content so the
  // PDF is never titled "Untitled document".
  const effectiveTitle = title.trim() || deriveTitle(text, 'Document');

  const template: PdfTemplate = useMemo(
    () => ({ page, margin, font, accent, title: effectiveTitle, subtitle, footer }),
    [page, margin, font, accent, effectiveTitle, subtitle, footer],
  );

  const lang = getLanguage();

  // Live preview of the exact document that will be printed. A subtle
  // page-boundary guide is injected so page breaks are visible; the guide is
  // pure CSS and does not affect the PDF output.
  useEffect(() => {
    let active = true;
    setLoading(true);
    loadKatexCssUrl()
      .then(katexCssUrl => { if (!active) return; return buildDocumentHtml(text, template, lang, katexCssUrl); })
      .then(html => { if (active) setPreview(withPreviewPageGuides(html ?? '', page, margin)); })
      .catch(() => { if (active) setPreview(''); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [text, template, lang, page, margin]);

  const runDownload = async () => {
    if (!text.trim()) { toast({ title: tr('Add some text first.'), tone: 'error' }); return; }
    setLoading(true);
    try {
      await downloadPdf(text, template, documentFilename(effectiveTitle, 'pdf'), lang);
      toast({ title: tr('PDF downloaded'), tone: 'success' });
    } catch {
      toast({ title: tr('Could not build the PDF. Try Print instead.'), tone: 'error' });
    } finally {
      setLoading(false);
    }
  };

  const runPrint = async () => {
    if (!text.trim()) { toast({ title: tr('Add some text first.'), tone: 'error' }); return; }
    setLoading(true);
    try {
      await printDocument(text, template, lang);
    } catch {
      toast({ title: tr('Could not open the print dialog.'), tone: 'error' });
    } finally {
      setLoading(false);
    }
  };

  const clearAll = () => {
    // Invalidate every pending image operation: bump the generation so stale
    // callbacks (FileReader onload/onerror/settle) are ignored, abort active
    // readers, and drop all reservations. A stale operation can then neither
    // insert into the cleared document nor decrement a newer upload's budget.
    genRef.current += 1;
    for (const reader of readersRef.current) {
      try { reader.abort(); } catch { /* reader already closed */ }
    }
    readersRef.current.clear();
    reservationsRef.current.clear();
    applyText('');
    setTitle(''); setSubtitle(''); setFooter('');
    cursorRef.current = null;
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="px-5 pt-4 pb-3 border-b border-border">
        <div className="flex items-center gap-2">
          <FileDown className="w-4 h-4 text-accent" />
          <h1 className="text-base font-semibold">{tr('PDF & Documents')}</h1>
        </div>
        <p className="text-xs text-fg-subtle mt-1">{tr('Any text, images and diagrams — turn them into a polished PDF.')}</p>
      </div>

      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-2 gap-4 p-4 overflow-hidden">
        {/* Editor */}
        <div className="flex flex-col min-h-0 border border-border rounded-lg bg-surface overflow-hidden">
          <div className="p-3 space-y-3 border-b border-border">
            <label className="block">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">{tr('Title')}</span>
              <input
                value={title}
                onChange={e => setTitle(e.target.value)}
                placeholder="Untitled document"
                className="mt-1 w-full rounded-md border border-border bg-canvas px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent/40"
              />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">{tr('Subtitle')}</span>
                <input
                  value={subtitle}
                  onChange={e => setSubtitle(e.target.value)}
                  placeholder="—"
                  className="mt-1 w-full rounded-md border border-border bg-canvas px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent/40"
                />
              </label>
              <label className="block">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">{tr('Footer')}</span>
                <input
                  value={footer}
                  onChange={e => setFooter(e.target.value)}
                  placeholder="—"
                  className="mt-1 w-full rounded-md border border-border bg-canvas px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent/40"
                />
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-1.5 text-xs">
                <span className="text-fg-subtle">{tr('Page')}</span>
                <select value={page} onChange={e => setPage(e.target.value as PdfPage)}
                  className="rounded-md border border-border bg-canvas px-2 py-1 text-xs">
                  {PDF_PAGES.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
                </select>
              </label>
              <label className="inline-flex items-center gap-1.5 text-xs">
                <span className="text-fg-subtle">{tr('Margin')}</span>
                <select value={margin} onChange={e => setMargin(Number(e.target.value))}
                  aria-label="Margin"
                  className="rounded-md border border-border bg-canvas px-2 py-1 text-xs">
                  {[8, 12, 16, 20, 24].map(m => <option key={m} value={m}>{m} mm</option>)}
                </select>
              </label>
              <label className="inline-flex items-center gap-1.5 text-xs">
                <span className="text-fg-subtle">{tr('Font')}</span>
                <select value={font} onChange={e => setFont(e.target.value as PdfFont)}
                  className="rounded-md border border-border bg-canvas px-2 py-1 text-xs">
                  {PDF_FONTS.map(f => <option key={f.id} value={f.id}>{f.label}</option>)}
                </select>
              </label>
              <span className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle ml-auto">{tr('Accent')}</span>
              <div className="flex items-center gap-1">
                {ACCENTS.map(c => (
                  <button
                    key={c}
                    type="button"
                    aria-label={c}
                    onClick={() => setAccent(c)}
                    className={cn('h-5 w-5 rounded-full ring-offset-2 ring-offset-surface transition', accent === c ? 'ring-2 ring-fg' : '')}
                    style={{ background: c }}
                  />
                ))}
              </div>
            </div>
          </div>
          <textarea
            ref={textareaRef}
            value={text}
            onChange={e => {
              const v = e.target.value;
              // Reconcile image accounting from the actual document text so
              // manual deletes, pastes and edits update the budget (and never
              // leave stale reservations or double-count). Reject — keeping the
              // previous value — when the new text would push image data over
              // the per-image or total caps (including in-flight reservations).
              const imgs = dataUrlImageChars(v);
              if (imgs.max > MAX_IMAGE_DATA_URL_CHARS || imgs.total + inFlightTotal() > MAX_TOTAL_IMAGE_DATA_URL_CHARS) {
                toast({ title: tr('The document image limit has been reached.'), tone: 'error' });
                return;
              }
              textRef.current = v;
              setText(v);
              cursorRef.current = { start: e.target.selectionStart ?? v.length, end: e.target.selectionEnd ?? v.length };
              syncImageBytes();
            }}
            onSelect={e => {
              cursorRef.current = { start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd };
            }}
            onPaste={handlePaste}
            spellCheck={false}
            placeholder={'# Your document\n\nWrite or paste anything — text, markdown, HTML (from ChatGPT/web), math like $E=mc^2$, images or a ```mermaid diagram…'}
            className="flex-1 min-h-0 w-full resize-none border-0 bg-transparent p-3.5 text-sm leading-relaxed focus:outline-none placeholder:text-fg-subtle"
          />
          <div className="flex items-center gap-2 border-t border-border p-2">
            <Button variant="primary" size="sm" onClick={runDownload} disabled={loading || !text.trim()} leftIcon={<Download className="w-3.5 h-3.5" />}>
              {tr('Download PDF')}
            </Button>
            <Button variant="secondary" size="sm" onClick={runPrint} disabled={loading || !text.trim()} leftIcon={<Printer className="w-3.5 h-3.5" />}>
              {tr('Print')}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => imageInputRef.current?.click()} leftIcon={<ImagePlus className="w-3.5 h-3.5" />}>
              {tr('Add image')}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => insertAtCursor(`\n${MERMAID_SAMPLE}\n`)} leftIcon={<Workflow className="w-3.5 h-3.5" />}>
              {tr('Add diagram')}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => applyText(SAMPLE)} leftIcon={<Sparkles className="w-3.5 h-3.5" />}>
              {tr('Insert sample')}
            </Button>
            <Button variant="ghost" size="sm" onClick={clearAll} disabled={!text && !title} leftIcon={<Trash2 className="w-3.5 h-3.5" />}>
              {tr('Clear')}
            </Button>
            {loading && <Spinner className="ml-auto w-4 h-4" />}
          </div>
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={e => {
              const files = e.target.files;
              if (files) for (const f of files) addImage(f);
              e.target.value = '';
            }}
          />
        </div>

        {/* Live preview */}
        <div className="flex flex-col min-h-0 border border-border rounded-lg bg-surface overflow-hidden">
          <div className="flex items-center gap-2 px-3 py-2 border-b border-border">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">{tr('Preview')}</span>
            <span className="text-[11px] text-fg-subtle ml-auto">{documentFilename(effectiveTitle, 'pdf')}</span>
          </div>
          <div className="flex-1 min-h-0 overflow-auto bg-fg-subtle/10 p-4">
            <div
              className="mx-auto rounded-md bg-white shadow-lg"
                style={{
                  // The preview shows the same page box as the PDF: a fixed
                  // page width with the selected margins around the content
                  // area, so the preview content width always equals the PDF
                  // content width (consistent dimensions at any panel size).
                  width: `${PAGE_DIMS_MM[page].width}mm`,
                  padding: `${margin}mm`,
                }}
            >
              <iframe
                ref={previewFrame}
                title="Document preview"
                srcDoc={preview}
                className="block w-full h-[70vh] border-0 bg-white"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
