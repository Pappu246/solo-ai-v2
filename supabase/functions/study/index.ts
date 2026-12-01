import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { redactSecrets } from "../chat/providers.ts";
import { createUsageController, limitsFromEnv } from "../shared/usage.ts";
import { FixedWindowRateLimiter } from "../shared/fixed_window_rate_limit.ts";
import { corsHeaders } from "../shared/cors.ts";
import { resolveAccess, storeFromClient, type QueryClient } from "../shared/access.ts";
import { createStudyHandler } from "./handler.ts";

const env = (n: string) => Deno.env.get(n);

const cors = (req: Request) =>
  corsHeaders(req, env("APP_ORIGIN"), {
    allowMethods: "GET, POST, OPTIONS",
    allowHeaders: "Content-Type, Authorization, X-Client-Info, Apikey",
    exposeHeaders: "X-Request-Id",
  });

function log(id: string, event: string, fields: Record<string, unknown> = {}) {
  const x: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    x[k] = typeof v === "string" ? redactSecrets(v).slice(0, 500) : v;
  }
  console.log(JSON.stringify({ at: new Date().toISOString(), fn: "study", request_id: id, event, ...x }));
}

const supabaseUrl = env("SUPABASE_URL") || "";
let publishableKey = "";
try {
  publishableKey = JSON.parse(env("SUPABASE_PUBLISHABLE_KEYS") || "{}").default || "";
} catch {
  publishableKey = "";
}
publishableKey ||= env("SUPABASE_ANON_KEY") || "";
const authClient = supabaseUrl && publishableKey
  ? createClient(supabaseUrl, publishableKey, { auth: { persistSession: false } })
  : null;

/** A per-request client that acts as the caller (RLS applies). */
function userClient(req: Request) {
  const auth = req.headers.get("Authorization") || "";
  return supabaseUrl && publishableKey && auth
    ? createClient(supabaseUrl, publishableKey, {
      auth: { persistSession: false },
      global: { headers: { Authorization: auth } },
    })
    : null;
}

const localRateLimit = new FixedWindowRateLimiter({ limit: 30, windowMs: 60_000, maxEntries: 20_000 });

Deno.serve(createStudyHandler({
  env,
  fetchImpl: fetch,
  cors,
  log,
  rateLimit: (userId) => localRateLimit.allow(userId),
  authenticate: async (req) => {
    const h = req.headers.get("Authorization");
    if (!h?.startsWith("Bearer ") || !authClient) return null;
    const { data, error } = await authClient.auth.getUser(h.slice(7));
    if (error || !data.user) return null;
    return data.user;
  },
  // Access gate: identical to the chat function (active only when OWNER_EMAIL is set).
  resolveAccess: (user, req) =>
    resolveAccess(user as Parameters<typeof resolveAccess>[0], env, storeFromClient(userClient(req) as unknown as QueryClient | null)),
  usage: (req, onEvent) =>
    createUsageController(userClient(req), { limits: limitsFromEnv(env), onEvent }),
}));
