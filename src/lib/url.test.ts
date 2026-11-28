import { describe, it, expect } from 'vitest';
import { safeHref, safeImgSrc } from './url';

describe('safeHref', () => {
  it('keeps http and https URLs unchanged', () => {
    expect(safeHref('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(safeHref('http://example.com')).toBe('http://example.com');
  });

  it('rejects every non-http protocol handler', () => {
    expect(safeHref('javascript:alert(1)')).toBeUndefined();
    expect(safeHref('JavaScript:alert(1)')).toBeUndefined();
    expect(safeHref('java\tscript:alert(1)')).toBeUndefined();
    expect(safeHref('java\nscript:alert(1)')).toBeUndefined();
    expect(safeHref('   javascript:alert(1)   ')).toBeUndefined();
    expect(safeHref('data:text/html,<script>x</script>')).toBeUndefined();
    expect(safeHref('vbscript:msgbox(1)')).toBeUndefined();
    expect(safeHref('file:///etc/passwd')).toBeUndefined();
    expect(safeHref('about:blank')).toBeUndefined();
  });

  it('strips control characters and trims valid http/https URLs', () => {
    expect(safeHref('  https://example.com/path  ')).toBe('https://example.com/path');
    expect(safeHref('https://example.com/path\n')).toBe('https://example.com/path');
  });

  it('rejects relative and protocol-relative URLs', () => {
    expect(safeHref('/some/path')).toBeUndefined();
    expect(safeHref('//evil.example/x')).toBeUndefined();
    expect(safeHref('example.com')).toBeUndefined();
  });

  it('rejects empty and nullish input', () => {
    expect(safeHref('')).toBeUndefined();
    expect(safeHref(null)).toBeUndefined();
    expect(safeHref(undefined)).toBeUndefined();
  });
});

describe('safeImgSrc', () => {
  it('keeps http and https image URLs', () => {
    expect(safeImgSrc('https://example.com/a.png')).toBe('https://example.com/a.png');
    expect(safeImgSrc('http://example.com/a.jpg')).toBe('http://example.com/a.jpg');
  });

  it('keeps data: image URLs (uploads and diagrams)', () => {
    expect(safeImgSrc('data:image/png;base64,iVBORw0KGgo=')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(safeImgSrc('data:image/svg+xml;base64,PHN2Zz4=')).toBe('data:image/svg+xml;base64,PHN2Zz4=');
  });

  it('rejects non-image data: URLs', () => {
    expect(safeImgSrc('data:text/html,<script>alert(1)</script>')).toBeUndefined();
    expect(safeImgSrc('data:application/javascript,alert(1)')).toBeUndefined();
  });

  it('rejects javascript: and other handlers', () => {
    expect(safeImgSrc('javascript:alert(1)')).toBeUndefined();
    expect(safeImgSrc('vbscript:alert(1)')).toBeUndefined();
  });

  it('rejects empty and undefined values', () => {
    expect(safeImgSrc('')).toBeUndefined();
    expect(safeImgSrc(undefined)).toBeUndefined();
    expect(safeImgSrc(null)).toBeUndefined();
  });
});
