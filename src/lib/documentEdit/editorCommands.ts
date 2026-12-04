/**
 * WYSIWYG document editor commands for the PDF Studio preview.
 *
 * The preview iframe renders the document from markdown (the single source of
 * truth for print output). Editing happens directly in the rendered DOM via a
 * contenteditable surface; on every change the DOM is serialized back to
 * markdown (`htmlToMarkdown`), which becomes the actual source of the printed
 * document.
 *
 * All functions operate on the iframe's `window`/`document` and the current
 * selection. Inline formatting uses execCommand (which produces the DOM the
 * serializer understands: strong/em/u/s/sup/sub/font/span); block formatting
 * wraps the selected block(s) or converts them; styles that markdown cannot
 * express (color, highlight, underline, font family/size) are applied as inline
 * style spans that survive the sanitize-allowed pipeline.
 */

/** Minimum image size (px at the preview's CSS pixel scale) for drag-resize. */
export const MIN_IMAGE_PX = 40;

/** Font families offered in the text toolbar. */
export const FONT_FAMILIES = [
  { label: 'Sans Serif', value: '"Noto Sans", "Segoe UI", system-ui, sans-serif' },
  { label: 'Serif', value: '"Noto Serif", Georgia, "Times New Roman", serif' },
  { label: 'Mono', value: '"JetBrains Mono", "SFMono-Regular", Consolas, monospace' },
] as const;

/** Font sizes offered in the text toolbar (pt). */
export const FONT_SIZES = ['9pt', '10.5pt', '12pt', '14pt', '16pt', '20pt', '24pt'] as const;

/** Default accent colors (12 professionally selected presets + custom picker). */
export const ACCENT_PRESETS = [
  { name: 'Indigo', value: '#4f46e5' },
  { name: 'Royal Blue', value: '#2546d8' },
  { name: 'Violet', value: '#7c3aed' },
  { name: 'Teal', value: '#0d9488' },
  { name: 'Emerald', value: '#059669' },
  { name: 'Cyan', value: '#0891b2' },
  { name: 'Sky Blue', value: '#0284c7' },
  { name: 'Amber', value: '#d97706' },
  { name: 'Orange', value: '#ea580c' },
  { name: 'Rose', value: '#e11d48' },
  { name: 'Burgundy', value: '#7f1d1d' },
  { name: 'Graphite', value: '#475569' },
] as const;

/** Elements that can be selected as an image target for delete/resize. */
function isImageElement(el: Element | null): el is HTMLImageElement {
  return !!el && el.tagName === 'IMG';
}

/** Find the block-level ancestor of a node (or the body). */
export function blockAncestor(node: Node | null, root: Element): HTMLElement | null {
  // Block tags that stop the walk up the DOM.
  const isBlock = (el: HTMLElement) =>
    ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'pre', 'td', 'th'].includes(el.tagName.toLowerCase());

  // Walk up from the start node to (and including) the common-ancestor
  // root, returning the first block element found. Checking the root itself
  // matters: when a selection lies entirely within a single block that is
  // also the common ancestor, the start node may be that block or a text
  // node inside it — either way the block must be found.
  let cur: Node | null = node;
  while (cur) {
    if (cur.nodeType === 1) {
      const el = cur as HTMLElement;
      if (isBlock(el)) return el;
    }
    if (cur === root) break;
    cur = cur.parentNode;
  }
  return null;
}

/** All block elements intersected by the current selection (start, end, and
 *  every block between them). Uses `Range.intersectsNode` so middle blocks
 *  in a multi-block selection are included — not just the start and end. */
export function selectedBlocks(win: Window): HTMLElement[] {
  const sel = win.getSelection();
  if (!sel || sel.rangeCount === 0) return [];
  const blocks: HTMLElement[] = [];
  for (let i = 0; i < sel.rangeCount; i++) {
    const range = sel.getRangeAt(i);
    if (range.collapsed) continue;
    // Collect every block element inside the common ancestor that the range
    // intersects. This catches intermediate blocks between start and end.
    const common = range.commonAncestorContainer as HTMLElement;
    const walker = win.document.createTreeWalker(common, NodeFilter.SHOW_ELEMENT);
    let node = walker.nextNode() as HTMLElement | null;
    while (node) {
      if (node !== common && range.intersectsNode(node)) {
        const block = blockAncestor(node, common);
        if (block && !blocks.includes(block)) blocks.push(block);
      }
      node = walker.nextNode() as HTMLElement | null;
    }
  }
  // Also include the start/end block ancestors for robustness.
  for (let i = 0; i < sel.rangeCount; i++) {
    const range = sel.getRangeAt(i);
    if (range.collapsed) continue;
    const start = blockAncestor(range.startContainer, range.commonAncestorContainer as HTMLElement);
    const end = blockAncestor(range.endContainer, range.commonAncestorContainer as HTMLElement);
    if (start && !blocks.includes(start)) blocks.push(start);
    if (end && !blocks.includes(end)) blocks.push(end);
  }
  return [...new Set(blocks)];
}

/**
 * Resolve the block-level ancestor of the current caret, even when the
 * selection is collapsed. Insertion commands (table, divider, image, code
 * block) use this so their output lands inside the document content instead
 * of falling back to document.body (which is never serialized).
 */
export function caretBlock(win: Window): HTMLElement | null {
  const sel = win.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  // For a collapsed selection, resolve the containing block directly.
  const node = range.startContainer;
  const root = win.document.body as HTMLElement;
  return blockAncestor(node, root);
}

/** Whether the current selection is inside an editable surface. */
export function hasEditableSelection(win: Window): boolean {
  const sel = win.getSelection();
  if (!sel || sel.rangeCount === 0) return false;
  const node = sel.anchorNode;
  if (!node) return false;
  let cur: Node | null = node.nodeType === 1 ? node : node.parentNode;
  while (cur && cur.nodeType === 1) {
    const el = cur as HTMLElement;
    if (el.isContentEditable) return true;
    cur = el.parentNode;
  }
  return false;
}

/** Clear the current selection. */
export function clearSelection(win: Window): void {
  win.getSelection()?.removeAllRanges();
}

/**
 * Apply inline styling to the current selection by wrapping it in a styled
 * span (color, highlight, font-family, font-size). execCommand cannot express
 * these, so a span with an inline style is inserted.
 */
export function applyInlineStyle(win: Window, doc: Document, style: Record<string, string>): boolean {
  const sel = win.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
  const range = sel.getRangeAt(0);
  if (!range.commonAncestorContainer) return false;
  const container = range.commonAncestorContainer.nodeType === 1
    ? (range.commonAncestorContainer as HTMLElement)
    : range.commonAncestorContainer.parentElement;
  if (!container) return false;

  const span = doc.createElement('span');
  for (const [prop, value] of Object.entries(style)) {
    if (value) span.style.setProperty(prop, value);
  }
  try {
    // Preserve the selected text inside the span.
    range.surroundContents(span);
  } catch {
    // surroundContents fails across element boundaries: extract and reinsert.
    const fragment = range.extractContents();
    span.appendChild(fragment);
    range.insertNode(span);
  }
  // Restore selection over the new span.
  const newRange = doc.createRange();
  newRange.selectNodeContents(span);
  sel.removeAllRanges();
  sel.addRange(newRange);
  return true;
}

/** Remove the given CSS property from the selection (unset styling). */
export function unsetInlineStyle(win: Window, doc: Document, prop: string): boolean {
  const sel = win.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
  let changed = false;
  const walker = doc.createTreeWalker(sel.getRangeAt(0).commonAncestorContainer, NodeFilter.SHOW_ELEMENT);
  let node = walker.nextNode() as HTMLElement | null;
  while (node) {
    if (node.style && node.style.getPropertyValue(prop)) {
      node.style.removeProperty(prop);
      changed = true;
    }
    node = walker.nextNode() as HTMLElement | null;
  }
  return changed;
}

/** Apply execCommand with a value (e.g. fontSize '4', insertHTML). */
export function execIn(win: Window, command: string, value?: string): boolean {
  try {
    // execCommand returns false when the command is not applicable.
    return win.document.execCommand(command, false, value);
  } catch {
    return false;
  }
}

/**
 * Convert the block elements of the current selection to a heading level.
 * Splits selections that span multiple blocks.
 */
export function applyHeading(doc: Document, win: Window, level: number): boolean {
  const blocks = selectedBlocks(win);
  if (blocks.length === 0) return false;
  const tag = `h${level}`;
  for (const block of blocks) {
    const el = doc.createElement(tag);
    // Move children, preserving text and inline formatting.
    while (block.firstChild) el.appendChild(block.firstChild);
    // Carry over block-level style (alignment etc.).
    if (block.getAttribute('style')) el.setAttribute('style', block.getAttribute('style') || '');
    block.replaceWith(el);
  }
  return true;
}

/** Convert selected blocks to a paragraph. */
export function applyParagraph(doc: Document, win: Window): boolean {
  const blocks = selectedBlocks(win);
  if (blocks.length === 0) return false;
  for (const block of blocks) {
    if (block.tagName.toLowerCase() === 'p') continue;
    const el = doc.createElement('p');
    while (block.firstChild) el.appendChild(block.firstChild);
    if (block.getAttribute('style')) el.setAttribute('style', block.getAttribute('style') || '');
    block.replaceWith(el);
  }
  return true;
}

/** Convert the current block(s) to one list type (ul/ol) or back to paragraphs. */
export function applyList(doc: Document, win: Window, type: 'ul' | 'ol' | 'none'): boolean {
  const blocks = selectedBlocks(win);
  if (blocks.length === 0) return false;

  if (type === 'none') {
    const parentLists = new Set<Element>();
    for (const block of blocks) {
      if (block.tagName.toLowerCase() !== 'li') continue;
      const list = block.parentElement;
      if (list && /^(ul|ol)$/i.test(list.tagName)) parentLists.add(list);
      const p = doc.createElement('p');
      while (block.firstChild) p.appendChild(block.firstChild);
      block.replaceWith(p);
    }
    for (const list of parentLists) {
      if (list.children.length === 0) list.remove();
    }
    return true;
  }

  const firstBlock = blocks[0];
  const firstList = firstBlock.tagName.toLowerCase() === 'li'
    ? firstBlock.parentElement
    : null;
  const insertionPoint = firstList && /^(ul|ol)$/i.test(firstList.tagName)
    ? firstList
    : firstBlock;
  const insertionParent = insertionPoint.parentNode;
  if (!insertionParent) return false;

  // Insert one shared list at the first selected block. Existing list items
  // are moved (not flattened), while paragraphs/headings become list items.
  const list = doc.createElement(type);
  insertionParent.insertBefore(list, insertionPoint);
  const previousLists = new Set<Element>();

  for (const block of blocks) {
    if (block.tagName.toLowerCase() === 'li') {
      const previousList = block.parentElement;
      if (previousList && /^(ul|ol)$/i.test(previousList.tagName)) previousLists.add(previousList);
      list.appendChild(block);
      continue;
    }

    const li = doc.createElement('li');
    const style = block.getAttribute('style');
    if (style) li.setAttribute('style', style);
    while (block.firstChild) li.appendChild(block.firstChild);
    list.appendChild(li);
    block.remove();
  }

  for (const previousList of previousLists) {
    if (previousList.children.length === 0) previousList.remove();
  }
  return true;
}

/**
 * Convert the current block(s) to a checklist (task list). Each block becomes
 * an `<li>` prefixed with a ☐ checkbox marker, wrapped in a single `<ul>`.
 * Unlike `applyList('ul')`, this produces actual task-list markers so the
 * checklist control creates a checklist rather than an ordinary bullet list.
 */
export function applyChecklist(doc: Document, win: Window): boolean {
  const blocks = selectedBlocks(win);
  if (blocks.length === 0) return false;

  // Existing unordered-list items already are checklist items. Leave them in
  // place rather than skipping their conversion and then deleting them below.
  const convertible = blocks.filter(block =>
    !(block.tagName.toLowerCase() === 'li' && block.parentElement?.tagName.toLowerCase() === 'ul'),
  );
  if (convertible.length === 0) return false;

  const firstBlock = convertible[0];
  const firstList = firstBlock.tagName.toLowerCase() === 'li'
    ? firstBlock.parentElement
    : null;
  const insertionPoint = firstList && /^(ul|ol)$/i.test(firstList.tagName)
    ? firstList
    : firstBlock;
  const insertionParent = insertionPoint.parentNode;
  if (!insertionParent) return false;

  const list = doc.createElement('ul');
  insertionParent.insertBefore(list, insertionPoint);
  const previousLists = new Set<Element>();

  for (const block of convertible) {
    const previousList = block.tagName.toLowerCase() === 'li' ? block.parentElement : null;
    if (previousList && /^(ul|ol)$/i.test(previousList.tagName)) previousLists.add(previousList);

    const li = doc.createElement('li');
    li.appendChild(doc.createTextNode('☐ '));
    while (block.firstChild) li.appendChild(block.firstChild);
    list.appendChild(li);
    block.remove();
  }

  for (const previousList of previousLists) {
    if (previousList.children.length === 0) previousList.remove();
  }
  return true;
}

/** Convert the current block to a blockquote. */
export function applyBlockquote(doc: Document, win: Window, on: boolean): boolean {
  const blocks = selectedBlocks(win);
  if (blocks.length === 0) return false;
  for (const block of blocks) {
    if (block.tagName.toLowerCase() === 'blockquote' && !on) {
      // Extract contents out of the quote.
      const parent = block.parentNode;
      if (!parent) continue;
      while (block.firstChild) parent.insertBefore(block.firstChild, block);
      parent.removeChild(block);
      continue;
    }
    if (on && block.tagName.toLowerCase() !== 'blockquote') {
      const quote = doc.createElement('blockquote');
      const p = doc.createElement('p');
      while (block.firstChild) p.appendChild(block.firstChild);
      quote.appendChild(p);
      block.replaceWith(quote);
    }
  }
  return true;
}

/** Insert a horizontal rule after the current block (or the caret's block). */
export function insertHorizontalRule(doc: Document, win: Window): boolean {
  const blocks = selectedBlocks(win);
  const anchor = blocks[blocks.length - 1] || caretBlock(win) || (win.document.body as HTMLElement);
  const hr = doc.createElement('hr');
  anchor.after(hr);
  return true;
}

/** Insert a paragraph (or multiple) after the current block (or the caret's block). */
export function insertParagraphAfter(doc: Document, win: Window, count = 1): boolean {
  const blocks = selectedBlocks(win);
  const anchor = blocks[blocks.length - 1] || caretBlock(win) || (win.document.body as HTMLElement);
  let prev = anchor;
  for (let i = 0; i < count; i++) {
    const p = doc.createElement('p');
    p.appendChild(doc.createElement('br'));
    prev.after(p);
    prev = p;
  }
  return true;
}

/**
 * Apply CSS properties to every selected block element. Used for paragraph
 * properties (alignment, line-height, margins, indentation) that markdown
 * cannot express — the serializer carries them back as styled block tags.
 */
export function applyBlockStyle(_doc: Document, win: Window, style: Record<string, string>): boolean {
  const blocks = selectedBlocks(win);
  if (blocks.length === 0) return false;
  for (const block of blocks) {
    for (const [prop, value] of Object.entries(style)) {
      if (value) block.style.setProperty(prop, value);
    }
  }
  return true;
}

/** Insert a small 2×2 table after the current block (or the caret's block). */
export function insertTableAfter(doc: Document, win: Window, rows = 2, cols = 2): boolean {
  const blocks = selectedBlocks(win);
  const anchor = blocks[blocks.length - 1] || caretBlock(win) || (win.document.body as HTMLElement);
  const table = doc.createElement('table');
  const head = doc.createElement('tr');
  for (let c = 0; c < cols; c++) {
    const th = doc.createElement('th');
    th.textContent = `Header ${c + 1}`;
    head.appendChild(th);
  }
  table.appendChild(head);
  for (let r = 0; r < rows; r++) {
    const tr = doc.createElement('tr');
    for (let c = 0; c < cols; c++) {
      const td = doc.createElement('td');
      td.textContent = 'Cell';
      tr.appendChild(td);
    }
    table.appendChild(tr);
  }
  anchor.after(table);
  return true;
}

/** Delete the current block(s) or the selected image. */
export function deleteSelection(_doc: Document, win: Window): boolean {
  const sel = win.getSelection();
  if (!sel || sel.rangeCount === 0) return false;
  // Image selection: remove the image element.
  const startEl = sel.anchorNode?.nodeType === 1 ? (sel.anchorNode as HTMLElement) : null;
  const img = startEl
    ? (startEl.closest('img') || (startEl.tagName === 'IMG' ? startEl : null))
    : null;
  if (img && img.tagName === 'IMG') {
    img.remove();
    return true;
  }
  const blocks = selectedBlocks(win);
  if (blocks.length === 0) return false;
  for (const block of blocks) {
    if (block.parentNode) block.remove();
  }
  return true;
}

/** Insert an image element after the current block (or the caret's block). */
export function insertImageAfter(doc: Document, win: Window, src: string, alt: string, widthPx?: number): boolean {
  const blocks = selectedBlocks(win);
  const anchor = blocks[blocks.length - 1] || caretBlock(win) || (win.document.body as HTMLElement);
  const img = doc.createElement('img');
  img.setAttribute('src', src);
  img.setAttribute('alt', alt);
  if (widthPx) img.style.width = `${widthPx}px`;
  img.setAttribute('data-pdf-image', '');
  anchor.after(img);
  return true;
}

/**
 * Begin drag-resizing an image: attaches pointermove/pointerup listeners that
 * scale the image. Returns a cleanup function that removes the listeners.
 * The drag starts at the pointerdown x position captured here.
 */
export function startImageResize(
  win: Window,
  img: HTMLImageElement,
  startX: number,
): () => void {
  const startWidth = img.getBoundingClientRect().width || img.naturalWidth || 100;
  const onMove = (e: PointerEvent) => {
    const width = Math.max(MIN_IMAGE_PX, Math.round(startWidth + (e.clientX - startX) * 0.6));
    img.style.width = `${width}px`;
    img.style.height = 'auto';
  };
  const onUp = () => {
    win.removeEventListener('pointermove', onMove);
    win.removeEventListener('pointerup', onUp);
  };
  win.addEventListener('pointermove', onMove);
  win.addEventListener('pointerup', onUp);
  return onUp;
}

/** True when the pointer event target is an image inside the editable root. */
export function eventImage(win: Window, e: PointerEvent | MouseEvent): HTMLImageElement | null {
  const target = e.target as HTMLElement | null;
  if (!target) return null;
  const img = target.closest('img');
  if (!img) return null;
  // Only images inside the editable document body are resizable.
  const root = win.document.body;
  return root.contains(img) ? (img as HTMLImageElement) : null;
}

/**
 * Return the rendered math element (inline or display) under a pointer/click
 * event, or null. Used to open the equation editor when an equation is
 * clicked. The element must live inside the editable document body.
 */
export function eventTargetMath(e: PointerEvent | MouseEvent): HTMLElement | null {
  const target = e.target as HTMLElement | null;
  if (!target) return null;
  const math = target.closest('.pdf-math-inline, .pdf-math-display');
  return math ? (math as HTMLElement) : null;
}

/** Serialize the body HTML of the editable document to markdown. */
export function serializeBody(doc: Document): string {
  return (doc.body as HTMLElement).innerHTML;
}

export { isImageElement };
