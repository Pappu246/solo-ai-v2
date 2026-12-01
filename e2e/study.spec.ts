/**
 * Study mode end to end against the mocked protocol-2 study function:
 * full-transcript notes with real progress and coverage, quiz/flashcards,
 * search, timestamp links, partial coverage + retry, the no-captions
 * fallback, history and Hindi.
 */
import AxeBuilder from '@axe-core/playwright';
import { test, expect } from './support/fixtures';

const VIDEO = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

test.describe('study: full transcript', () => {
  test.use({ backendOptions: { study: { chunks: 4, chunkDelayMs: 150 } } });

  test('builds notes from every part with progress, coverage, tabs, search and links', async ({ page, backend }) => {
    await page.goto('/study');
    await expect(page.getByRole('heading', { name: 'Study', level: 1 }).first()).toBeVisible();
    await page.getByTestId('study-url').fill(VIDEO);
    await expect(page.getByText('Detected: Watch link')).toBeVisible();
    await page.getByTestId('study-generate').click();

    // Real progress through the transcript parts.
    await expect(page.getByTestId('study-progress')).toBeVisible();
    await expect(page.getByTestId('study-progress')).toContainText(/Making notes for part \d \/ 4/);

    const result = page.getByTestId('study-result');
    await expect(result).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Thermodynamics study guide' })).toBeVisible();
    const coverage = page.getByTestId('study-coverage');
    await expect(coverage).toHaveAttribute('data-status', 'complete');
    await expect(coverage).toContainText('Complete coverage — all 600 transcript lines were processed.');

    // Every part of the video is represented, in order, including the last one.
    await expect(page.getByTestId('study-section')).toHaveCount(4);
    await expect(page.getByTestId('study-section').last()).toContainText('Carnot cycle');
    await expect(page.getByTestId('study-section-nav').getByRole('link')).toHaveCount(4);
    await expect(page.getByText('Energy, heat and entropy')).toBeVisible();
    await expect(page.getByTestId('study-revision')).toContainText('Entropy tends to increase');
    await expect(page.getByTestId('study-formulas')).toBeVisible();

    // Timestamp jump links point at the exact moment.
    await expect(page.getByTestId('study-section').nth(3).getByTestId('study-timestamp')).toHaveAttribute('href', 'https://youtu.be/dQw4w9WgXcQ?t=1815');

    // Search within notes.
    await page.getByTestId('study-search').fill('entropy');
    await expect(page.getByTestId('study-section')).toHaveCount(1);
    await page.getByTestId('study-search').fill('');

    // Quiz built from the whole transcript.
    await page.getByTestId('study-tab-quiz').click();
    await expect(page.getByTestId('study-quiz-question')).toHaveCount(4);
    await page.getByTestId('study-quiz-question').last().getByRole('button', { name: /Carnot cycle/ }).click();
    await expect(page.getByTestId('study-quiz-score')).toContainText('Score: 1 / 1');

    // Flashcards.
    await page.getByTestId('study-tab-flashcards').click();
    await page.getByTestId('study-flashcard').click();
    await expect(page.getByTestId('study-flashcard')).toContainText('Definition from part 1');

    // Every Study request carried the publishable key + bearer token, one chunk call per part.
    const calls = backend.log.filter((r) => r.url.startsWith('/functions/v1/study'));
    expect(calls.length).toBeGreaterThanOrEqual(7);
    for (const c of calls) {
      expect(c.headers['apikey']).toBeTruthy();
      expect(c.headers['authorization']).toMatch(/^Bearer /);
    }

    // History survives a reload and reopens without new model calls.
    await page.reload();
    await expect(page.getByTestId('study-history')).toContainText('Thermodynamics lecture');
    const before = backend.log.filter((r) => r.url.startsWith('/functions/v1/study') && r.method === 'POST').length;
    await page.getByTestId('study-history').getByRole('button', { name: 'Thermodynamics lecture' }).click();
    await expect(page.getByTestId('study-coverage')).toHaveAttribute('data-status', 'complete');
    expect(backend.log.filter((r) => r.url.startsWith('/functions/v1/study') && r.method === 'POST').length).toBe(before);
  });

  test('has no serious accessibility violations', async ({ page, backend }) => {
    void backend; // installs the mocked Supabase + session
    await page.goto('/study');
    await page.getByTestId('study-url').fill(VIDEO);
    await page.getByTestId('study-generate').click();
    await expect(page.getByTestId('study-result')).toBeVisible();
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).include('[data-testid="study-result"]').analyze();
    const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
    expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
  });
});

test.describe('study: partial coverage', () => {
  test.use({ backendOptions: { study: { chunks: 3, failChunksOnce: [1] } } });

  test('never claims complete coverage when a part failed, and retries just that part', async ({ page, backend }) => {
    await page.goto('/study');
    await page.getByTestId('study-url').fill('https://youtu.be/dQw4w9WgXcQ');
    await page.getByTestId('study-generate').click();
    const coverage = page.getByTestId('study-coverage');
    await expect(coverage).toHaveAttribute('data-status', 'partial');
    await expect(coverage).toContainText('Partial coverage — 300 / 450 transcript lines (66%)');
    await expect(coverage).toContainText('10:00–20:00');
    await expect(page.getByTestId('study-section')).toHaveCount(2);

    const chunkCalls = () => backend.log.filter((r) => r.url.startsWith('/functions/v1/study') && r.method === 'POST').length;
    const before = chunkCalls();
    await page.getByTestId('study-retry-missing').click();
    await expect(coverage).toHaveAttribute('data-status', 'complete');
    await expect(page.getByTestId('study-section')).toHaveCount(3);
    // One chunk call + one synthesis refresh (coverage became complete).
    expect(chunkCalls() - before).toBe(2);
  });
});

test.describe('study: no captions', () => {
  test.use({ backendOptions: { study: { noCaptions: true } } });

  test('explains the problem and imports a pasted transcript instead (no invented content)', async ({ page, backend }) => {
    void backend;
    await page.goto('/study');
    await page.getByTestId('study-url').fill('https://youtube.com/shorts/dQw4w9WgXcQ');
    await expect(page.getByText('Detected: Shorts link')).toBeVisible();
    await page.getByTestId('study-generate').click();
    const error = page.getByTestId('study-error');
    await expect(error).toContainText('This video has no captions or subtitles');
    // Protocol 2 is confirmed, so the import suggestion is offered.
    await expect(error).toContainText('You can paste a transcript or upload a subtitle file instead.');
    await expect(page.getByTestId('study-result')).toHaveCount(0);

    await page.getByTestId('study-use-manual').click();
    await page.getByTestId('study-manual-text').fill('Heat flows from hot to cold.\nEnergy is conserved.\nEntropy increases.');
    await page.getByTestId('study-generate').click();
    await expect(page.getByTestId('study-coverage')).toHaveAttribute('data-status', 'complete');
    await expect(page.getByTestId('study-coverage')).toContainText('Based on the transcript you imported.');
    // Untimed text: no fabricated timestamps.
    await expect(page.getByTestId('study-timestamp')).toHaveCount(0);
  });

  test('imports a subtitle file', async ({ page, backend }) => {
    void backend;
    await page.goto('/study');
    await page.getByRole('tab', { name: 'Paste transcript / subtitles' }).click();
    await page.getByTestId('study-manual-file').setInputFiles({ name: 'lecture.srt', mimeType: 'text/plain', buffer: Buffer.from('1\n00:00:01,000 --> 00:00:03,000\nHello class\n') });
    await expect(page.getByText('lecture.srt')).toBeVisible();
    await page.getByTestId('study-generate').click();
    await expect(page.getByTestId('study-result')).toBeVisible();
  });
});

test.describe('study: Hindi', () => {
  test('notes language follows the app language', async ({ page, backend }) => {
    await page.addInitScript(() => {
      const raw = localStorage.getItem('solo-ai-settings');
      const settings = raw ? JSON.parse(raw) : {};
      localStorage.setItem('solo-ai-settings', JSON.stringify({ ...settings, language: 'hi' }));
    });
    await page.goto('/study');
    await expect(page.getByTestId('study-language')).toHaveValue('Hindi');
    await page.getByTestId('study-url').fill(VIDEO);
    await page.getByTestId('study-generate').click();
    await expect(page.getByTestId('study-coverage')).toContainText('पूरी कवरेज');
    await expect(page.getByTestId('study-section').first()).toContainText('(हिंदी)');
    const posts = backend.log.filter((r) => r.url.startsWith('/functions/v1/study') && r.method === 'POST');
    expect(posts.length).toBeGreaterThan(0);
  });
});

test.describe('study: legacy backend (the deployed v1 function)', () => {
  test.use({ backendOptions: { study: { legacy: true } } });

  test('labels the environment and never presents single-call results as complete', async ({ page, backend }) => {
    await page.goto('/study');
    const banner = page.getByTestId('study-legacy-backend');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('older study service');
    await expect(page.getByText(/reads the whole transcript/)).toHaveCount(0);

    await page.getByTestId('study-url').fill(VIDEO);
    await page.getByTestId('study-generate').click();
    await expect(page.getByTestId('study-result')).toBeVisible();
    const coverage = page.getByTestId('study-coverage');
    await expect(coverage).toHaveAttribute('data-status', 'unverified');
    await expect(coverage).toContainText('Coverage not verified');
    await expect(page.getByText('Complete coverage')).toHaveCount(0);
    await expect(page.getByTestId('study-history')).toContainText('Unverified');
    await expect(page.getByTestId('study-retry-missing')).toHaveCount(0);
    // Exactly one legacy request in the old shape (no chunked actions, no automatic retry).
    expect(backend.studyLegacyPosts).toEqual([{ url: VIDEO, language: 'English' }]);
    // The question with an invalid answer index was dropped, not defaulted to option A.
    await page.getByTestId('study-tab-quiz').click();
    await expect(page.getByTestId('study-quiz-question')).toHaveCount(1);
    // The legacy banner and unverified badge are accessible (contrast, roles).
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).include('[data-testid="study-legacy-backend"]').include('[data-testid="study-coverage"]').analyze();
    const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
    expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
  });

  test('does not offer transcript import, which the old service cannot do', async ({ page, backend }) => {
    await page.goto('/study');
    await expect(page.getByTestId('study-legacy-backend')).toBeVisible();
    await expect(page.getByRole('tab', { name: /paste|import/i })).toHaveCount(0);
    await expect(page.getByTestId('study-manual-text')).toHaveCount(0);
    await expect(page.getByTestId('study-manual-file')).toHaveCount(0);
    expect(backend.studyLegacyPosts).toEqual([]);
  });

  for (const c of [
    { name: 'no captions', url: 'https://youtu.be/noCaptions1', code: 'no_captions', text: 'This video has no captions or subtitles, so there is no transcript to study from.' },
    { name: 'video unavailable', url: 'https://youtu.be/unavailabl1', code: 'video_unavailable', text: 'This video is not available' },
  ]) {
    test(`${c.name}: explains the problem without promising an unsupported import`, async ({ page, backend }) => {
      await page.goto('/study');
      await expect(page.getByTestId('study-legacy-backend')).toBeVisible();
      await page.getByTestId('study-url').fill(c.url);
      await page.getByTestId('study-generate').click();
      const error = page.getByTestId('study-error');
      await expect(error).toHaveAttribute('data-code', c.code);
      await expect(error).toContainText(c.text);
      await expect(error).not.toContainText(/paste|upload/i);
      await expect(page.getByTestId('study-use-manual')).toHaveCount(0);
      await expect(page.getByRole('tab', { name: /paste|import/i })).toHaveCount(0);
      await expect(page.getByTestId('study-result')).toHaveCount(0);
      expect(backend.studyLegacyPosts).toEqual([{ url: c.url, language: 'English' }]);
    });
  }
});

test.describe('study: unknown service (capability probe fails)', () => {
  test.use({ backendOptions: { study: { noCaptions: true, probeFails: true } } });

  test('does not advertise import when it cannot be confirmed to work', async ({ page, backend }) => {
    await page.goto('/study');
    await page.getByTestId('study-url').fill(VIDEO);
    await page.getByTestId('study-generate').click();
    const error = page.getByTestId('study-error');
    // The server even hints at import, but the protocol is unconfirmed: no promise, no action.
    await expect(error).toHaveAttribute('data-code', 'no_captions');
    await expect(error).not.toContainText(/paste|upload/i);
    await expect(page.getByTestId('study-use-manual')).toHaveCount(0);
    await expect(page.getByRole('tab', { name: /paste|import/i })).toHaveCount(0);
    await expect(page.getByTestId('study-legacy-backend')).toHaveCount(0);
    // An unconfirmed service gets exactly one request (it might be the paid v1 single call).
    const posts = backend.log.filter((r) => r.url.startsWith('/functions/v1/study') && r.method === 'POST');
    expect(posts).toHaveLength(1);
  });
});

