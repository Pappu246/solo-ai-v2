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
