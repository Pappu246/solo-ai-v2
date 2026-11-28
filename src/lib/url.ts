/**
 * Guard for URLs that become clickable anchor targets.
 *
 * Link data arrives from several places — live SSE events, rows loaded from
 * `messages.images` / `messages.web_sources`, and provider-normalised search
 * results. React does not block `javascript:`/`data:` URLs in `href` (it only
 * warns in development), so anything rendered as a link goes through here and
 * only `http:`/`https:` survives. An unsafe value renders as an anchor with no
 * href (visible, not clickable) rather than as a live protocol handler.
 *
 * Relative and protocol-relative URLs are rejected too: this app only ever
 * links to absolute provider URLs, and `//host` would inherit the page scheme.
 */
export function safeHref(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  // Strip control characters (0x00-0x1F, 0x7F-0x9F) and trim surrounding whitespace
  // eslint-disable-next-line no-control-regex
  const sanitized = url.replace(/[\x00-\x1F\x7F-\x9F]/g, '').trim();
  if (!sanitized) return undefined;
  try {
    const parsed = new URL(sanitized);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? sanitized : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Like `safeHref`, but for `<img src>`: in addition to `http:`/`https:` it also
 * allows `data:` image URLs. Images are inserted into documents as data URLs
 * (uploads, rendered diagrams), so rejecting them would silently drop every
 * locally-added image. Only image MIME types are accepted — a `data:text/html`
 * URL is still refused.
 */
export function safeImgSrc(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  // eslint-disable-next-line no-control-regex
  const sanitized = url.replace(/[\x00-\x1F\x7F-\x9F]/g, '').trim();
  if (!sanitized) return undefined;
  try {
    const parsed = new URL(sanitized);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return sanitized;
    if (parsed.protocol === 'data:' && /^image\/(png|jpeg|webp|gif|svg\+xml);/i.test(sanitized.slice('data:'.length))) {
      return sanitized;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
