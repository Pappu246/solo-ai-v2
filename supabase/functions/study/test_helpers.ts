/** Tiny dependency-free assertions shared by the study Deno tests (no remote imports). */
export class AssertionError extends Error {
  constructor(message: string) { super(message); this.name = "AssertionError"; }
}
export function assert(condition: unknown, message?: string): asserts condition {
  if (!condition) throw new AssertionError(message ?? "expected a truthy value");
}
export function show(value: unknown): string {
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}
export function assertEquals<T>(actual: T, expected: T, message?: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new AssertionError(`${message ? `${message}: ` : ""}expected ${show(expected)}, got ${show(actual)}`);
  }
}
export async function rejects(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new AssertionError("expected the promise to reject");
}
export function throws(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new AssertionError("expected the function to throw");
}
export function hostOf(input: string): string {
  try { return new URL(input).hostname; } catch { return ""; }
}
export function pathOf(input: string): string {
  try { return new URL(input).pathname; } catch { return ""; }
}
export function response(body: string, status = 200, type = "application/json"): Response {
  return new Response(body, { status, headers: { "Content-Type": type } });
}
