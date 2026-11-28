/**
 * Safe CSS sanitization for pasted HTML.
 *
 * When users paste rich HTML from ChatGPT/Claude/web, inline `style`
 * attributes carry typography information (font-size, color, etc.) that
 * should be preserved. However, arbitrary CSS is an XSS vector: `url()`,
 * `expression()`, `@import`, and CSS variable injection can execute scripts
 * or load unsafe resources.
 *
 * This module provide an allow-list based sanitizer that:
 *   1. Only permits a fixed set of safe CSS properties.
 *   2. Validates each value against strict patterns (no `url()`, `expression()`,
 *      `@import`, `!important`, CSS variables, or unsafe protocols).
 *   3. Returns a cleaned style string suitable for inline `style` attributes.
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
  // Reject semicolons (would break out of the style attribute).
  if (v.includes(';')) return false;
  return true;
}

/**
 * Sanitize an inline `style="..."` attribute value.
 *
 * Parses the style string into property: value pairs, keeps only allowed
 * properties with safe values, and returns a clean string. Returns '' if
 * nothing safe remains.
 */
export function sanitizeInlineStyle(styleAttr: string): string {
  if (!styleAttr) return '';
  const parts = styleAttr.split(';');
  const safe: string[] = [];
  for (const part of parts) {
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
 * Sanitize all inline `style` attributes in an HTML string.
 *
 * Uses a regex to find `style="..."` attributes and replaces each with the
 * sanitized version. Non-style attributes are left untouched — the existing
 * rehype-sanitize pipeline handles tag-level sanitization separately.
 */
export function sanitizeHtmlStyles(html: string): string {
  return html.replace(
    /style\s*=\s*("([^"]*)"|'([^']*)')/gi,
    (_match, _full, doubleVal: string | undefined, singleVal: string | undefined) => {
      const raw = doubleVal !== undefined ? doubleVal : singleVal || '';
      const clean = sanitizeInlineStyle(raw);
      return clean ? `style="${clean}"` : '';
    },
  );
}
