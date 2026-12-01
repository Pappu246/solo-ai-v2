import { describe, expect, it, vi } from 'vitest';

vi.mock('../supabase', () => ({
  SUPABASE_URL: 'https://x.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'pk',
  supabase: { auth: { getSession: vi.fn(async () => ({ data: { session: { access_token: 'jwt' } } })) } },
}));

import { MAX_RATE_LIMIT_WAITS, regenerateChunks, runStudy, sameTranscript, type StudyApi } from './pipeline';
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
    // A protocol-2 server sends the fallback hint explicitly.
    const a = api({ transcript: vi.fn(async () => { throw new StudyError('none', 422, 'no_captions', { fallback: 'manual_transcript' }); }) });
    const err = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, ...fast }).catch((e) => e);
    expect(a.transcript).toHaveBeenCalledTimes(1);
    expect(err.code).toBe('no_captions');
    expect(err.fallback).toBe('manual_transcript');
  });

  it('does not add a manual fallback to legacy v1 caption errors (B2)', async () => {
    for (const code of ['no_captions', 'video_unavailable']) {
      const a = api({ protocol: async () => 1, legacy: vi.fn(async () => { throw new StudyError('v1', 400, code); }) });
      const seen: number[] = [];
      const err = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, onProtocol: (p) => seen.push(p), ...fast }).catch((e) => e);
      expect(a.legacy).toHaveBeenCalledTimes(1);
      expect(err.code).toBe(code);
      expect(err.fallback).toBeNull();
      expect(seen).toEqual([1]);
    }
  });

  it('an empty chunk plan (protocol 2 only) offers the manual fallback without promising it in the text', async () => {
    const a = api({ transcript: vi.fn(async () => ({ kind: 'plan' as const, plan: { ...plan(1), chunks: [] } })) });
    const err = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, ...fast }).catch((e) => e);
    expect(err.code).toBe('no_captions');
    expect(err.fallback).toBe('manual_transcript');
    expect(err.message).not.toMatch(/paste|upload/i);
  });

  it('reports the protocol it learned: probe result, or 2 when an unknown service answers with a plan', async () => {
    const seen: number[] = [];
    await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: api(), onProtocol: (p) => seen.push(p), ...fast });
    expect(seen).toEqual([2]);
    seen.length = 0;
    await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: api({ protocol: async () => 0 }), onProtocol: (p) => seen.push(p), ...fast });
    expect(seen).toEqual([2]);
    // Unknown probe + failure before any plan: nothing is learned.
    seen.length = 0;
    const a = api({ protocol: async () => 0, transcript: vi.fn(async () => { throw new StudyError('none', 400, 'no_captions'); }) });
    await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, onProtocol: (p) => seen.push(p), ...fast }).catch(() => {});
    expect(seen).toEqual([]);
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

describe('runStudy — rate limits and unconfirmed services', () => {
  const rateLimited = (retryAfterMs: number | null = 7000) => new StudyError('slow down', 429, 'rate_limited', { retryable: true, retryAfterMs });

  it('waits out a rate limit for the server-named time without using up the part\'s retries', async () => {
    let calls = 0;
    const a = api({
      transcript: vi.fn(async () => ({ kind: 'plan' as const, plan: plan(1) })),
      chunk: vi.fn(async (req) => { calls++; if (calls <= 3) throw rateLimited(); return chunkNotes(req.chunk.index); }),
    });
    const sleep = vi.fn(async () => {});
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, chunkRetries: 0, backoffMs: 0, sleep });
    expect(entry.coverage.status).toBe('complete');
    expect(a.chunk).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls.map((c) => (c as unknown[])[0])).toEqual([7000, 7000, 7000]);
  });

  it('gives up after a bounded number of rate-limit waits and reports the part as missing', async () => {
    const a = api({
      transcript: vi.fn(async () => ({ kind: 'plan' as const, plan: plan(2) })),
      chunk: vi.fn(async (req) => { if (req.chunk.index === 1) throw rateLimited(null); return chunkNotes(req.chunk.index); }),
    });
    const sleep = vi.fn(async () => {});
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, chunkRetries: 0, backoffMs: 0, sleep });
    expect(entry.coverage.status).toBe('partial');
    expect(entry.coverage.failedChunks.map((f) => f.index)).toEqual([1]);
    const calls = (a.chunk as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0].chunk.index === 1);
    expect(calls).toHaveLength(MAX_RATE_LIMIT_WAITS + 1);
    // Without a hint it waits a default interval, clamped to at most one minute.
    for (const [ms] of sleep.mock.calls as unknown as [number][]) expect(ms).toBeLessThanOrEqual(60_000);
  });

  it('never repeats the transcript call when the service could not be confirmed (a legacy server would bill a full generation)', async () => {
    const a = api({ protocol: async () => 0, transcript: vi.fn(async () => { throw new StudyError('busy', 503, 'model_busy'); }) });
    const err = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, ...fast }).catch((e) => e);
    expect(err.code).toBe('model_busy');
    expect(a.transcript).toHaveBeenCalledTimes(1);
    expect(a.legacy).not.toHaveBeenCalled();
  });

  it('still uses the chunked pipeline when the probe was inconclusive but the server answers with a plan', async () => {
    const a = api({ protocol: async () => 0 });
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, ...fast });
    expect(entry.coverage.status).toBe('complete');
    expect(a.chunk).toHaveBeenCalledTimes(3);
  });

  it('refuses a legacy answer to an imported transcript instead of showing notes of the video captions', async () => {
    const pack = { title: 'From captions', summary: 's', notes: [{ heading: 'H', body: 'B', timestamp: 0 }], quiz: [], flashcards: [] };
    const a = api({ protocol: async () => 0, transcript: vi.fn(async () => ({ kind: 'legacy' as const, videoId: 'dQw4w9WgXcQ', pack, coverage: null })) });
    const err = await runStudy({ url: 'https://youtu.be/dQw4w9WgXcQ', manual: { text: '0:00 my own transcript' }, language: 'English', api: a, ...fast }).catch((e) => e);
    expect(err).toBeInstanceOf(StudyError);
    expect(err.code).toBe('unsupported');
  });

  it('labels a legacy answer to a link as unverified, never complete', async () => {
    const pack = { title: 'T', summary: 's', notes: [{ heading: 'H', body: 'B', timestamp: 0 }], quiz: [], flashcards: [] };
    const a = api({ protocol: async () => 0, transcript: vi.fn(async () => ({ kind: 'legacy' as const, videoId: 'dQw4w9WgXcQ', pack, coverage: null })) });
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: a, ...fast });
    expect(entry.coverage.status).toBe('unverified');
    expect(entry.coverage.source).toBe('legacy');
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

  it('never re-fetches YouTube captions for an imported transcript linked to a video', async () => {
    const a = api({ transcript: vi.fn(async () => ({ kind: 'plan' as const, plan: plan(3, { source: 'import' }) })) });
    const imported = await runStudy({ url: 'https://youtu.be/dQw4w9WgXcQ', manual: { text: 'my transcript' }, language: 'English', api: a, ...fast });
    expect(imported.coverage.source).toBe('import');
    const regen = api();
    const err = await regenerateChunks({ entry: { ...imported, chunkTexts: undefined }, chunkIndexes: [0], api: regen, ...fast }).catch((e) => e);
    expect(err.code).toBe('unsupported');
    expect(regen.transcript).not.toHaveBeenCalled();
    expect(regen.chunk).not.toHaveBeenCalled();
  });

  it('rejects a re-fetched transcript whose text changed even if the part count is the same', async () => {
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: api(), ...fast });
    const changed = plan(3);
    changed.chunks[2] = { ...changed.chunks[2], text: '[20:00] edited captions' };
    const regen = api({ transcript: vi.fn(async () => ({ kind: 'plan' as const, plan: changed })) });
    const err = await regenerateChunks({ entry: { ...entry, chunkTexts: undefined }, chunkIndexes: [0], api: regen, ...fast }).catch((e) => e);
    expect(err.code).toBe('transcript_changed');
    expect(regen.chunk).not.toHaveBeenCalled();
  });

  it('never re-fetches for entries saved without fingerprints, even when boundaries match (Codex review)', async () => {
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: api(), ...fast });
    const old = { ...entry, chunkTexts: undefined, chunks: entry.chunks.map((c) => { const copy = { ...c }; delete copy.fingerprint; return copy; }) };
    // Same parts, boundaries and segment counts, but the caption text was edited.
    const edited = plan(3);
    edited.chunks[1] = { ...edited.chunks[1], text: 'edited captions with the same boundaries' };
    const shifted = plan(3);
    shifted.chunks[1] = { ...shifted.chunks[1], start: 590 };
    // Without a fingerprint nothing can prove the text is unchanged, so nothing matches.
    expect(sameTranscript(old.chunks, edited.chunks)).toBe(false);
    expect(sameTranscript(old.chunks, plan(3).chunks)).toBe(false);
    expect(sameTranscript(old.chunks, shifted.chunks)).toBe(false);
    const transcript = vi.fn(async () => ({ kind: 'plan' as const, plan: edited }));
    const chunk = vi.fn();
    const err = await regenerateChunks({ entry: old, chunkIndexes: [1], api: api({ transcript, chunk }), ...fast }).catch((e) => e);
    expect(err).toBeInstanceOf(StudyError);
    expect(err.code).toBe('transcript_changed');
    expect(err.message).toMatch(/older version/);
    expect(transcript).not.toHaveBeenCalled();
    expect(chunk).not.toHaveBeenCalled();
    // Even one part missing its fingerprint is enough to refuse.
    const mixed = { ...entry, chunkTexts: undefined, chunks: entry.chunks.map((c, i) => { const copy = { ...c }; if (i === 2) delete copy.fingerprint; return copy; }) };
    const err2 = await regenerateChunks({ entry: mixed, chunkIndexes: [0], api: api({ transcript }), ...fast }).catch((e) => e);
    expect(err2.code).toBe('transcript_changed');
    expect(transcript).not.toHaveBeenCalled();
  });

  it('still regenerates from a re-fetch when every part has a matching fingerprint', async () => {
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: api(), ...fast });
    expect(sameTranscript(entry.chunks, plan(3).chunks)).toBe(true);
    const transcript = vi.fn(async () => ({ kind: 'plan' as const, plan: plan(3) }));
    const next = await regenerateChunks({ entry: { ...entry, chunkTexts: undefined }, chunkIndexes: [1], api: api({ transcript }), ...fast });
    expect(transcript).toHaveBeenCalledTimes(1);
    expect(next.chunks[1].status).toBe('done');
  });

  it('records a fingerprint of the exact text of every part', async () => {
    const entry = await runStudy({ url: 'dQw4w9WgXcQ', language: 'English', api: api(), ...fast });
    expect(entry.chunks.every((c) => typeof c.fingerprint === 'string' && c.fingerprint.length > 0)).toBe(true);
    expect(sameTranscript(entry.chunks, plan(3).chunks)).toBe(true);
  });
});
