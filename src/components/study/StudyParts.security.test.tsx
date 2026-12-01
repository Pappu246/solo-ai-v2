/**
 * Sink-level evidence for the CodeQL "incomplete multi-character sanitization"
 * findings on the caption cleaner (alerts #22/#23 on PR #159).
 *
 * Caption text is plain text: it flows transcript → model prompt → notes, and
 * notes reach the DOM only as React text nodes or through this `Markdown`
 * component (the single `dangerouslySetInnerHTML` in Study). The cleaner is not
 * the security boundary — this renderer is. These tests run the REAL renderer
 * (react-markdown without rehype-raw, safeHref, KaTeX with trust off) on the
 * kind of text a hostile caption or a model echo could produce, and assert that
 * nothing executable reaches the document.
 */
import { describe, expect, it } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { Markdown } from './StudyParts';

const HOSTILE = [
  '<script>window.__pwned = 1</script>',
  '<img src=x onerror="window.__pwned = 2">',
  '<scr<b>ipt>window.__pwned = 3</scr</b>ipt>',
  '&lt;script&gt;window.__pwned = 4&lt;/script&gt;',
  '[click me](javascript:window.__pwned=5)',
  '![x](javascript:window.__pwned=6)',
  '<iframe src="javascript:window.__pwned=7"></iframe>',
  '<a href="javascript:window.__pwned=8">raw link</a>',
  '$\\href{javascript:window.__pwned=9}{math link}$',
  'Real maths stays: if a < b and x<5 then y > 2',
].join('\n\n');

async function renderHostile() {
  const { container } = render(<Markdown text={HOSTILE} />);
  // Wait for the async renderer to replace the plain-text fallback.
  await waitFor(() => expect(container.querySelector('p')).not.toBeNull(), { timeout: 5000 });
  return container;
}

describe('Study notes renderer (the only HTML sink for transcript-derived text)', () => {
  it('renders no script, iframe, event handler or raw HTML element from notes text', async () => {
    const container = await renderHostile();
    expect(container.querySelector('script, iframe, object, embed')).toBeNull();
    for (const el of container.querySelectorAll('*')) {
      for (const attr of el.getAttributeNames()) expect(attr.startsWith('on'), `${el.tagName} has ${attr}`).toBe(false);
    }
    // Raw HTML is shown as text, never parsed into elements.
    expect(container.querySelector('img[src="x"]')).toBeNull();
    expect(container.textContent).toContain('<script>');
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  }, 15000);

  it('never emits a javascript: URL in any href or src', async () => {
    const container = await renderHostile();
    for (const el of container.querySelectorAll('[href], [src]')) {
      const url = (el.getAttribute('href') ?? el.getAttribute('src') ?? '').trim().toLowerCase();
      expect(url.startsWith('javascript:'), `${el.tagName} ${url}`).toBe(false);
    }
  }, 15000);

  it('keeps real comparisons as visible text', async () => {
    const container = await renderHostile();
    expect(container.textContent).toContain('if a < b and x<5 then y > 2');
  }, 15000);
});
