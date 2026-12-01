import { describe, expect, it } from 'vitest';
import {
  captionsEndEarly, computeCoverage, dedupeStrings, fallbackSynthesis, guideFromLegacyPack, isValidQuestion,
  mergeChunkNotes, normalizeText, roundRobin, similarity,
} from './merge';
import type { ChunkNotes, ChunkState } from './types';

function notes(overrides: Partial<ChunkNotes> = {}): ChunkNotes {
  return {
    summary: '', sections: [], definitions: [], keyConcepts: [], facts: [], formulas: [], quiz: [], flashcards: [],
    ...overrides,
  };
}

function q(question: string, answerIndex = 0, timestamp: number | null = null) {
  return { question, options: ['alpha', 'beta', 'gamma', 'delta'], answerIndex, explanation: `because ${question}`, timestamp };
}

const done = (index: number, n: ChunkNotes) => ({ index, status: 'done' as const, notes: n });

describe('text similarity', () => {
  it('normalizes punctuation, case and Devanagari safely', () => {
    expect(normalizeText('  Newton’s  Second LAW!! ')).toBe('newton s second law');
    expect(normalizeText('प्रकाश-संश्लेषण।')).toBe('प्रकाश संश्लेषण');
  });

  it('scores near-duplicates high and distinct ideas low', () => {
    expect(similarity('Force equals mass times acceleration', 'force equals mass times acceleration.')).toBe(1);
    expect(similarity('The mitochondria is the powerhouse of the cell', 'Mitochondria are the powerhouse of the cell')).toBeGreaterThan(0.6);
    expect(similarity('Photosynthesis needs sunlight', 'Newton described gravity')).toBeLessThan(0.2);
  });

  it('dedupes strings but keeps the more detailed wording', () => {
    expect(dedupeStrings(['Energy is conserved', 'energy is conserved.', 'Energy is conserved in a closed system at all times'], 0.8))
      .toEqual(['Energy is conserved in a closed system at all times']);
    expect(dedupeStrings(['Ohm law', 'Kirchhoff law'])).toHaveLength(2);
  });
});

describe('quiz validation', () => {
  it('rejects out-of-range, non-integer and missing answer indexes', () => {
    expect(isValidQuestion(q('ok', 3))).toBe(true);
    expect(isValidQuestion(q('bad', 4))).toBe(false);
    expect(isValidQuestion(q('bad', -1))).toBe(false);
    expect(isValidQuestion({ ...q('bad'), answerIndex: 1.5 })).toBe(false);
    expect(isValidQuestion({ ...q('bad'), answerIndex: '1' })).toBe(false);
    expect(isValidQuestion({ ...q('bad'), answerIndex: undefined })).toBe(false);
    expect(isValidQuestion({ ...q('bad'), options: ['only one'] })).toBe(false);
  });
});

describe('mergeChunkNotes', () => {
  it('keeps sections in transcript order regardless of completion order', () => {
    const merged = mergeChunkNotes({
      chunks: [
        done(1, notes({ sections: [{ heading: 'Second topic', timestamp: 600, points: ['b'], explanation: null, examples: [] }] })),
        done(0, notes({ sections: [{ heading: 'First topic', timestamp: 0, points: ['a'], explanation: null, examples: [] }] })),
      ],
    });
    expect(merged.sections.map((s) => s.heading)).toEqual(['First topic', 'Second topic']);
    expect(merged.sections[0].id).toBe('s-0-0');
  });

  it('merges a section repeated across a chunk boundary (overlap) without losing points', () => {
    const merged = mergeChunkNotes({
      chunks: [
        done(0, notes({ sections: [
          { heading: 'Intro', timestamp: 0, points: ['x'], explanation: null, examples: [] },
          { heading: 'Ohm’s law', timestamp: 480, points: ['V = IR relates voltage, current and resistance'], explanation: null, examples: [] },
        ] })),
        done(1, notes({ sections: [
          { heading: "Ohm's Law", timestamp: 495, points: ['V = IR relates voltage, current and resistance.', 'Resistance is measured in ohms'], explanation: 'AI note', examples: ['A 2 ohm resistor'] },
          { heading: 'Power', timestamp: 700, points: ['P = VI'], explanation: null, examples: [] },
        ] })),
      ],
    });
    expect(merged.sections.map((s) => s.heading)).toEqual(['Intro', 'Ohm’s law', 'Power']);
    const ohm = merged.sections[1];
    expect(ohm.points).toEqual(['V = IR relates voltage, current and resistance.', 'Resistance is measured in ohms']);
    expect(ohm.timestamp).toBe(480);
    expect(ohm.chunkIndexes).toEqual([0, 1]);
    expect(ohm.examples).toEqual(['A 2 ohm resistor']);
    expect(ohm.explanation).toBe('AI note');
  });

  it('does not merge same-named sections from non-adjacent chunks', () => {
    const s = (heading: string, ts: number) => ({ heading, timestamp: ts, points: [`${heading} at ${ts}`], explanation: null, examples: [] });
    const merged = mergeChunkNotes({ chunks: [done(0, notes({ sections: [s('Summary', 0)] })), done(2, notes({ sections: [s('Summary', 1200)] }))] });
    expect(merged.sections).toHaveLength(2);
  });

  it('dedupes definitions, concepts, facts and formulas but keeps every unique concept', () => {
    const merged = mergeChunkNotes({
      chunks: [
        done(0, notes({
          definitions: [{ term: 'Velocity', definition: 'speed with direction', timestamp: 30 }],
          keyConcepts: [{ text: 'Inertia', timestamp: 40 }, { text: 'Momentum is conserved', timestamp: 50 }],
          facts: [{ text: 'Light travels at 3e8 m/s', timestamp: 60 }],
          formulas: [{ latex: 'F = ma', meaning: 'Newton II', timestamp: 70 }],
        })),
        done(1, notes({
          definitions: [{ term: 'velocity', definition: 'the rate of change of displacement, i.e. speed with a direction', timestamp: 500 }, { term: 'Acceleration', definition: 'rate of change of velocity', timestamp: 520 }],
          keyConcepts: [{ text: 'inertia', timestamp: 530 }, { text: 'Friction opposes motion', timestamp: 540 }],
          facts: [{ text: 'light travels at 3e8 m/s.', timestamp: 550 }],
          formulas: [{ latex: 'F=ma', meaning: "Newton's second law of motion", timestamp: 560 }, { latex: 'p = mv', meaning: 'momentum', timestamp: 570 }],
        })),
      ],
    });
    expect(merged.definitions.map((d) => d.term)).toEqual(['velocity', 'Acceleration']);
    expect(merged.definitions[0].definition).toMatch(/displacement/); // more detailed wording kept
    expect(merged.definitions[0].timestamp).toBe(30); // earliest timestamp kept
    expect(merged.keyConcepts.map((c) => c.text)).toEqual(['Inertia', 'Momentum is conserved', 'Friction opposes motion']);
    expect(merged.facts).toHaveLength(1);
    expect(merged.formulas.map((f) => f.latex)).toEqual(['F=ma', 'p = mv']);
    expect(merged.formulas[0].timestamp).toBe(70);
  });

  it('builds the quiz from every part of the transcript (round-robin), dropping invalid questions', () => {
    const chunks = Array.from({ length: 6 }, (_, c) => done(c, notes({
      quiz: [...Array.from({ length: 8 }, (_, i) => q(`Chunk ${c} question number ${i} about topic${c}x${i}`, i % 4, c * 600 + i)), { ...q(`invalid ${c}`), answerIndex: 9 }],
      flashcards: Array.from({ length: 8 }, (_, i) => ({ front: `Card ${c}-${i} term${c}y${i}`, back: `back ${i}`, timestamp: c * 600 })),
    })));
    const merged = mergeChunkNotes({ chunks });
    expect(merged.quiz.length).toBe(18); // 6 chunks × 3, capped at 40
    const perChunk = new Map<number, number>();
    for (const item of merged.quiz) perChunk.set(item.chunkIndex!, (perChunk.get(item.chunkIndex!) ?? 0) + 1);
    expect([...perChunk.keys()].sort()).toEqual([0, 1, 2, 3, 4, 5]);
    expect([...perChunk.values()].every((n) => n === 3)).toBe(true);
    expect(merged.quiz.some((x) => x.question.startsWith('invalid'))).toBe(false);
    expect(merged.quiz.every((x) => isValidQuestion(x))).toBe(true);
    expect(merged.flashcards.length).toBe(24);
    expect(new Set(merged.flashcards.map((c) => c.chunkIndex)).size).toBe(6);
  });

  it('removes duplicate questions asked in overlapping chunks', () => {
    const merged = mergeChunkNotes({ chunks: [
      done(0, notes({ quiz: [q('What does Ohm’s law relate?', 1, 480)] })),
      done(1, notes({ quiz: [q("What does Ohm's law relate", 1, 495)] })),
    ] });
    expect(merged.quiz).toHaveLength(1);
    expect(merged.quiz[0].timestamp).toBe(480);
  });

  it('ignores failed chunks', () => {
    const merged = mergeChunkNotes({ chunks: [
      done(0, notes({ sections: [{ heading: 'A', timestamp: 0, points: ['a'], explanation: null, examples: [] }] })),
      { index: 1, status: 'failed' },
    ] });
    expect(merged.sections).toHaveLength(1);
  });

  it('roundRobin keeps transcript order', () => {
    const items = [{ chunkIndex: 1, v: 'b1' }, { chunkIndex: 0, v: 'a1' }, { chunkIndex: 0, v: 'a2' }, { chunkIndex: 1, v: 'b2' }];
    expect(roundRobin(items, 3).map((i) => i.v)).toEqual(['a1', 'a2', 'b1']);
  });

  it('fallback synthesis uses only existing notes', () => {
    const merged = mergeChunkNotes({ chunks: [done(0, notes({ summary: 'Part one.', keyConcepts: [{ text: 'Inertia', timestamp: 1 }], sections: [{ heading: 'Intro', timestamp: 0, points: ['p'], explanation: null, examples: [] }] }))] });
    const f = fallbackSynthesis(merged, 'Physics');
    expect(f).toEqual({ title: 'Physics', mainTopic: '', overview: 'Part one.', revisionSummary: ['Inertia', 'Intro'] });
  });
});

describe('computeCoverage', () => {
  const plan = {
    source: 'youtube' as const, timed: true, totalSegments: 300, omitted: [], transcriptStart: 0, transcriptEnd: 1200,
    durationSeconds: 1210, track: { language: 'en', kind: 'manual' as const, format: null },
  };
  const chunk = (index: number, status: ChunkState['status']): ChunkState => ({ index, start: index * 400, end: index * 400 + 400, segments: 100, contextLines: 0, status });

  it('is complete only when every segment was processed', () => {
    const c = computeCoverage(plan, [chunk(0, 'done'), chunk(1, 'done'), chunk(2, 'done')]);
    expect(c.status).toBe('complete');
    expect(c.processedSegments).toBe(300);
    expect(c.missingRanges).toEqual([]);
  });

  it('is partial and lists the exact missing range when a chunk failed', () => {
    const c = computeCoverage(plan, [chunk(0, 'done'), { ...chunk(1, 'failed'), error: 'busy' }, chunk(2, 'done')]);
    expect(c.status).toBe('partial');
    expect(c.processedSegments).toBe(200);
    expect(c.missingRanges).toEqual([{ start: 400, end: 800, segments: 100, reason: 'failed' }]);
    expect(c.failedChunks[0]).toMatchObject({ index: 1, error: 'busy' });
  });

  it('is partial when the server omitted segments past its chunk limit, even if all chunks succeeded', () => {
    const c = computeCoverage({ ...plan, totalSegments: 350, omitted: [{ start: 1200, end: 1400, segments: 50 }] }, [chunk(0, 'done'), chunk(1, 'done'), chunk(2, 'done')]);
    expect(c.status).toBe('partial');
    expect(c.missingRanges).toEqual([{ start: 1200, end: 1400, segments: 50, reason: 'limit' }]);
  });

  it('flags captions that stop long before the video ends', () => {
    const c = computeCoverage({ ...plan, durationSeconds: 3600 }, [chunk(0, 'done'), chunk(1, 'done'), chunk(2, 'done')]);
    expect(captionsEndEarly(c)).toBe(true);
    expect(captionsEndEarly(computeCoverage(plan, [chunk(0, 'done')]))).toBe(false);
  });
});

describe('guideFromLegacyPack', () => {
  it('drops invalid quiz answers instead of defaulting to option A', () => {
    const g = guideFromLegacyPack({
      title: 'T', summary: 'S',
      notes: [{ heading: 'H', body: '**B**', timestamp: 4 }],
      quiz: [q('good', 2), { ...q('bad'), answerIndex: 7 }],
      flashcards: [{ front: 'f', back: 'b', timestamp: null }],
    });
    expect(g.synthesis).toBe('legacy');
    expect(g.sections[0]).toMatchObject({ heading: 'H', body: '**B**', timestamp: 4 });
    expect(g.quiz.map((x) => x.question)).toEqual(['good']);
  });
});

describe('numbers in similarity', () => {
  it('treats numbered steps as distinct', () => {
    expect(similarity('Point from part 0', 'Point from part 1')).toBeLessThan(0.8);
    expect(dedupeStrings(['Step 1: heat the water', 'Step 2: heat the water'])).toHaveLength(2);
  });
});
