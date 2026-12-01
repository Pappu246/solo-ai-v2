import { describe, expect, it, vi } from 'vitest';

vi.mock('../supabase', () => ({
  SUPABASE_URL: 'https://x.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'pk',
  supabase: { auth: { getSession: vi.fn(async () => ({ data: { session: { access_token: 'jwt' } } })) } },
}));

import { regenerateChunks, runStudy, type StudyApi } from './pipeline';
import { StudyError } from './study';
import type { ChunkNotes, StudyProgress, TranscriptPlan } from './types';

function plan(chunks: number, overrides: Partial<TranscriptPlan> = {}): TranscriptPlan {
  return {
    protocol: 2, videoId: 'dQw4w9WgXcQ', source: 'youtube', title: 'Lecture', durationSeconds: chunks * 600,
    track: { language: 'en', kind: 'manual', format: null }, timed: true,
    totalSegments: chunks * 100, totalChars: chunks * 8000, transcriptStart: 0, transcriptEnd: chunks * 600,
    chunks: Array.from({ length: chunks }, (_, i) => ({ index: i, start: i * 600, end: i * 600 + 600, contextLines: i ? 3 : 0, segments: 100, text: `[${i * 10}:00] part ${i}` })),
    coveredSegments: chunks * 100, omitted: [],
    ...overrides,
  };
}

function chunkNotes(i: number): ChunkNotes {
  return {
    summary: `Summary ${i}.`,
    sections: [{ heading: `Topic ${i} heading words${i}`, timestamp: i * 600, points: [`Point from part ${i}`], explanation: null, examples: [] }],
    definitions: [], keyConcepts: [{ text: `Concept ${i} unique${i}`, timestamp: i * 600 + 5 }], facts: [], formulas: [],
    quiz: [{ question: `Question about part ${i} q${i}?`, options: ['a', 'b', 'c', 'd'], answerIndex: i % 4, explanation: 'e', timestamp: i * 600 + 10 }],
    flashcards: [{ front: `Front ${i} f${i}`, back: 'back', timestamp: i * 600 }],
  };
}

const synthesis = { title: 'Guide title', mainTopic: 'Physics', overview: 'Overview', revisionSummary: ['one'] };

function api(overrides: Partial<StudyApi> = {}): StudyApi {
  return {
    protocol: async () => 2,
    transcript: vi.fn(async () => ({ kind: 'plan' as const, plan: plan(3) })),
    legacy: vi.fn(async () => { throw new Error('legacy should not be called'); }),
    chunk: vi.fn(async (req) => chunkNotes(req.chunk.index)),
    synthesize: vi.fn(async () => synthesis),
    ...overrides,
  };
}

const fast = { backoffMs: 0, sleep: async () => {} };

describe('runStudy', () => {
  it('processes every chunk of a long transcript and reports complete coverage', async () => {
    const a = api({ transcript: vi.fn(async () => ({ kind: 'plan' as const, plan: plan(25) })) });
    const progress: StudyProgress[] = [];
    const entry = await runStudy({ url: 'https://youtu.be/dQw4w9WgXcQ', language: 'English', api: a, onProgress: (p) => progress.push(p), ...fast });
    expect(a.chunk).toHaveBeenCalledTimes(25);
    expect(entry.coverage.status).toBe('complete');
    expect(entry.coverage.processedSegments).toBe(2500);
    expect(entry.guide.sections).toHaveLength(25);
    expect(entry.guide.sections.at(-1)!.timestamp).toBe(24 * 600); // the end of the video is covered
    expect(entry.guide.quiz.map((q) => q.chunkIndex)).toEqual(Array.from({ length: 25 }, (_, i) => i));
    expect(entry.guide.title).toBe('Guide title');
    expect(entry.guide.synthesis).toBe('model');
    expect(entry.key).toBe('dQw4w9WgXcQ:english');
    expect(entry.chunkTexts).toHaveLength(25);
    // Real progress: transcript → chunks counting up → synthesis → done.
    expect(progress[0].phase).toBe('transcript');
    expect(progress.some((p) => p.phase === 'chunks' && p.doneChunks === 12)).toBe(true);
    expect(progress.at(-1)!.phase).toBe('done');
    expect(progress.at(-1)!.doneChunks).toBe(25);
  });

  it('sends chunk boundaries, context and language for every part', async () => {
    const a = api();
    await runStudy({ url: 'dQw4w9WgXcQ', language: 'Hindi', api: a, ...fast });
    const calls = (a.chunk as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(calls.map((c) => c.chunk.index).sort()).toEqual([0, 1, 2]);
    const second = calls.find((c) => c.chunk.index === 1);
    expect(second).toMatchObject({ language: 'Hindi', title: 'Lecture', chunk: { total: 3, start: 600, end: 1200, contextLines: 3, timed: true } });
  });

  it('never runs more than `concurrency` chunk requests at once', async () => {
    let active = 0;
    let peak = 0;
    const a = api({
      transcript: vi.fn(async () => ({ kind: 'plan' as const, plan: plan(8) })),
      chunk: vi.fn(async (req) => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 2)); active--; return chunkNotes(req.chunk.index); }),
    });
    await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, concurrency: 2, ...fast });
    expect(peak).toBe(2);
  });

  it('retries a busy chunk, then succeeds', async () => {
    let calls = 0;
    const a = api({
      chunk: vi.fn(async (req) => {
        if (req.chunk.index === 1 && calls++ < 2) throw new StudyError('busy', 503, 'model_busy');
        return chunkNotes(req.chunk.index);
      }),
    });
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, ...fast });
    expect(entry.coverage.status).toBe('complete');
    expect(a.chunk).toHaveBeenCalledTimes(5);
  });

  it('reports partial coverage (never complete) when a chunk keeps failing', async () => {
    const a = api({
      chunk: vi.fn(async (req) => {
        if (req.chunk.index === 1) throw new StudyError('Models busy', 503, 'model_busy');
        return chunkNotes(req.chunk.index);
      }),
    });
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, chunkRetries: 1, ...fast });
    expect(entry.coverage.status).toBe('partial');
    expect(entry.coverage.processedSegments).toBe(200);
    expect(entry.coverage.missingRanges).toEqual([{ start: 600, end: 1200, segments: 100, reason: 'failed' }]);
    expect(entry.chunks[1]).toMatchObject({ status: 'failed', code: 'model_busy' });
    expect(entry.guide.sections.map((s) => s.chunkIndexes[0])).toEqual([0, 2]);
    const synth = (a.synthesize as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(synth.outline.coverage).toBe('partial');
  });

  it('does not retry non-transient errors', async () => {
    const a = api({ chunk: vi.fn(async () => { throw new StudyError('bad', 400, 'invalid_request', { retryable: false }); }) });
    const err = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, ...fast }).catch((e) => e);
    expect(a.chunk).toHaveBeenCalledTimes(3);
    expect(err).toBeInstanceOf(StudyError);
    expect(err.code).toBe('invalid_request');
  });

  it('stops all work on a usage limit and keeps the parts already done', async () => {
    const a = api({
      transcript: vi.fn(async () => ({ kind: 'plan' as const, plan: plan(6) })),
      chunk: vi.fn(async (req) => {
        if (req.chunk.index >= 2) throw new StudyError('limit', 429, 'usage_limit', { retryable: false });
        return chunkNotes(req.chunk.index);
      }),
    });
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, concurrency: 1, ...fast });
    expect(a.chunk).toHaveBeenCalledTimes(3);
    expect(entry.coverage.status).toBe('partial');
    expect(entry.coverage.processedChunks).toBe(2);
    expect(entry.chunks.slice(2).every((c) => c.status === 'failed' && c.code === 'usage_limit')).toBe(true);
  });

  it('throws the specific error when nothing could be generated', async () => {
    const a = api({ chunk: vi.fn(async () => { throw new StudyError('No model', 503, 'no_model', { retryable: false }); }) });
    const err = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, ...fast }).catch((e) => e);
    expect(err.code).toBe('no_model');
  });

  it('retries transient transcript failures (idempotent, no model spend)', async () => {
    let n = 0;
    const a = api({ transcript: vi.fn(async () => { if (n++ === 0) throw new StudyError('yt down', 502, 'network'); return { kind: 'plan' as const, plan: plan(1) }; }) });
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, ...fast });
    expect(a.transcript).toHaveBeenCalledTimes(2);
    expect(entry.coverage.status).toBe('complete');
  });

  it('surfaces no_captions with the manual fallback and does not retry it', async () => {
    const a = api({ transcript: vi.fn(async () => { throw new StudyError('none', 422, 'no_captions'); }) });
    const err = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, ...fast }).catch((e) => e);
    expect(a.transcript).toHaveBeenCalledTimes(1);
    expect(err.code).toBe('no_captions');
    expect(err.fallback).toBe('manual_transcript');
  });

  it('falls back to a local summary when synthesis fails (built only from notes)', async () => {
    const a = api({ synthesize: vi.fn(async () => { throw new StudyError('busy', 503, 'model_busy'); }) });
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, ...fast });
    expect(entry.guide.synthesis).toBe('fallback');
    expect(entry.guide.title).toBe('Lecture');
    expect(entry.guide.overview).toBe('Summary 0. Summary 1. Summary 2.');
    expect(entry.coverage.status).toBe('complete');
  });

  it('imports a manual transcript and keys it by content hash', async () => {
    const a = api({ transcript: vi.fn(async () => ({ kind: 'plan' as const, plan: plan(1, { videoId: null, source: 'import', title: 'Notes', track: { language: null, kind: 'import', format: 'srt' } }) })) });
    const entry = await runStudy({ manual: { text: '1\n00:00:01,000 --> 00:00:02,000\nhi', filename: 'a.srt', title: 'Notes' }, language: 'English', api: a, ...fast });
    expect((a.transcript as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({ manual: { filename: 'a.srt' } });
    expect(entry.videoId).toBeNull();
    expect(entry.key).toMatch(/^import-.+:english$/);
    expect(entry.coverage.source).toBe('import');
  });

  it('uses the legacy single call against an old server and marks coverage unverified', async () => {
    const pack = { title: 'Old', summary: 'S', notes: [{ heading: 'H', body: 'B', timestamp: 0 }], quiz: [], flashcards: [] };
    const a = api({ protocol: async () => 1, legacy: vi.fn(async () => ({ videoId: 'dQw4w9WgXcQ', pack, coverage: null })) });
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, ...fast });
    expect(a.transcript).not.toHaveBeenCalled();
    expect(entry.coverage.status).toBe('unverified');
    expect(entry.coverage.status).not.toBe('complete');
  });

  it('marks a legacy truncated pack as partial', async () => {
    const pack = { title: 'Old', summary: 'S', notes: [{ heading: 'H', body: 'B', timestamp: 0 }], quiz: [], flashcards: [] };
    const a = api({ protocol: async () => 1, legacy: vi.fn(async () => ({ videoId: 'dQw4w9WgXcQ', pack, coverage: { complete: false, processedSegments: 400, totalSegments: 1000, processedUntil: 1500 } })) });
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, ...fast });
    expect(entry.coverage.status).toBe('partial');
    expect(entry.coverage.processedSegments).toBe(400);
  });

  it('explains that import needs the new service on an old server', async () => {
    const a = api({ protocol: async () => 1 });
    const err = await runStudy({ manual: { text: 'hello' }, language: 'English', api: a, ...fast }).catch((e) => e);
    expect(err.code).toBe('unsupported');
  });

  it('stops promptly when cancelled', async () => {
    const controller = new AbortController();
    const a = api({
      transcript: vi.fn(async () => ({ kind: 'plan' as const, plan: plan(10) })),
      chunk: vi.fn(async (req) => { if (req.chunk.index === 1) controller.abort(); return chunkNotes(req.chunk.index); }),
    });
    const err = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, signal: controller.signal, concurrency: 1, ...fast }).catch((e) => e);
    expect(err.name).toBe('AbortError');
    expect((a.chunk as ReturnType<typeof vi.fn>).mock.calls.length).toBeLessThan(10);
  });
});

describe('regenerateChunks', () => {
  it('re-runs only the requested part and keeps other sections', async () => {
    const a = api();
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, ...fast });
    const regen = api({ chunk: vi.fn(async (req) => ({ ...chunkNotes(req.chunk.index), sections: [{ heading: 'Rewritten', timestamp: 610, points: ['new point'], explanation: null, examples: [] }] })) });
    const next = await regenerateChunks({ entry, chunkIndexes: [1], api: regen, ...fast });
    expect(regen.chunk).toHaveBeenCalledTimes(1);
    expect((regen.chunk as ReturnType<typeof vi.fn>).mock.calls[0][0].chunk.text).toBe(entry.chunkTexts![1]);
    expect(next.guide.sections.map((s) => s.heading)).toEqual([entry.guide.sections[0].heading, 'Rewritten', entry.guide.sections[2].heading]);
    expect(regen.synthesize).not.toHaveBeenCalled(); // framing kept
    expect(next.coverage.status).toBe('complete');
  });

  it('retrying missing parts upgrades partial coverage to complete', async () => {
    const failing = api({ chunk: vi.fn(async (req) => { if (req.chunk.index === 2) throw new StudyError('busy', 503, 'model_busy'); return chunkNotes(req.chunk.index); }) });
    const partial = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: failing, chunkRetries: 0, ...fast });
    expect(partial.coverage.status).toBe('partial');
    const fixed = await regenerateChunks({ entry: partial, chunkIndexes: [2], api: api(), ...fast });
    expect(fixed.coverage.status).toBe('complete');
    expect(fixed.coverage.missingRanges).toEqual([]);
    expect(fixed.guide.sections).toHaveLength(3);
  });

  it('keeps the old notes if regeneration fails', async () => {
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: api(), ...fast });
    const err = await regenerateChunks({ entry, chunkIndexes: [0], api: api({ chunk: vi.fn(async () => { throw new StudyError('busy', 503, 'model_busy'); }) }), chunkRetries: 0, ...fast }).catch((e) => e);
    expect(err.code).toBe('model_busy');
  });

  it('re-fetches the transcript when chunk texts were not stored', async () => {
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: api(), ...fast });
    const a = api();
    await regenerateChunks({ entry: { ...entry, chunkTexts: undefined }, chunkIndexes: [0], api: a, ...fast });
    expect(a.transcript).toHaveBeenCalledTimes(1);
  });
});
