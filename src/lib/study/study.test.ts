/**
 * Study client: URL parsing, request headers (apikey!), error mapping,
 * protocol detection and the versioned localStorage history.
 */
import { describe, expect, it, beforeEach, vi, afterEach } from 'vitest';

vi.mock('../supabase', () => ({
  SUPABASE_URL: 'https://x.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  supabase: { auth: { getSession: vi.fn(async () => ({ data: { session: { access_token: 'jwt-token' } } })) } },
}));

import {
  clearLegacyStudyCache, describeLink, findStudyEntry, forgetStudyEntry, hashText, legacyEntry, loadStudyCache, parseVideoId,
  rememberStudyEntry, requestChunkNotes, requestLegacyPack, requestTranscript, resetStudyProtocol, StudyError, studyCacheKey,
  studyErrorMessage, studyHeaders, studyProtocol, STUDY_FUNCTION_URL, watchUrl,
} from './study';
import { setLanguage } from '../i18n';
import type { StudyEntry } from './types';

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

describe('parseVideoId', () => {
  it('accepts watch URLs with extra params', () => {
    expect(parseVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42')).toBe('dQw4w9WgXcQ');
    expect(parseVideoId('https://youtube.com/watch?v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(parseVideoId('https://m.youtube.com/watch?feature=share&v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(parseVideoId('youtube.com/watch?v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
  });

  it('accepts shorts, youtu.be, embed, live and bare ids', () => {
    expect(parseVideoId('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(parseVideoId('https://youtu.be/dQw4w9WgXcQ?si=abc')).toBe('dQw4w9WgXcQ');
    expect(parseVideoId('https://www.youtube.com/embed/dQw4w9WgXcQ?start=10')).toBe('dQw4w9WgXcQ');
    expect(parseVideoId('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(parseVideoId('https://www.youtube.com/live/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(parseVideoId('dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
  });

  it('rejects non-YouTube and malformed input', () => {
    expect(parseVideoId('https://example.com/watch?v=dQw4w9WgXcQ')).toBeNull();
    expect(parseVideoId('https://www.youtube.com/watch?v=short')).toBeNull();
    expect(parseVideoId('https://www.youtube.com/channel/UCdQw4w9WgXcQ')).toBeNull();
    expect(parseVideoId('https://www.youtube.com/playlist?list=PL123')).toBeNull();
    expect(parseVideoId('hello world')).toBeNull();
    expect(parseVideoId('')).toBeNull();
  });

  it('describes the link shape for the input hint', () => {
    expect(describeLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('watch');
    expect(describeLink('https://youtube.com/shorts/dQw4w9WgXcQ')).toBe('shorts');
    expect(describeLink('https://youtu.be/dQw4w9WgXcQ')).toBe('short-link');
    expect(describeLink('https://www.youtube.com/embed/dQw4w9WgXcQ')).toBe('embed');
    expect(describeLink('dQw4w9WgXcQ')).toBe('id');
    expect(describeLink('https://vimeo.com/1')).toBeNull();
  });
});

describe('watchUrl', () => {
  it('builds a timestamped watch link', () => {
    expect(watchUrl('dQw4w9WgXcQ', 95)).toBe('https://youtu.be/dQw4w9WgXcQ?t=95');
    expect(watchUrl('dQw4w9WgXcQ', 95.9)).toBe('https://youtu.be/dQw4w9WgXcQ?t=95');
  });

  it('omits the timestamp when unknown or zero', () => {
    expect(watchUrl('dQw4w9WgXcQ', null)).toBe('https://youtu.be/dQw4w9WgXcQ');
    expect(watchUrl('dQw4w9WgXcQ', -1)).toBe('https://youtu.be/dQw4w9WgXcQ');
    expect(watchUrl('dQw4w9WgXcQ', 0)).toBe('https://youtu.be/dQw4w9WgXcQ');
  });
});

describe('study requests', () => {
  const fetchMock = vi.fn();
  beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); resetStudyProtocol(); });
  afterEach(() => { vi.unstubAllGlobals(); setLanguage('en'); });

  it('sends the publishable key as apikey alongside the bearer token (regression)', async () => {
    const headers = await studyHeaders();
    expect(headers.apikey).toBe('sb_publishable_test');
    expect(headers.Authorization).toBe('Bearer jwt-token');

    fetchMock.mockResolvedValueOnce(reply(200, { notes: { sections: [{ heading: 'h' }] } }));
    await requestChunkNotes({ language: 'English', title: null, chunk: { index: 0, total: 1, start: 0, end: 1, text: 't', contextLines: 0, timed: true } });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(STUDY_FUNCTION_URL);
    expect(url).toBe('https://x.supabase.co/functions/v1/study');
    expect((init.headers as Record<string, string>).apikey).toBe('sb_publishable_test');
    expect(JSON.parse(init.body).action).toBe('chunk');
  });

  it('keeps the specific server error code and the manual-transcript fallback hint', async () => {
    fetchMock.mockResolvedValueOnce(reply(422, { error: 'no captions', code: 'no_captions', fallback: 'manual_transcript', retryable: false, request_id: 'r1' }));
    const err = await requestTranscript({ url: 'dQw4w9WgXcQ', language: 'English' }).catch((e) => e);
    expect(err).toBeInstanceOf(StudyError);
    expect(err.code).toBe('no_captions');
    expect(err.status).toBe(422);
    expect(err.retryable).toBe(false);
    expect(err.fallback).toBe('manual_transcript');
    expect(err.message).toMatch(/no captions or subtitles/);
    // The message describes the problem only; the import suggestion is added by the UI when
    // the service is confirmed to support it (B2).
    expect(err.message).not.toMatch(/paste|upload/i);
    expect(err.detail).toBe('request r1');
  });

  it('never infers a manual-import fallback from the code alone (legacy v1 error shape, B2)', async () => {
    // The deployed v1 function answers caption failures with HTTP 400 and no fallback field.
    for (const code of ['no_captions', 'video_unavailable', 'video_restricted', 'transcript_unavailable']) {
      fetchMock.mockResolvedValueOnce(reply(400, { error: 'v1 text', code, request_id: 'r2' }));
      const err = await requestLegacyPack('https://youtu.be/dQw4w9WgXcQ', 'English').catch((e) => e);
      expect(err).toBeInstanceOf(StudyError);
      expect(err.code).toBe(code);
      expect(err.fallback).toBeNull();
      expect(err.message).not.toMatch(/paste|upload/i);
    }
  });

  it('keeps retry available for transient caption failures without promising import', async () => {
    fetchMock.mockResolvedValueOnce(reply(502, { error: 'yt', code: 'transcript_unavailable', request_id: 'r3' }));
    const err = await requestLegacyPack('https://youtu.be/dQw4w9WgXcQ', 'English').catch((e) => e);
    expect(err.retryable).toBe(true);
    expect(err.fallback).toBeNull();
    expect(err.message).toMatch(/Please try again/);
  });

  it('marks busy models as retryable and honours Retry-After', async () => {
    fetchMock.mockResolvedValueOnce(reply(503, { error: 'busy', code: 'model_busy' }, { 'Retry-After': '7' }));
    const err = await requestChunkNotes({ language: 'English', title: null, chunk: { index: 0, total: 1, start: 0, end: 1, text: 't', contextLines: 0, timed: true } }).catch((e) => e);
    expect(err.code).toBe('model_busy');
    expect(err.retryable).toBe(true);
    expect(err.retryAfterMs).toBe(7000);
  });

  it('maps network failures and non-JSON error bodies', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const net = await requestTranscript({ url: 'dQw4w9WgXcQ', language: 'English' }).catch((e) => e);
    expect(net.code).toBe('network');
    expect(net.retryable).toBe(true);

    fetchMock.mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status: 502 }));
    const gw = await requestTranscript({ url: 'dQw4w9WgXcQ', language: 'English' }).catch((e) => e);
    expect(gw.code).toBe('internal_error');
    expect(gw.retryable).toBe(true);
  });

  it('translates error messages into Hindi when the app language is Hindi', async () => {
    setLanguage('hi');
    expect(studyErrorMessage('no_captions')).toMatch(/[\u0900-\u097F]/);
  });

  it('recognises a legacy server that answers the transcript action with a pack', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { videoId: 'dQw4w9WgXcQ', pack: { title: 'T', summary: '', notes: [], quiz: [], flashcards: [] } }));
    const res = await requestTranscript({ url: 'dQw4w9WgXcQ', language: 'English' });
    expect(res.kind).toBe('legacy');
  });

  it('detects protocol 2 from GET and caches the result', async () => {
    fetchMock.mockResolvedValue(reply(200, { ok: true, protocol: 2 }));
    expect(await studyProtocol()).toBe(2);
    expect(await studyProtocol()).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0][1].headers as Record<string, string>).apikey).toBe('sb_publishable_test');
  });

  it('treats the old GET health response as protocol 1', async () => {
    fetchMock.mockResolvedValue(reply(200, { ok: true, service: 'study' }));
    expect(await studyProtocol()).toBe(1);
  });

  it('treats the deployed v1 answer ({ ok: true }) as protocol 1 and caches it', async () => {
    fetchMock.mockResolvedValue(reply(200, { ok: true }));
    expect(await studyProtocol()).toBe(1);
    expect(await studyProtocol()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports an inconclusive probe as unknown (0) and probes again next time', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    expect(await studyProtocol()).toBe(0);
    fetchMock.mockResolvedValueOnce(reply(503, { error: 'boot' }));
    expect(await studyProtocol()).toBe(0);
    fetchMock.mockResolvedValueOnce(new Response('<html>gateway</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }));
    expect(await studyProtocol()).toBe(0);
    fetchMock.mockResolvedValueOnce(reply(200, { ok: true, protocol: 2 }));
    expect(await studyProtocol()).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('reads the retry hint from the JSON body (Retry-After is not readable cross-origin)', async () => {
    fetchMock.mockResolvedValueOnce(reply(429, { code: 'rate_limited', error: 'slow', retryable: true, retry_after: 7 }));
    const err = await requestChunkNotes({ language: 'English', title: null, chunk: { index: 0, total: 1, start: 0, end: 1, text: 'x', contextLines: 0, timed: true } }).catch((e) => e);
    expect(err).toBeInstanceOf(StudyError);
    expect(err.code).toBe('rate_limited');
    expect(err.retryAfterMs).toBe(7000);
  });
});

describe('study history cache', () => {
  const USER_A = 'user-a';
  const USER_B = 'user-b';
  const storageKey = (userId: string) => `solo-ai-study-packs:user:${encodeURIComponent(userId)}`;

  beforeEach(() => localStorage.clear());

  const entry = (id: string, language = 'English', extra: Partial<StudyEntry> = {}): StudyEntry => ({
    ...legacyEntry(id, { title: `Video ${id}`, summary: 'S', notes: [{ heading: 'H', body: 'B', timestamp: 0 }], quiz: [], flashcards: [] }, language, null),
    ...extra,
  });

  it('starts empty and refuses to read without an account id', () => {
    expect(loadStudyCache(USER_A)).toEqual([]);
    localStorage.setItem(storageKey(USER_A), JSON.stringify([entry('dQw4w9WgXcQ')]));
    expect(loadStudyCache(null)).toEqual([]);
  });

  it('isolates Study history across accounts sharing the same browser', () => {
    rememberStudyEntry(USER_A, entry('dQw4w9WgXcQ'));
    expect(loadStudyCache(USER_A)).toHaveLength(1);
    expect(loadStudyCache(USER_B)).toEqual([]);
  });

  it('does not assign the old unscoped history to the first account that signs in', () => {
    localStorage.setItem('solo-ai-study-packs', JSON.stringify([entry('dQw4w9WgXcQ')]));
    expect(loadStudyCache(USER_A)).toEqual([]);
    clearLegacyStudyCache();
    expect(localStorage.getItem('solo-ai-study-packs')).toBeNull();
  });

  it('keys entries by video and language, newest first, without duplicates', () => {
    rememberStudyEntry(USER_A, entry('dQw4w9WgXcQ'));
    rememberStudyEntry(USER_A, entry('abc12345678'));
    rememberStudyEntry(USER_A, entry('dQw4w9WgXcQ', 'Hindi'));
    expect(loadStudyCache(USER_A).map((e) => e.key)).toEqual(['dQw4w9WgXcQ:hindi', 'abc12345678:english', 'dQw4w9WgXcQ:english']);
    rememberStudyEntry(USER_A, entry('dQw4w9WgXcQ'));
    const keys = loadStudyCache(USER_A).map((e) => e.key);
    expect(keys[0]).toBe('dQw4w9WgXcQ:english');
    expect(keys.filter((k) => k === 'dQw4w9WgXcQ:english')).toHaveLength(1);
    expect(findStudyEntry(USER_A, studyCacheKey('dQw4w9WgXcQ', 'Hindi'))?.language).toBe('Hindi');
  });

  it('keeps at most 12 entries', () => {
    for (let i = 0; i < 15; i++) rememberStudyEntry(USER_A, entry(`video${String(i).padStart(6, '0')}`));
    expect(loadStudyCache(USER_A)).toHaveLength(12);
  });

  it('removes an entry by key', () => {
    rememberStudyEntry(USER_A, entry('dQw4w9WgXcQ'));
    expect(forgetStudyEntry(USER_A, 'dQw4w9WgXcQ:english')).toEqual([]);
    expect(loadStudyCache(USER_A)).toEqual([]);
  });

  it('upgrades v1 cache records only inside the owning account namespace', () => {
    localStorage.setItem(storageKey(USER_A), JSON.stringify([{
      videoId: 'dQw4w9WgXcQ',
      pack: { title: 'Old', summary: 'S', notes: [{ heading: 'H', body: 'B', timestamp: 3 }], quiz: [{ question: 'q', options: ['a', 'b'], answerIndex: 5, explanation: '', timestamp: null }], flashcards: [] },
    }]));
    const [e] = loadStudyCache(USER_A);
    expect(e.version).toBe(2);
    expect(e.title).toBe('Old');
    expect(e.coverage.status).toBe('unverified');
    expect(e.guide.sections[0].body).toBe('B');
    // An invalid cached answer index is dropped, never shown as option A.
    expect(e.guide.quiz).toEqual([]);
  });

  it('survives corrupt cache data', () => {
    localStorage.setItem(storageKey(USER_A), 'not json');
    expect(loadStudyCache(USER_A)).toEqual([]);
    localStorage.setItem(storageKey(USER_A), JSON.stringify([{ garbage: true }, null, { version: 2, key: 'x' }]));
    expect(loadStudyCache(USER_A)).toEqual([]);
  });

  it('drops stored chunk texts before dropping entries when storage is full', () => {
    const big = entry('dQw4w9WgXcQ', 'English', { chunkTexts: ['x'.repeat(1000)] });
    const original = Storage.prototype.setItem;
    let calls = 0;
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      calls++;
      if (v.includes('xxxxxxxxxx')) throw new DOMException('full', 'QuotaExceededError');
      return original.call(this, k, v);
    });
    const saved = rememberStudyEntry(USER_A, big);
    spy.mockRestore();
    expect(calls).toBeGreaterThan(1);
    expect(saved).toHaveLength(1);
    expect(saved[0].chunkTexts).toBeUndefined();
    expect(loadStudyCache(USER_A)[0].guide.sections).toHaveLength(1);
  });

  it('hashes imported transcripts to a stable key', () => {
    expect(hashText('hello')).toBe(hashText('hello'));
    expect(hashText('hello')).not.toBe(hashText('hello!'));
    expect(hashText('hello')).toMatch(/^import-/);
  });
});
