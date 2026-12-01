/** Chunk planning: complete ownership, overlap bounds, boundaries, timestamps, very long input. */
import {
  chunkMarkers,
  chunkTranscript,
  formatTimestamp,
  normalizeSegments,
  parseTimestamp,
  snapTimestamp,
} from "./chunk.ts";
import type { TranscriptSegment } from "./youtube.ts";
import { assert, assertEquals } from "./test_helpers.ts";

/** ~`count` caption segments, 4 s apart, each ending a sentence every 3rd line. */
function transcript(count: number, words = 9): TranscriptSegment[] {
  return Array.from({ length: count }, (_, i) => ({
    start: i * 4,
    duration: 3.8,
    text: `${Array.from({ length: words }, (_, w) => `w${i}x${w}`).join(" ")}${i % 3 === 2 ? "." : ""}`,
  }));
}

function ownedIndexes(plan: ReturnType<typeof chunkTranscript>): number[] {
  return plan.chunks.flatMap((c) => Array.from({ length: c.ownedEnd - c.ownedStart }, (_, k) => c.ownedStart + k));
}

Deno.test("formatTimestamp and parseTimestamp round-trip", () => {
  assertEquals(formatTimestamp(0), "0:00");
  assertEquals(formatTimestamp(75.9), "1:15");
  assertEquals(formatTimestamp(3725), "1:02:05");
  assertEquals(parseTimestamp("1:15"), 75);
  assertEquals(parseTimestamp("[1:02:05]"), 3725);
  assertEquals(parseTimestamp("42s"), 42);
  assertEquals(parseTimestamp(12), 12);
  assertEquals(parseTimestamp("soon"), null);
  assertEquals(parseTimestamp(-3), null);
});

Deno.test("a short transcript is one chunk with every segment owned", () => {
  const plan = chunkTranscript(transcript(20));
  assertEquals(plan.chunks.length, 1);
  assertEquals(plan.coveredSegments, 20);
  assertEquals(plan.totalSegments, 20);
  assertEquals(plan.omitted, []);
  assertEquals(plan.chunks[0].contextStart, 0);
  assert(plan.chunks[0].text.startsWith("[0:00] w0x0"), "lines keep their timestamps");
});

Deno.test("a long transcript: every segment is owned exactly once, in order", () => {
  const segs = transcript(3000); // ~3.3 hours, ~270k chars
  const plan = chunkTranscript(segs);
  assert(plan.chunks.length > 1, "multiple chunks");
  assertEquals(plan.coveredSegments, 3000);
  assertEquals(plan.omitted, []);
  const owned = ownedIndexes(plan);
  assertEquals(owned.length, 3000, "no segment dropped or duplicated");
  for (let i = 0; i < owned.length; i++) assertEquals(owned[i], i);
  // Chunks are contiguous: each starts where the previous one stopped owning.
  for (let i = 1; i < plan.chunks.length; i++) {
    assertEquals(plan.chunks[i].ownedStart, plan.chunks[i - 1].ownedEnd);
  }
});

Deno.test("chunks respect the size target and carry a bounded overlap", () => {
  const plan = chunkTranscript(transcript(600), { targetChars: 6000, overlapChars: 400 });
  for (const chunk of plan.chunks) {
    assert(chunk.text.length <= 6000, `chunk ${chunk.index} is ${chunk.text.length} chars`);
  }
  for (const chunk of plan.chunks.slice(1)) {
    assert(chunk.contextStart < chunk.ownedStart, `chunk ${chunk.index} has overlap context`);
    const lines = chunk.text.split("\n");
    const contextChars = lines.slice(0, chunk.ownedStart - chunk.contextStart).join("\n").length;
    assert(contextChars <= 400, `overlap ${contextChars} <= 400`);
    // The overlap is exactly the tail of the previous chunk.
    const prev = plan.chunks[chunk.index - 1].text.split("\n");
    assertEquals(lines[0], prev[prev.length - (chunk.ownedStart - chunk.contextStart)]);
  }
});

Deno.test("chunk boundaries prefer sentence ends over mid-sentence cuts", () => {
  const plan = chunkTranscript(transcript(600), { targetChars: 6000, overlapChars: 0 });
  for (const chunk of plan.chunks.slice(0, -1)) {
    const lines = chunk.text.split("\n");
    assert(lines[lines.length - 1].endsWith("."), `chunk ${chunk.index} ends on a sentence: ${lines[lines.length - 1]}`);
  }
});

Deno.test("chunk start/end preserve source timestamps", () => {
  const segs = transcript(600);
  const plan = chunkTranscript(segs, { targetChars: 6000 });
  for (const chunk of plan.chunks) {
    assertEquals(chunk.start, segs[chunk.ownedStart].start);
    assertEquals(chunk.end, segs[chunk.ownedEnd - 1].start + segs[chunk.ownedEnd - 1].duration);
    const markers = chunkMarkers(chunk.text);
    assertEquals(markers.length, chunk.ownedEnd - chunk.contextStart, "one marker per included line");
    assertEquals(markers[chunk.ownedStart - chunk.contextStart], Math.floor(chunk.start));
  }
});

Deno.test("very long videos grow chunk size instead of dropping content", () => {
  const segs = transcript(9000); // ~10 hours
  const plan = chunkTranscript(segs);
  assert(plan.chunks.length <= 40, `bounded chunk count: ${plan.chunks.length}`);
  assert(plan.targetChars > 8000, "target grew");
  assert(plan.targetChars <= 20000, "never beyond the context-safe ceiling");
  assertEquals(plan.coveredSegments, 9000);
  assertEquals(plan.omitted, []);
});

Deno.test("beyond the hard cap, omitted ranges are reported (never silent)", () => {
  const segs = transcript(2000);
  const plan = chunkTranscript(segs, { targetChars: 2000, maxChunkChars: 2000, maxChunks: 3 });
  assertEquals(plan.chunks.length, 3);
  assert(plan.coveredSegments < 2000, "not everything fits");
  assertEquals(plan.omitted.length, 1);
  assertEquals(plan.omitted[0].segments, 2000 - plan.coveredSegments);
  assertEquals(plan.omitted[0].start, segs[plan.coveredSegments].start);
});

Deno.test("an oversized single segment is split so no chunk overflows", () => {
  const huge = Array.from({ length: 4000 }, (_, i) => `word${i}`).join(" ");
  const segs = normalizeSegments([{ start: 5, duration: 0, text: huge }], 3000);
  assert(segs.length > 1, "split into pieces");
  for (const s of segs) {
    assert(s.text.length <= 3000, "piece within limit");
    assertEquals(s.start, 5, "pieces keep the original timestamp");
  }
  assertEquals(segs.map((s) => s.text).join(" "), huge, "no text lost");
});

Deno.test("untimed transcripts carry no timestamp markers", () => {
  const plan = chunkTranscript([{ start: 0, duration: 0, text: "Plain pasted notes." }], { timed: false });
  assertEquals(plan.chunks[0].text, "Plain pasted notes.");
  assertEquals(chunkMarkers(plan.chunks[0].text), []);
});

Deno.test("snapTimestamp only accepts times backed by a real marker", () => {
  const markers = [60, 64, 68, 90];
  assertEquals(snapTimestamp("1:04", markers), 64);
  assertEquals(snapTimestamp(66, markers), 64, "snaps back to the nearest marker");
  assertEquals(snapTimestamp("1:30", markers), 90);
  assertEquals(snapTimestamp(500, markers), null, "far outside the chunk → null");
  assertEquals(snapTimestamp("0:10", markers), null, "before the chunk → null");
  assertEquals(snapTimestamp(null, markers), null);
  assertEquals(snapTimestamp("1:04", []), null, "no markers (untimed) → null");
});
