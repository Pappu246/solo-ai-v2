# Production smoke gates

The dependency-free production smoke suite lives in `scripts/production-smoke.mjs`
and is wired by `.github/workflows/production-smoke.yml`.

## What each check proves

| Status | Meaning | Evidence |
| --- | --- | --- |
| **CODE READY** | The smoke script exists and parses | `node --check scripts/production-smoke.mjs` in CI |
| **CI VERIFIED** | Deterministic project checks passed | Green `CI` workflow: `validate`, `End-to-end (Playwright)`, and `Edge function (Deno)` |
| **DEPLOYMENT DETECTED** | A deployment or deployment workflow event was observed | GitHub `deployment_status` or `workflow_run` event |
| **RUNTIME VERIFIED** | The public smoke gate passed against the configured live base URL | Green `Public production smoke` job |
| **AUTHENTICATED SMOKE VERIFIED** | Authenticated image search returned usable thumbnails and the production proxy returned real image bytes | Green `Authenticated image-search + thumbnail smoke` job |
| **STUDY GENERATION VERIFIED** | A real YouTube video produced a complete-coverage Study guide (transcript, notes, quiz, flashcards, synthesis) and the browser history entry survived a reload and reopened without new calls | Green `Authenticated Study production smoke` job (both its API and browser steps) |

Report only the highest status supported by the recorded evidence. A skipped authenticated job is not a pass.

## Public production smoke

The public gate checks:

1. The configured frontend URL returns a successful response containing HTML.
2. The chat Edge Function rejects an unauthenticated request with HTTP 401.
3. The image-search Edge Function rejects an unauthenticated request with HTTP 401.
4. The image proxy rejects a malformed request cleanly with HTTP 400.

## Browser security response headers

The Vercel deployment sets these baseline headers on frontend routes:

| Header | Required value | Purpose |
| --- | --- | --- |
| `X-Content-Type-Options` | `nosniff` | Prevent MIME-type sniffing |
| `X-Frame-Options` | `DENY` | Prevent framing/clickjacking |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | Limit referrer details sent to other origins |
| `Permissions-Policy` | `camera=(), geolocation=(), microphone=(self)` | Disable camera/geolocation APIs while retaining same-origin voice input |

The smoke script checks these headers when `SMOKE_REQUIRE_SECURITY_HEADERS=true`. The workflow enables that check for manual production smoke runs and successful Vercel Production deployment events. It is disabled on pull requests because those checks target the current production URL, not the preview deployment.

## Content Security Policy — enforced

The Vercel deployment emits an enforced `Content-Security-Policy`, with both a `Reporting-Endpoints` target and a legacy `report-uri` target. Violations are still reported to `/api/csp-report`.

The initial policy reflects known runtime requirements: Supabase HTTPS/WSS connectivity, Google Fonts, local/blob PDF.js workers, microphone access via the existing Permissions Policy, and remote HTTPS images rendered from user/assistant markdown. `img-src https:` is intentionally broad because markdown currently permits remote HTTPS images; narrowing image sources requires a separate proxy/allowlist change. Inline script/style allowances remain for the existing theme bootstrap and application styling. These allowances should be revisited before enforcement.

The `/api/csp-report` receiver accepts bounded JSON report bodies, caps individual requests at 32 KiB and logs at most 20 reports per warm instance per minute. It logs only directive, disposition, status, and resource **origins** for reports whose document origin is the canonical production origin. It omits full paths, query strings, source samples, original policy text, referrer, and user-agent. Reports are untrusted and sampled; absence of logs is not proof of zero violations.

When `SMOKE_REQUIRE_CSP_REPORTING=true`, the smoke script checks that the enforced CSP header (with `default-src 'self'`, `object-src 'none'` and the reporting directives) and the Reporting API target are present, that no report-only header remains, and that `/api/csp-report` responds as a POST-only endpoint. The workflow enables this verification on manual runs and successful Production deployment events.

The e2e suite also runs under the enforced policy (`E2E_CSP=1 npx playwright test`); any violation fails the test.

The workflow defaults to the current production frontend and Supabase project. Set the following repository secrets only if these defaults need to be overridden:

- `SMOKE_BASE_URL` — frontend base URL.
- `SMOKE_SUPABASE_URL` — Supabase project URL.

For same-repository pull requests, the public smoke job checks the configured live base URL; it does not test a PR preview deployment. The public smoke job also runs for successful production deployment-status events and after a successful `Deploy Supabase AI Functions` workflow on `main`.

## Authenticated image-search and thumbnail smoke

The authenticated gate validates this complete live path:

**authenticated user → image-search Edge Function → thumbnail URL → production image proxy → actual image bytes**

It requires at least one valid HTTP(S) thumbnail URL from a real image-search response and a successful proxy response with HTTP 200 and an `image/*` content type.

### Credentials

Use a dedicated smoke-test account, not a personal account, and never use a service-role key.

The workflow can obtain a short-lived session token in either of these ways:

- Provide `SMOKE_JWT` as a GitHub Actions secret; or
- Configure `SMOKE_USER_EMAIL` and `SMOKE_USER_PASSWORD` as GitHub Actions secrets so the script can sign in through Supabase Auth.

The workflow currently supplies the project's public Supabase publishable client key to the login request. It is not a service-role key. If the Supabase project changes, make sure this public client key and the configured project URL still refer to the same project.

Set `SMOKE_REQUIRE_AUTH=true` for authenticated runs. The workflow already does this, so missing or invalid authentication details fail the job rather than being reported as a pass.

### When the authenticated gate runs

- **Manual run:** Open Actions → Production Smoke Gates → Run workflow and enable **Run the authenticated image-search + real-thumbnail checks**.
- **After deployment:** It runs after a successful `Deploy Supabase AI Functions` workflow on `main`.
- A normal pull-request run does not execute the authenticated job. The public smoke job and the deterministic CI jobs are separate checks.

No `PRODUCTION_SMOKE_ENABLED` variable is required by the current workflow.

## Authenticated Study production smoke

Job `Authenticated Study production smoke` in `.github/workflows/production-smoke.yml` verifies real Study generation in production — no mocks, no Deno unit tests, no service-role key, and JWT verification unchanged. It has two layers:

1. **API layer (zero model spend)**: `scripts/study-production-smoke.mjs`.
   - Confirms an unauthenticated `POST /functions/v1/study` still returns 401.
   - Signs in the dedicated smoke account (Supabase Auth password grant + public publishable key; a fresh short-lived token kept in memory only).
   - Checks `GET` health returns protocol 2.
   - Validates real YouTube caption extraction via `transcript` against the server contract: full coverage, chunk ownership adds up, no omitted ranges, chunk cap.
   - With `SMOKE_STUDY_API_GENERATE=true` (local backend diagnosis only, off in CI) it also generates every chunk and the synthesis and checks coverage.
2. **Browser layer (the job's single real generation)**: `e2e/production/study.prod.ts` (config `playwright.production.config.ts`).
   - Signs in through the production login form and generates the guide in the deployed app.
   - Checks that every transcript part produced notes and the synthesis succeeded.
   - Checks the complete-coverage badge, notes, an answerable quiz and flashcards. Every saved quiz question and flashcard is validated with the same contract validators as the API layer (unique options, answer index in range).
   - Verifies the entry is saved to Study history (browser `localStorage` key `solo-ai-study-packs`; history is client-side by design), survives a reload, and reopens with **zero** new Study requests.

### Configuration

| Name | Kind | Required | Purpose |
| --- | --- | --- | --- |
| `SMOKE_USER_EMAIL` | Actions secret | yes | Dedicated, non-personal smoke account (already used by the image smoke) |
| `SMOKE_USER_PASSWORD` | Actions secret | yes | Its password |
| `SMOKE_FORBIDDEN_EMAILS` | Actions secret | optional | Comma-separated accounts (e.g. the owner) the smoke must refuse to use |
| `study_video_url` | dispatch input | optional | Short public YouTube video with captions; default `dQw4w9WgXcQ` |

The smoke account must be approved by the access gate (listing it in the Edge Function secret `APPROVED_EMAILS` is the intended mechanism). `SMOKE_JWT` is intentionally **not** accepted by the Study smoke: a pasted token cannot be proven fresh or tied to the dedicated account. Missing secrets fail the job with the exact secret names; authentication is never skipped.

### Security and cost controls

- Credentials only come from GitHub Actions secrets; the token is masked (`::add-mask::`) and every logged line is redacted (tokens, bearer headers, emails, password).
- Playwright traces, screenshots and video are disabled in the production config so the typed password, Authorization headers and email are never recorded.
- Per-request timeouts (60 s transcript, 150 s generation) and bounded retries: transcript ≤2 transient retries; model-spending calls ≤1 retry each, drawn from a shared pool of 2, because the server already falls back across up to 3 models inside one request; ≤3 `rate_limited` waits honouring `retry_after` ≤60 s.
- **One generation per job, under a job-wide budget** (`SMOKE_STUDY_JOB_BUDGET=9` model-spending requests = one full pass of the largest allowed video + 4 retries, i.e. ≤27 worst-case provider attempts). The API layer is zero-spend and records its usage (0). The browser layer gets the remainder, enforced by intercepting Study POSTs, so in-app retries are inside the cap too. Allowed requests pass through unchanged to the real backend; any request over budget is aborted and the test fails. A missing usage record counts as fully spent (fail closed), and malformed caps are configuration failures with a zero budget.
- A chunk cap (`SMOKE_STUDY_MAX_CHUNKS=4`): the run fails rather than generating a long video. No automatic job retry, and a concurrency group so two runs never overlap.
- The `study_video_url` input is confined to the validation step. It is parsed with an exact port of the server's `parseVideoId`, and only the canonical `https://www.youtube.com/watch?v=<id>` is exported, sent and logged. Userinfo, tokens and newline-injected workflow commands in the input therefore never reach requests or logs. (GitHub still shows that one step's env header, so dispatch a plain public link.)
- Isolation: a fresh browser context per run; the only server-side writes are the smoke account's own usage counters. Nothing is deleted.
- Every result is emitted as a GitHub annotation, so it can be audited through the API even where raw logs are unavailable. Any failed check exits nonzero.

### When it runs

- **Manual:** Actions → Production Smoke Gates → Run workflow (branch **main**) → enable **Run the authenticated Study production smoke**. Dispatches from any other branch skip this job, so unreviewed branch code never runs with the smoke credentials. (For complete isolation, move the smoke secrets into a GitHub environment whose deployment branches are limited to `main`.)
- **After a production Study deploy:** automatically after a successful *manual* (`workflow_dispatch`) run of `Deploy Supabase Study Function` on `main`. Validation-only push/PR runs of that workflow do not trigger it.
- Never on pull requests or on every frontend deployment (each run spends a few model calls).

### Local run

```bash
SMOKE_USER_EMAIL=… SMOKE_USER_PASSWORD=… \
SMOKE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_… \
node scripts/study-production-smoke.mjs
npx playwright test -c playwright.production.config.ts
```

## CI merge gates

The protected `main` branch uses these required pre-merge checks:

- `validate`
- `End-to-end (Playwright)`
- `Edge function (Deno)`

Post-deployment smoke checks are runtime evidence, not pre-merge requirements.

## Local run

```bash
SMOKE_BASE_URL=https://your-app.example \\
SMOKE_SUPABASE_URL=https://your-project.supabase.co \\
npm run smoke:production
```

For the authenticated path locally, provide either `SMOKE_JWT` or the dedicated smoke-user login credentials and the matching public publishable key. Never print a JWT, password, service-role key, or Authorization header in logs.

## Uptime monitor

`.github/workflows/uptime.yml` runs the public smoke gate every 30 minutes (one retry after 60 s). A failure opens a single "Uptime: Solo AI is failing its health check" issue (GitHub emails it to the repo owner); a later passing run closes it. Use **Actions → Uptime monitor → Run workflow** to test it.
