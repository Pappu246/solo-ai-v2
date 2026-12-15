/**
 * StudyView against a fake protocol-2 study function (fetch stub):
 * full flow, coverage, language sync, search, manual fallback, history.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { act } from 'react';

vi.mock('../../lib/supabase', () => ({
  SUPABASE_URL: 'https://x.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  supabase: { auth: { getSession: vi.fn(async () => ({ data: { session: { access_token: 'jwt' } } })) } },
}));
// Markdown rendering is async/lazy (react-markdown + KaTeX); a plain-text fallback is shown meanwhile.
vi.mock('../../lib/exportPdf', () => ({ renderMarkdownToHtml: vi.fn(() => new Promise<string>(() => {})) }));

import { ToastProvider } from '../ui';
import { setLanguage } from '../../lib/i18n';
import { resetStudyProtocol } from '../../lib/study/study';
import { StudyView } from './StudyView';

type Body = Record<string, unknown>;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function chunkNotes(index: number, extra: Body = {}) {
  return {
    summary: `Summary ${index}.`,
    sections: [{ heading: index === 0 ? 'Photosynthesis basics' : 'Light reactions', timestamp: index * 600 + 5, points: [index === 0 ? 'Plants convert light into chemical energy' : 'Chlorophyll absorbs red and blue light'], explanation: index === 1 ? 'Think of chlorophyll as a solar panel.' : null, examples: [] }],
    definitions: [{ term: index === 0 ? 'Chlorophyll' : 'Stroma', definition: 'a definition', timestamp: index * 600 + 20 }],
    keyConcepts: [], facts: [], formulas: index === 0 ? [{ latex: '6CO_2 + 6H_2O \\rightarrow C_6H_{12}O_6 + 6O_2', meaning: 'overall reaction', timestamp: 90 }] : [],
    quiz: [{ question: `Question ${index}?`, options: ['a', 'b', 'c', 'd'], answerIndex: 2, explanation: 'because', timestamp: index * 600 + 30 }],
    flashcards: [{ front: `Front ${index}`, back: `Back ${index}`, timestamp: null }],
    ...extra,
  };
}

function transcriptPlan(chunks = 2, extra: Body = {}) {
  return {
    protocol: 2, videoId: 'dQw4w9WgXcQ', source: 'youtube', title: 'Biology lecture', durationSeconds: chunks * 600,
    track: { language: 'en', kind: 'manual', format: null }, timed: true, totalSegments: chunks * 100, totalChars: 1000,
    transcriptStart: 0, transcriptEnd: chunks * 600,
    chunks: Array.from({ length: chunks }, (_, i) => ({ index: i, start: i * 600, end: i * 600 + 600, contextLines: 0, segments: 100, text: `[${i * 10}:00] text ${i}` })),
    coveredSegments: chunks * 100, omitted: [],
    ...extra,
  };
}

interface Server {
  bodies: Body[];
  onTranscript?: (body: Body) => Response;
  onChunk?: (body: Body) => Response;
}

function installServer(server: Server) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (!init || init.method === 'GET') return json(200, { ok: true, protocol: 2 });
    const body = JSON.parse(String(init.body)) as Body;
    server.bodies.push(body);
    if (body.action === 'transcript') return server.onTranscript?.(body) ?? json(200, transcriptPlan());
    if (body.action === 'chunk') {
      const chunk = body.chunk as { index: number };
      return server.onChunk?.(body) ?? json(200, { notes: chunkNotes(chunk.index), index: chunk.index, model: 'm' });
    }
    if (body.action === 'synthesize') return json(200, { synthesis: { title: 'Photosynthesis guide', mainTopic: 'How plants make food', overview: 'Overview text.', revisionSummary: ['Light is converted', 'Chlorophyll matters'] }, model: 'm' });
    return json(400, { code: 'invalid_request', error: 'bad' });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderView() {
  return render(<ToastProvider><StudyView userId="test-user" /></ToastProvider>);
}

async function generate(url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ') {
  fireEvent.change(screen.getByTestId('study-url'), { target: { value: url } });
  fireEvent.click(screen.getByTestId('study-generate'));
}

describe('StudyView', () => {
  let server: Server;
  beforeEach(() => { server = { bodies: [] }; resetStudyProtocol(); });
  afterEach(() => { vi.unstubAllGlobals(); act(() => setLanguage('en')); });

  it('generates notes from the whole transcript and shows complete coverage', async () => {
    const fetchMock = installServer(server);
    renderView();
    await generate();
    await screen.findByTestId('study-result');

    expect(screen.getByTestId('study-coverage')).toHaveAttribute('data-status', 'complete');
    expect(screen.getByTestId('study-coverage')).toHaveTextContent('Complete coverage');
    expect(screen.getByTestId('study-coverage')).toHaveTextContent('200');
    expect(screen.getByRole('heading', { name: 'Photosynthesis guide' })).toBeInTheDocument();
    expect(screen.getAllByTestId('study-section')).toHaveLength(2);
    expect(screen.getByText('How plants make food')).toBeInTheDocument();
    expect(within(screen.getByTestId('study-revision')).getByText('Chlorophyll matters')).toBeInTheDocument();
    expect(screen.getByText('Think of chlorophyll as a solar panel.')).toBeInTheDocument();
    expect(screen.getAllByText('AI explanation').length).toBeGreaterThan(0);
    // Section navigation and timestamp jump links.
    expect(within(screen.getByTestId('study-section-nav')).getAllByRole('link')).toHaveLength(2);
    const links = screen.getAllByTestId('study-timestamp').map((a) => a.getAttribute('href'));
    expect(links).toContain('https://youtu.be/dQw4w9WgXcQ?t=605');
    // Every request carried the publishable key.
    for (const [, init] of fetchMock.mock.calls) expect((init?.headers as Record<string, string>).apikey).toBe('sb_publishable_test');
    expect(server.bodies.filter((b) => b.action === 'chunk')).toHaveLength(2);
  });

  it('switches between Notes, Quiz and Flashcards', async () => {
    installServer(server);
    renderView();
    await generate();
    await screen.findByTestId('study-result');
    fireEvent.click(screen.getByTestId('study-tab-quiz'));
    const questions = screen.getAllByTestId('study-quiz-question');
    expect(questions).toHaveLength(2);
    fireEvent.click(within(questions[0]).getByRole('button', { name: /c$/ }));
    expect(screen.getByTestId('study-quiz-score')).toHaveTextContent('1 / 1');
    fireEvent.click(screen.getByTestId('study-tab-flashcards'));
    const card = screen.getByTestId('study-flashcard');
    expect(card).toHaveTextContent('Front 0');
    fireEvent.click(card);
    expect(card).toHaveTextContent('Back 0');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByTestId('study-flashcard')).toHaveTextContent('Front 1'); // new card starts unflipped
  });

  it('searches within the notes', async () => {
    installServer(server);
    renderView();
    await generate();
    await screen.findByTestId('study-result');
    fireEvent.change(screen.getByTestId('study-search'), { target: { value: 'chlorophyll absorbs' } });
    expect(screen.getAllByTestId('study-section')).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'Light reactions' })).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('study-search'), { target: { value: 'zzzz' } });
    expect(screen.queryAllByTestId('study-section')).toHaveLength(0);
    expect(screen.getByText('Nothing in the notes matches your search.')).toBeInTheDocument();
  });

  it('shows partial coverage with the missing range and retries only that part', async () => {
    let fail = true;
    server.onChunk = (body) => {
      const { index } = body.chunk as { index: number };
      if (index === 1 && fail) return json(400, { code: 'invalid_request', error: 'bad part' });
      return json(200, { notes: chunkNotes(index), index });
    };
    installServer(server);
    renderView();
    await generate();
    await screen.findByTestId('study-result');
    const coverage = screen.getByTestId('study-coverage');
    expect(coverage).toHaveAttribute('data-status', 'partial');
    expect(coverage).toHaveTextContent('Partial coverage');
    expect(coverage).toHaveTextContent('100 / 200');
    expect(coverage).toHaveTextContent('10:00–20:00');
    expect(coverage).not.toHaveTextContent('Complete coverage');

    fail = false;
    const before = server.bodies.filter((b) => b.action === 'chunk').length;
    fireEvent.click(screen.getByTestId('study-retry-missing'));
    await waitFor(() => expect(screen.getByTestId('study-coverage')).toHaveAttribute('data-status', 'complete'));
    const retried = server.bodies.filter((b) => b.action === 'chunk').slice(before);
    expect(retried.map((b) => (b.chunk as { index: number }).index)).toEqual([1]);
  });

  it('explains missing captions and offers transcript import (no invented notes)', async () => {
    server.onTranscript = (body) => (body.manual
      ? json(200, transcriptPlan(1, { videoId: null, source: 'import', title: 'My notes', track: { language: null, kind: 'import', format: 'plain' }, timed: false, transcriptStart: null, transcriptEnd: null }))
      : json(422, { code: 'no_captions', error: 'none', fallback: 'manual_transcript', retryable: false }));
    installServer(server);
    renderView();
    await generate();
    const alert = await screen.findByTestId('study-error');
    expect(alert).toHaveAttribute('data-code', 'no_captions');
    expect(alert).toHaveTextContent('no captions or subtitles');
    // Protocol 2 confirmed + server fallback: the import suggestion and action are offered.
    expect(alert).toHaveTextContent('You can paste a transcript or upload a subtitle file instead.');
    expect(screen.getByRole('tab', { name: 'Paste transcript / subtitles' })).toBeInTheDocument();
    expect(screen.queryByTestId('study-result')).not.toBeInTheDocument();
    expect(server.bodies.some((b) => b.action === 'chunk')).toBe(false);

    fireEvent.click(screen.getByTestId('study-use-manual'));
    fireEvent.change(screen.getByTestId('study-manual-text'), { target: { value: 'Plants make food from light.' } });
    fireEvent.click(screen.getByTestId('study-generate'));
    await screen.findByTestId('study-result');
    const transcriptCall = server.bodies.filter((b) => b.action === 'transcript').at(-1)!;
    expect(transcriptCall.manual).toMatchObject({ text: 'Plants make food from light.' });
    expect(screen.getByTestId('study-coverage')).toHaveTextContent('Based on the transcript you imported.');
    // Untimed import: no timestamp links are shown.
    expect(screen.queryAllByTestId('study-timestamp')).toHaveLength(0);
  });

  it('notes language follows the app language (regression)', async () => {
    installServer(server);
    renderView();
    expect(screen.getByTestId('study-language')).toHaveValue('English');
    act(() => setLanguage('hi'));
    expect(screen.getByTestId('study-language')).toHaveValue('Hindi');
    expect(screen.getByRole('heading', { name: 'अभ्यास' })).toBeInTheDocument();
    await generate();
    await screen.findByTestId('study-result');
    expect(server.bodies.filter((b) => b.action === 'chunk').every((b) => b.language === 'Hindi')).toBe(true);
    expect(screen.getByTestId('study-coverage')).toHaveTextContent('पूरी कवरेज');
  });

  it('keeps history per video + language and reopens cached notes without spending tokens', async () => {
    installServer(server);
    const { unmount } = renderView();
    await generate();
    await screen.findByTestId('study-result');
    expect(within(screen.getByTestId('study-history')).getByText('Biology lecture')).toBeInTheDocument();
    unmount();

    const calls = server.bodies.length;
    renderView();
    expect(within(screen.getByTestId('study-history')).getByText('Complete')).toBeInTheDocument();
    await generate('https://youtu.be/dQw4w9WgXcQ');
    await screen.findByTestId('study-result');
    expect(screen.getByText('Loaded from history')).toBeInTheDocument();
    expect(server.bodies.length).toBe(calls);

    // A different notes language is a different entry.
    fireEvent.change(screen.getByTestId('study-language'), { target: { value: 'Hindi' } });
    await generate('https://youtu.be/dQw4w9WgXcQ');
    await waitFor(() => expect(server.bodies.length).toBeGreaterThan(calls));
  });

  it('rejects an invalid link before calling the service', async () => {
    const fetchMock = installServer(server);
    renderView();
    await generate('https://vimeo.com/123');
    expect(screen.getByText('This does not look like a YouTube link.')).toBeInTheDocument();
    expect((await screen.findByTestId('study-error'))).toHaveAttribute('data-code', 'invalid_url');
    // No study request was sent; the only call is the capability probe (GET, no model spend) made on mount.
    const methods = fetchMock.mock.calls.map(([, init]) => (init as RequestInit | undefined)?.method ?? 'GET');
    expect(methods.filter((m) => m !== 'GET')).toEqual([]);
    expect(methods.length).toBeLessThanOrEqual(1);
  });

  it('does not offer a retry for non-retryable errors (no model configured)', async () => {
    server.onChunk = () => json(503, { code: 'no_model', error: 'none', retryable: false });
    installServer(server);
    renderView();
    await generate();
    const alert = await screen.findByTestId('study-error');
    expect(alert).toHaveAttribute('data-code', 'no_model');
    expect(alert).toHaveTextContent('No free study model is configured yet.');
    expect(within(alert).queryByRole('button', { name: /Try again/ })).not.toBeInTheDocument();
  });

  it('does not retry a link the server rejects', async () => {
    let calls = 0;
    server.onTranscript = () => { calls++; return json(400, { code: 'invalid_url', error: 'bad' }); };
    installServer(server);
    renderView();
    await generate();
    const alert = await screen.findByTestId('study-error');
    expect(alert).toHaveAttribute('data-code', 'invalid_url');
    expect(alert).toHaveTextContent('Paste a valid YouTube link or video id.');
    expect(within(alert).queryByRole('button', { name: /Try again/ })).not.toBeInTheDocument();
    expect(calls).toBe(1);
  });

  it('copies the notes as Markdown', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    installServer(server);
    renderView();
    await generate();
    await screen.findByTestId('study-result');
    fireEvent.click(screen.getByTestId('study-copy'));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    const md = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(md).toContain('# Photosynthesis guide');
    expect(md).toContain('[0:05](https://youtu.be/dQw4w9WgXcQ?t=5)');
    expect(md).toContain('$$\n6CO_2');
  });

  it('locks the form and history while a section is regenerating (no out-of-order results)', async () => {
    let fail = true;
    const gate: { release?: () => void } = {};
    server.onChunk = (body) => {
      const { index } = body.chunk as { index: number };
      if (index === 1 && fail) return json(400, { code: 'invalid_request', error: 'bad part' });
      return json(200, { notes: chunkNotes(index), index });
    };
    const fetchMock = installServer(server);
    renderView();
    await generate();
    await screen.findByTestId('study-result');
    // Hold the regeneration request open.
    const original = server.onChunk;
    server.onChunk = undefined;
    const passthrough = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && String(init.body).includes('"action":"chunk"')) {
        await new Promise<void>((r) => { gate.release = r; });
        fail = false;
        server.onChunk = original;
      }
      return passthrough(url, init);
    });

    fireEvent.click(screen.getByTestId('study-retry-missing'));
    await waitFor(() => expect(gate.release).toBeDefined());
    expect(screen.getByTestId('study-generate')).toBeDisabled();
    expect(screen.getByTestId('study-url')).toBeDisabled();
    expect(screen.getByTestId('study-language')).toBeDisabled();
    for (const button of within(screen.getByTestId('study-history')).getAllByRole('button')) expect(button).toBeDisabled();

    act(() => gate.release!());
    await waitFor(() => expect(screen.getByTestId('study-coverage')).toHaveAttribute('data-status', 'complete'));
    expect(screen.getByTestId('study-url')).not.toBeDisabled();
  });

  it('labels an environment on the legacy study service and never calls its results complete', async () => {
    const pack = {
      title: 'Old service pack', summary: 'Summary',
      notes: [{ heading: 'Intro', body: 'Body', timestamp: 0 }],
      quiz: [{ question: 'Q?', options: ['a', 'b', 'c', 'd'], answerIndex: 9, explanation: 'x' }, { question: 'Valid?', options: ['a', 'b', 'c', 'd'], answerIndex: 1, explanation: 'y' }],
      flashcards: [{ front: 'F', back: 'B' }],
    };
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      // The deployed v1 function answers GET with { ok: true } and POST with { pack, videoId } (no coverage).
      if (!init || init.method === 'GET') return json(200, { ok: true });
      server.bodies.push(JSON.parse(String(init.body)) as Body);
      return json(200, { pack, videoId: 'dQw4w9WgXcQ' });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderView();
    expect(await screen.findByTestId('study-legacy-backend')).toHaveTextContent('older study service');
    expect(screen.queryByText(/reads the whole transcript/)).not.toBeInTheDocument();

    await generate();
    await screen.findByTestId('study-result');
    const coverage = screen.getByTestId('study-coverage');
    expect(coverage).toHaveAttribute('data-status', 'unverified');
    expect(coverage).toHaveTextContent('Coverage not verified');
    expect(document.body).not.toHaveTextContent('Complete coverage');
    expect(await screen.findByText('Study notes ready — coverage could not be verified')).toBeInTheDocument();
    expect(within(screen.getByTestId('study-history')).getByText('Unverified')).toBeInTheDocument();
    expect(within(screen.getByTestId('study-history')).queryByText('Complete')).not.toBeInTheDocument();
    // Legacy single call: exactly one POST, the old request shape, never retried; no section regeneration offered.
    expect(server.bodies).toEqual([{ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', language: 'English' }]);
    expect(screen.queryByTestId('study-retry-missing')).not.toBeInTheDocument();
    // The invalid answer index was dropped, not defaulted to option A.
    fireEvent.click(screen.getByTestId('study-tab-quiz'));
    expect(screen.getAllByTestId('study-quiz-question')).toHaveLength(1);
  });

  describe('manual import is offered only when protocol 2 is confirmed (B2)', () => {
    /** The deployed v1 function: GET { ok: true }; caption failures are HTTP 400 without a fallback hint. */
    function installLegacy(code: string, error: string) {
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        if (!init || init.method === 'GET') return json(200, { ok: true });
        server.bodies.push(JSON.parse(String(init.body)) as Body);
        return json(400, { error, code, request_id: 'v1' });
      });
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    }

    function expectNoImportOffer(alert: HTMLElement) {
      expect(alert).not.toHaveTextContent(/paste|upload/i);
      expect(screen.queryByTestId('study-use-manual')).not.toBeInTheDocument();
      expect(screen.queryByRole('tab', { name: 'Paste transcript / subtitles' })).not.toBeInTheDocument();
      expect(screen.queryByTestId('study-manual-text')).not.toBeInTheDocument();
    }

    it('v1 + no captions: explains the problem without offering the unsupported import', async () => {
      installLegacy('no_captions', 'This video has no captions or subtitles to study from.');
      renderView();
      expect(await screen.findByTestId('study-legacy-backend')).toBeInTheDocument();
      expect(screen.queryByRole('tab', { name: 'Paste transcript / subtitles' })).not.toBeInTheDocument();
      await generate('https://youtu.be/dQw4w9WgXcQ');
      const alert = await screen.findByTestId('study-error');
      expect(alert).toHaveAttribute('data-code', 'no_captions');
      expect(alert).toHaveTextContent('This video has no captions or subtitles, so there is no transcript to study from.');
      expectNoImportOffer(alert);
      // Not retryable (the captions will not appear on retry), and still exactly one v1-shaped request.
      expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
      expect(server.bodies).toEqual([{ url: 'https://youtu.be/dQw4w9WgXcQ', language: 'English' }]);
    });

    it('v1 + video unavailable: explains the problem without offering the unsupported import', async () => {
      installLegacy('video_unavailable', 'This video is not available.');
      renderView();
      expect(await screen.findByTestId('study-legacy-backend')).toBeInTheDocument();
      await generate('https://youtu.be/dQw4w9WgXcQ');
      const alert = await screen.findByTestId('study-error');
      expect(alert).toHaveAttribute('data-code', 'video_unavailable');
      expect(alert).toHaveTextContent('This video is not available');
      expectNoImportOffer(alert);
    });

    it('v1 + transient caption failure: keeps the retry action, still no import offer', async () => {
      installLegacy('transcript_unavailable', 'Captions could not be read.');
      renderView();
      expect(await screen.findByTestId('study-legacy-backend')).toBeInTheDocument();
      await generate();
      const alert = await screen.findByTestId('study-error');
      expect(alert).toHaveAttribute('data-code', 'transcript_unavailable');
      expectNoImportOffer(alert);
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    });

    it('v2 + no captions in Hindi: the suggestion is translated', async () => {
      server.onTranscript = () => json(422, { code: 'no_captions', error: 'none', fallback: 'manual_transcript', retryable: false });
      installServer(server);
      act(() => setLanguage('hi'));
      renderView();
      await generate();
      const alert = await screen.findByTestId('study-error');
      expect(alert).toHaveTextContent('इसकी जगह आप ट्रांसक्रिप्ट पेस्ट कर सकते हैं');
      expect(screen.getByTestId('study-use-manual')).toBeInTheDocument();
    });

    it('unknown protocol (probe network failure): no import offer even if the server hints one; retry kept', async () => {
      let transcriptCalls = 0;
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        if (!init || init.method === 'GET') throw new TypeError('Failed to fetch');
        const body = JSON.parse(String(init.body)) as Body;
        server.bodies.push(body);
        transcriptCalls++;
        return transcriptCalls === 1
          ? json(422, { code: 'no_captions', error: 'none', fallback: 'manual_transcript', retryable: false })
          : json(502, { code: 'transcript_unavailable', error: 'yt', retryable: true });
      });
      vi.stubGlobal('fetch', fetchMock);
      renderView();
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      expect(screen.queryByTestId('study-legacy-backend')).not.toBeInTheDocument();
      expect(screen.queryByRole('tab', { name: 'Paste transcript / subtitles' })).not.toBeInTheDocument();

      await generate();
      let alert = await screen.findByTestId('study-error');
      expect(alert).toHaveAttribute('data-code', 'no_captions');
      expectNoImportOffer(alert);

      // A transient failure on an unknown service still offers a manual retry (never an automatic one).
      await generate('https://youtu.be/9bZkp7q19f0');
      alert = await screen.findByTestId('study-error');
      await waitFor(() => expect(alert).toHaveAttribute('data-code', 'transcript_unavailable'));
      expectNoImportOffer(alert);
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
      expect(server.bodies.filter((b) => b.action === 'transcript')).toHaveLength(2);
    });

    it('unknown protocol (service unreachable): network error keeps retry and offers no import', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
      renderView();
      await generate();
      const alert = await screen.findByTestId('study-error');
      expect(alert).toHaveAttribute('data-code', 'network');
      expectNoImportOffer(alert);
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    });

    it('v2: imports a pasted transcript', async () => {
      server.onTranscript = (body) => json(200, transcriptPlan(1, { videoId: null, source: 'import', title: (body.manual as Body).title ?? null, track: { language: null, kind: 'import', format: 'plain' }, timed: false, transcriptStart: null, transcriptEnd: null }));
      installServer(server);
      renderView();
      fireEvent.click(await screen.findByRole('tab', { name: 'Paste transcript / subtitles' }));
      fireEvent.change(screen.getByTestId('study-manual-text'), { target: { value: 'Energy is conserved.\nEntropy increases.' } });
      fireEvent.click(screen.getByTestId('study-generate'));
      await screen.findByTestId('study-result');
      const call = server.bodies.find((b) => b.action === 'transcript')!;
      expect(call.manual).toMatchObject({ text: 'Energy is conserved.\nEntropy increases.' });
      expect(call.url).toBeUndefined();
      expect(screen.getByTestId('study-coverage')).toHaveTextContent('Based on the transcript you imported.');
    });

    it('v2: imports an uploaded subtitle file', async () => {
      const srt = '1\n00:00:01,000 --> 00:00:03,000\nHello class\n';
      server.onTranscript = () => json(200, transcriptPlan(1, { videoId: null, source: 'import', title: 'lecture', track: { language: null, kind: 'import', format: 'srt' } }));
      installServer(server);
      renderView();
      fireEvent.click(await screen.findByRole('tab', { name: 'Paste transcript / subtitles' }));
      const file = new File([srt], 'lecture.srt', { type: 'text/plain' });
      fireEvent.change(screen.getByTestId('study-manual-file'), { target: { files: [file] } });
      await waitFor(() => expect(screen.getByTestId('study-manual-text')).toHaveValue(srt));
      expect(screen.getByText('lecture.srt')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('study-generate'));
      await screen.findByTestId('study-result');
      const call = server.bodies.find((b) => b.action === 'transcript')!;
      expect(call.manual).toMatchObject({ text: srt, filename: 'lecture.srt', title: 'lecture' });
    });
  });

  it('shows no legacy label when the updated service is deployed', async () => {
    installServer(server);
    renderView();
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('study-legacy-backend')).not.toBeInTheDocument();
    expect(screen.getByText(/reads the whole transcript/)).toBeInTheDocument();
  });
});
