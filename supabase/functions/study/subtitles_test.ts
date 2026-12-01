/** Manual transcript / subtitle import parsing. */
import { MAX_IMPORT_CHARS, parseSubtitles } from "./subtitles.ts";
import { assert, assertEquals, throws } from "./test_helpers.ts";

Deno.test("parses SubRip (.srt) with comma milliseconds", () => {
  const srt = `1
00:00:01,500 --> 00:00:04,000
Hello <i>and</i> welcome

2
00:01:02,000 --> 00:01:05,250
Second cue
spanning lines
`;
  const parsed = parseSubtitles(srt, "lecture.srt");
  assertEquals(parsed.format, "srt");
  assert(parsed.timed);
  assertEquals(parsed.segments, [
    { start: 1.5, duration: 2.5, text: "Hello and welcome" },
    { start: 62, duration: 3.25, text: "Second cue spanning lines" },
  ]);
});

Deno.test("parses WebVTT and drops rolling duplicate cues", () => {
  const vtt = `WEBVTT

00:00.000 --> 00:02.000
First line

00:02.000 --> 00:04.000
First line

1:00:00.000 --> 1:00:03.000 align:start
<c.colorE5E5E5>Late cue</c>
`;
  const parsed = parseSubtitles(vtt);
  assertEquals(parsed.format, "vtt");
  assertEquals(parsed.segments.map((s) => [s.start, s.text]), [[0, "First line"], [3600, "Late cue"]]);
});

Deno.test("parses YouTube 'Show transcript' copy format", () => {
  const text = `0:00
Intro to vectors
0:07
A vector has magnitude
and direction
1:02:10
Wrap up`;
  const parsed = parseSubtitles(text);
  assertEquals(parsed.format, "timestamped");
  assertEquals(parsed.segments.map((s) => [s.start, s.text]), [
    [0, "Intro to vectors"],
    [7, "A vector has magnitude and direction"],
    [3730, "Wrap up"],
  ]);
  assertEquals(parsed.segments[0].duration, 7, "duration derived from the next cue");
});

Deno.test("parses inline [m:ss] lines", () => {
  const parsed = parseSubtitles("[0:05] one\n[0:10] - two\n12:00 three");
  assertEquals(parsed.segments.map((s) => s.start), [5, 10, 720]);
  assert(parsed.timed);
});

Deno.test("plain text is untimed — no timestamps are invented", () => {
  const parsed = parseSubtitles("Photosynthesis converts light.\n\nChlorophyll absorbs red and blue light.");
  assertEquals(parsed.format, "plain");
  assertEquals(parsed.timed, false);
  assertEquals(parsed.segments.length, 2);
  assert(parsed.segments.every((s) => s.start === 0 && s.duration === 0));
});

Deno.test("Hindi subtitles keep Devanagari text intact", () => {
  const parsed = parseSubtitles("1\n00:00:01,000 --> 00:00:03,000\nप्रकाश संश्लेषण क्या है?\n");
  assertEquals(parsed.segments[0].text, "प्रकाश संश्लेषण क्या है?");
});

Deno.test("rejects empty and oversized input", () => {
  assertEquals((throws(() => parseSubtitles("   ")) as Error).message, "empty");
  assertEquals((throws(() => parseSubtitles("a".repeat(MAX_IMPORT_CHARS + 1))) as Error).message, "too_large");
});

Deno.test("subtitle text is cleaned safely: nested tags, single-pass entities, math kept", () => {
  const srt = `1
00:00:01,000 --> 00:00:02,000
{\\an8}<scr<i>ipt>bad</scr</i>ipt> &amp;lt;tag&amp;gt; if a < b

`;
  const parsed = parseSubtitles(srt, "x.srt");
  assertEquals(parsed.segments.length, 1);
  assertEquals(parsed.segments[0].text, "bad &lt;tag&gt; if a < b");
});

Deno.test("parses YouTube SubViewer (.sbv) cues with their timestamps (Codex review)", () => {
  const sbv = `0:00:00.599,0:00:04.160
>> ALICE: Hi, my name is <i>Alice</i>

0:01:02.000,0:01:05.500
Second cue
on two lines
`;
  const parsed = parseSubtitles(sbv, "talk.sbv");
  assertEquals(parsed.format, "sbv");
  assert(parsed.timed);
  assertEquals(parsed.segments.length, 2);
  assertEquals(parsed.segments[0].start, 0.599);
  assert(Math.abs(parsed.segments[0].duration - 3.561) < 1e-9, `duration ${parsed.segments[0].duration}`);
  assertEquals(parsed.segments[0].text, ">> ALICE: Hi, my name is Alice");
  assertEquals(parsed.segments[1], { start: 62, duration: 3.5, text: "Second cue on two lines" });
  // Timecodes never leak into the transcript text.
  assert(!parsed.segments.some((s) => /\d:\d{2}:\d{2}\.\d/.test(s.text)), "timecode leaked into text");
  // Detected from content even without the extension.
  assertEquals(parseSubtitles(sbv).format, "sbv");
});

Deno.test("an import at the size limit with nested tag fragments parses quickly (Codex review)", () => {
  const body = "<i".repeat(Math.floor((MAX_IMPORT_CHARS - 40) / 3)) + ">".repeat(Math.floor((MAX_IMPORT_CHARS - 40) / 3));
  const input = "00:00:01,000 --> 00:00:04,000\n" + body;
  assert(input.length <= MAX_IMPORT_CHARS);
  const t0 = performance.now();
  const parsed = parseSubtitles(input);
  const ms = performance.now() - t0;
  assert(ms < 3000, `parsing took ${Math.round(ms)} ms`);
  for (const seg of parsed.segments) assert(!/<[a-z/!?]/i.test(seg.text), "tag opener survived");
});

