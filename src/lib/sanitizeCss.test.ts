import { describe, it, expect } from 'vitest';
import { sanitizeInlineStyle, sanitizeHtmlStyles } from './sanitizeCss';

describe('sanitizeInlineStyle', () => {
  it('keeps safe typography properties', () => {
    const input = 'font-size: 14px; color: #ff0000; font-weight: bold';
    const result = sanitizeInlineStyle(input);
    expect(result).toContain('font-size: 14px');
    expect(result).toContain('color: #ff0000');
    expect(result).toContain('font-weight: bold');
  });

  it('keeps text-align and line-height', () => {
    const result = sanitizeInlineStyle('text-align: center; line-height: 1.5');
    expect(result).toContain('text-align: center');
    expect(result).toContain('line-height: 1.5');
  });

  it('keeps margin, padding, border', () => {
    const result = sanitizeInlineStyle('margin: 5px; padding: 10px; border: 1px solid #000');
    expect(result).toContain('margin: 5px');
    expect(result).toContain('padding: 10px');
    expect(result).toContain('border: 1px solid #000');
  });

  it('rejects url() values', () => {
    const result = sanitizeInlineStyle('background: url("https://evil.com")');
    expect(result).not.toContain('url');
  });

  it('rejects expression() values', () => {
    const result = sanitizeInlineStyle('width: expression(alert(1))');
    expect(result).not.toContain('expression');
  });

  it('rejects @import', () => {
    const result = sanitizeInlineStyle('font-family: @import url(evil.css)');
    expect(result).not.toContain('@import');
  });

  it('rejects !important', () => {
    const result = sanitizeInlineStyle('color: red !important');
    expect(result).not.toContain('!important');
  });

  it('rejects CSS variables', () => {
    const result = sanitizeInlineStyle('color: var(--xss)');
    expect(result).not.toContain('var(');
  });

  it('rejects javascript: URLs', () => {
    const result = sanitizeInlineStyle('background: javascript:alert(1)');
    expect(result).not.toContain('javascript:');
  });

  it('rejects data: URLs', () => {
    const result = sanitizeInlineStyle('background: data:text/html,<script>');
    expect(result).not.toContain('data:');
  });

  it('rejects backslash obfuscation', () => {
    const result = sanitizeInlineStyle('color: red\\; background: url(evil)');
    expect(result).not.toContain('\\');
  });

  it('rejects semicolons in values', () => {
    const result = sanitizeInlineStyle('color: red; background-color: blue');
    // Both should be parsed as separate properties
    expect(result).toContain('color: red');
    expect(result).toContain('background-color: blue');
  });

  it('rejects unsupported properties', () => {
    const result = sanitizeInlineStyle('position: absolute; top: 0; left: 0');
    expect(result).toBe('');
  });

  it('returns empty string for empty input', () => {
    expect(sanitizeInlineStyle('')).toBe('');
    expect(sanitizeInlineStyle('   ')).toBe('');
  });

  it('strips everything when no safe properties remain', () => {
    const result = sanitizeInlineStyle('position: fixed; z-index: 9999; overflow: hidden');
    expect(result).toBe('');
  });
});

describe('sanitizeHtmlStyles', () => {
  it('sanitizes style attributes in HTML', () => {
    const html = '<p style="font-size: 14px; position: absolute">Hello</p>';
    const result = sanitizeHtmlStyles(html);
    expect(result).toContain('style="font-size: 14px"');
    expect(result).not.toContain('position');
  });

  it('handles single-quoted style attributes', () => {
    const html = "<p style='color: red; url(evil)'>Hello</p>";
    const result = sanitizeHtmlStyles(html);
    expect(result).toContain('style="color: red"');
    expect(result).not.toContain('url');
  });

  it('removes style attribute when nothing safe remains', () => {
    const html = '<p style="position: absolute">Hello</p>';
    const result = sanitizeHtmlStyles(html);
    expect(result).not.toContain('style=');
  });

  it('preserves non-style attributes', () => {
    const html = '<p class="foo" id="bar" style="color: blue">Text</p>';
    const result = sanitizeHtmlStyles(html);
    expect(result).toContain('class="foo"');
    expect(result).toContain('id="bar"');
    expect(result).toContain('style="color: blue"');
  });

  it('handles multiple style attributes in one HTML string', () => {
    const html = '<p style="color: red">A</p><div style="font-size: 12px">B</div>';
    const result = sanitizeHtmlStyles(html);
    expect(result).toContain('style="color: red"');
    expect(result).toContain('style="font-size: 12px"');
  });

  it('strips dangerous CSS from multiple properties', () => {
    const html = '<p style="background: url(evil); color: red; expression(alert(1))">X</p>';
    const result = sanitizeHtmlStyles(html);
    expect(result).toContain('color: red');
    expect(result).not.toContain('url');
    expect(result).not.toContain('expression');
  });
});
