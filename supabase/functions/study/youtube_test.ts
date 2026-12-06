/**
 * Offline tests for the YouTube transcript helpers (URL parsing, caption track
 * extraction, timedtext parsing, track selection). Scripted fetch, no network.
 */
import {
  StudyFetchError,
  MAX_TAG_PASSES,
  classicCaptionText,
  cleanCaptionText,
  extractJsonArray,
  fetchTranscript,
  fetchVideoInfo,
  parseTimedTextXml,
  parseVideoId,
  parseWatchPage,
  pickTrack,
  rankTracks,
  stripTags,
} from "./youtube.ts";
import type { FetchLike } from "./youtube.ts";

class AssertionError extends Error {
  constructor(message: string) { super(message); this.name = "AssertionError"; }
}
function assert(condition: unknown, message?: string): asserts condition {
  if (!condition) throw new AssertionError(message ?? "expected a truthy value");
}
function show(value: unknown): string {
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}
function assertEquals<T>(actual: T, expected: T, message?: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new AssertionError(message ?? `expected ${show(expected)}, got ${show(actual)}`);
  }
}

function response(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/plain" } });
}

const WATCH_HTML = `<html><script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"OK"},
"captionTracks":[
 {"baseUrl":"https://www.youtube.com/api/timedtext?v=abc12345678&lang=en","name":{"simpleText":"English"},"languageCode":"en","kind":"asr"},
 {"baseUrl":"https://www.youtube.com/api/timedtext?v=abc12345678&lang=hi","name":{"simpleText":"हिन्दी"},"languageCode":"hi"}
]};</script></html>`;

const XML = `<?xml version="1.0"?><transcript><text start="1.5" dur="2.5">Hello &amp; welcome</text>
<text start="4.0" dur="3.0">to the video &#346;</text>
<text start="7.0">Tail text</text></transcript>`;

// ── parseVideoId ────────────────────────────────────────────────────────────

Deno.test("parseVideoId accepts watch URLs", () => {
  assertEquals(parseVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assertEquals(parseVideoId("https://youtube.com/watch?v=dQw4w9WgXcQ&t=10s"), "dQw4w9WgXcQ");
  assertEquals(parseVideoId("http://m.youtube.com/watch?v=dQw4w9WgXcQ"), "dQw4w9WgXcQ");
});

Deno.test("parseVideoId accepts shorts, youtu.be, embed and bare ids", () => {
  assertEquals(parseVideoId("https://www.youtube.com/shorts/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assertEquals(parseVideoId("https://youtu.be/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assertEquals(parseVideoId("https://www.youtube.com/embed/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assertEquals(parseVideoId("dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assertEquals(parseVideoId("youtube.com/watch?v=dQw4w9WgXcQ"), "dQw4w9WgXcQ");
});

Deno.test("parseVideoId rejects non-YouTube and malformed input", () => {
  assertEquals(parseVideoId("https://example.com/watch?v=dQw4w9WgXcQ"), null);
  assertEquals(parseVideoId("https://www.youtube.com/watch?v=short"), null);
  assertEquals(parseVideoId("not a url at all!!"), null);
  assertEquals(parseVideoId(""), null);
});

// ── extractJsonArray ───────────────────────────────────────────────────────

Deno.test("extractJsonArray finds a balanced array after the key", () => {
  const arr = extractJsonArray(WATCH_HTML, "captionTracks");
  assert(arr !== null, "captionTracks array should be found");
  assertEquals(arr.length, 2);
});

Deno.test("extractJsonArray handles strings containing brackets", () => {
  const html = `prefix "captionTracks":[{"baseUrl":"http://x/[y]","name":{"simpleText":"a[b]"}}] suffix`;
  const arr = extractJsonArray(html, "captionTracks");
  assert(arr !== null, "array with brackets inside strings should parse");
  assertEquals(arr.length, 1);
});

Deno.test("extractJsonArray returns null when the key is absent", () => {
  assertEquals(extractJsonArray("<html>nothing here</html>", "captionTracks"), null);
});

// ── pickTrack ──────────────────────────────────────────────────────────────

Deno.test("pickTrack prefers English human captions", () => {
  const tracks = [
    { baseUrl: "u1", languageCode: "hi" },
    { baseUrl: "u2", languageCode: "en" },
    { baseUrl: "u3", kind: "asr", languageCode: "en" },
  ];
  assertEquals(pickTrack(tracks as never)?.baseUrl, "u2");
});

Deno.test("pickTrack falls back to ASR when no human track exists", () => {
  const tracks = [{ baseUrl: "u1", kind: "asr", languageCode: "en" }];
  assertEquals(pickTrack(tracks as never)?.baseUrl, "u1");
});

// ── parseTimedTextXml ──────────────────────────────────────────────────────

Deno.test("parseTimedTextXml decodes entities and numbers", () => {
  const segments = parseTimedTextXml(XML);
  assertEquals(segments.length, 3);
  assertEquals(segments[0], { start: 1.5, duration: 2.5, text: "Hello & welcome" });
  assertEquals(segments[1].text, "to the video Ś");
  assertEquals(segments[2], { start: 7, duration: 0, text: "Tail text" });
});

Deno.test("parseTimedTextXml returns empty for garbage", () => {
  assertEquals(parseTimedTextXml("<html>nope</html>"), []);
});

// ── fetchTranscript ───────────────────────────────────────────────────────

/** Extract the hostname so URL checks compare hosts, never loose substrings. */
function hostOf(input: string): string {
  try {
    return new URL(input).hostname;
  } catch {
    return "";
  }
}

Deno.test("fetchTranscript fetches the watch page then the timedtext URL", async () => {
  const fetchImpl: FetchLike = async (input) => {
    const path = new URL(input).pathname;
    if (hostOf(input) === "www.youtube.com" && path === "/watch") return response(WATCH_HTML);
    if (hostOf(input) === "www.youtube.com" && path === "/api/timedtext") return response(XML);
    throw new Error(`unexpected url ${input}`);
  };
  const result = await fetchTranscript("dQw4w9WgXcQ", fetchImpl);
  assertEquals(result.segments.length, 3);
  assertEquals(result.track.kind, "manual", "human Hindi track beats English ASR");
  assertEquals(result.track.languageCode, "hi");
});

Deno.test("fetchTranscript returns EVERY segment of a long transcript (no truncation)", async () => {
  const many = Array.from({ length: 5000 }, (_, i) =>
    `<text start="${i * 3}" dur="3">sentence number ${i} of a very long lecture</text>`).join("");
  const fetchImpl: FetchLike = async (input) => {
    const path = new URL(input).pathname;
    if (hostOf(input) === "www.youtube.com" && path === "/watch") return response(WATCH_HTML);
    return response(`<transcript>${many}</transcript>`);
  };
  const result = await fetchTranscript("dQw4w9WgXcQ", fetchImpl);
  assertEquals(result.segments.length, 5000);
  assertEquals(result.segments[4999].start, 14997, "last timestamp preserved");
  assert(!("truncated" in result), "no truncation flag — nothing is dropped");
});
Deno.test("fetchVideoInfo preserves an earlier transient error when a later route has no captions", async () => {
  const fetchImpl: FetchLike = async (input) => {
    const url = new URL(input);
    if (url.hostname === "www.youtube.com" && url.pathname === "/watch") return response("temporarily unavailable", 503);
    if (url.hostname === "www.youtube.com" && url.pathname === "/embed/dQw4w9WgXcQ") return response("<html>player page without caption metadata</html>");
    if (url.hostname === "m.youtube.com" && url.pathname === "/watch") return response("not found", 404);
    throw new Error(`unexpected url ${input}`);
  };

  let error: unknown;
  try {
    await fetchVideoInfo("dQw4w9WgXcQ", fetchImpl);
  } catch (caught) {
    error = caught;
  }
  assert(error instanceof StudyFetchError, "a transient upstream failure must remain retryable");
  assertEquals(error.code, "network");
  assertEquals(error.stage, "watch_page");
  assertEquals(error.upstreamStatus, 503);
});

Deno.test("fetchTranscript reports no_captions when the watch page has none", async () => {
  const fetchImpl: FetchLike = async () => response(`<html><script>ytInitialPlayerResponse={"playabilityStatus":{"status":"OK"}};</script></html>`);
  let error: unknown;
  try {
    await fetchTranscript("dQw4w9WgXcQ", fetchImpl);
  } catch (e) {
    error = e;
  }
  assert(error instanceof StudyFetchError, "should throw StudyFetchError");
  assertEquals(error.code, "no_captions");
});

Deno.test("fetchTranscript reports video_unavailable for playability errors", async () => {
  const fetchImpl: FetchLike = async () => response(`<html>"playabilityStatus":{"status":"ERROR"}</html>`);
  let error: unknown;
  try {
    await fetchTranscript("dQw4w9WgXcQ", fetchImpl);
  } catch (e) {
    error = e;
  }
  assert(error instanceof StudyFetchError, "should throw StudyFetchError");
  assertEquals(error.code, "video_unavailable");
});

Deno.test("fetchTranscript reports network errors on HTTP failures", async () => {
  const fetchImpl: FetchLike = async () => response("boom", 500);
  let error: unknown;
  try {
    await fetchTranscript("dQw4w9WgXcQ", fetchImpl);
  } catch (e) {
    error = e;
  }
  assert(error instanceof StudyFetchError, "should throw StudyFetchError");
  assertEquals(error.code, "network");
});

Deno.test("YouTube page requests send browser-compatible HTML headers", async () => {
  let headers: Headers | null = null;
  await fetchTranscript("dQw4w9WgXcQ", async (input, init) => {
    if (new URL(input).pathname === "/watch") {
      headers = new Headers(init?.headers);
      return response(WATCH_HTML);
    }
    return response(XML);
  });
  assert(headers !== null);
  assert((headers as Headers).get("Accept")?.includes("text/html"), "the page request must advertise HTML support");
  assert((headers as Headers).get("User-Agent")?.includes("Chrome/158"), "the spoofed browser version must not be years behind the current stable channel");
});

Deno.test("fetchTranscript falls back to the embed page when the watch page is blocked", async () => {
  const paths: string[] = [];
  const fetchImpl: FetchLike = async (input) => {
    const url = new URL(input);
    paths.push(url.pathname);
    if (url.hostname === "www.youtube.com" && url.pathname === "/watch") return response("temporarily unavailable", 503);
    if (url.hostname === "www.youtube.com" && url.pathname === "/embed/dQw4w9WgXcQ") return response(WATCH_HTML);
    if (url.pathname === "/api/timedtext") return response(XML);
    throw new Error(`unexpected url ${input}`);
  };

  const result = await fetchTranscript("dQw4w9WgXcQ", fetchImpl);
  assertEquals(result.segments.length, 3);
  assert(paths.includes("/embed/dQw4w9WgXcQ"), "embed fallback must be attempted");
});

Deno.test("fetchTranscript falls back to the mobile watch page when watch and embed fail", async () => {
  const paths: string[] = [];
  const fetchImpl: FetchLike = async (input) => {
    const url = new URL(input);
    paths.push(`${url.hostname}${url.pathname}`);
    if (url.hostname === "www.youtube.com" && url.pathname === "/watch") return response("temporarily unavailable", 503);
    if (url.hostname === "www.youtube.com" && url.pathname === "/embed/dQw4w9WgXcQ") return response("blocked", 502);
    if (url.hostname === "m.youtube.com" && url.pathname === "/watch") return response(WATCH_HTML);
    if (url.pathname === "/api/timedtext") return response(XML);
    throw new Error(`unexpected url ${input}`);
  };

  const result = await fetchTranscript("dQw4w9WgXcQ", fetchImpl);
  assertEquals(result.segments.length, 3);
  assert(paths.includes("m.youtube.com/watch"), "mobile page fallback must be attempted");
});

Deno.test("watch-page failures keep safe upstream diagnostics for server logs", async () => {
  let error: unknown;
  try {
    await fetchTranscript("dQw4w9WgXcQ", async () => response("upstream unavailable", 503));
  } catch (caught) {
    error = caught;
  }
  assert(error instanceof StudyFetchError, "should throw StudyFetchError");
  assertEquals(error.code, "network");
  assertEquals(error.stage, "mobile_watch_page");
  assertEquals(error.upstreamStatus, 503);
  assertEquals(error.failureKind, "http");
});

// ── URL shapes ─────────────────────────────────────────────────────────────

Deno.test("parseVideoId handles live, nocookie embeds, timestamps and playlists", () => {
  assertEquals(parseVideoId("https://www.youtube.com/live/dQw4w9WgXcQ?feature=share"), "dQw4w9WgXcQ");
  assertEquals(parseVideoId("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=30"), "dQw4w9WgXcQ");
  assertEquals(parseVideoId("https://youtu.be/dQw4w9WgXcQ?t=95"), "dQw4w9WgXcQ");
  assertEquals(parseVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&index=2"), "dQw4w9WgXcQ");
  assertEquals(parseVideoId("https://m.youtube.com/shorts/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
});

Deno.test("parseVideoId rejects channel/user paths that merely contain 11 characters", () => {
  assertEquals(parseVideoId("https://www.youtube.com/user/abcdefghijk"), null);
  assertEquals(parseVideoId("https://www.youtube.com/playlist?list=PLabcdefghijk"), null);
  assertEquals(parseVideoId("https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ"), null);
  assertEquals(parseVideoId("javascript:alert(1)"), null);
});

// ── watch page metadata ────────────────────────────────────────────────────

Deno.test("parseWatchPage reads title, length and InnerTube key", () => {
  const html = `{"INNERTUBE_API_KEY":"AIzaTestKey_123"} "videoDetails":{"videoId":"dQw4w9WgXcQ","title":"Vectors \\u0026 Matrices \\"intro\\"","lengthSeconds":"2712","keywords":[]}`;
  const info = parseWatchPage(html);
  assertEquals(info.title, 'Vectors & Matrices "intro"');
  assertEquals(info.durationSeconds, 2712);
  assertEquals(info.innertubeKey, "AIzaTestKey_123");
  assertEquals(info.tracks, []);
});

Deno.test("rankTracks prefers human captions, then the preferred language", () => {
  const tracks = [
    { baseUrl: "asr-hi", kind: "asr", languageCode: "hi" },
    { baseUrl: "man-en", languageCode: "en" },
    { baseUrl: "man-hi", languageCode: "hi" },
    { baseUrl: "", languageCode: "fr" },
  ];
  assertEquals(rankTracks(tracks as never, ["hi", "en"]).map((t) => t.baseUrl), ["man-hi", "man-en", "asr-hi"]);
  assertEquals(rankTracks(tracks as never, ["en"]).map((t) => t.baseUrl), ["man-en", "man-hi", "asr-hi"]);
});

// ── timedtext formats ──────────────────────────────────────────────────────

Deno.test("parseTimedTextXml reads srv3 (<p t d>) with word spans", () => {
  const srv3 = `<timedtext format="3"><body><p t="1500" d="2000"><s>Hello</s><s t="400"> world</s></p><p t="62000" d="1000">Next&#x2019;s</p></body></timedtext>`;
  assertEquals(parseTimedTextXml(srv3), [
    { start: 1.5, duration: 2, text: "Hello world" },
    { start: 62, duration: 1, text: "Next\u2019s" },
  ]);
});

Deno.test("parseTimedTextXml reads json3 events", () => {
  const json3 = JSON.stringify({ events: [{ tStartMs: 0, dDurationMs: 1200, segs: [{ utf8: "नमस्ते" }, { utf8: " दोस्तों" }] }, { tStartMs: 3000, segs: [{ utf8: "\n" }] }] });
  assertEquals(parseTimedTextXml(json3), [{ start: 0, duration: 1.2, text: "नमस्ते दोस्तों" }]);
});

// ── fallbacks & errors ─────────────────────────────────────────────────────

const PAGE_WITH_KEY = `<html><script>var ytcfg={"INNERTUBE_API_KEY":"AIzaKey123"};var ytInitialPlayerResponse = {"playabilityStatus":{"status":"OK"},
"captionTracks":[{"baseUrl":"https://www.youtube.com/api/timedtext?v=abc12345678&lang=en&exp=xpe","languageCode":"en"}],
"videoDetails":{"title":"Gated captions","lengthSeconds":"600"}};</script></html>`;

Deno.test("fetchTranscript falls back to InnerTube tracks when the web caption URL is empty", async () => {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    calls.push(`${init?.method ?? "GET"} ${new URL(input).pathname}`);
    const url = new URL(input);
    if (url.pathname === "/watch") return response(PAGE_WITH_KEY);
    if (url.pathname === "/youtubei/v1/player") {
      assertEquals(url.searchParams.get("key"), "AIzaKey123");
      const body = JSON.parse(String(init?.body));
      assertEquals(body.videoId, "dQw4w9WgXcQ");
      return response(JSON.stringify({ captions: { playerCaptionsTracklistRenderer: { captionTracks: [
        { baseUrl: "https://www.youtube.com/api/timedtext?v=abc12345678&lang=en&android=1", languageCode: "en", kind: "asr", name: { runs: [{ text: "English (auto)" }] } },
      ] } } }));
    }
    if (url.searchParams.get("android") === "1") return response(XML);
    return response(""); // gated web URL: 200 with an empty body
  };
  const result = await fetchTranscript("dQw4w9WgXcQ", fetchImpl);
  assertEquals(result.segments.length, 3);
  assertEquals(result.track.kind, "asr");
  assertEquals(result.track.name, "English (auto)");
  assertEquals(result.video, { title: "Gated captions", durationSeconds: 600 });
  assert(calls.includes("POST /youtubei/v1/player"), "InnerTube was consulted");
});

Deno.test("fetchTranscript reports transcript_unavailable when every caption URL is empty", async () => {
  const fetchImpl: FetchLike = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/watch") return response(PAGE_WITH_KEY);
    if (url.pathname === "/youtubei/v1/player") return response("{}");
    return response("");
  };
  const error = await (async () => { try { await fetchTranscript("dQw4w9WgXcQ", fetchImpl); } catch (e) { return e; } })();
  assert(error instanceof StudyFetchError, "should throw StudyFetchError");
  assertEquals(error.code, "transcript_unavailable");
});

Deno.test("fetchTranscript uses InnerTube when the page lists no caption tracks", async () => {
  const page = `{"INNERTUBE_API_KEY":"AIzaKey123"} "playabilityStatus":{"status":"OK"} "videoDetails":{"title":"T","lengthSeconds":"10"}`;
  const fetchImpl: FetchLike = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/watch") return response(page);
    if (url.pathname === "/youtubei/v1/player") {
      return response(JSON.stringify({ captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: "https://www.youtube.com/api/timedtext?x=1", languageCode: "hi" }] } } }));
    }
    return response(XML);
  };
  const result = await fetchTranscript("dQw4w9WgXcQ", fetchImpl, { preferredLanguages: ["hi"] });
  assertEquals(result.track.languageCode, "hi");
});

Deno.test("fetchTranscript reports video_restricted for private / age-gated videos", async () => {
  const fetchImpl: FetchLike = async () => response(`"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"Sign in to confirm your age"}`);
  const error = await (async () => { try { await fetchTranscript("dQw4w9WgXcQ", fetchImpl); } catch (e) { return e; } })();
  assert(error instanceof StudyFetchError, "should throw StudyFetchError");
  assertEquals(error.code, "video_restricted");
});

Deno.test("fetchTranscript maps a caption timeout to a network error", async () => {
  const fetchImpl: FetchLike = async (input, init) => {
    if (new URL(input).pathname === "/watch") return response(WATCH_HTML);
    return await new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    });
  };
  const error = await (async () => { try { await fetchTranscript("dQw4w9WgXcQ", fetchImpl, { timeoutMs: 20 }); } catch (e) { return e; } })();
  assert(error instanceof StudyFetchError, "should throw StudyFetchError");
  assertEquals(error.code, "network");
});

Deno.test("cleanCaptionText strips nested tag fragments until none remain", () => {
  assertEquals(cleanCaptionText("<scr<b>ipt>alert(1)</scr</b>ipt> hi"), "alert(1) hi");
  assertEquals(cleanCaptionText("a <<b>i>b"), "a b");
  const out = cleanCaptionText("x <script src=y");
  assert(!/<[a-z/!?]/i.test(out), `tag opener survived: ${out}`);
});

Deno.test("stripTags removes a whole run of '<' before a tag start, so removal cannot create a new opener (Codex review)", () => {
  // Dropping only the last '<' of "<<a" used to leave "<a".
  for (const input of ["<<a", "<<<script", "x <</b", "<<!-- c", "<<?xml", "<".repeat(50) + "img"]) {
    const out = stripTags(input);
    assert(!/<[a-z/!?]/i.test(out), `tag opener survived in ${JSON.stringify(input)}: ${JSON.stringify(out)}`);
  }
  assertEquals(stripTags("<<a"), "a");
  // A run that is not followed by a tag start is real text.
  assertEquals(stripTags("a << b"), "a << b");
  assertEquals(stripTags("<<5"), "<<5");
});

Deno.test("cleaning hostile 1M-character input is linear and leaves no tag (Codex review: no quadratic loop)", () => {
  const M = 1_000_000;
  const inputs: Record<string, string> = {
    nestedOpeners: "<a".repeat(M / 3) + ">".repeat(M / 3),
    deepNest: "<b".repeat(M / 4) + "x" + ">".repeat(M / 4),
    openersWithoutClose: "<a ".repeat(M / 3),
    lessThanRunNoTag: "<".repeat(M) + "5",
    lessThanRunThenTag: "<".repeat(M) + "a",
  };
  for (const [name, input] of Object.entries(inputs)) {
    const t0 = performance.now();
    const out = cleanCaptionText(input);
    const ms = performance.now() - t0;
    assert(!/<[a-z/!?]/i.test(out), `${name}: tag opener survived`);
    // ~70 ms locally; the old until-stable loop needed ~0.9 s for just 48k characters
    // and grows quadratically (minutes at 1M). 2 s leaves plenty of CI headroom.
    assert(ms < 2000, `${name}: cleaning took ${Math.round(ms)} ms`);
  }
});

Deno.test("tag unwrapping is bounded: deeper nesting than the pass limit still yields no tag", () => {
  const depth = MAX_TAG_PASSES + 3;
  const input = "<b".repeat(depth) + ">" + "x" + ">".repeat(depth - 1);
  const out = stripTags(input);
  assert(!/<[a-z/!?]/i.test(out), `tag opener survived: ${out}`);
});

Deno.test("cleanCaptionText decodes entities exactly once", () => {
  // &amp;lt; is the text "&lt;", not "<" (no double-unescaping).
  assertEquals(cleanCaptionText("Tom &amp;lt;3 &amp;amp; Jerry"), "Tom &lt;3 &amp; Jerry");
  assertEquals(cleanCaptionText("&#39;quoted&#39; &quot;x&quot; &#x15A; &#65;"), "'quoted' \"x\" \u015A A");
  assertEquals(cleanCaptionText("&unknown; stays"), "&unknown; stays");
});

Deno.test("cleanCaptionText keeps real comparisons in the spoken text", () => {
  assertEquals(cleanCaptionText("if a < b and x<5 then y > 2"), "if a < b and x<5 then y > 2");
  assertEquals(cleanCaptionText("a &lt; b"), "a < b");
});

// ── Layered decoding per timedtext format (CodeQL #21/#23 follow-up) ────────

Deno.test("classic timedtext decodes the XML layer, then the HTML caption layer, once each", () => {
  // YouTube double-encodes apostrophes in the classic format.
  assertEquals(classicCaptionText("I&amp;#39;m here"), "I'm here");
  // Escaped caption markup must not leak into the transcript text.
  assertEquals(classicCaptionText('&lt;font color=&quot;#E5E5E5&quot;&gt;hello&lt;/font&gt; there'), "hello there");
  // A nested fragment hidden in the escaped layer is still removed completely.
  assertEquals(classicCaptionText("&lt;scr&lt;b&gt;ipt&gt;x&lt;/scr&lt;/b&gt;ipt&gt;"), "x");
  // Exactly one decode per layer: a captioner's literal "&lt;" survives as text.
  assertEquals(classicCaptionText("a &amp;amp;lt; b"), "a &lt; b");
  // Real comparisons survive both layers.
  assertEquals(classicCaptionText("if a &amp;lt; b"), "if a < b");
});

Deno.test("parseTimedTextXml applies the right decoding to each format", () => {
  const classic = parseTimedTextXml('<transcript><text start="0" dur="1">I&amp;#39;m &lt;i&gt;sure&lt;/i&gt;</text></transcript>');
  assertEquals(classic[0].text, "I'm sure");
  // srv3: real <s> spans are XML elements; the text is XML-escaped once.
  const srv3 = parseTimedTextXml('<timedtext><body><p t="0" d="1000"><s>I&#39;m</s><s> here &amp;lt;3</s></p></body></timedtext>');
  assertEquals(srv3[0].text, "I'm here &lt;3");
  // json3 strings are already plain text: nothing is decoded or stripped.
  const json3 = parseTimedTextXml(JSON.stringify({ events: [{ tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: "Tom &amp; Jerry <3" }] }] }));
  assertEquals(json3[0].text, "Tom &amp; Jerry <3");
});

// ── InnerTube failures are retryable, never "no captions" (Codex review) ────

const NO_TRACKS_PAGE = `{"INNERTUBE_API_KEY":"AIzaKey123"} "playabilityStatus":{"status":"OK"} "videoDetails":{"title":"T","lengthSeconds":"10"}`;

async function fetchError(fetchImpl: FetchLike, timeoutMs?: number): Promise<unknown> {
  try { await fetchTranscript("dQw4w9WgXcQ", fetchImpl, timeoutMs ? { timeoutMs } : {}); } catch (e) { return e; }
  return null;
}

Deno.test("an InnerTube HTTP failure is reported as a retryable network error", async () => {
  const error = await fetchError(async (input) => new URL(input).pathname === "/watch" ? response(NO_TRACKS_PAGE) : response("busy", 503));
  assert(error instanceof StudyFetchError, "should throw StudyFetchError");
  assertEquals(error.code, "network");
});

Deno.test("an InnerTube network exception is reported as a network error", async () => {
  const error = await fetchError(async (input) => {
    if (new URL(input).pathname === "/watch") return response(NO_TRACKS_PAGE);
    throw new TypeError("connection reset");
  });
  assert(error instanceof StudyFetchError, "should throw StudyFetchError");
  assertEquals(error.code, "network");
});

Deno.test("an InnerTube answer with no tracks is still no_captions", async () => {
  const error = await fetchError(async (input) => new URL(input).pathname === "/watch" ? response(NO_TRACKS_PAGE) : response(JSON.stringify({ captions: {} })));
  assert(error instanceof StudyFetchError, "should throw StudyFetchError");
  assertEquals(error.code, "no_captions");
});
