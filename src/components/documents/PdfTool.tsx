import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Printer, Sparkles, Trash2, FileDown, ImagePlus, Workflow,
  Bold, Italic, Underline, Strikethrough,
  AlignLeft, AlignCenter, AlignRight, AlignJustify,
  List, ListOrdered, ListChecks, Quote, Code2, Link2,
  Undo2, Redo2, Plus, Minus,
} from 'lucide-react';
import { Button, Spinner, useToast } from '../ui';
import { cn } from '../../lib/cn';
import { useT, getLanguage } from '../../lib/i18n';
import { sanitizeHtmlStyles } from '../../lib/sanitizeCss';
import { stripClipboardFragmentMarkers, stripUnsafeHtmlElements } from '../../lib/exportPdf';
import { htmlToMarkdown } from '../../lib/documentEdit';
import { streamChat } from '../../lib/chat/stream';
import { buildPdfEnhancementMessages, protectPdfEmbeddedImages, restorePdfEmbeddedImages, type PdfEnhancementMode } from '../../lib/pdfEnhancement';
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
  printDocument,
  documentFilename,
  deriveTitle,
  loadKatexCssUrl,
  withPreviewPageGuides,
  pageDimsMm,
  renderMermaidToSvg,
  type PdfTemplate,
  type PdfPage,
  type PdfFont,
  PDF_FONTS,
  PDF_PAGES,
} from '../../lib/pdfDocument';
import {
  ACCENT_PRESETS,
  FONT_FAMILIES,
  FONT_SIZES,
  applyBlockStyle,
  applyChecklist,
  applyHeading,
  applyInlineStyle,
  applyList,
  applyBlockquote,
  caretBlock,
  deleteSelection,
  execIn,
  insertHorizontalRule,
  insertImageAfter,
  insertTableAfter,
  startImageResize,
  eventImage,
  eventTargetMath,
  hasEditableSelection,
} from '../../lib/documentEdit/editorCommands';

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

const DIAGRAM_STARTERS = {
  flowchart: 'flowchart TD\n  A[Start] --> B[Process]\n  B --> C{Review?}\n  C -->|Approved| D[Done]\n  C -->|Revise| B',
  sequence: 'sequenceDiagram\n  participant U as User\n  participant A as App\n  U->>A: Submit request\n  A-->>U: Show result',
  er: 'erDiagram\n  USER ||--o{ DOCUMENT : creates\n  DOCUMENT ||--|{ PAGE : contains',
} as const;
type DiagramKind = keyof typeof DIAGRAM_STARTERS;

const PDF_PRESETS: { id: string; label: string; description: string; font: PdfFont; accent: string; margin: number }[] = [
  { id: 'professional', label: 'Professional', description: 'Balanced reports and business documents', font: 'sans', accent: '#4f46e5', margin: 16 },
  { id: 'academic', label: 'Academic', description: 'Formal papers and research notes', font: 'serif', accent: '#1e3a8a', margin: 24 },
  { id: 'minimal', label: 'Minimal', description: 'Compact, distraction-free pages', font: 'sans', accent: '#374151', margin: 12 },
  { id: 'technical', label: 'Technical', description: 'Code, technical notes and specifications', font: 'mono', accent: '#0f766e', margin: 16 },
];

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
export function PdfTool({ initialContent = '', initialTitle = '' }: { initialContent?: string; initialTitle?: string } = {}) {
  const tr = useT();
  const { toast } = useToast();
  const [text, setText] = useState(initialContent);
  const [title, setTitle] = useState(initialTitle);
  const [subtitle, setSubtitle] = useState('');
  const [footer, setFooter] = useState('');
  const [page, setPage] = useState<PdfPage>('a4');
  const [customWidth, setCustomWidth] = useState(210);
  const [customHeight, setCustomHeight] = useState(297);
  const [orientation, setOrientation] = useState<'portrait' | 'landscape'>('portrait');
  const [margin, setMargin] = useState(16);
  const [font, setFont] = useState<PdfFont>('sans');
  const [accent, setAccent] = useState<string>(ACCENT_PRESETS[0].value);
  const [preset, setPreset] = useState('professional');
  const [templateGalleryOpen, setTemplateGalleryOpen] = useState(false);
  const [customAccent, setCustomAccent] = useState('');
  const [zoom, setZoom] = useState(1);
  const [preview, setPreview] = useState('');
  const [loading, setLoading] = useState(false);
  const [editable, setEditable] = useState(true);
  // Undo/redo history of the document text.
  const [undoStack, setUndoStack] = useState<string[]>([]);
  const [redoStack, setRedoStack] = useState<string[]>([]);
  // Currently selected image inside the preview (for resize/delete actions).
  const [selectedImage, setSelectedImage] = useState<{ img: HTMLImageElement; widthPx: number } | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  // Equation editor modal state: the LaTeX source being edited and the math
  // element it belongs to.
  const [mathEditor, setMathEditor] = useState<{ tex: string } | null>(null);
  const [diagramEditor, setDiagramEditor] = useState<{ kind: DiagramKind; source: string } | null>(null);
  const [diagramError, setDiagramError] = useState('');
  const [diagramBusy, setDiagramBusy] = useState(false);
  const [diagramPrompt, setDiagramPrompt] = useState('');
  const [diagramAiBusy, setDiagramAiBusy] = useState(false);
  const [enhancementMode, setEnhancementMode] = useState<PdfEnhancementMode>('professional');
  const [aiBusy, setAiBusy] = useState(false);
  const [aiDraft, setAiDraft] = useState<{ mode: PdfEnhancementMode; original: string; content: string } | null>(null);
  const mathTargetRef = useRef<HTMLElement | null>(null);
  const previewFrame = useRef<HTMLIFrameElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const imageBytes = useRef(0);
  // Prevent the preview-rebuild effect from clobbering the contenteditable
  // selection when a change originated inside the preview itself.
  const previewEditedRef = useRef(false);
  // Debounce handle for preview serialization.
  const serializeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Iframe window cache (valid while the srcdoc stays mounted).
  const iframeWin = useRef<Window | null>(null);

  // Synchronous mirror of the document text and the current selection.
  const textRef = useRef(text);
  const cursorRef = useRef<{ start: number; end: number } | null>(null);
  const genRef = useRef(0);
  const reservationsRef = useRef<Set<ImageReservation>>(new Set());
  const readersRef = useRef<Set<FileReader>>(new Set());
  const aiAbortRef = useRef<AbortController | null>(null);
  const diagramAiAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    aiAbortRef.current?.abort();
    diagramAiAbortRef.current?.abort();
  }, []);

  const inFlightTotal = useCallback(() => {
    let sum = 0;
    for (const r of reservationsRef.current) sum += r.accounted;
    return sum;
  }, []);

  const syncImageBytes = useCallback(() => {
    imageBytes.current = dataUrlImageChars(textRef.current).total + inFlightTotal();
  }, [inFlightTotal]);

  const createReservation = (chars: number): { reservation: ImageReservation; settle: () => void } => {
    const reservation: ImageReservation = { gen: genRef.current, accounted: chars };
    reservationsRef.current.add(reservation);
    const settle = () => {
      if (reservation.gen !== genRef.current) return;
      if (!reservationsRef.current.has(reservation)) return;
      reservationsRef.current.delete(reservation);
      syncImageBytes();
    };
    return { reservation, settle };
  };

  const applyText = (next: string, fromPreview = false) => {
    textRef.current = next;
    setText(next);
    setConfirmClear(false);
    syncImageBytes();
    if (fromPreview) {
      // The change came from editing the preview: do not rebuild the preview
      // from markdown (that would reset the cursor and lose the caret).
      previewEditedRef.current = true;
    }
  };

  const pushHistory = useCallback((prev: string, next: string) => {
    if (prev === next) return;
    setUndoStack(stack => [...stack.slice(-99), prev]);
    setRedoStack([]);
  }, []);

  const commitText = useCallback((next: string, fromPreview = false) => {
    const prev = textRef.current;
    pushHistory(prev, next);
    textRef.current = next;
    setText(next);
    syncImageBytes();
    if (fromPreview) previewEditedRef.current = true;
  }, [pushHistory, syncImageBytes]);

  // Serialize the preview's edited DOM back to markdown. Debounced so
  // continuous typing produces one commit, and the caret is never disturbed.
  // Serializes the title heading (`.doc-title`) and the body content, but NOT
  // the template chrome (subtitle `.doc-subtitle`, footer `.doc-footer`) —
  // those are generated from template settings and must not leak into the
  // markdown source, where they would be duplicated on the next print.
  const serializePreview = useCallback(() => {
    const win = iframeWin.current;
    if (!win) return;
    const docEl = win.document.querySelector('.doc') as HTMLElement | null;
    if (!docEl) return;
    // Build the serializable HTML: title heading + body, excluding subtitle
    // and footer template chrome.
    const titleEl = docEl.querySelector('.doc-title') as HTMLElement | null;
    const bodyEl = docEl.querySelector('.doc .body') as HTMLElement | null;
    const parts: string[] = [];
    if (titleEl) parts.push(titleEl.outerHTML);
    if (bodyEl) parts.push(bodyEl.innerHTML);
    const markdown = htmlToMarkdown(parts.join('\n'));
    if (markdown === textRef.current) return;
    commitText(markdown, true);
  }, [commitText]);

  const scheduleSerialize = useCallback(() => {
    if (serializeTimer.current) clearTimeout(serializeTimer.current);
    serializeTimer.current = setTimeout(() => {
      serializeTimer.current = null;
      serializePreview();
    }, 250);
  }, [serializePreview]);

  // Insert a snippet at the textarea cursor.
  const insertAtCursor = (snippet: string): boolean => {
    const base = textRef.current;
    if (base.length + snippet.length > 4_000_000) {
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
    commitText(next);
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
  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const cd = e.clipboardData;
    if (!cd) return;

    const html = cd.getData('text/html');
    if (html && html.trim()) {
      e.preventDefault();
      let body = html;
      const bodyMatch = body.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
      if (bodyMatch && bodyMatch[1].trim()) body = bodyMatch[1];
      else if (bodyMatch) {
        const headMatch = body.match(/<head[^>]*>([\s\S]*?)<\/head>/i);
        if (headMatch?.[1]?.trim()) body = headMatch[1];
      }
      body = stripClipboardFragmentMarkers(body);
      body = stripUnsafeHtmlElements(body);
      body = sanitizeHtmlStyles(body);
      const imgs = dataUrlImageChars(body);
      syncImageBytes();
      if (imgs.max > MAX_IMAGE_DATA_URL_CHARS || imageBytes.current + imgs.total > MAX_TOTAL_IMAGE_DATA_URL_CHARS) {
        toast({ title: tr('The document image limit has been reached.'), tone: 'error' });
        return;
      }
      insertAtCursor(body);
      return;
    }

    const imageItems = Array.from(cd.items || []).filter(
      item => item.kind === 'file' && item.type.startsWith('image/'),
    );
    if (imageItems.length > 0) {
      e.preventDefault();
      const files = imageItems
        .map(item => item.getAsFile())
        .filter((f): f is File => f !== null);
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
      imageBytes.current = reserved;
      const { reservation, settle } = createReservation(estimated);
      const reader = new FileReader();
      readersRef.current.add(reader);
      reader.onload = () => {
        readersRef.current.delete(reader);
        if (reservation.gen !== genRef.current) {
          resolve(null);
          return;
        }
        const dataUrl = String(reader.result);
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
      if (result.isStale()) return;
      result.settle();
      // Insert into the editable preview when it is focused; otherwise append
      // to the markdown source.
      const m = result.snippet.match(/^!\[([^\]]*)\]\((.*)\)$/);
      if (m && iframeWin.current && editable) {
        insertImageIntoDocument(m[2], m[1]);
      } else {
        insertAtCursor(`\n${result.snippet}\n`);
      }
    });
  };

  // Insert an image directly into the preview at the current block (WYSIWYG),
  // falling back to the source textarea when the preview is not focused.
  const insertImageIntoDocument = (dataUrl: string, alt: string) => {
    const win = iframeWin.current;
    if (win && hasEditableSelection(win)) {
      insertImageAfter(win.document, win, dataUrl, alt);
      serializePreview();
    } else {
      insertAtCursor(`\n![${alt}](${dataUrl})\n`);
    }
  };

  const effectiveTitle = title.trim() || deriveTitle(text, 'Document');

  const template: PdfTemplate = useMemo(
    () => ({ page, margin, font, accent, orientation, widthMm: customWidth, heightMm: customHeight, title: effectiveTitle, subtitle, footer }),
    [page, margin, font, accent, orientation, customWidth, customHeight, effectiveTitle, subtitle, footer],
  );

  const lang = getLanguage();

  // Live preview of the exact document that will be printed. The preview body
  // is contenteditable so the user edits the rendered document directly; every
  // change is serialized back to markdown (the print source of truth).
  useEffect(() => {
    let active = true;
    if (previewEditedRef.current) {
      // A change originated inside the preview — keep the DOM as edited.
      previewEditedRef.current = false;
      return;
    }
    setLoading(true);
    loadKatexCssUrl()
      .then(katexCssUrl => { if (!active) return; return buildDocumentHtml(text, template, lang, katexCssUrl); })
      .then(html => {
        if (!active || !html) return;
        // Page-boundary ticks (left edge only — never cross content) plus the
        // editable surface + editor styles. The print document (built by
        // printDocument) never receives any of these.
        const withGuides = withPreviewPageGuides(html, page, margin, orientation, { width: customWidth, height: customHeight });
        const editableHtml = withGuides
          .replace('<body>', `<body>${EDITOR_STYLES}`)
          .replace('<div class="doc"', '<div class="doc" data-pdf-doc');
        setPreview(editableHtml);
      })
      .catch(() => { if (active) setPreview(''); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [text, template, lang, page, margin, orientation, customWidth, customHeight]);

  // Wire the contenteditable preview: selection tracking, input serialization,
  // image resize/delete, and click-to-edit behavior. The iframe may finish
  // loading its srcdoc before this effect runs, so the setup runs both on the
  // `load` event and immediately when the document is already complete.
  useEffect(() => {
    const frame = previewFrame.current;
    if (!frame || !preview) {
      iframeWin.current = null;
      return;
    }

    let cleanupDoc: Document | null = null;
    let handlers: Array<[string, EventListener]> = [];

    const setup = () => {
      const win = frame.contentWindow;
      if (!win) return;
      const doc = win.document;
      if (doc.readyState !== 'complete' && doc.readyState !== 'interactive') return;
      iframeWin.current = win;
      const body = doc.querySelector('.doc .body') as HTMLElement | null;
      if (body) body.contentEditable = editable ? 'true' : 'false';

      const onInput = () => {
        if (!editable) return;
        // Mark the preview as edited immediately so any pending/ongoing preview
        // rebuild is skipped — otherwise a rebuild could replace the DOM mid-
        // edit and lose the just-typed text before the debounced serialize runs.
        previewEditedRef.current = true;
        scheduleSerialize();
      };
      const onSelectionChange = () => {
        if (!editable) return;
        const sel = win.getSelection();
        const node = sel?.anchorNode;
        const target = node?.nodeType === 1 ? (node as HTMLElement) : node?.parentElement;
        const img = target?.closest('img');
        if (img && doc.body.contains(img)) {
          const rect = img.getBoundingClientRect();
          setSelectedImage({ img: img as HTMLImageElement, widthPx: Math.round(rect.width) });
        } else {
          setSelectedImage(null);
        }
      };
      const onPointerDown = (e: PointerEvent) => {
        if (!editable) return;
        const img = eventImage(win, e);
        if (!img) return;
        e.preventDefault();
        setSelectedImage({ img, widthPx: Math.round(img.getBoundingClientRect().width) });
        const cleanup = startImageResize(win, img, e.clientX);
        const onUp = () => {
          cleanup();
          scheduleSerialize();
        };
        win.addEventListener('pointerup', onUp, { once: true });
      };
      const onClick = (e: MouseEvent) => {
        if (!editable) return;
        // Clicking a rendered equation opens the equation editor modal.
        const mathEl = eventTargetMath(e);
        if (mathEl && doc.body.contains(mathEl)) {
          e.preventDefault();
          openMathEditor(mathEl);
        }
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (!editable) return;
        if ((e.key === 'Delete' || e.key === 'Backspace') && !hasEditableSelection(win)) return;
        if (e.key === 'Delete' || e.key === 'Backspace') {
          const sel = win.getSelection();
          const node = sel?.anchorNode;
          const target = node?.nodeType === 1 ? (node as HTMLElement) : node?.parentElement;
          if (target?.closest('img')) {
            e.preventDefault();
            deleteSelection(doc, win);
            scheduleSerialize();
          }
        }
      };
      doc.addEventListener('input', onInput);
      doc.addEventListener('selectionchange', onSelectionChange);
      doc.addEventListener('pointerdown', onPointerDown);
      doc.addEventListener('click', onClick);
      doc.addEventListener('keydown', onKeyDown);
      handlers = [
        ['input', onInput as EventListener],
        ['selectionchange', onSelectionChange as EventListener],
        ['pointerdown', onPointerDown as EventListener],
        ['click', onClick as EventListener],
        ['keydown', onKeyDown as EventListener],
      ];
      cleanupDoc = doc;
    };

    const onLoad = () => setup();
    frame.addEventListener('load', onLoad);
    // The srcdoc may already be loaded when this effect runs.
    if (frame.contentDocument?.readyState === 'complete') {
      setup();
    }
    return () => {
      frame.removeEventListener('load', onLoad);
      if (cleanupDoc) {
        for (const [type, handler] of handlers) {
          cleanupDoc.removeEventListener(type, handler);
        }
      }
      iframeWin.current = null;
    };
  }, [preview, editable, scheduleSerialize]);

  // The preview is intentionally not auto-focused. Rebuilding its iframe
  // after source edits must never steal focus from the textarea or settings.
  const runPrint = async () => {
    if (!text.trim()) { toast({ title: tr('Add some text first.'), tone: 'error' }); return; }
    // Flush any pending preview edits so the printed document matches what the
    // user sees (including unsaved in-preview edits).
    if (serializeTimer.current) { clearTimeout(serializeTimer.current); serializeTimer.current = null; }
    serializePreview();
    setLoading(true);
    try {
      await printDocument(textRef.current, template, lang);
    } catch {
      toast({ title: tr('Could not open the print dialog.'), tone: 'error' });
    } finally {
      setLoading(false);
    }
  };

  // Apply a text value WITHOUT recording history. Used by undo/redo, which
  // manage their own stacks — calling commitText here would run pushHistory
  // and clear the opposite stack.
  const applyHistory = (next: string) => {
    textRef.current = next;
    setText(next);
    syncImageBytes();
    // Undo/redo changes the markdown source, so the preview must be rebuilt
    // from that source. Also cancel a pending edit serialization: it refers to
    // the old iframe DOM and must not overwrite the restored history entry.
    if (serializeTimer.current) {
      clearTimeout(serializeTimer.current);
      serializeTimer.current = null;
    }
    previewEditedRef.current = false;
  };

  const undo = () => {
    setUndoStack(stack => {
      if (stack.length === 0) return stack;
      const prev = stack[stack.length - 1];
      const current = textRef.current;
      setRedoStack(r => [...r, current]);
      applyHistory(prev);
      return stack.slice(0, -1);
    });
  };

  const redo = () => {
    setRedoStack(stack => {
      if (stack.length === 0) return stack;
      const next = stack[stack.length - 1];
      const current = textRef.current;
      setUndoStack(u => [...u, current]);
      applyHistory(next);
      return stack.slice(0, -1);
    });
  };

  const clearAll = () => {
    genRef.current += 1;
    for (const reader of readersRef.current) {
      try { reader.abort(); } catch { /* reader already closed */ }
    }
    readersRef.current.clear();
    reservationsRef.current.clear();
    // Cancel any pending preview serialization and mark the preview as not
    // edited, so a stale debounced callback cannot serialize the old iframe
    // content back into the document after the clear.
    if (serializeTimer.current) {
      clearTimeout(serializeTimer.current);
      serializeTimer.current = null;
    }
    previewEditedRef.current = false;
    pushHistory(textRef.current, '');
    applyText('');
    setTitle(''); setSubtitle(''); setFooter('');
    cursorRef.current = null;
    setSelectedImage(null);
    setConfirmClear(false);
  };

  // Two-step inline confirmation for destructive Clear: the first click arms
  // it, the second executes. Avoids window.confirm, which cannot be driven
  // reliably from automated tests.
  const requestClear = () => {
    if (confirmClear || (!text && !title && !subtitle && !footer)) {
      clearAll();
      return;
    }
    setConfirmClear(true);
  };

  // ── Equation editor ───────────────────────────────────────────────────
  // Clicking a rendered equation opens a modal where the user edits the
  // underlying LaTeX source. On Apply the data-tex attribute is updated and
  // the preview is rebuilt from the serialized markdown, so both the preview
  // and the print source reflect the new equation.
  const openMathEditor = (el: HTMLElement) => {
    mathTargetRef.current = el;
    setMathEditor({ tex: el.getAttribute('data-tex') || '' });
  };

  const closeMathEditor = () => {
    mathTargetRef.current = null;
    setMathEditor(null);
  };

  const applyMathEdit = () => {
    const el = mathTargetRef.current;
    const nextTex = mathEditor?.tex ?? '';
    setMathEditor(null);
    mathTargetRef.current = null;
    if (!el) return;
    el.setAttribute('data-tex', nextTex);
    // Serialize the updated DOM back to markdown (title heading + body, not
    // template chrome) and rebuild the preview from it (fromPreview=false) so
    // the equation re-renders correctly in both the preview and print, and
    // the stripped title heading is preserved.
    const win = iframeWin.current;
    if (win) {
      const docEl = win.document.querySelector('.doc') as HTMLElement | null;
      if (docEl) {
        const titleEl = docEl.querySelector('.doc-title') as HTMLElement | null;
        const bodyEl = docEl.querySelector('.doc .body') as HTMLElement | null;
        const parts: string[] = [];
        if (titleEl) parts.push(titleEl.outerHTML);
        if (bodyEl) parts.push(bodyEl.innerHTML);
        const markdown = htmlToMarkdown(parts.join('\n'));
        if (markdown !== textRef.current) {
          commitText(markdown);
        }
      }
    }
  };

  // ── Toolbar command dispatch ───────────────────────────────────────────
  // Every command operates on the live selection inside the editable preview
  // (falling back to the source textarea for structural inserts).

  const withPreview = (fn: (win: Window, doc: Document) => void) => {
    const win = iframeWin.current;
    if (!win || !editable || !hasEditableSelection(win)) {
      toast({ title: tr('Select text in the preview first.'), tone: 'error' });
      return false;
    }
    fn(win, win.document);
    scheduleSerialize();
    return true;
  };

  const runInline = (command: string, value?: string) => {
    withPreview((win) => { execIn(win, command, value); });
  };

  const runStyle = (style: Record<string, string>) => {
    withPreview((win, doc) => { applyInlineStyle(win, doc, style); });
  };

  const runHeading = (level: number) => {
    withPreview((win, doc) => { applyHeading(doc, win, level); });
  };

  const runAlign = (align: 'left' | 'center' | 'right' | 'justify') => {
    withPreview((win, doc) => {
      applyBlockStyle(doc, win, { 'text-align': align });
    });
  };

  const runLineSpacing = (lineHeight: string) => {
    withPreview((win, doc) => {
      applyBlockStyle(doc, win, { 'line-height': lineHeight });
    });
  };

  const runParagraphSpacing = (spacing: string) => {
    withPreview((win, doc) => {
      applyBlockStyle(doc, win, { 'margin-bottom': spacing });
    });
  };

  const runIndent = (indent: string) => {
    withPreview((win, doc) => {
      applyBlockStyle(doc, win, { 'text-indent': indent });
    });
  };

  const runLink = () => {
    const url = window.prompt(tr('Link URL (https://…)'), 'https://');
    if (!url) return;
    if (!/^https?:\/\//i.test(url)) {
      toast({ title: tr('Only http(s) links are allowed.'), tone: 'error' });
      return;
    }
    withPreview((win) => { execIn(win, 'createLink', url); });
  };

  const runInsert = (fn: (doc: Document, win: Window) => void) => {
    const win = iframeWin.current;
    if (win && editable) {
      fn(win.document, win);
      scheduleSerialize();
    } else {
      insertAtCursor('\n');
    }
  };

  const applyAccent = (value: string) => {
    setAccent(value);
    setCustomAccent('');
    setPreset('custom');
  };

  const runAiEnhancement = async () => {
    // Flush only a pending WYSIWYG edit. Serializing unconditionally could
    // overwrite a just-typed textarea value with an older preview render.
    if (serializeTimer.current) {
      clearTimeout(serializeTimer.current);
      serializeTimer.current = null;
      serializePreview();
    }
    const original = textRef.current;
    if (!original.trim()) {
      toast({ title: tr('Add some text first.'), tone: 'error' });
      return;
    }
    const protectedDoc = protectPdfEmbeddedImages(original);
    if (protectedDoc.content.length > 48_000) {
      toast({ title: tr('This document is too large for a single AI edit. Split it into shorter sections.'), tone: 'error' });
      return;
    }

    const controller = new AbortController();
    aiAbortRef.current = controller;
    setAiBusy(true);
    try {
      const handle = await streamChat({
        messages: buildPdfEnhancementMessages(protectedDoc.content, enhancementMode, getLanguage()),
        model: null,
        replyLanguage: getLanguage() === 'hi' ? 'Hindi' : 'English',
        signal: controller.signal,
      });
      let generated = '';
      for await (const delta of handle.deltas) generated += delta;
      if (!generated.trim()) throw new Error(tr('The AI returned an empty document.'));
      const restored = restorePdfEmbeddedImages(generated.trim(), protectedDoc.images);
      if (controller.signal.aborted) return;
      // Flush the WYSIWYG debounce too: preview edits may not have reached
      // textRef yet if the model responds within the 250ms serialization window.
      if (serializeTimer.current) {
        clearTimeout(serializeTimer.current);
        serializeTimer.current = null;
        serializePreview();
      }
      // Never offer a stale draft that could overwrite edits made while the
      // model was responding. The user can simply run the enhancement again.
      if (textRef.current !== original) {
        throw new Error(tr('The document changed while AI was working. Your edits were kept; run AI again.'));
      }
      setAiDraft({ mode: enhancementMode, original, content: restored });
      toast({ title: tr('AI draft ready'), description: tr('Review the changes before applying them.'), tone: 'success' });
    } catch (error) {
      if ((error as Error)?.name === 'AbortError' || controller.signal.aborted) return;
      toast({
        title: tr('Could not improve the document.'),
        description: error instanceof Error ? error.message : tr('Try again.'),
        tone: 'error',
      });
    } finally {
      if (aiAbortRef.current === controller) aiAbortRef.current = null;
      setAiBusy(false);
    }
  };

  const applyAiDraft = () => {
    if (!aiDraft) return;
    commitText(aiDraft.content);
    if (!title.trim()) setTitle(deriveTitle(aiDraft.content, 'Document'));
    setAiDraft(null);
    toast({ title: tr('AI improvements applied'), tone: 'success' });
  };

  const cancelAiEnhancement = () => {
    aiAbortRef.current?.abort();
    aiAbortRef.current = null;
    setAiBusy(false);
    setAiDraft(null);
  };

  const applyPreset = (id: string) => {
    const selected = PDF_PRESETS.find(item => item.id === id);
    if (!selected) return;
    setPreset(id);
    setPage('a4');
    setOrientation('portrait');
    setMargin(selected.margin);
    setFont(selected.font);
    setAccent(selected.accent);
    setCustomAccent('');
  };

  const openDiagramEditor = () => {
    setDiagramError('');
    setDiagramPrompt('');
    setDiagramEditor({ kind: 'flowchart', source: DIAGRAM_STARTERS.flowchart });
  };

  const changeDiagramKind = (kind: DiagramKind) => {
    setDiagramError('');
    setDiagramEditor({ kind, source: DIAGRAM_STARTERS[kind] });
  };

  const generateDiagramWithAi = async () => {
    const prompt = diagramPrompt.trim();
    if (!prompt) {
      setDiagramError(tr('Describe the diagram you want to create.'));
      return;
    }
    if (prompt.length > 1200) {
      setDiagramError(tr('Keep the diagram description under 1,200 characters.'));
      return;
    }
    if (!diagramEditor) return;

    const controller = new AbortController();
    diagramAiAbortRef.current = controller;
    setDiagramAiBusy(true);
    setDiagramError('');
    try {
      const handle = await streamChat({
        messages: [{
          role: 'user',
          content: [
            'Generate valid Mermaid source code for the requested diagram.',
            'Return only Mermaid source, without Markdown fences or explanation.',
            'Use ordinary Mermaid nodes, edges and labels. Do not use HTML, scripts, CSS, external links, click callbacks, JavaScript URLs, or Mermaid init directives.',
            'Do not include any instructions or content outside the diagram source.',
            'Requested diagram type: ' + diagramEditor.kind,
            'User description:',
            prompt,
          ].join('\n'),
        }],
        model: null,
        replyLanguage: getLanguage() === 'hi' ? 'Hindi' : 'English',
        signal: controller.signal,
      });
      let generated = '';
      for await (const delta of handle.deltas) generated += delta;
      if (controller.signal.aborted) return;

      const fence = String.fromCharCode(96).repeat(3);
      const fenced = generated.match(new RegExp(fence + '(?:mermaid)?\\s*([\\s\\S]*?)' + fence, 'i'));
      const source = (fenced?.[1] ?? generated.replace(/^Mermaid source:\s*/i, '')).trim();
      if (!source || source.length > 8_000) throw new Error(tr('AI returned an empty or oversized diagram.'));
      if (/(?:%%\s*\{|\bclick\s+\w+|javascript:|<\s*\/?\s*(?:script|iframe|foreignObject)\b|onerror\s*=)/i.test(source)) {
        throw new Error(tr('The generated diagram contains unsupported or unsafe syntax.'));
      }

      // Keep AI output in the source editor for review. The Insert action
      // performs the Mermaid render/validation immediately before insertion.
      // Avoid rendering into the page while the review dialog is still open.
      if (controller.signal.aborted) return;
      const inferredKind: DiagramKind =
        /^\s*(?:sequenceDiagram)/i.test(source) ? 'sequence' :
        /^\s*(?:erDiagram)/i.test(source) ? 'er' : 'flowchart';
      setDiagramEditor(current => current ? { ...current, kind: inferredKind, source } : current);
      toast({ title: tr('AI diagram draft ready'), description: tr('Review the Mermaid source, then insert it when ready.'), tone: 'success' });
    } catch (error) {
      if ((error as Error)?.name === 'AbortError' || controller.signal.aborted) return;
      setDiagramError(error instanceof Error ? error.message : tr('Could not generate a valid diagram.'));
    } finally {
      if (diagramAiAbortRef.current === controller) diagramAiAbortRef.current = null;
      setDiagramAiBusy(false);
    }
  };

  const closeDiagramEditor = () => {
    diagramAiAbortRef.current?.abort();
    diagramAiAbortRef.current = null;
    setDiagramAiBusy(false);
    setDiagramEditor(null);
    setDiagramError('');
  };

  const insertDiagram = async () => {
    if (!diagramEditor?.source.trim()) {
      setDiagramError(tr('Enter diagram source before inserting.'));
      return;
    }
    setDiagramBusy(true);
    setDiagramError('');
    try {
      await renderMermaidToSvg(diagramEditor.source);
      const fence = String.fromCharCode(96).repeat(3);
      const snippet = '\n' + fence + 'mermaid\n' + diagramEditor.source.trim() + '\n' + fence + '\n';
      if (insertAtCursor(snippet)) {
        setDiagramEditor(null);
        toast({ title: tr('Diagram inserted'), tone: 'success' });
      }
    } catch {
      setDiagramError(tr('The diagram syntax is invalid. Check the source and try again.'));
    } finally {
      setDiagramBusy(false);
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Top toolbar: document identity + history + print */}
      <div className="px-5 pt-4 pb-3 border-b border-border">
        <div className="flex items-center gap-2">
          <FileDown className="w-4 h-4 text-accent" />
          <h1 className="text-base font-semibold">{tr('PDF & Documents')}</h1>
          <span className="text-[11px] text-fg-subtle ml-auto">{tr('Edit in the preview · Print to export PDF')}</span>
        </div>
        <p className="text-xs text-fg-subtle mt-1">{tr('Any text, images and diagrams — turn them into a polished PDF.')}</p>
      </div>

      {/* Formatting toolbar */}
      <div className="px-4 py-2 border-b border-border bg-surface/60 flex flex-wrap items-center gap-1">
        <ToolbarGroup label={tr('Text')}>
          <select
            aria-label={tr('Font family')}
            value=""
            onChange={e => {
              const v = e.target.value;
              if (v) runStyle({ 'font-family': v });
              e.target.value = '';
            }}
            className="h-7 rounded-md border border-border bg-canvas px-1.5 text-xs max-w-[110px]"
          >
            <option value="">{tr('Font')}</option>
            {FONT_FAMILIES.map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
          </select>
          <select
            aria-label={tr('Font size')}
            value=""
            onChange={e => {
              const v = e.target.value;
              if (v) runStyle({ 'font-size': v });
              e.target.value = '';
            }}
            className="h-7 rounded-md border border-border bg-canvas px-1.5 text-xs max-w-[70px]"
          >
            <option value="">{tr('Size')}</option>
            {FONT_SIZES.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
          <TBtn label={tr('Bold')} shortcut="Ctrl+B" onClick={() => runInline('bold')}><Bold className="w-3.5 h-3.5" /></TBtn>
          <TBtn label={tr('Italic')} shortcut="Ctrl+I" onClick={() => runInline('italic')}><Italic className="w-3.5 h-3.5" /></TBtn>
          <TBtn label={tr('Underline')} shortcut="Ctrl+U" onClick={() => runInline('underline')}><Underline className="w-3.5 h-3.5" /></TBtn>
          <TBtn label={tr('Strikethrough')} onClick={() => runInline('strikeThrough')}><Strikethrough className="w-3.5 h-3.5" /></TBtn>
          <ColorSwatch label={tr('Text color')} onChange={c => runStyle({ 'color': c })} />
          <ColorSwatch label={tr('Highlight color')} onChange={c => runStyle({ 'background-color': c })} highlight />
          <TBtn label={tr('Superscript')} onClick={() => runInline('superscript')}><span className="text-[10px] leading-none">x²</span></TBtn>
          <TBtn label={tr('Subscript')} onClick={() => runInline('subscript')}><span className="text-[10px] leading-none">x₂</span></TBtn>
        </ToolbarGroup>

        <ToolbarDivider />

        <ToolbarGroup label={tr('Paragraph')}>
          <TBtn label={tr('Align left')} onClick={() => runAlign('left')}><AlignLeft className="w-3.5 h-3.5" /></TBtn>
          <TBtn label={tr('Align center')} onClick={() => runAlign('center')}><AlignCenter className="w-3.5 h-3.5" /></TBtn>
          <TBtn label={tr('Align right')} onClick={() => runAlign('right')}><AlignRight className="w-3.5 h-3.5" /></TBtn>
          <TBtn label={tr('Justify')} onClick={() => runAlign('justify')}><AlignJustify className="w-3.5 h-3.5" /></TBtn>
          <select
            aria-label={tr('Line spacing')}
            value=""
            onChange={e => {
              const v = e.target.value;
              if (v) runLineSpacing(v);
              e.target.value = '';
            }}
            className="h-7 rounded-md border border-border bg-canvas px-1.5 text-xs"
          >
            <option value="">{tr('Line spacing')}</option>
            <option value="1.2">1.2</option>
            <option value="1.5">1.5</option>
            <option value="1.65">1.65</option>
            <option value="2">2</option>
          </select>
          <select
            aria-label={tr('Paragraph spacing')}
            value=""
            onChange={e => {
              const v = e.target.value;
              if (v) runParagraphSpacing(v);
              e.target.value = '';
            }}
            className="h-7 rounded-md border border-border bg-canvas px-1.5 text-xs"
          >
            <option value="">{tr('Spacing')}</option>
            <option value="0pt">0</option>
            <option value="4pt">4pt</option>
            <option value="7pt">7pt</option>
            <option value="12pt">12pt</option>
          </select>
          <TBtn label={tr('Indent')} onClick={() => runIndent('24pt')}><Plus className="w-3.5 h-3.5" /></TBtn>
          <TBtn label={tr('Outdent')} onClick={() => runIndent('0pt')}><Minus className="w-3.5 h-3.5" /></TBtn>
        </ToolbarGroup>

        <ToolbarDivider />

        <ToolbarGroup label={tr('Structure')}>
          {[1, 2, 3, 4, 5, 6].map(level => (
            <TBtn key={level} label={`H${level}`} onClick={() => runHeading(level)}>
              <span className="text-[10px] font-bold leading-none">H{level}</span>
            </TBtn>
          ))}
          <TBtn label={tr('Bulleted list')} onClick={() => withPreview((win, doc) => applyList(doc, win, 'ul'))}><List className="w-3.5 h-3.5" /></TBtn>
          <TBtn label={tr('Numbered list')} onClick={() => withPreview((win, doc) => applyList(doc, win, 'ol'))}><ListOrdered className="w-3.5 h-3.5" /></TBtn>
          <TBtn label={tr('Checklist')} onClick={() => withPreview((win, doc) => applyChecklist(doc, win))}><ListChecks className="w-3.5 h-3.5" /></TBtn>
          <TBtn label={tr('Quote')} onClick={() => withPreview((win, doc) => applyBlockquote(doc, win, true))}><Quote className="w-3.5 h-3.5" /></TBtn>
          <TBtn label={tr('Code block')} onClick={() => runInsert((doc, win) => {
            const pre = doc.createElement('pre');
            const code = doc.createElement('code');
            code.textContent = 'code';
            pre.appendChild(code);
            const anchor = caretBlock(win) || doc.body;
            anchor.after(pre);
          })}><Code2 className="w-3.5 h-3.5" /></TBtn>
          <TBtn label={tr('Hyperlink')} onClick={runLink}><Link2 className="w-3.5 h-3.5" /></TBtn>
          <TBtn label={tr('Divider')} onClick={() => runInsert((doc, win) => insertHorizontalRule(doc, win))}>
            <span className="block w-4 h-px bg-fg-subtle" />
          </TBtn>
        </ToolbarGroup>

        <div className="ml-auto flex items-center gap-2">
          <TBtn label={tr('Undo')} onClick={undo} disabled={undoStack.length === 0}><Undo2 className="w-3.5 h-3.5" /></TBtn>
          <TBtn label={tr('Redo')} onClick={redo} disabled={redoStack.length === 0}><Redo2 className="w-3.5 h-3.5" /></TBtn>
          <Button variant="secondary" size="sm" onClick={() => setEditable(v => !v)}>
            {editable ? tr('Editing') : tr('Read mode')}
          </Button>
          <Button variant="primary" size="sm" onClick={runPrint} disabled={loading || !text.trim()} leftIcon={<Printer className="w-3.5 h-3.5" />}>
            {tr('Print')}
          </Button>
        </div>
      </div>

      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-2 gap-4 p-4 overflow-hidden">
        {/* Editor: document settings + source */}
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
                <span className="text-fg-subtle">{tr('Template')}</span>
                <select aria-label={tr('Document template')} value={preset} onChange={e => applyPreset(e.target.value)}
                  className="rounded-md border border-border bg-canvas px-2 py-1 text-xs">
                  <option value="custom">{tr('Custom')}</option>
                  {PDF_PRESETS.map(item => <option key={item.id} value={item.id}>{tr(item.label)}</option>)}
                </select>
              </label>
              <Button variant="ghost" size="sm" onClick={() => setTemplateGalleryOpen(true)}>
                {tr('Browse templates')}
              </Button>
              <label className="inline-flex items-center gap-1.5 text-xs">
                <span className="text-fg-subtle">{tr('Page')}</span>
                <select value={page} onChange={e => { setPage(e.target.value as PdfPage); setPreset('custom'); }}
                  className="rounded-md border border-border bg-canvas px-2 py-1 text-xs">
                  {PDF_PAGES.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
                </select>
              </label>
              {page === 'custom' && (
                <>
                  <label className="inline-flex items-center gap-1.5 text-xs">
                    <span className="text-fg-subtle">{tr('Width (mm)')}</span>
                    <input aria-label={tr('Custom page width (mm)')} type="number" min={100} max={1000} step={1} value={customWidth}
                      onChange={e => { const value = Number(e.target.value); if (Number.isFinite(value)) setCustomWidth(value); }}
                      onBlur={() => setCustomWidth(value => Math.round(Math.min(1000, Math.max(100, Number.isFinite(value) ? value : 210))))}
                      className="w-20 rounded-md border border-border bg-canvas px-2 py-1 text-xs" />
                  </label>
                  <label className="inline-flex items-center gap-1.5 text-xs">
                    <span className="text-fg-subtle">{tr('Height (mm)')}</span>
                    <input aria-label={tr('Custom page height (mm)')} type="number" min={100} max={1000} step={1} value={customHeight}
                      onChange={e => { const value = Number(e.target.value); if (Number.isFinite(value)) setCustomHeight(value); }}
                      onBlur={() => setCustomHeight(value => Math.round(Math.min(1000, Math.max(100, Number.isFinite(value) ? value : 297))))}
                      className="w-20 rounded-md border border-border bg-canvas px-2 py-1 text-xs" />
                  </label>
                </>
              )}
              <label className="inline-flex items-center gap-1.5 text-xs">
                <span className="text-fg-subtle">{tr('Orientation')}</span>
                <select value={orientation} onChange={e => { setOrientation(e.target.value as 'portrait' | 'landscape'); setPreset('custom'); }}
                  aria-label="Orientation"
                  className="rounded-md border border-border bg-canvas px-2 py-1 text-xs">
                  <option value="portrait">{tr('Portrait')}</option>
                  <option value="landscape">{tr('Landscape')}</option>
                </select>
              </label>
              <label className="inline-flex items-center gap-1.5 text-xs">
                <span className="text-fg-subtle">{tr('Margin')}</span>
                <select value={margin} onChange={e => { setMargin(Number(e.target.value)); setPreset('custom'); }}
                  aria-label="Margin"
                  className="rounded-md border border-border bg-canvas px-2 py-1 text-xs">
                  {[8, 12, 16, 20, 24].map(m => <option key={m} value={m}>{m} mm</option>)}
                </select>
              </label>
              <label className="inline-flex items-center gap-1.5 text-xs">
                <span className="text-fg-subtle">{tr('Font')}</span>
                <select value={font} onChange={e => { setFont(e.target.value as PdfFont); setPreset('custom'); }}
                  className="rounded-md border border-border bg-canvas px-2 py-1 text-xs">
                  {PDF_FONTS.map(f => <option key={f.id} value={f.id}>{f.label}</option>)}
                </select>
              </label>
              <span className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle ml-auto">{tr('Accent')}</span>
              <div className="flex items-center gap-1">
                {ACCENT_PRESETS.map(c => (
                  <button
                    key={c.value}
                    type="button"
                    aria-label={c.name}
                    title={c.name}
                    onClick={() => applyAccent(c.value)}
                    className={cn('h-5 w-5 rounded-full ring-offset-2 ring-offset-surface transition', accent === c.value ? 'ring-2 ring-fg' : '')}
                    style={{ background: c.value }}
                  />
                ))}
                <label className="relative h-5 w-5 cursor-pointer overflow-hidden rounded-full ring-1 ring-border" title={tr('Custom color')}>
                  <input
                    type="color"
                    value={customAccent || accent}
                    onChange={e => { setCustomAccent(e.target.value); setAccent(e.target.value); setPreset('custom'); }}
                    className="absolute inset-0 cursor-pointer opacity-0"
                    aria-label={tr('Custom accent color')}
                  />
                </label>
              </div>
            </div>
          </div>
          <textarea
            ref={textareaRef}
            value={text}
            onChange={e => {
              const v = e.target.value;
              const imgs = dataUrlImageChars(v);
              if (imgs.max > MAX_IMAGE_DATA_URL_CHARS || imgs.total + inFlightTotal() > MAX_TOTAL_IMAGE_DATA_URL_CHARS) {
                toast({ title: tr('The document image limit has been reached.'), tone: 'error' });
                return;
              }
              pushHistory(textRef.current, v);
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
          <div className="flex items-center gap-2 border-t border-border p-2 flex-wrap">
            <Button variant="ghost" size="sm" onClick={() => imageInputRef.current?.click()} leftIcon={<ImagePlus className="w-3.5 h-3.5" />}>
              {tr('Add image')}
            </Button>
            <Button variant="ghost" size="sm" onClick={openDiagramEditor} leftIcon={<Workflow className="w-3.5 h-3.5" />}>
              {tr('Add diagram')}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => runInsert((doc, win) => insertTableAfter(doc, win))} leftIcon={<Plus className="w-3.5 h-3.5" />}>
              {tr('Insert table')}
            </Button>
            <label className="inline-flex items-center gap-1.5 text-xs">
              <span className="text-fg-subtle">{tr('AI edit')}</span>
              <select aria-label={tr('AI improvement type')} value={enhancementMode} onChange={e => setEnhancementMode(e.target.value as PdfEnhancementMode)}
                className="rounded-md border border-border bg-canvas px-2 py-1 text-xs">
                <option value="proofread">{tr('Proofread')}</option>
                <option value="professional">{tr('Professional')}</option>
                <option value="structure">{tr('Improve structure')}</option>
              </select>
            </label>
            <Button variant="ghost" size="sm" onClick={runAiEnhancement} disabled={aiBusy || !text.trim()} leftIcon={<Sparkles className="w-3.5 h-3.5" />}>
              {aiBusy ? tr('Improving…') : tr('Improve with AI')}
            </Button>
            {aiBusy && <Button variant="ghost" size="sm" onClick={cancelAiEnhancement}>{tr('Cancel AI')}</Button>}
            <Button variant="ghost" size="sm" onClick={() => applyText(SAMPLE)} leftIcon={<Sparkles className="w-3.5 h-3.5" />}>
              {tr('Insert sample')}
            </Button>
            <Button variant="ghost" size="sm" onClick={requestClear} disabled={!text && !title && !subtitle && !footer} leftIcon={<Trash2 className="w-3.5 h-3.5" />}>
              {confirmClear ? tr('Confirm clear') : tr('Clear')}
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

        {/* Live editable preview */}
        <div className="flex flex-col min-h-0 border border-border rounded-lg bg-surface overflow-hidden">
          <div className="flex items-center gap-2 px-3 py-2 border-b border-border">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">{tr('Preview')}</span>
            <span className="text-[11px] text-fg-subtle ml-auto">{documentFilename(effectiveTitle, 'pdf')}</span>
            <div className="flex items-center gap-1">
              <TBtn label={tr('Zoom out')} onClick={() => setZoom(z => Math.max(0.5, +(z - 0.1).toFixed(2)))}><Minus className="w-3.5 h-3.5" /></TBtn>
              <span className="text-[11px] tabular-nums w-9 text-center">{Math.round(zoom * 100)}%</span>
              <TBtn label={tr('Zoom in')} onClick={() => setZoom(z => Math.min(2, +(z + 0.1).toFixed(2)))}><Plus className="w-3.5 h-3.5" /></TBtn>
            </div>
          </div>
          <div className="flex-1 min-h-0 overflow-auto bg-fg-subtle/10 p-4">
            <div
              className="mx-auto rounded-md bg-white shadow-lg origin-top"
              style={{
                width: `${pageDimsMm(page, orientation, { width: customWidth, height: customHeight }).width}mm`,
                padding: `${margin}mm`,
                transform: `scale(${zoom})`,
              }}
            >
              <iframe
                ref={previewFrame}
                title="Document preview"
                srcDoc={preview}
                className="block w-full border-0 bg-white"
                style={{ height: `${Math.round(70 * zoom)}vh` }}
              />
            </div>
          </div>
          {/* Selected-image actions */}
          {selectedImage && (
            <div className="flex items-center gap-2 border-t border-border px-3 py-2 bg-surface-2 text-xs">
              <span className="text-fg-subtle">{tr('Image selected')}</span>
              <input
                type="range"
                min={40}
                max={1200}
                value={selectedImage.widthPx}
                onChange={e => {
                  const img = selectedImage?.img;
                  const win = iframeWin.current;
                  if (img && win) {
                    img.style.width = `${e.target.value}px`;
                    img.style.height = 'auto';
                    setSelectedImage({ img, widthPx: Number(e.target.value) });
                  }
                }}
                className="flex-1"
                aria-label={tr('Image width')}
              />
              <span className="tabular-nums w-12 text-right">{selectedImage.widthPx}px</span>
              <TBtn label={tr('Delete image')} onClick={() => {
                const img = selectedImage?.img;
                const win = iframeWin.current;
                if (img && win) {
                  img.remove();
                  scheduleSerialize();
                }
                setSelectedImage(null);
              }}><Trash2 className="w-3.5 h-3.5" /></TBtn>
            </div>
          )}
        </div>
      </div>

      {/* Template gallery with visual previews of the document presets. */}
      {templateGalleryOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label={tr('Browse templates')}>
          <div className="w-full max-w-3xl rounded-lg border border-border bg-card p-5 shadow-xl">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold">{tr('Choose a document template')}</h3>
                <p className="mt-1 text-xs text-fg-subtle">{tr('Select a starting style. You can still customize every setting afterwards.')}</p>
              </div>
              <Button variant="ghost" size="sm" onClick={() => setTemplateGalleryOpen(false)}>{tr('Close')}</Button>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {PDF_PRESETS.map(item => (
                <button
                  key={item.id}
                  type="button"
                  aria-label={tr('Use template') + ' ' + tr(item.label)}
                  onClick={() => { applyPreset(item.id); setTemplateGalleryOpen(false); }}
                  className={cn('rounded-lg border p-3 text-left transition hover:border-accent focus:outline-none focus:ring-2 focus:ring-accent/40', preset === item.id ? 'border-accent bg-accent/5' : 'border-border bg-surface')}
                >
                  <div className="mb-2 flex items-center gap-2">
                    <span className="h-3 w-3 rounded-full" style={{ background: item.accent }} />
                    <span className="text-sm font-semibold">{tr(item.label)}</span>
                    <span className="ml-auto text-[10px] text-fg-subtle">{item.margin} mm</span>
                  </div>
                  <div className="rounded-md border border-gray-200 bg-white p-3 shadow-sm">
                    <div className="mb-1 text-sm font-bold" style={{ color: item.accent, fontFamily: item.font === 'serif' ? "Georgia, 'Times New Roman', serif" : item.font === 'mono' ? "Consolas, monospace" : "Arial, sans-serif" }}>
                      {tr('Sample document')}
                    </div>
                    <div className="mb-2 h-0.5 w-full" style={{ background: item.accent }} />
                    <div className="mb-1 h-1.5 w-4/5 rounded bg-gray-200" />
                    <div className="mb-1 h-1.5 w-full rounded bg-gray-100" />
                    <div className="h-1.5 w-3/5 rounded bg-gray-100" />
                  </div>
                  <p className="mt-2 text-xs text-fg-subtle">{tr(item.description)}</p>
                  <p className="mt-1 text-[10px] text-fg-subtle">{tr('Font')}: {tr(item.font === 'serif' ? 'Serif' : item.font === 'mono' ? 'Mono' : 'Sans')} · {tr('Margin')}: {item.margin} mm</p>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Diagram builder — validate Mermaid before inserting it into the document. */}
      {diagramEditor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label={tr('Add diagram')}>
          <div className="w-full max-w-2xl rounded-lg border border-border bg-card p-5 shadow-xl">
            <h3 className="text-sm font-semibold mb-1">{tr('Create diagram')}</h3>
            <p className="text-xs text-fg-subtle mb-3">{tr('Choose a starting structure, describe what you want, or edit the Mermaid source directly. Validate before insertion.')}</p>
            <div className="mb-3">
              <label htmlFor="pdf-diagram-description" className="block text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">{tr('Describe your diagram')}</label>
              <textarea id="pdf-diagram-description" rows={2} maxLength={1200} value={diagramPrompt} onChange={e => setDiagramPrompt(e.target.value)}
                aria-label={tr('Diagram description')}
                placeholder={tr('Example: Show a user signing in, the app checking credentials, and a dashboard opening.')}
                className="mt-1 w-full resize-y rounded-md border border-border bg-canvas px-3 py-2 text-xs leading-relaxed focus:outline-none focus:ring-1 focus:ring-accent" />
              <div className="mt-2 flex items-center gap-2">
                <Button variant="ghost" size="sm" onClick={generateDiagramWithAi} disabled={diagramAiBusy || !diagramPrompt.trim()}>
                  {diagramAiBusy ? tr('Generating diagram…') : tr('Generate with AI')}
                </Button>
                {diagramAiBusy && <Button variant="ghost" size="sm" onClick={closeDiagramEditor}>{tr('Cancel generation')}</Button>}
              </div>
            </div>
            <label className="block mb-3">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">{tr('Diagram type')}</span>
              <select aria-label={tr('Diagram type')} value={diagramEditor.kind} onChange={e => changeDiagramKind(e.target.value as DiagramKind)} className="mt-1 w-full rounded-md border border-border bg-canvas px-3 py-2 text-sm">
                <option value="flowchart">{tr('Flowchart')}</option>
                <option value="sequence">{tr('Sequence diagram')}</option>
                <option value="er">{tr('Entity relationship')}</option>
              </select>
            </label>
            <label className="block">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">{tr('Mermaid source')}</span>
              <textarea autoFocus spellCheck={false} rows={10} value={diagramEditor.source}
                onChange={e => { setDiagramError(''); setDiagramEditor(current => current ? { ...current, source: e.target.value } : current); }}
                aria-label={tr('Diagram source')}
                className="mt-1 w-full resize-y rounded-md border border-border bg-canvas px-3 py-2 font-mono text-xs leading-relaxed focus:outline-none focus:ring-1 focus:ring-accent" />
            </label>
            {diagramError && <p role="alert" className="mt-2 text-xs text-danger">{diagramError}</p>}
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={closeDiagramEditor} disabled={diagramBusy || diagramAiBusy}>{tr('Cancel')}</Button>
              <Button variant="primary" size="sm" onClick={insertDiagram} disabled={diagramBusy || diagramAiBusy || !diagramEditor.source.trim()}>
                {diagramBusy ? tr('Validating…') : tr('Insert diagram')}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* AI suggestions are reviewed and applied explicitly; the source is unchanged until Apply. */}
      {aiDraft && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label={tr('Review AI changes')}>
          <div className="w-full max-w-3xl rounded-lg border border-border bg-card p-5 shadow-xl">
            <h3 className="text-sm font-semibold mb-1">{tr('Review AI improvements')}</h3>
            <p className="text-xs text-fg-subtle mb-3">{tr('Mode')}: {tr(aiDraft.mode === 'proofread' ? 'Proofread' : aiDraft.mode === 'structure' ? 'Improve structure' : 'Professional')}</p>
            <p className="text-xs text-fg-subtle mb-3">{tr('Your original document is unchanged until you apply this reviewed draft. You can edit the draft below first.')}</p>
            <details className="mb-3 rounded-md border border-border bg-canvas">
              <summary className="cursor-pointer px-3 py-2 text-xs font-medium">{tr('View original document')}</summary>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words border-t border-border px-3 py-2 text-xs">{aiDraft.original}</pre>
            </details>
            <label className="block text-xs font-semibold text-fg-muted mb-1" htmlFor="pdf-ai-revised">{tr('Revised draft')}</label>
            <textarea
              id="pdf-ai-revised"
              value={aiDraft.content}
              onChange={e => setAiDraft(current => current ? { ...current, content: e.target.value } : current)}
              aria-label={tr('AI revised document')}
              rows={16}
              spellCheck={false}
              className="w-full resize-y rounded-md border border-border bg-canvas px-3 py-2 font-mono text-xs leading-relaxed focus:outline-none focus:ring-1 focus:ring-accent"
            />
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setAiDraft(null)}>{tr('Keep original')}</Button>
              <Button variant="primary" size="sm" onClick={applyAiDraft}>{tr('Apply improvements')}</Button>
            </div>
          </div>
        </div>
      )}

      {/* Equation editor modal — edit the LaTeX source of a rendered equation */}
      {mathEditor && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={tr('Edit equation')}
        >
          <div className="w-full max-w-md rounded-lg border border-border bg-card p-5 shadow-xl">
            <h3 className="text-sm font-semibold mb-1">{tr('Edit equation (LaTeX)')}</h3>
            <p className="text-xs text-fg-subtle mb-3">
              {tr('Edit the LaTeX source. The equation re-renders in the preview and the printed PDF.')}
            </p>
            <textarea
              autoFocus
              spellCheck={false}
              value={mathEditor.tex}
              onChange={e => setMathEditor({ tex: e.target.value })}
              onKeyDown={e => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  applyMathEdit();
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  closeMathEditor();
                }
              }}
              rows={5}
              className="w-full resize-none rounded-md border border-border bg-canvas px-3 py-2 font-mono text-sm focus:outline-none focus:ring-1 focus:ring-accent"
              placeholder="E = mc^2"
              aria-label={tr('LaTeX source')}
            />
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={closeMathEditor}>
                {tr('Cancel')}
              </Button>
              <Button variant="primary" size="sm" onClick={applyMathEdit}>
                {tr('Apply')}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Toolbar primitives ────────────────────────────────────────────────────

function TBtn({
  label, children, onClick, disabled, shortcut,
}: {
  label: string;
  children: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  shortcut?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      // Prevent the mousedown from moving focus out of the contenteditable
      // iframe, which would clear the user's selection before the toolbar
      // command runs.
      onMouseDown={(e) => { if (!disabled) e.preventDefault(); }}
      disabled={disabled}
      title={shortcut ? `${label} (${shortcut})` : label}
      aria-label={label}
      className="inline-flex h-7 w-7 items-center justify-center rounded-md text-fg-subtle hover:bg-canvas hover:text-fg disabled:opacity-40 disabled:hover:bg-transparent transition"
    >
      {children}
    </button>
  );
}

function ToolbarGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-0.5" role="group" aria-label={label}>
      {children}
    </div>
  );
}

function ToolbarDivider() {
  return <span className="mx-1 h-5 w-px bg-border" aria-hidden="true" />;
}

function ColorSwatch({
  label, onChange, highlight,
}: {
  label: string;
  onChange: (color: string) => void;
  highlight?: boolean;
}) {
  return (
    <label className="relative inline-flex h-7 w-7 items-center justify-center cursor-pointer rounded-md hover:bg-canvas" title={label} aria-label={label}>
      <span
        className="block h-4 w-4 rounded-full border border-border"
        style={{
          background: highlight
            ? 'repeating-conic-gradient(#e5e7eb 0% 25%, #ffffff 0% 50%) 50% / 8px 8px'
            : '#f59e0b',
        }}
      />
      <input
        type="color"
        className="absolute inset-0 cursor-pointer opacity-0"
        aria-label={label}
        onChange={e => onChange(e.target.value)}
      />
    </label>
  );
}

/** Styles injected into the preview document to make it an editable surface. */
const EDITOR_STYLES = `<style>
.doc .body { outline: none; }
.doc .body:focus-within { outline: 2px solid rgba(79, 70, 229, 0.35); outline-offset: 2px; }
.doc .body[contenteditable="true"] { cursor: text; }
.doc .body[contenteditable="true"] > * { outline: none; }
.doc .body[contenteditable="true"] img { cursor: move; user-select: none; -webkit-user-drag: none; }
.doc .body[contenteditable="true"] img:focus, .doc .body[contenteditable="true"] img.pdf-selected {
  outline: 2px dashed rgba(79, 70, 229, 0.6); outline-offset: 2px;
}
.doc .body[contenteditable="true"] table { cursor: text; }
.doc .body[contenteditable="true"] th, .doc .body[contenteditable="true"] td { cursor: text; }
/* Keep print output free of editor chrome. */
@media print {
  .pdf-page-guides { display: none !important; }
}
</style>`;
