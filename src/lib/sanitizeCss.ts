/**
 * Safe CSS sanitization for pasted HTML.
 *
 * When users paste rich HTML from ChatGPT/Claude/web, inline `style`
 * attributes carry typography information (font-size, color, etc.) that
 * should be preserved. However, arbitrary CSS is an XSS vector: `url()`,
 * `expression()`, `@import`, and CSS variable injection can execute scripts
 * or load unsafe resources.
 *
 * This module provides an allow-list based sanitizer that:
 *   1. Only permits a fixed set of safe CSS properties.
 *   2. Validates each value against strict patterns (no `url()`,
 *      `expression()`, `@import`, `!important`, CSS variables, or unsafe
 *      protocols).
 *   3. Parses style strings quote-aware, so values containing quotes — e.g.
 *      `font-family: "Arial", sans-serif` — survive intact instead of being
 *      truncated at the first quote by naive regex splitting.
 *   4. Returns a cleaned style string suitable for inline `style` attributes,
 *      with quotes properly HTML-escaped on re-emission.
 */

/** Properties we permit in pasted inline styles. */
const ALLOWED_PROPERTIES = new Set([
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'color',
  'background-color',
  'text-align',
  'text-indent',
  'vertical-align',
  'line-height',
  'margin',
  'padding',
  'border',
  'text-decoration',
  'white-space',
  'width',
  'max-width',
]);

/**
 * Validate a single CSS value. Rejects anything containing:
 *   - url() / url (unsafe resource loading)
 *   - expression() (IE script execution)
 *   - @import (stylesheet injection)
 *   - !important (override prevention)
 *   - var(...) (CSS variable injection)
 *   - javascript:, data: (except safe image data URLs in specific properties)
 *   - backslash escapes that could obfuscate
 */
function isSafeCssValue(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  // Reject dangerous constructs.
  if (/url\s*\(/i.test(v)) return false;
  if (/expression\s*\(/i.test(v)) return false;
  if (/@import/i.test(v)) return false;
  if (/!important/i.test(v)) return false;
  if (/var\s*\(/i.test(v)) return false;
  if (/javascript:/i.test(v)) return false;
  // Allow data: only for background-color/border properties where it's a
  // solid color, not a resource. We reject data: in general CSS values to
  // prevent data: URL injection in properties like background-image.
  if (/data:/i.test(v)) return false;
  // Reject backslash-based obfuscation.
  if (/\\/.test(v)) return false;
  return true;
}

/**
 * Split a style declaration string on `;` separators that are NOT inside
 * quotes or parentheses. A value like `font-family: "a;b", serif` must not
 * be split into two declarations.
 */
export function splitDeclarations(style: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < style.length; i++) {
    const ch = style[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') {
      depth++;
      current += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if (ch === ';' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts;
}

/**
 * Decode the HTML entities that can legitimately appear inside an attribute
 * value, so values are validated in their real (decoded) form.
 */
function decodeEntities(value: string): string {
  return value
    .replace(/&quot;/gi, '"')
    .replace(/&#34;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&');
}

/** Escape a sanitized value for safe re-emission inside a double-quoted attribute. */
function escapeAttrValue(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * Sanitize an inline `style="..."` attribute value.
 *
 * Parses the style string into property: value pairs with quote-aware
 * splitting (so quoted values like `font-family: "Arial", sans-serif` are
 * kept whole), keeps only allowed properties with safe values, and returns a
 * clean string. Returns '' if nothing safe remains.
 */
export function sanitizeInlineStyle(styleAttr: string): string {
  if (!styleAttr) return '';
  const safe: string[] = [];
  for (const part of splitDeclarations(styleAttr)) {
    const colonIdx = part.indexOf(':');
    if (colonIdx === -1) continue;
    const prop = part.slice(0, colonIdx).trim().toLowerCase();
    const value = part.slice(colonIdx + 1).trim();
    if (!ALLOWED_PROPERTIES.has(prop)) continue;
    if (!isSafeCssValue(value)) continue;
    safe.push(`${prop}: ${value}`);
  }
  return safe.join('; ');
}

/**
 * Match a `style` attribute with its value, quote-aware: handles double- and
 * single-quoted values, unquoted values, and does not stop at quotes that are
 * part of the value's content. Returns the raw value, where the attribute
 * match starts and ends, and where the value starts (for precise
 * replacement).
 */
function matchStyleAttr(html: string, start: number): { start: number; value: string; valueStart: number; end: number } | null {
  const re = /style\s*=\s*/gi;
  re.lastIndex = start;
  const m = re.exec(html);
  if (!m) return null;
  const eqEnd = m.index + m[0].length;
  const quote = html[eqEnd];
  if (quote === '"' || quote === "'") {
    // The matching closing quote — HTML attributes have no escape sequences,
    // so the first occurrence of the same quote terminates the value.
    const close = html.indexOf(quote, eqEnd + 1);
    if (close === -1) return null;
    return { start: m.index, value: html.slice(eqEnd + 1, close), valueStart: eqEnd + 1, end: close + 1 };
  }
  // Unquoted value: runs until whitespace or '>'.
  const closeMatch = /^[^\s>]*/.exec(html.slice(eqEnd));
  if (!closeMatch || !closeMatch[0]) return null;
  const value = closeMatch[0];
  return { start: m.index, value, valueStart: eqEnd, end: eqEnd + value.length };
}

/**
 * Parse a CSS color string into RGB.
 *
 * Supports `#rgb`, `#rrggbb`, `rgb(...)` / `rgba(...)` and a small set of
 * named colors. Returns null when the value cannot be parsed — callers then
 * leave the original value untouched rather than guessing.
 */
export function parseColor(value: string): { r: number; g: number; b: number } | null {
  const v = value.trim().toLowerCase();
  const hex = v.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = h.split('').map(c => c + c).join('');
    const num = parseInt(h, 16);
    return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
  }
  const rgb = v.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (rgb) return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]) };
  const NAMED: Record<string, string> = {
    white: '#ffffff', black: '#000000', red: '#ff0000', green: '#008000',
    blue: '#0000ff', gray: '#808080', grey: '#808080', silver: '#c0c0c0',
    maroon: '#800000', navy: '#000080', teal: '#008080', olive: '#808000',
    purple: '#800080', lime: '#00ff00', aqua: '#00ffff', cyan: '#00ffff',
    fuchsia: '#ff00ff', magenta: '#ff00ff', yellow: '#ffff00',
  };
  const named = NAMED[v];
  if (named) return parseColor(named);
  return null;
}

/** WCAG relative luminance of an RGB color (0 = black, 1 = white). */
function relativeLuminance(c: { r: number; g: number; b: number }): number {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
}

/** WCAG contrast ratio between two colors (1 = identical, 21 = black/white). */
export function contrastRatio(a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/** Minimum WCAG AA contrast for normal text. */
const MIN_CONTRAST = 4.5;

/**
 * Enforce readable table-header contrast in an HTML string.
 *
 * Pasted HTML (Word/Gmail/web) often carries inline styles like
 * `color:#ffffff;background-color:#d9d9d9` on `<th>` cells — white text on a
 * light grey background, which is invisible in the PDF. This rewrites the
 * foreground color of every `<th>` whose computed contrast against its
 * background falls below WCAG AA, picking black or white (whichever
 * contrasts more with the background) as the fallback.
 *
 * Intentional background colors are preserved — only the foreground color is
 * adjusted. When no background is specified the document's default light
 * header background is assumed; when no color is specified the inherited
 * dark text color is assumed. Unparseable colors are left untouched.
 */
export function sanitizeTableHeaderContrast(html: string): string {
  return html.replace(/<th\b[^>]*>/gi, tag => {
    const found = matchStyleAttr(tag, 0);
    if (!found) return tag;
    const declarations = splitDeclarations(decodeEntities(found.value));
    let color: string | null = null;
    let background: string | null = null;
    for (const decl of declarations) {
      const colon = decl.indexOf(':');
      if (colon === -1) continue;
      const prop = decl.slice(0, colon).trim().toLowerCase();
      const value = decl.slice(colon + 1).trim();
      if (prop === 'color' && !color) color = value;
      if (prop === 'background-color' && !background) background = value;
    }
    const bg = parseColor(background ?? '#f0f0f0');
    if (!bg) return tag;
    const fg = parseColor(color ?? '#1a1a1a');
    if (fg && contrastRatio(fg, bg) >= MIN_CONTRAST) return tag;

    // Rewrite the color declaration with a readable fallback; keep every
    // other declaration (and the background color) exactly as it was.
    const black = { r: 0, g: 0, b: 0 };
    const white = { r: 255, g: 255, b: 255 };
    const fallback = contrastRatio(black, bg) >= contrastRatio(white, bg) ? '#000000' : '#ffffff';
    const rewritten = declarations.map(decl => {
      const colon = decl.indexOf(':');
      if (colon === -1) return decl;
      const prop = decl.slice(0, colon).trim().toLowerCase();
      if (prop === 'color') return `color: ${fallback}`;
      return decl;
    });
    if (!color && !declarations.some(d => d.toLowerCase().startsWith('color'))) {
      rewritten.push(`color: ${fallback}`);
    }
    const clean = rewritten.join('; ');
    return tag.slice(0, found.start) + `style="${escapeAttrValue(clean)}"` + tag.slice(found.end);
  });
}

/**
 * Sanitize all inline `style` attributes in an HTML string.
 *
 * Uses a quote-aware scanner to find `style="..."` attributes (including
 * values that themselves contain quotes, e.g. `font-family: "Arial"`) and
 * replaces each with the sanitized version, HTML-escaping quotes on
 * re-emission. Non-style attributes are left untouched — the existing
 * rehype-sanitize pipeline handles tag-level sanitization separately.
 */
export function sanitizeHtmlStyles(html: string): string {
  let out = '';
  let cursor = 0;
  for (;;) {
    const found = matchStyleAttr(html, cursor);
    if (!found) {
      out += html.slice(cursor);
      break;
    }
    const clean = sanitizeInlineStyle(decodeEntities(found.value));
    if (clean) {
      // Replace the whole attribute (including the `style=` prefix) with a
      // single clean emission — slicing to valueStart would keep the original
      // `style="` and double the prefix.
      out += html.slice(cursor, found.start);
      out += `style="${escapeAttrValue(clean)}"`;
    } else {
      // Nothing safe remained — remove the entire style attribute,
      // including the `style=` prefix.
      out += html.slice(cursor, found.start);
    }
    cursor = found.end;
  }
  return out;
}
