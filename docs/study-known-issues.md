# Study mode: known issues

## B1 historical: invalid quiz answer index in Study v1

| | |
|---|---|
| Current status | **The v1 bug is fixed in the deployed v2 Study function.** The remaining gap is authenticated, real-video production verification; see below. |
| Production function | Project `vqbzyutqgjbfdwxjkplq`, function `study`, ACTIVE version 2, function id `45e00f31-e07b-4b19-80d2-59fb9fd2ac7f`, JWT verification enabled. |
| Deployment timestamp | `2026-12-01T18:30:50.316Z` (UTC), as reported by Supabase on 2026-12-11. |
| Source verification | On 2026-12-11, all 17 files returned by Supabase for the deployed function were compared byte-for-byte with their corresponding files on GitHub `main`; all 17 matched. The deployed `generate.ts` therefore contains the strict quiz-answer parser described below. |
| Live generation verification | **Not yet verified.** The authenticated Study production-smoke job is skipped because its dedicated smoke-account credentials are not configured. No Study invocation appeared in the queried production function logs for 2026-12-10 15:00 UTC through 2026-12-11 15:00 UTC. CI's Study browser tests use a mock backend and are not a substitute for a real production generation. |
| Historical severity | Medium: an invalid model answer could silently be marked as option A. |

### Original v1 failure

In the original v1 implementation (commit `8967de2`), `supabase/functions/study/generate.ts` converted an invalid or missing `answerIndex` to `0` (option A). It also truncated fractional values such as `1.5`. Because option 0 was a valid index by the time the client received it, the client could not detect the fabricated answer key.

The v1 test codified this behaviour: `8967de2:supabase/functions/study/generate_test.ts:93-106` asserted that an out-of-range answer index became `0`.

**Local reproduction from the original QA:** a model reply with question 2's `answerIndex: 9` was converted to option A even though the correct option was B. This was reproduced against the old v1 source, not the current deployed v2 function.

### The v2 fix now deployed

The v2 server parser, `parseQuizQuestion` in `supabase/functions/study/generate.ts`, now:

- Accepts only an in-range integer `answerIndex` (a numeric string such as `"1"` is accepted), or an exact `answer` string matching one option.
- Rejects fractional, missing, non-numeric, negative and out-of-range indexes.
- Returns `null` for an invalid question, so the question is dropped instead of inventing an answer.

Regression tests cover invalid indexes (9, -1, 1.5, missing and non-numeric values), answer-string resolution, ambiguity, duplicate/blank options, and invalid answers in chunk notes. Client-side validation also drops invalid quiz questions.

### Remaining production verification

The deployed v2 function is source-identical to `main`, and the latest CI run reports success for validation, Playwright E2E and Edge Function checks. The production smoke workflow's public smoke and authenticated image-search smoke passed, but its **Authenticated Study production smoke** job was skipped because the dedicated smoke account credentials are missing.

To close this final verification gap, configure the dedicated `SMOKE_USER_EMAIL` and `SMOKE_USER_PASSWORD` GitHub Actions secrets for a non-personal smoke account approved by the Study access gate, and provide a short public captioned video through `SMOKE_STUDY_VIDEO_URL`. Then run the authenticated Study production smoke. Do not treat mocked E2E tests or source matching as proof that a real production video generation succeeded.

The v2 endpoint remains backward-compatible with older clients: a legacy `POST {url, language}` request still works, while the current client uses the chunked protocol for transcript coverage, per-part notes, synthesis, quiz and flashcards.
