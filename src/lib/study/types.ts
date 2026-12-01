/**
 * Shapes shared by the Study client, pipeline, merge step and UI.
 * Server payloads mirror supabase/functions/study (generate.ts / handler.ts).
 */

export interface StudyQuestion {
  question: string;
  options: string[];
  answerIndex: number;
  explanation: string;
  timestamp: number | null;
  /** Transcript part the question came from (absent on legacy packs). */
  chunkIndex?: number;
}

export interface StudyFlashcard {
  front: string;
  back: string;
  timestamp: number | null;
  chunkIndex?: number;
}

/** Legacy (protocol 1) pack, still accepted from old caches/servers. */
export interface StudyNote {
  heading: string;
  body: string;
  timestamp: number | null;
}
export interface StudyPack {
  title: string;
  summary: string;
  notes: StudyNote[];
  quiz: StudyQuestion[];
  flashcards: StudyFlashcard[];
}

/** One chunk's model output, as validated by the server. */
export interface ChunkNotes {
  summary: string;
  sections: {
    heading: string;
    timestamp: number | null;
    points: string[];
    explanation: string | null;
    examples: string[];
  }[];
  definitions: { term: string; definition: string; timestamp: number | null }[];
  keyConcepts: { text: string; timestamp: number | null }[];
  facts: { text: string; timestamp: number | null }[];
  formulas: { latex: string; meaning: string; timestamp: number | null }[];
  quiz: StudyQuestion[];
  flashcards: StudyFlashcard[];
}

export interface StudySection {
  /** Stable id for navigation / regeneration (`s-<chunk>-<n>`). */
  id: string;
  heading: string;
  timestamp: number | null;
  /** Transcript-supported points. */
  points: string[];
  /** Model-written clarification, shown separately as "AI explanation". */
  explanation: string | null;
  examples: string[];
  /** Markdown body (legacy packs only). */
  body?: string;
  /** Transcript part(s) this section was built from. */
  chunkIndexes: number[];
}

export interface TimedItem {
  text: string;
  timestamp: number | null;
  chunkIndex: number;
}

export interface StudyDefinition {
  term: string;
  definition: string;
  timestamp: number | null;
  chunkIndex: number;
}

export interface StudyFormula {
  latex: string;
  meaning: string;
  timestamp: number | null;
  chunkIndex: number;
}

export interface StudyGuide {
  title: string;
  mainTopic: string;
  overview: string;
  revisionSummary: string[];
  /** 'model' = written by the synthesis call; 'fallback' = assembled locally from part summaries. */
  synthesis: 'model' | 'fallback' | 'legacy';
  sections: StudySection[];
  definitions: StudyDefinition[];
  keyConcepts: TimedItem[];
  facts: TimedItem[];
  formulas: StudyFormula[];
  quiz: StudyQuestion[];
  flashcards: StudyFlashcard[];
}

export type ChunkStatus = 'pending' | 'running' | 'done' | 'failed';

export interface ChunkState {
  index: number;
  start: number;
  end: number;
  /** Caption segments this chunk owns. */
  segments: number;
  contextLines: number;
  status: ChunkStatus;
  error?: string;
  code?: string;
  notes?: ChunkNotes;
  /** Hash of the exact text sent for this part; proves a re-fetched transcript is the same one. */
  fingerprint?: string;
}

export interface StudyCoverage {
  /**
   * complete   — every caption segment of the transcript was processed;
   * partial    — some segments were omitted or failed (see ranges);
   * unverified — produced by an older single-call service that could not prove coverage.
   */
  status: 'complete' | 'partial' | 'unverified';
  source: 'youtube' | 'import' | 'legacy';
  timed: boolean;
  totalSegments: number;
  processedSegments: number;
  totalChunks: number;
  processedChunks: number;
  failedChunks: { index: number; start: number; end: number; segments: number; error: string }[];
  /** Time ranges not represented in the notes (server cap + failed parts). */
  missingRanges: { start: number; end: number; segments: number; reason: 'failed' | 'limit' | 'legacy' }[];
  transcriptStart: number | null;
  transcriptEnd: number | null;
  videoDuration: number | null;
  captionKind: 'manual' | 'asr' | 'import' | null;
  captionLanguage: string | null;
}

export interface StudyEntry {
  version: 2;
  /** Cache key: `<videoId|import-hash>:<language>`. */
  key: string;
  videoId: string | null;
  title: string;
  /** Language name sent to the model ("English", "Hindi"). */
  language: string;
  createdAt: number;
  updatedAt: number;
  guide: StudyGuide;
  coverage: StudyCoverage;
  chunks: ChunkState[];
  /** Chunk prompt texts, kept when small enough so parts can be regenerated offline. */
  chunkTexts?: string[];
  /** Original input, so a refresh/regenerate can re-fetch the transcript. */
  input: { url?: string; manualTitle?: string };
}

/** Server response for `action: "transcript"`. */
export interface TranscriptPlan {
  protocol: number;
  videoId: string | null;
  source: 'youtube' | 'import';
  title: string | null;
  durationSeconds: number | null;
  track: { language: string | null; kind: 'manual' | 'asr' | 'import'; format: string | null };
  timed: boolean;
  totalSegments: number;
  totalChars: number;
  transcriptStart: number | null;
  transcriptEnd: number | null;
  chunks: { index: number; start: number; end: number; contextLines: number; segments: number; text: string }[];
  coveredSegments: number;
  omitted: { start: number; end: number; segments: number }[];
}

export type StudyPhase = 'idle' | 'transcript' | 'chunks' | 'synthesis' | 'done' | 'error';

export interface StudyProgress {
  phase: StudyPhase;
  totalChunks: number;
  doneChunks: number;
  failedChunks: number;
  chunks: Pick<ChunkState, 'index' | 'start' | 'end' | 'status'>[];
  title?: string | null;
  timed?: boolean;
}
