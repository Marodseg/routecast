import { describe, expect, it, vi } from 'vitest';
import { findLaterDeparture } from './departureAdvice';
import { MIN_MS } from './time';

const H = 60 * MIN_MS;
const start = { worst: 3 as const, comparable: true };
const good = { worst: 1 as const, comparable: true, officialWarning: false };

describe('findLaterDeparture', () => {
  it('uses the earliest complete lower risk without a known warning, not the lowest risk of all', () => {
    const read = vi.fn((at: number) => ({
      ...good,
      worst: at < 4 * H ? (1 as const) : (0 as const),
      comparable: at !== H,
      officialWarning: at === 2 * H,
    }));
    expect(findLaterDeparture(0, 6 * H, start, read)).toEqual({ at: 3 * H, before: 3, after: 1 });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('does not search from low, unknown, or incomplete risk', () => {
    const read = vi.fn(() => good);
    expect(findLaterDeparture(0, 6 * H, { ...start, worst: 1 }, read)).toBeNull();
    expect(findLaterDeparture(0, 6 * H, { ...start, worst: 'unknown' }, read)).toBeNull();
    expect(findLaterDeparture(0, 6 * H, { ...start, comparable: false }, read)).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps the existing departure when the search horizon or forecast gives no improvement', () => {
    const read = vi.fn(() => ({ ...good, worst: 3 as const }));
    expect(findLaterDeparture(0, 10 * H, start, read)).toBeNull();
    expect(read).toHaveBeenCalledTimes(6);
    read.mockClear();
    expect(findLaterDeparture(0, H - 1, start, read)).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });
});
