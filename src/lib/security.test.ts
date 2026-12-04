import { describe, it, expect } from 'vitest';
import { renderMarkdownToHtml } from './exportPdf';

/**
 * Security regression tests for pasted/malicious HTML content.
 * Ensures the pipeline (rehype-raw → rehype-sanitize → rehype-katex)
 * strips all executable and dangerous content before rendering.
 */

describe('Security: malicious pasted HTML', () => {
  it('strips <script> tags entirely', async () => {
    const html = await renderMarkdownToHtml('<p>Hello</p><script>alert(1)</script><p>World</p>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('alert(1)');
    expect(html).toContain('Hello');
    expect(html).toContain('World');
  });

  it('strips onerror handlers', async () => {
    const html = await renderMarkdownToHtml('<img src="x" onerror="alert(1)">');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('alert(1)');
  });

  it('strips onclick handlers', async () => {
    const html = await renderMarkdownToHtml('<p onclick="alert(1)">Click me</p>');
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('alert(1)');
    expect(html).toContain('Click me');
  });

  it('strips javascript: URLs in href', async () => {
    const html = await renderMarkdownToHtml('<a href="javascript:alert(1)">link</a>');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('alert(1)');
  });

  it('strips javascript: URLs in src', async () => {
    const html = await renderMarkdownToHtml('<img src="javascript:alert(1)" alt="x">');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('alert(1)');
  });

  it('strips data:text/html URLs', async () => {
    const html = await renderMarkdownToHtml('<a href="data:text/html,<script>alert(1)</script>">x</a>');
    expect(html).not.toContain('data:text/html');
    expect(html).not.toContain('alert(1)');
  });

  it('strips onload handlers', async () => {
    const html = await renderMarkdownToHtml('<body onload="alert(1)"><p>Hi</p></body>');
    expect(html).not.toContain('onload');
    expect(html).not.toContain('alert(1)');
  });

  it('strips onmouseover handlers', async () => {
    const html = await renderMarkdownToHtml('<span onmouseover="alert(1)">hover</span>');
    expect(html).not.toContain('onmouseover');
    expect(html).not.toContain('alert(1)');
    expect(html).toContain('hover');
  });

  it('strips <iframe> tags', async () => {
    const html = await renderMarkdownToHtml('<iframe src="https://evil.com"></iframe><p>Safe</p>');
    expect(html).not.toContain('<iframe');
    expect(html).toContain('Safe');
  });

  it('strips <object> tags', async () => {
    const html = await renderMarkdownToHtml('<object data="https://evil.com"></object><p>Safe</p>');
    expect(html).not.toContain('<object');
    expect(html).toContain('Safe');
  });

  it('strips <embed> tags', async () => {
    const html = await renderMarkdownToHtml('<embed src="https://evil.com"><p>Safe</p>');
    expect(html).not.toContain('<embed');
    expect(html).toContain('Safe');
  });

  it('strips <form> tags', async () => {
    const html = await renderMarkdownToHtml('<form action="/steal"><input name="pw"></form><p>Safe</p>');
    expect(html).not.toContain('<form');
    expect(html).not.toContain('<input');
    expect(html).toContain('Safe');
  });

  it('strips dangerous SVG with script', async () => {
    const html = await renderMarkdownToHtml(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg><p>Safe</p>',
    );
    expect(html).not.toContain('<script');
    expect(html).not.toContain('alert(1)');
    expect(html).toContain('Safe');
  });

  it('strips <style> tag content', async () => {
    const html = await renderMarkdownToHtml('<style>body{background:url(evil)}</style><p>Safe</p>');
    expect(html).not.toContain('<style');
    expect(html).not.toContain('url(evil)');
    expect(html).toContain('Safe');
  });

  it('strips <meta> refresh redirects', async () => {
    const html = await renderMarkdownToHtml('<meta http-equiv="refresh" content="0;url=https://evil.com"><p>Safe</p>');
    expect(html).not.toContain('<meta');
    expect(html).not.toContain('refresh');
    expect(html).toContain('Safe');
  });

  it('preserves safe content alongside malicious content', async () => {
    const html = await renderMarkdownToHtml(
      '<script>alert(1)</script><h2>Safe Heading</h2><p onclick="x()">Safe text with <strong>bold</strong></p>',
    );
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onclick');
    expect(html).toContain('<h2>');
    expect(html).toContain('Safe Heading');
    expect(html).toContain('<strong>');
    expect(html).toContain('bold');
  });

  it('strips CSS expression() in style attributes', async () => {
    const html = await renderMarkdownToHtml('<p style="width: expression(alert(1))">text</p>');
    expect(html).not.toContain('expression');
    expect(html).not.toContain('alert(1)');
  });

  it('strips url() in CSS', async () => {
    const html = await renderMarkdownToHtml('<p style="background: url(https://evil.com)">text</p>');
    expect(html).not.toContain('url(https://evil.com)');
  });

  it('strips <base> tag for hijacking', async () => {
    const html = await renderMarkdownToHtml('<base href="https://evil.com/"><p>Safe</p>');
    expect(html).not.toContain('<base');
    expect(html).toContain('Safe');
  });

  it('strips <link> injection', async () => {
    const html = await renderMarkdownToHtml('<link rel="stylesheet" href="https://evil.com/x.css"><p>Safe</p>');
    expect(html).not.toContain('<link');
    expect(html).toContain('Safe');
  });
});
