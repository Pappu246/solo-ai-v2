import { describe, expect, it } from 'vitest';
import {
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DATA_URL_CHARS,
  MAX_TOTAL_IMAGE_BYTES,
  MAX_TOTAL_IMAGE_DATA_URL_CHARS,
  estimateDataUrlChars,
  canReserveImage,
  reserveImage,
  releaseImage,
  dataUrlChars,
  dataUrlImageChars,
} from './imageLimits';

describe('imageLimits', () => {
  describe('limit consistency', () => {
    it('derives byte caps from character caps so they never conflict', () => {
      // A file at the byte cap must estimate to at most the character cap.
      expect(estimateDataUrlChars(MAX_IMAGE_BYTES)).toBeLessThanOrEqual(MAX_IMAGE_DATA_URL_CHARS);
      expect(estimateDataUrlChars(MAX_TOTAL_IMAGE_BYTES)).toBeLessThanOrEqual(MAX_TOTAL_IMAGE_DATA_URL_CHARS);
    });

    it('keeps the total image budget within the document character cap', () => {
      expect(MAX_TOTAL_IMAGE_DATA_URL_CHARS).toBeLessThan(4_000_000);
      expect(MAX_IMAGE_DATA_URL_CHARS).toBeLessThanOrEqual(MAX_TOTAL_IMAGE_DATA_URL_CHARS);
    });
  });

  describe('estimateDataUrlChars', () => {
    it('estimates base64 expansion plus a prefix', () => {
      // 3 bytes -> exactly 4 base64 chars, plus prefix.
      expect(estimateDataUrlChars(3)).toBe(4 + 32);
      // 1 byte -> 4 base64 chars (padded), plus prefix.
      expect(estimateDataUrlChars(1)).toBe(4 + 32);
      // 0 bytes -> just the prefix.
      expect(estimateDataUrlChars(0)).toBe(32);
    });

    it('grows monotonically with file size', () => {
      expect(estimateDataUrlChars(1000)).toBeLessThan(estimateDataUrlChars(2000));
    });
  });

  describe('reservation', () => {
    it('allows a reservation within both caps', () => {
      const est = estimateDataUrlChars(1024);
      const next = reserveImage(0, est);
      expect(next).toBe(est);
    });

    it('rejects a reservation over the per-image cap', () => {
      const over = MAX_IMAGE_DATA_URL_CHARS + 1;
      expect(reserveImage(0, over)).toBeNull();
      expect(canReserveImage(0, over)).toBe(false);
    });

    it('rejects a reservation that would exceed the total cap', () => {
      const est = estimateDataUrlChars(1024);
      const current = MAX_TOTAL_IMAGE_DATA_URL_CHARS - est + 1;
      expect(reserveImage(current, est)).toBeNull();
    });

    it('allows a reservation exactly at the total cap boundary', () => {
      const est = estimateDataUrlChars(1024);
      const current = MAX_TOTAL_IMAGE_DATA_URL_CHARS - est;
      expect(reserveImage(current, est)).toBe(MAX_TOTAL_IMAGE_DATA_URL_CHARS);
    });

    it('release returns the previous total and never goes negative', () => {
      expect(releaseImage(1000, 400)).toBe(600);
      expect(releaseImage(100, 400)).toBe(0);
    });
  });

  describe('concurrent reservation safety', () => {
    it('two simultaneous reservations cannot both pass against a stale counter', () => {
      // Simulate the synchronous check-then-increment a component performs:
      // both reservations see the counter only after the first commits.
      const estA = estimateDataUrlChars(1024);
      const estB = estimateDataUrlChars(1024);
      const budget = MAX_TOTAL_IMAGE_DATA_URL_CHARS;

      let total = 0;
      const reserve = (est: number) => {
        const next = reserveImage(total, est);
        if (next === null) return false;
        total = next; // commit synchronously
        return true;
      };

      const first = reserve(estA);
      const second = reserve(estB);
      expect(first).toBe(true);
      // The second sees the committed total, so both cannot overflow.
      expect(total).toBeLessThanOrEqual(budget);
      if (estA + estB > budget) expect(second).toBe(false);
    });

    it('only successfully inserted images remain counted after release', () => {
      let total = 0;
      const est = estimateDataUrlChars(2048);
      const reserved = reserveImage(total, est)!;
      total = reserved; // committed
      // Simulate insertion failure -> release.
      total = releaseImage(total, est);
      expect(total).toBe(0);
      // A later image can use the full budget again.
      const again = reserveImage(total, est);
      expect(again).toBe(est);
    });
  });

  describe('dataUrlChars', () => {
    it('returns the actual data URL length', () => {
      expect(dataUrlChars('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA'.length);
    });
  });

  describe('dataUrlImageChars', () => {
    it('sums embedded data-URL images and reports the largest', () => {
      const a = 'data:image/png;base64,' + 'A'.repeat(100);
      const b = 'data:image/jpeg;base64,' + 'B'.repeat(200);
      const html = `<p>x</p><img src="${a}"><img src="${b}">`;
      const { total, max } = dataUrlImageChars(html);
      expect(total).toBe(a.length + b.length);
      expect(max).toBe(b.length);
    });

    it('ignores non-image data URLs and non-data URLs', () => {
      const html = '<img src="https://example.com/a.png"><a href="data:text/plain,hi">x</a>';
      expect(dataUrlImageChars(html)).toEqual({ total: 0, max: 0 });
    });

    it('returns zeros for HTML without images', () => {
      expect(dataUrlImageChars('<p>no images</p>')).toEqual({ total: 0, max: 0 });
    });
  });

  describe('estimate vs actual data URL', () => {
    it('estimateDataUrlChars is always >= the actual data URL length', () => {
      // The component relies on the estimate being a safe upper bound so that
      // reconciling an in-flight reservation to the real length only ever
      // reduces the committed amount (never under-reserves).
      for (const size of [1, 2, 3, 10, 1024, 100_000]) {
        const base64Len = Math.ceil(size / 3) * 4;
        const dataUrl = `data:image/png;base64,${'A'.repeat(base64Len)}`;
        expect(estimateDataUrlChars(size)).toBeGreaterThanOrEqual(dataUrl.length);
      }
    });
  });

  describe('reservation release after reconciliation', () => {
    it('releasing after reconciling to the actual size subtracts the exact amount', () => {
      let total = 0;
      const estimated = estimateDataUrlChars(1_000_000);
      // Reserve synchronously and commit the estimate.
      const reserved = reserveImage(total, estimated)!;
      total = reserved;
      let accounted = estimated;

      // FileReader completes: reconcile the reservation to the actual size.
      // The actual is <= the estimate (see invariant above).
      const actual = estimated - 10;
      total = total - accounted + actual;
      accounted = actual;

      // Insertion fails: release must subtract the *reconciled* amount, not the
      // original estimate — otherwise the counter is left stale.
      total = Math.max(0, total - accounted);
      expect(total).toBe(0);

      // The full budget is available again for a new image.
      const again = reserveImage(total, estimated);
      expect(again).toBe(estimated);
    });
  });

  describe('dataUrlImageChars', () => {
    it('counts base64 data URLs', () => {
      const html = '<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==">';
      const { total, max } = dataUrlImageChars(html);
      // Counts the data URL substring, not the full HTML tag.
      expect(total).toBeGreaterThan(0);
      expect(total).toBeLessThan(html.length);
      expect(max).toBe(total);
    });

    it('counts non-base64 data URLs (fix: parameterized bypass)', () => {
      const html = '<img src="data:image/svg+xml,<svg></svg>">';
      const { total, max } = dataUrlImageChars(html);
      expect(total).toBeGreaterThan(0);
      expect(max).toBeGreaterThan(0);
      // The data URL substring is counted, not the full tag.
      expect(total).toBeLessThan(html.length);
    });

    it('counts parameterized data URLs (fix: charset bypass)', () => {
      const html = '<img src="data:image/png;charset=utf-8;base64,iVBORw0KGgoAAAANSUhEUg==">';
      const { total, max } = dataUrlImageChars(html);
      expect(total).toBeGreaterThan(0);
      expect(max).toBeGreaterThan(0);
    });

    it('counts multiple images and tracks the max', () => {
      const html = '<img src="data:image/png;base64,AAA"><img src="data:image/png;base64,BBBBBB">';
      const { total, max } = dataUrlImageChars(html);
      expect(total).toBeGreaterThan(max);
    });

    it('returns zero for non-image data URLs', () => {
      const html = '<img src="data:text/html,<h1>hi</h1>">';
      const { total } = dataUrlImageChars(html);
      expect(total).toBe(0);
    });
  });
});
