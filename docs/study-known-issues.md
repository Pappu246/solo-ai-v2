# Study mode: production status and known issues

Last checked: 2026-12-06

## Quiz answer-index regression: fixed in deployed v2

| | |
|---|---|
| Status | **Fixed in production Study Edge Function v2.** |
| Project | Supabase project `vqbzyutqgjbfdwxjkplq` |
| Function | `study`, version 2, ACTIVE, `verify_jwt = true` |
| Deployment | 2026-12-01; deployment validation, Deno checks/tests, CORS preflight and JWT enforcement passed. |

The old v1 implementation silently replaced a missing or invalid quiz `answerIndex` with option A (`0`). That could mark an incorrect answer as correct and mislead students.

The deployed v2 implementation validates the answer index as an in-range integer, or resolves an exact answer string against the available options. Invalid/ambiguous questions are dropped instead of being fabricated. Unit and handler tests cover negative, out-of-range, fractional, missing and unresolvable answers.

The previous v1-only description of this issue is obsolete; production no longer runs v1.

## YouTube transcript fetch: intermittent upstream network failures observed

| | |
|---|---|
| Status | **Observed in production logs on 2026-12-06; resilience fix is in PR #169 and is not deployed yet.** |
| Failure stage | Fetching YouTube video/player metadata, before transcript chunks or model generation. |
| Current response | Retryable `502 network`, with a manual-transcript fallback. |
| CORS | Study `OPTIONS` preflight returned 200 during the observed window. |

On 2026-12-06 the live v2 function recorded six transcript-fetch failures with the `network` code. The function gateway returned 502. These logs do not establish that every YouTube video fails; they show repeated upstream fetch failures for the affected request.

PR #169 adds fallback from the canonical watch page to the embed and mobile watch pages, uses one bounded timeout budget, and records only safe diagnostics (fetch stage, upstream HTTP status and failure type). It does not log captions, transcript content, cookies or credentials.

Until that PR is reviewed, merged and deliberately deployed, YouTube link ingestion may still fail intermittently. The supported fallback is to paste or upload a transcript/subtitle file (SRT, VTT, SBV, timestamped text or plain text); the import is parsed and chunked without calling YouTube.

## YouTube link-to-notes feature: deployed components

The deployed Study v2 function implements the protocol-2 flow:

1. Accepts common YouTube URL shapes: watch, shorts, youtu.be, embed and live.
2. Fetches the available transcript and preserves timestamps; long transcripts are split into overlapping chunks rather than silently truncated.
3. Imports manual transcripts/subtitle files when YouTube captions cannot be downloaded.
4. Uses the chunk action to generate study notes and the protocol supports quiz questions and flashcards.
5. The Study UI can display transcript coverage and timestamp links.

**Important verification gap:** the function is deployed and the code/tests exist, but the authenticated production smoke job was skipped in the latest Production Smoke Gates run. Therefore a fresh real-video, end-to-end generation of notes + quiz + flashcards has not been independently smoke-tested after the v2 deployment. That smoke can spend model calls, so it must be run deliberately rather than automatically on every pull request.

## Verification before another production deployment

- Run the Study Deno tests and repository CI on the exact candidate commit.
- Review the safe upstream diagnostics from PR #169 after a future authenticated transcript attempt.
- Run one deliberate authenticated real-video smoke using a public video with captions, then verify full coverage, notes, quiz answer keys, flashcards and timestamps.
- Do not deploy a candidate Study function to production until its PR is approved and the Study smoke is reviewed.

No production migration or deployment is performed by the documentation or retry changes in PR #169.
