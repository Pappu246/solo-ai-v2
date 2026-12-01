/**
 * CORS for the study function: the shared strict allowlist (exact origins from APP_ORIGIN, or the
 * built-in production + local-dev defaults when it is unset) with the headers the Study client sends.
 * Kept in its own module so tests exercise the exact configuration that index.ts deploys.
 */
import { corsHeaders, type CorsOptions } from "../shared/cors.ts";

export const STUDY_CORS: CorsOptions = {
  allowMethods: "GET, POST, OPTIONS",
  // The browser client sends Authorization, Content-Type: application/json and apikey
  // (src/lib/study/study.ts studyHeaders); supabase-js may add X-Client-Info.
  allowHeaders: "Content-Type, Authorization, X-Client-Info, Apikey",
  exposeHeaders: "X-Request-Id",
};

export function studyCors(req: Request, appOrigin: string | undefined): Record<string, string> {
  return corsHeaders(req, appOrigin, STUDY_CORS);
}
