import { describe, expect, it } from 'vitest';
import { type DecisionRoute, routeDecision } from './decision';

const a = { id: 'A', durationMin: 84, worst: 3, kmHigh: 58 } satisfies DecisionRoute;
const b = { id: 'B', durationMin: 106, worst: 1, kmHigh: 0 } satisfies DecisionRoute;

describe('routeDecision', () => {
  it('explains the trade-off against the fastest route, not the next ranked one', () => {
    const c: DecisionRoute = { id: 'C', durationMin: 100, worst: 2, kmHigh: 20 };
    expect(routeDecision([b, c, a])).toEqual({ kind: 'tradeoff', route: b, fastest: a, extraMinutes: 22, tied: false });
  });

  it('does not make a recommendation with missing factors, missing tail, or no forecast', () => {
    expect(routeDecision([{ ...b, forecastGap: true }, a])).toEqual({ kind: 'incomplete' });
    expect(routeDecision([b, { ...a, dataUntilKm: 30 }])).toEqual({ kind: 'incomplete' });
    expect(routeDecision([b, { ...a, worst: 'unknown' }])).toEqual({ kind: 'incomplete' });
  });

  it('keeps distant departures orientative and does not promote a route with an official warning', () => {
    expect(routeDecision([b, { ...a, orientative: true }])).toEqual({ kind: 'orientative' });
    expect(routeDecision([{ ...b, alerts: 1 }, a])).toMatchObject({ kind: 'warning', route: { id: 'B' } });
  });

  it('surfaces a tie or no meaningful difference, and does not compare a single route', () => {
    expect(routeDecision([b])).toBeNull();
    expect(routeDecision([{ ...b, durationMin: 80 }, { ...b, id: 'C' }, a])).toMatchObject({
      kind: 'tradeoff',
      tied: true,
    });
    expect(routeDecision([b, { ...b, id: 'C', durationMin: 84 }])).toMatchObject({
      kind: 'similar',
      fastest: { id: 'C' },
      hasTimeDifference: true,
    });
  });
});
