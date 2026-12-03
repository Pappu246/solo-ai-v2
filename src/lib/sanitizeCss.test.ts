import { describe, it, expect } from 'vitest';
import { sanitizeInlineStyle, sanitizeHtmlStyles, sanitizeTableHeaderContrast, parseColor, contrastRatio } from './sanitizeCss';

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

describe('quote-aware style parsing', () => {
  it('preserves quoted font-family values intact', () => {
    const result = sanitizeInlineStyle('font-family: "Arial", sans-serif');
    expect(result).toContain('font-family: "Arial", sans-serif');
  });

  it('preserves single-quoted font-family values', () => {
    const result = sanitizeInlineStyle("font-family: 'Georgia', serif");
    expect(result).toContain("font-family: 'Georgia', serif");
  });

  it('does not split a declaration on a semicolon inside quotes', () => {
    const result = sanitizeInlineStyle('font-family: "a;b", serif; color: red');
    expect(result).toContain('font-family: "a;b", serif');
    expect(result).toContain('color: red');
  });

  it('keeps quoted font-family through HTML sanitization with proper escaping', () => {
    const html = "<p style='font-family: \"Arial\", sans-serif; color: red'>X</p>";
    const result = sanitizeHtmlStyles(html);
    expect(result).toContain('font-family: &quot;Arial&quot;, sans-serif');
    expect(result).toContain('color: red');
  });

  it('decodes &quot; entities in values before validating', () => {
    const html = '<p style="font-family: &quot;Arial&quot;, sans-serif">X</p>';
    const result = sanitizeHtmlStyles(html);
    expect(result).toContain('font-family: &quot;Arial&quot;, sans-serif');
  });

  it('handles single-quoted attribute values containing double quotes', () => {
    const html = "<p style='font-family: \"Arial\", sans-serif'>X</p>";
    const result = sanitizeHtmlStyles(html);
    expect(result).toContain('font-family: &quot;Arial&quot;, sans-serif');
  });

  it('still rejects dangerous values that use quotes', () => {
    const result = sanitizeInlineStyle('background: url("https://evil.com")');
    expect(result).toBe('');
    const html = '<p style="background: url(&quot;https://evil.com&quot;)">X</p>';
    expect(sanitizeHtmlStyles(html)).not.toContain('url');
  });

  it('preserves safe values alongside quoted font families', () => {
    const html = "<p style='font-family: \"Arial\", sans-serif; font-size: 14px; color: #333'>X</p>";
    const result = sanitizeHtmlStyles(html);
    expect(result).toContain('font-family: &quot;Arial&quot;, sans-serif');
    expect(result).toContain('font-size: 14px');
    expect(result).toContain('color: #333');
  });

  it('removes the style attribute entirely when nothing safe remains', () => {
    const html = '<p style="background: url(evil)">X</p>';
    const result = sanitizeHtmlStyles(html);
    expect(result).not.toContain('style=');
    expect(result).toContain('>X</p>');
  });

  it('does not truncate at the first quote inside a multi-property value', () => {
    // A naive regex would capture only `font-family: ` and drop the rest.
    const html = "<p style='font-family: \"Arial\", sans-serif; text-align: center'>X</p>";
    const result = sanitizeHtmlStyles(html);
    expect(result).toContain('text-align: center');
  });
});

describe('parseColor', () => {
  it('parses hex colors (3 and 6 digits)', () => {
    expect(parseColor('#fff')).toEqual({ r: 255, g: 255, b: 255 });
    expect(parseColor('#000000')).toEqual({ r: 0, g: 0, b: 0 });
    expect(parseColor('#d9d9d9')).toEqual({ r: 217, g: 217, b: 217 });
  });

  it('parses rgb() and rgba()', () => {
    expect(parseColor('rgb(255, 0, 0)')).toEqual({ r: 255, g: 0, b: 0 });
    expect(parseColor('rgba(0, 0, 0, 0.5)')).toEqual({ r: 0, g: 0, b: 0 });
  });

  it('parses common named colors', () => {
    expect(parseColor('white')).toEqual({ r: 255, g: 255, b: 255 });
    expect(parseColor('BLACK')).toEqual({ r: 0, g: 0, b: 0 });
  });

  it('returns null for unparseable values', () => {
    expect(parseColor('not-a-color')).toBeNull();
    expect(parseColor('#12')).toBeNull();
    expect(parseColor('')).toBeNull();
  });
});

describe('contrastRatio', () => {
  it('is 21 for black vs white and 1 for identical colors', () => {
    expect(contrastRatio({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 })).toBeCloseTo(21, 1);
    expect(contrastRatio({ r: 128, g: 128, b: 128 }, { r: 128, g: 128, b: 128 })).toBeCloseTo(1, 5);
  });
});

describe('sanitizeTableHeaderContrast', () => {
  it('replaces invisible white-on-light-grey header text with black', () => {
    const html = '<th style="color: #ffffff; background-color: #d9d9d9;">H</th>';
    const result = sanitizeTableHeaderContrast(html);
    expect(result).toContain('color: #000000');
    expect(result).toContain('background-color: #d9d9d9');
  });

  it('keeps readable header colors unchanged', () => {
    const html = '<th style="color: #1a1a1a; background-color: #d9d9d9;">H</th>';
    const result = sanitizeTableHeaderContrast(html);
    expect(result).toContain('color: #1a1a1a');
  });

  it('keeps white text on a dark background (intentional contrast)', () => {
    const html = '<th style="color: #ffffff; background-color: #1e3a8a;">H</th>';
    const result = sanitizeTableHeaderContrast(html);
    expect(result).toContain('color: #ffffff');
    expect(result).toContain('background-color: #1e3a8a');
  });

  it('adds a fallback color when only a light background is set', () => {
    const html = '<th style="background-color: #f0f0f0;">H</th>';
    const result = sanitizeTableHeaderContrast(html);
    // No explicit color → inherited dark text is fine on light bg: unchanged.
    expect(result).toContain('background-color: #f0f0f0');
  });

  it('adds a dark fallback when a dark background has no explicit color', () => {
    const html = '<th style="background-color: #1e3a8a;">H</th>';
    const result = sanitizeTableHeaderContrast(html);
    expect(result).toContain('color: #ffffff');
    expect(result).toContain('background-color: #1e3a8a');
  });

  it('preserves other declarations and leaves non-th tags alone', () => {
    const html = '<th style="color: #ffffff; background-color: #d9d9d9; font-weight: 600;">H</th><td style="color: #ffffff; background-color: #d9d9d9;">c</td>';
    const result = sanitizeTableHeaderContrast(html);
    expect(result).toContain('color: #000000');
    expect(result).toContain('font-weight: 600');
    // td is untouched — the fix is header-only.
    expect(result).toContain('<td style="color: #ffffff; background-color: #d9d9d9;">c</td>');
  });

  it('leaves th without a style attribute untouched', () => {
    const html = '<th>H</th>';
    expect(sanitizeTableHeaderContrast(html)).toBe(html);
  });
});

describe('text indentation preservation', () => {
  it('keeps text-indent when sanitizing pasted inline styles', () => {
    expect(sanitizeInlineStyle('text-indent: 24px')).toBe('text-indent: 24px');
    expect(sanitizeHtmlStyles('<p style="text-indent: 24px">Indented</p>')).toContain('text-indent: 24px');
  });
});
