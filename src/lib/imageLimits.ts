/**
 * Image size accounting for the PDF document editor.
 *
 * Images are embedded as base64 data URLs inside the markdown document, so
 * the real cost of an image is the number of *characters* its data URL adds
 * to the document — and the document itself is capped by MAX_MARKDOWN_CHARS.
 * The limits here are therefore defined in data-URL characters (the unit that
 * actually consumes the document budget) and the byte caps are derived from
 * them, so a per-image limit can never conflict with the document cap: any
 * image that passes the byte cap is guaranteed to fit the character budget,
 * and any image that would exceed the character budget is rejected by the
 * byte cap before it is ever read.
 *
 * A base64 payload of N bytes expands to ceil(N / 3) * 4 characters, plus a
 * small "data:<mime>;base64," prefix. `estimateDataUrlChars` computes that
 * estimate up front so bytes can be reserved *synchronously* before the
 * async FileReader starts — this is what makes concurrent image insertion
 * safe: two files racing through the total-size check can no longer both
 * pass against a stale counter, because the check and the increment happen
 * in the same synchronous block.
 */

/** Maximum characters a single image's data URL may add to the document. */
export const MAX_IMAGE_DATA_URL_CHARS = 2_000_000;

/** Maximum characters of image data URLs across the whole document. */
export const MAX_TOTAL_IMAGE_DATA_URL_CHARS = 3_000_000;

/** Conservative length of the "data:<mime>;base64," prefix. */
const DATA_URL_PREFIX_CHARS = 32;

/**
 * Per-image byte cap, derived from the per-image character cap so the two
 * are always consistent with MAX_MARKDOWN_CHARS.
 */
export const MAX_IMAGE_BYTES = Math.floor(
  (MAX_IMAGE_DATA_URL_CHARS - DATA_URL_PREFIX_CHARS) * 0.75,
);

/** Total image byte cap, derived from the total character cap. */
export const MAX_TOTAL_IMAGE_BYTES = Math.floor(
  (MAX_TOTAL_IMAGE_DATA_URL_CHARS - DATA_URL_PREFIX_CHARS) * 0.75,
);

/**
 * Estimate the data-URL character length of an image of the given byte size.
 * Used to reserve budget synchronously before the async read.
 */
export function estimateDataUrlChars(fileSize: number): number {
  if (fileSize <= 0) return DATA_URL_PREFIX_CHARS;
  return Math.ceil(fileSize / 3) * 4 + DATA_URL_PREFIX_CHARS;
}

/**
 * Whether an image with the given estimated data-URL length can be reserved
 * given the current total of already-reserved/inserted image characters.
 */
export function canReserveImage(currentTotal: number, estimatedChars: number): boolean {
  if (estimatedChars > MAX_IMAGE_DATA_URL_CHARS) return false;
  if (currentTotal + estimatedChars > MAX_TOTAL_IMAGE_DATA_URL_CHARS) return false;
  return true;
}

/**
 * Reserve image budget synchronously. Returns the new total, or null if the
 * reservation cannot be made (over per-image or total cap). Callers must
 * pair a successful reservation with either confirmation (keep the bytes) or
 * `releaseImage` (return the bytes) so the counter only ever counts
 * successfully inserted image data.
 */
export function reserveImage(currentTotal: number, estimatedChars: number): number | null {
  if (!canReserveImage(currentTotal, estimatedChars)) return null;
  return currentTotal + estimatedChars;
}

/** Release previously reserved image budget, returning the new total. */
export function releaseImage(currentTotal: number, reservedChars: number): number {
  return Math.max(0, currentTotal - reservedChars);
}

/** Actual character length of a built data URL (the true inserted cost). */
export function dataUrlChars(dataUrl: string): number {
  return dataUrl.length;
}

/**
 * Sum the data-URL image payloads embedded in an HTML fragment.
 * Returns the total character cost and the largest single image, so callers
 * can enforce both the per-image and total caps on HTML-pasted images.
 *
 * Matches every `data:image/...` URL regardless of encoding or parameters:
 *   - base64:  `data:image/png;base64,...`
 *   - non-base64: `data:image/svg+xml,<svg>...`
 *   - parameterized: `data:image/png;charset=utf-8;base64,...`
 *
 * The previous regex only matched `;base64,` directly after the MIME type,
 * so non-base64 and parameterized data URLs (which `safeImgSrc` accepts)
 * were not counted, bypassing the image limits.
 */
export function dataUrlImageChars(html: string): { total: number; max: number } {
  // Match `data:image/<mime>` followed by optional parameters and a payload.
  // The payload runs until whitespace or a closing quote/bracket.
  const re = /data:image\/[a-zA-Z0-9.+-]+(?:;[^,\s]*)?,[^"'\s<>]*/g;
  let total = 0;
  let max = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    total += match[0].length;
    if (match[0].length > max) max = match[0].length;
  }
  return { total, max };
}
