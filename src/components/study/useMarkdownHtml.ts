import { useEffect, useState } from 'react';
import { renderMarkdownToHtml } from '../../lib/exportPdf';

/** Render markdown (+ KaTeX) asynchronously; react-markdown + katex are lazy. */
export function useMarkdownHtml(markdown: string): string {
  const [html, setHtml] = useState('');
  useEffect(() => {
    let active = true;
    setHtml('');
    if (!markdown.trim()) return;
    renderMarkdownToHtml(markdown)
      .then((h) => { if (active) setHtml(h); })
      .catch(() => { if (active) setHtml(''); });
    return () => { active = false; };
  }, [markdown]);
  return html;
}

export const PROSE = 'text-sm text-fg-muted [&_a]:text-accent [&_a]:underline [&_code]:bg-surface-2 [&_code]:rounded [&_code]:px-1 [&_pre]:bg-surface-2 [&_pre]:rounded-md [&_pre]:p-3 [&_pre]:overflow-x-auto [&_strong]:text-fg [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-0.5 [&_p]:my-1 [&_.katex-display]:overflow-x-auto [&_.katex-display]:py-1';

