# Study mode: known issues

## B1: the deployed v1 study function can mark a wrong quiz answer as correct

| | |
|---|---|
| Status | **Open in production.** Not fixed by PR #159, and not caused by it. |
| Where | Supabase project `vqbzyutqgjbfdwxjkplq`, Edge Function `study`, version 1 (id `45e00f31-e07b-4b19-80d2-59fb9fd2ac7f`). It was deployed from the code at `8967de2` and has never been redeployed. |
| Found | 2026-12-01, during QA of PR #159. It was reproduced locally against the unmodified v1 source, not against the deployed function. |
| Severity | Medium. Students are told the wrong answer is right, and the right answer is marked wrong. |

### Affected code path (v1, commit `8967de2`)

1. `supabase/functions/study/index.ts` takes `POST {url, language}`, then calls `generateStudyPack()`.
2. `supabase/functions/study/generate.ts` calls `parseStudyPack()` on the model's JSON. In the quiz mapping at lines 166-180:

   ```ts
   const answerIndex = Math.trunc(Number(item.answerIndex));
   ...
   answerIndex: Number.isFinite(answerIndex) && answerIndex >= 0 && answerIndex < options.length
     ? answerIndex
     : 0,
   ```

   This means any missing, non-numeric, negative or out-of-range `answerIndex` silently becomes `0` (option A). `Math.trunc` also turns a fractional `1.5` into `1`.
3. The function returns `{ pack, videoId }`. The browser receives `answerIndex: 0`. That is a *valid* index, so the client's own check can't detect the problem. The checks are `isValidQuestion` (`src/lib/study/merge.ts:97-104`) and `guideFromLegacyPack`, which do drop out-of-range indexes they actually see.

v1's own test codifies this behaviour. `8967de2:supabase/functions/study/generate_test.ts:93-106`, "parseStudyPack repairs out-of-range answers…", asserts that `answerIndex: 9` becomes `0`.

**Local reproduction.** The QA spec ran against the v1 source with a model reply whose question 2 had `answerIndex: 9`; the correct option was "Entropy", at index 1. The UI marked "Order" (A) ✓ and "Entropy" ✗, and the score was 0 / 1. The screenshot is in the QA artifacts (`test-results/preview-qa/shots/05a-quiz-v1.png`, not committed).

### Why invalid indexes must be rejected, not coerced

- An invalid index means the model's answer key is unknown. Any index chosen for it is a fabricated fact. Option A is right only by chance, about 25 % of the time with four options.
- The failure is silent and looks authoritative. The UI shows a green ✓ on the wrong option and a red ✗ on the right one, and changes the score. A student studying for an exam learns the wrong thing, with no hint that anything went wrong.
- Dropping the question costs one quiz item. Keeping it actively misleads. A quiz with one fewer question is still correct.
- `Math.trunc` hides a second class of bad output: fractional indexes such as `1.5`.

### Regression coverage in the v2 implementation (PR #159)

- **Server, `supabase/functions/study/generate.ts:180-217` (`parseQuizQuestion`).** It accepts only an in-range integer `answerIndex` (a numeric string like `"1"` is allowed), or an exact `answer` string that matches one option. Anything else returns `null`, and the question is dropped.
  - `generate_test.ts:103`: "parseStudyPack drops questions with an invalid answer index (never defaults to option 0)". Covers 9, -1, 1.5, missing and `"first"`.
  - `generate_test.ts:235` and `:240`: answer-string resolution, ambiguity, duplicate/blank options, unresolvable answers.
  - `generate_test.ts:267-268`, in the chunk-notes test: drops `answerIndex: 7`.
- **Client.** `isValidQuestion` / `guideFromLegacyPack` drop invalid questions that reach the browser.
  - `src/lib/study/merge.test.ts:41`: "rejects out-of-range, non-integer and missing answer indexes".
  - `src/lib/study/merge.test.ts:200`: "drops invalid quiz answers instead of defaulting to option A".
  - `src/components/study/StudyView.test.tsx:348`, legacy test: an invalid index is dropped.
  - `e2e/study.spec.ts:186`, legacy test: an invalid index is dropped.
  - Limitation: the client only helps when the server passes the invalid index through. Deployed v1 rewrites it to `0` first.

### What a production fix requires (separate from PR #159; not done)

Merging PR #159 changes only the frontend in production. The `deploy-supabase-chat.yml` workflow does not deploy `study`. Production keeps running study v1, and B1 remains. A fix needs one of these two backend deployments, each with explicit approval:

1. **Deploy the v2 study function** (recommended, after staging QA).
   - v2 already rejects invalid indexes.
   - It still accepts v1-shaped requests: `POST {url, language}` without `action` returns `{pack, videoId, coverage}`.
   - Stage first: a separate Supabase project with the repo migrations, staging-only secrets including `APP_ORIGIN`, then `supabase functions deploy study --project-ref <staging>`.
   - Then deploy to production with `supabase functions deploy study --project-ref vqbzyutqgjbfdwxjkplq`.
2. **v1 hotfix** (only if v2 must wait).
   - Branch from `8967de2`.
   - In `parseStudyPack`, replace the `: 0` fallback with dropping the question. Require `Number.isInteger(Number(item.answerIndex))` and an in-range value, then `.filter()` out invalid items.
   - Update `generate_test.ts:93-106` to expect the question to be dropped.
   - Deploy only `study`.
   - This is still a production Edge Function deployment, so it needs the same approval.

Until one of those is deployed, do not describe B1 as fixed in production.
