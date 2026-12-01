/** Every user-facing Study string must have a Hindi translation (static scan). */
import { describe, expect, it, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { setLanguage, translate } from '../i18n';

const FILES = [
  'src/components/study/StudyView.tsx',
  'src/components/study/StudyParts.tsx',
  'src/lib/study/study.ts',
  'src/lib/study/pipeline.ts',
  'src/lib/study/pdfContract.ts',
];

function literals(): string[] {
  const out = new Set<string>();
  for (const f of FILES) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(/\b(?:tr|translate|t)\(\s*(?:[a-z]+\s*\?\s*)?'((?:[^'\\]|\\.)+)'(?:\s*:\s*'((?:[^'\\]|\\.)+)')?/g)) {
      out.add(m[1]);
      if (m[2]) out.add(m[2]);
    }
  }
  const study = readFileSync('src/lib/study/study.ts', 'utf8');
  const start = study.indexOf('const CODE_MESSAGES');
  for (const m of study.slice(start, study.indexOf('};', start)).matchAll(/:\s*'((?:[^'\\]|\\.)+)'/g)) out.add(m[1]);
  // Shown by the UI via tr(MANUAL_IMPORT_HINT), so the static tr('…') scan cannot see it.
  const hint = /MANUAL_IMPORT_HINT = '((?:[^'\\]|\\.)+)'/.exec(study);
  if (!hint) throw new Error('MANUAL_IMPORT_HINT not found');
  out.add(hint[1]);
  return [...out];
}

describe('Study Hindi strings', () => {
  afterEach(() => setLanguage('en'));
  it('found the strings to check', () => {
    expect(literals().length).toBeGreaterThan(80);
  });
  it('translates every Study string into Hindi', () => {
    setLanguage('hi');
    const missing = literals().filter((s) => translate(s) === s);
    expect(missing).toEqual([]);
  });
});
