/**
 * CORS of the study function for the PR #159 Vercel Preview (QA finding B3).
 *
 * Source-level verification only: these tests run the shared allowlist and the study handler
 * in-process. They do not prove what a real browser on the protected Preview receives from the
 * deployed function (the Supabase gateway sits in front of it).
 */
import { createStudyHandler, type StudyDeps } from "./handler.ts";
import { STUDY_CORS, studyCors } from "./cors.ts";
import { assert, assertEquals } from "./test_helpers.ts";

const PRODUCTION = "https://solo-ai-v2-mu.vercel.app";
/** Deployment URL of the Preview for commit 1d7f160 (changes with every push). */
const PREVIEW_DEPLOYMENT = "https://solo-ai-v2-r1rzplo9v-pappu246s-projects.vercel.app";
/** Stable branch alias of the PR #159 Preview (same for every push to the branch). */
const PREVIEW_BRANCH = "https://solo-ai-v2-git-arena-24cc1da5-solo-ai-v2-pappu246s-projects.vercel.app";

/** Headers the Study browser client sends (src/lib/study/study.ts studyHeaders). */
const CLIENT_HEADERS = ["authorization", "content-type", "apikey"];

function withOrigin(origin: string | null, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  if (origin) headers.set("Origin", origin);
  return new Request("https://vqbzyutqgjbfdwxjkplq.supabase.co/functions/v1/study", { ...init, headers });
}

function preflight(origin: string): Request {
  return withOrigin(origin, {
    method: "OPTIONS",
    headers: { "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type,apikey" },
  });
}

function handler(appOrigin: string | undefined, seen: { auth: number } = { auth: 0 }) {
  const deps: StudyDeps = {
    env: () => undefined,
    fetchImpl: async () => new Response("", { status: 500 }),
    authenticate: async (req) => { seen.auth++; return req.headers.get("Authorization") === "Bearer good" ? { id: "u1" } : null; },
    resolveAccess: async () => "approved",
    usage: () => ({ checkChat: async () => ({ allowed: true, reason: null }), recordTokens: async () => null }),
    rateLimit: () => true,
    cors: (req) => studyCors(req, appOrigin),
    log: () => {},
    newId: () => "req-cors",
  };
  return createStudyHandler(deps);
}

const allowOrigin = (h: Record<string, string> | Headers) =>
  h instanceof Headers ? h.get("Access-Control-Allow-Origin") : h["Access-Control-Allow-Origin"];

// ── APP_ORIGIN unset (production today: no APP_ORIGIN secret) ───────────────

Deno.test("APP_ORIGIN unset: production origin allowed, both Preview origins denied", () => {
  assertEquals(allowOrigin(studyCors(withOrigin(PRODUCTION), undefined)), PRODUCTION);
  assertEquals(allowOrigin(studyCors(withOrigin(PREVIEW_DEPLOYMENT), undefined)), undefined);
  assertEquals(allowOrigin(studyCors(withOrigin(PREVIEW_BRANCH), undefined)), undefined);
  // Blank behaves like unset.
  assertEquals(allowOrigin(studyCors(withOrigin(PREVIEW_BRANCH), "  ")), undefined);
  assertEquals(allowOrigin(studyCors(withOrigin(PRODUCTION), "")), PRODUCTION);
});

Deno.test("APP_ORIGIN unset: only the local Vite dev origins on port 5173 are allowed besides production", () => {
  assertEquals(allowOrigin(studyCors(withOrigin("http://localhost:5173"), undefined)), "http://localhost:5173");
  assertEquals(allowOrigin(studyCors(withOrigin("http://127.0.0.1:5173"), undefined)), "http://127.0.0.1:5173");
  assertEquals(allowOrigin(studyCors(withOrigin("http://localhost:4173"), undefined)), undefined);
  assertEquals(allowOrigin(studyCors(withOrigin("https://localhost:5173"), undefined)), undefined);
});

Deno.test("the default never matches other vercel.app hosts (no wildcard)", () => {
  for (const origin of [
    "https://solo-ai-v2.vercel.app",
    "https://solo-ai-v2-pappu246s-projects.vercel.app",
    "https://attacker-solo-ai-v2-mu.vercel.app",
    `${PRODUCTION}.evil.example`,
    "http://solo-ai-v2-mu.vercel.app",
    "null",
  ]) {
    const h = studyCors(withOrigin(origin), undefined);
    assertEquals(allowOrigin(h), undefined, origin);
    assert(!Object.values(h).includes("*"), `no wildcard for ${origin}`);
    assertEquals(h["Access-Control-Allow-Credentials"], undefined, origin);
  }
});

// ── APP_ORIGIN set to the exact Preview origin (staging recommendation) ─────

Deno.test("APP_ORIGIN with the exact branch alias allows it, and only it", () => {
  const app = PREVIEW_BRANCH;
  assertEquals(allowOrigin(studyCors(withOrigin(PREVIEW_BRANCH), app)), PREVIEW_BRANCH);
  // An explicit list replaces the defaults: production and the per-deployment URL are not implied.
  assertEquals(allowOrigin(studyCors(withOrigin(PRODUCTION), app)), undefined);
  assertEquals(allowOrigin(studyCors(withOrigin(PREVIEW_DEPLOYMENT), app)), undefined);
  assertEquals(allowOrigin(studyCors(withOrigin("http://localhost:5173"), app)), undefined);
});

Deno.test("APP_ORIGIN list: exact entries match, tolerant of spaces and a trailing slash", () => {
  const app = ` ${PREVIEW_BRANCH}/ , ${PREVIEW_DEPLOYMENT} `;
  assertEquals(allowOrigin(studyCors(withOrigin(PREVIEW_BRANCH), app)), PREVIEW_BRANCH);
  assertEquals(allowOrigin(studyCors(withOrigin(PREVIEW_DEPLOYMENT), app)), PREVIEW_DEPLOYMENT);
  // Another deployment of the same project is a different origin.
  assertEquals(allowOrigin(studyCors(withOrigin("https://solo-ai-v2-jaojp1rwk-pappu246s-projects.vercel.app"), app)), undefined);
});

Deno.test("a mistyped APP_ORIGIN fails closed instead of widening access", () => {
  // A path or a non-HTTP scheme makes the entry invalid; nothing is allowed (not even production).
  for (const app of [`${PREVIEW_BRANCH}/study`, "*.vercel.app", "*"]) {
    assertEquals(allowOrigin(studyCors(withOrigin(PREVIEW_BRANCH), app)), undefined, app);
    assertEquals(allowOrigin(studyCors(withOrigin(PRODUCTION), app)), undefined, app);
  }
});

// ── Preflight and response headers through the real study handler ───────────

Deno.test("OPTIONS preflight: answered before authentication, with methods, headers and origin", async () => {
  const seen = { auth: 0 };
  const allowed = await handler(PREVIEW_BRANCH, seen)(preflight(PREVIEW_BRANCH));
  assertEquals(allowed.status, 200);
  assertEquals(seen.auth, 0, "preflight never reaches authentication");
  assertEquals(allowed.headers.get("Access-Control-Allow-Origin"), PREVIEW_BRANCH);
  assertEquals(allowed.headers.get("Access-Control-Allow-Methods"), "GET, POST, OPTIONS");
  assertEquals(allowed.headers.get("Vary"), "Origin");
  const allowedHeaders = (allowed.headers.get("Access-Control-Allow-Headers") ?? "").toLowerCase().split(/\s*,\s*/);
  for (const h of CLIENT_HEADERS) assert(allowedHeaders.includes(h), `preflight allows ${h}`);
  assertEquals(allowed.headers.get("Access-Control-Allow-Credentials"), null);
  assertEquals(await allowed.text(), "");
});

Deno.test("OPTIONS preflight from the Preview with APP_ORIGIN unset carries no Allow-Origin (browser blocks it)", async () => {
  const res = await handler(undefined)(preflight(PREVIEW_DEPLOYMENT));
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("Access-Control-Allow-Origin"), null);
  // Methods/headers are still listed, but without Allow-Origin the browser rejects the preflight.
  assertEquals(res.headers.get("Access-Control-Allow-Methods"), STUDY_CORS.allowMethods);
});

Deno.test("GET probe and error responses carry the CORS headers for an allowed origin", async () => {
  const h = handler(PREVIEW_BRANCH);
  const ok = await h(withOrigin(PREVIEW_BRANCH, { headers: { Authorization: "Bearer good" } }));
  assertEquals(ok.status, 200);
  assertEquals(ok.headers.get("Access-Control-Allow-Origin"), PREVIEW_BRANCH);
  assertEquals(ok.headers.get("Access-Control-Expose-Headers"), "X-Request-Id");
  assertEquals((await ok.json()).protocol, 2);
  // A 401 must be readable by the page too, or the client only sees a network error.
  const denied = await h(withOrigin(PREVIEW_BRANCH, { headers: { Authorization: "Bearer bad" } }));
  assertEquals(denied.status, 401);
  assertEquals(denied.headers.get("Access-Control-Allow-Origin"), PREVIEW_BRANCH);
  assertEquals((await denied.json()).code, "unauthorized");
});

Deno.test("CORS is not authorization: a request from a denied origin is still authenticated normally", async () => {
  const res = await handler(undefined)(withOrigin(PREVIEW_DEPLOYMENT, { headers: { Authorization: "Bearer bad" } }));
  assertEquals(res.status, 401);
  assertEquals(res.headers.get("Access-Control-Allow-Origin"), null);
  await res.body?.cancel();
});
