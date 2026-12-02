/** Type declarations for the subset of study-smoke-lib.mjs used by the TypeScript production spec. */
export function videoIdFromUrl(input: unknown): string | null;
export function canonicalVideoUrl(videoId: string): string;
export function isValidQuizQuestion(q: unknown): boolean;
export function isValidFlashcard(c: unknown): boolean;
export function defaultJobBudget(maxChunks: number): number;
export function remainingBudget(jobBudget: number, usage: { generationRequests?: unknown } | null | undefined): number;
export function redact(value: unknown, secrets?: string[]): string;
export const PROVIDER_ATTEMPTS_PER_REQUEST: number;
export function parseBoundedInt(raw: unknown, opts: { min: number; max: number; fallback: number }): number | null;
