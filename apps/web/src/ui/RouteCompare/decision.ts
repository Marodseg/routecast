import type { RiskLevelOrUnknown } from '@routecast/shared';

export interface DecisionRoute {
  id: string;
  durationMin: number;
  worst: RiskLevelOrUnknown;
  kmHigh: number;
  forecastGap?: boolean;
  expired?: boolean;
  dataUntilKm?: number;
  orientative?: boolean;
  alerts?: number;
}

export type RouteDecision =
  | { kind: 'incomplete' | 'orientative' | 'expired' }
  | { kind: 'warning'; route: DecisionRoute }
  | { kind: 'similar'; fastest: DecisionRoute; hasTimeDifference: boolean }
  | { kind: 'tradeoff'; route: DecisionRoute; fastest: DecisionRoute; extraMinutes: number; tied: boolean };

/** The comparison describes the forecast, never a route's overall safety. Input follows the core ranking. */
export function routeDecision(routes: readonly DecisionRoute[]): RouteDecision | null {
  const best = routes[0];
  if (!best) return null;
  if (routes.some((r) => r.expired)) return { kind: 'expired' };
  if (routes.length < 2) return null;
  if (routes.some((r) => r.worst === 'unknown' || r.dataUntilKm !== undefined || r.forecastGap)) {
    return { kind: 'incomplete' };
  }
  if (routes.some((r) => r.orientative)) return { kind: 'orientative' };
  if (best.alerts) return { kind: 'warning', route: best };

  const fastest = routes.reduce((a, b) => (a.durationMin <= b.durationMin ? a : b));
  const sameRisk = (r: DecisionRoute) => r.worst === best.worst && r.kmHigh === best.kmHigh;
  if (routes.every(sameRisk) || (fastest.id !== best.id && sameRisk(fastest))) {
    return { kind: 'similar', fastest, hasTimeDifference: routes.some((r) => r.durationMin > fastest.durationMin) };
  }
  return {
    kind: 'tradeoff',
    route: best,
    fastest,
    extraMinutes: best.durationMin - fastest.durationMin,
    tied: routes.slice(1).some(sameRisk),
  };
}
