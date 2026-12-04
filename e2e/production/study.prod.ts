/**
 * Authenticated Study smoke against REAL production (no mocks).
 *
 * Signs in through the production login form with the dedicated smoke account,
 * generates a Study guide from a real public YouTube video through the deployed
 * frontend + `study` Edge Function — the job's ONLY generation (the API layer is
 * zero-spend in CI) — then proves:
 *   transcript extraction → notes → quiz → flashcards → complete coverage →
 *   history persisted (localStorage) → survives reload → reopens without any
 *   new model call.
 *
 * Isolation: a fresh browser context (empty storage) per run; the only server-side
 * writes are the smoke account's own usage counters. Nothing is deleted.
 * Run with: npx playwright test -c playwright.production.config.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { test, expect, type Page, type Request } from '@playwright/test';
import {
  PROVIDER_ATTEMPTS_PER_REQUEST, canonicalVideoUrl, defaultJobBudget, isValidFlashcard, isValidQuizQuestion,
  parseBoundedInt, remainingBudget, videoIdFromUrl,
} from '../../scripts/study-smoke-lib.mjs';

/** Usage record written by scripts/study-production-smoke.mjs (job-wide budget + validated URL). */
function apiUsage(): { generationRequests?: number; jobBudget?: number; videoUrl?: string | null } | null {
  const file = process.env.STUDY_SMOKE_USAGE_FILE;
  if (!file) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}
const USAGE = apiUsage();
// Strict parsing: any malformed cap yields a zero budget (fail closed), never NaN.
const MAX_CHUNKS = parseBoundedInt(process.env.SMOKE_STUDY_MAX_CHUNKS, { min: 1, max: 8, fallback: 4 });
const JOB_BUDGET = MAX_CHUNKS === null ? null
  : parseBoundedInt(USAGE ? String(USAGE.jobBudget ?? '') : process.env.SMOKE_STUDY_JOB_BUDGET, { min: 2, max: 40, fallback: defaultJobBudget(MAX_CHUNKS) });
// In CI the API layer always runs first; without its record the browser layer may spend at most one pass.
const GENERATION_BUDGET = MAX_CHUNKS === null || JOB_BUDGET === null ? 0
  : USAGE ? remainingBudget(JOB_BUDGET, USAGE) : MAX_CHUNKS + 1;
// Only a validated, canonical URL is ever typed into the app — never the raw dispatch input.
const VIDEO_ID = videoIdFromUrl(USAGE?.videoUrl || process.env.SMOKE_STUDY_VIDEO_URL?.trim() || 'dQw4w9WgXcQ');
const VIDEO_URL = VIDEO_ID ? canonicalVideoUrl(VIDEO_ID) : '';
const EMAIL = process.env.SMOKE_USER_EMAIL?.trim() || '';
const PASSWORD = process.env.SMOKE_USER_PASSWORD || '';
const FORBIDDEN = (process.env.SMOKE_FORBIDDEN_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
const GENERATION_TIMEOUT_MS = Number(process.env.SMOKE_STUDY_GENERATION_TIMEOUT_MS || 9 * 60_000);
const HISTORY_PREFIX = 'solo-ai-study-packs:user:';
const LEGACY_HISTORY_KEY = 'solo-ai-study-packs';

interface StoredEntry {
  key: string;
  videoId: string | null;
  title: string;
  language: string;
  guide: { sections: unknown[]; quiz: unknown[]; flashcards: unknown[] };
  coverage: { status: string; source: string; totalSegments: number; processedSegments: number; totalChunks: number; processedChunks: number; captionKind: string | null };
}

/** Study function POSTs by action — counted from the real network, bodies never logged. */
function trackStudyCalls(page: Page) {
  const posts: { action: string; status: number | null }[] = [];
  page.on('requestfinished', async (req: Request) => {
    if (req.method() !== 'POST' || !req.url().includes('/functions/v1/study')) return;
    let action = 'legacy';
    try { action = (req.postDataJSON() as { action?: string })?.action ?? 'legacy'; } catch { /* keep legacy */ }
    const res = await req.response().catch(() => null);
    posts.push({ action, status: res?.status() ?? null });
  });
  page.on('requestfailed', (req: Request) => {
    if (req.method() === 'POST' && req.url().includes('/functions/v1/study')) posts.push({ action: 'failed', status: null });
  });
  return posts;
}

/**
 * Job-wide cost cap for the browser layer. Requests are passed through to the REAL
 * backend unchanged (route.continue — nothing is mocked); a model-spending request
 * beyond the remaining budget is aborted before it leaves the browser, and the test fails.
 */
async function enforceGenerationBudget(page: Page, budget: number) {
  const state = { spent: 0, blocked: 0 };
  await page.route('**/functions/v1/study', async (route) => {
    const req = route.request();
    if (req.method() === 'POST') {
      let action = 'legacy';
      try { action = (req.postDataJSON() as { action?: string })?.action ?? 'legacy'; } catch { /* legacy */ }
      if (action !== 'transcript') {
        if (state.spent >= budget) { state.blocked++; return route.abort('blockedbyclient'); }
        state.spent++;
      }
    }
    return route.continue();
  });
  return state;
}

async function readHistory(page: Page): Promise<StoredEntry[]> {
  return page.evaluate(({ prefix, legacyKey }) => {
    // This production smoke uses a fresh browser context. Exactly one scoped
    // cache must exist, and the old cross-account global key must be gone.
    const keys = Object.keys(localStorage).filter((key) => key.startsWith(prefix));
    if (keys.length !== 1 || localStorage.getItem(legacyKey) !== null) return [];
    try { return JSON.parse(localStorage.getItem(keys[0]) || '[]'); } catch { return []; }
  }, { prefix: HISTORY_PREFIX, legacyKey: LEGACY_HISTORY_KEY });
}

test('authenticated YouTube Study generation, history persistence and reopen (production)', async ({ page }) => {
  // Booleans only: an assertion message must never be able to print a credential value.
  expect(Boolean(EMAIL) && Boolean(PASSWORD), 'Missing SMOKE_USER_EMAIL / SMOKE_USER_PASSWORD GitHub Actions secrets for the dedicated smoke account').toBe(true);
  expect(FORBIDDEN.includes(EMAIL.toLowerCase()), 'SMOKE_USER_EMAIL is a forbidden (personal/owner) account').toBe(false);
  expect(VIDEO_ID, 'SMOKE_STUDY_VIDEO_URL must be a YouTube link the Study function accepts').toBeTruthy();
  expect(GENERATION_BUDGET, `no generation budget left for the browser layer (job budget ${JOB_BUDGET})`).toBeGreaterThan(0);
  const videoId = VIDEO_ID!;
  const posts = trackStudyCalls(page);
  const budget = await enforceGenerationBudget(page, GENERATION_BUDGET);

  await test.step('sign in through the production login form', async () => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await page.getByLabel('Email').fill(EMAIL);
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    const token = page.waitForResponse((r) => r.url().includes('/auth/v1/token') && r.request().method() === 'POST');
    await page.getByRole('button', { name: 'Sign in' }).click();
    expect((await token).status(), 'Supabase Auth sign-in status').toBe(200);
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeHidden();
  });

  await test.step('open Study mode on the deployed frontend', async () => {
    await page.goto('/study');
    await expect(page.getByRole('heading', { name: 'Study', level: 1 }).first()).toBeVisible();
    await expect(page.getByTestId('study-legacy-backend')).toHaveCount(0);
  });

  await test.step('generate notes from a real YouTube video', async () => {
    await page.getByTestId('study-url').fill(VIDEO_URL);
    await page.getByTestId('study-generate').click();
    const outcome = page.getByTestId('study-result').or(page.getByTestId('study-error'));
    await expect(outcome.first()).toBeVisible({ timeout: GENERATION_TIMEOUT_MS });
    // Wait until the run has fully settled (progress gone) before judging it.
    await expect(page.getByTestId('study-progress')).toHaveCount(0, { timeout: GENERATION_TIMEOUT_MS });
    expect(budget.blocked, `browser layer exceeded its ${GENERATION_BUDGET} generation-request budget`).toBe(0);
    if (await page.getByTestId('study-error').isVisible()) {
      const message = (await page.getByTestId('study-error').innerText()).slice(0, 300);
      throw new Error(`Study generation failed in production: ${message}`);
    }
    await expect(page.getByTestId('study-result')).toBeVisible();
  });

  await test.step('transcript was extracted from YouTube by the production function', async () => {
    const transcriptCalls = posts.filter((p) => p.action === 'transcript');
    expect(transcriptCalls.some((p) => p.status === 200), `transcript POST statuses: ${JSON.stringify(transcriptCalls)}`).toBe(true);
    const entry = (await readHistory(page)).find((e) => e.videoId === videoId);
    expect(entry, 'saved Study entry for the video').toBeTruthy();
    expect(entry!.coverage.source).toBe('youtube');
    expect(entry!.coverage.totalSegments).toBeGreaterThan(0);
    expect(['manual', 'asr']).toContain(entry!.coverage.captionKind);
  });

  await test.step('complete coverage indicator', async () => {
    await expect(page.getByTestId('study-coverage')).toHaveAttribute('data-status', 'complete');
    await expect(page.getByTestId('study-coverage')).toContainText('Complete coverage');
    const chunkCalls = posts.filter((p) => p.action === 'chunk');
    expect(chunkCalls.length, 'one chunk call per transcript part').toBeGreaterThan(0);
    // This is the job's only generation: every transcript part must have produced notes.
    const stored = (await readHistory(page)).find((e) => e.videoId === videoId);
    expect(stored?.coverage.processedChunks, 'all parts processed').toBe(stored?.coverage.totalChunks);
    expect(chunkCalls.filter((p) => p.status === 200).length, 'successful chunk generations ≥ parts').toBeGreaterThanOrEqual(stored?.coverage.totalChunks ?? 1);
    expect(posts.some((p) => p.action === 'synthesize' && p.status === 200), 'synthesis call succeeded').toBe(true);
  });

  await test.step('notes are rendered', async () => {
    expect(await page.getByTestId('study-section').count()).toBeGreaterThan(0);
    await expect(page.getByTestId('study-section').first()).not.toBeEmpty();
  });

  await test.step('quiz is generated and answerable', async () => {
    await page.getByTestId('study-tab-quiz').click();
    const questions = page.getByTestId('study-quiz-question');
    expect(await questions.count()).toBeGreaterThan(0);
    await questions.first().getByRole('button').first().click();
    await expect(page.getByTestId('study-quiz-score')).toContainText(/\/ 1/);
  });

  await test.step('flashcards are generated', async () => {
    await page.getByTestId('study-tab-flashcards').click();
    await expect(page.getByTestId('study-flashcard').first()).toBeVisible();
    await expect(page.getByTestId('study-flashcard').first()).not.toBeEmpty();
  });

  let saved: StoredEntry | undefined;
  await test.step('study is persisted to history', async () => {
    saved = (await readHistory(page)).find((e) => e.videoId === videoId);
    expect(saved, 'history entry').toBeTruthy();
    expect(saved!.coverage.status).toBe('complete');
    expect(saved!.coverage.processedSegments).toBe(saved!.coverage.totalSegments);
    expect(saved!.guide.sections.length).toBeGreaterThan(0);
    expect(saved!.guide.quiz.length).toBeGreaterThan(0);
    expect(saved!.guide.flashcards.length).toBeGreaterThan(0);
    // Same contract checks as the API layer (unique options, answer index in range, non-empty cards).
    expect(saved!.guide.quiz.every((q) => isValidQuizQuestion(q)), 'every saved quiz question is well-formed and unambiguous').toBe(true);
    expect(saved!.guide.flashcards.every((c) => isValidFlashcard(c)), 'every saved flashcard has a front and back').toBe(true);
  });

  await test.step('history survives a reload and reopens without new model calls', async () => {
    await page.reload();
    const history = page.getByTestId('study-history');
    await expect(history).toBeVisible();
    await expect(history.getByTitle(saved!.title, { exact: true })).toBeVisible();
    expect((await readHistory(page)).some((e) => e.key === saved!.key), 'entry still stored after reload').toBe(true);
    const before = posts.length;
    await history.getByTitle(saved!.title, { exact: true }).click();
    await expect(page.getByTestId('study-result')).toBeVisible();
    await expect(page.getByTestId('study-coverage')).toHaveAttribute('data-status', 'complete');
    expect(await page.getByTestId('study-section').count()).toBeGreaterThan(0);
    // Give any (unexpected) regeneration a moment to start, then prove none happened.
    await page.waitForTimeout(2_000);
    expect(posts.length, 'reopening from history must not call the Study function').toBe(before);
  });

  // Counts only — never request/response bodies, tokens or the account email.
  const summary = posts.reduce<Record<string, number>>((acc, p) => { acc[`${p.action}:${p.status}`] = (acc[`${p.action}:${p.status}`] ?? 0) + 1; return acc; }, {});
  const line = `calls ${JSON.stringify(summary)}, generation requests ${budget.spent}/${GENERATION_BUDGET} (≤${budget.spent * PROVIDER_ATTEMPTS_PER_REQUEST} provider attempts; job budget ${JOB_BUDGET}), sections ${saved!.guide.sections.length}, quiz ${saved!.guide.quiz.length}, flashcards ${saved!.guide.flashcards.length}, segments ${saved!.coverage.processedSegments}/${saved!.coverage.totalSegments}, parts ${saved!.coverage.processedChunks}/${saved!.coverage.totalChunks}, coverage ${saved!.coverage.status}, history reopened without new calls`;
  console.log(`Study production browser smoke PASS — ${line}`);
  // The workflow turns this into a GitHub annotation (readable via the API even when raw logs are not).
  if (process.env.STUDY_SMOKE_SUMMARY_FILE) writeFileSync(process.env.STUDY_SMOKE_SUMMARY_FILE, line);
});
