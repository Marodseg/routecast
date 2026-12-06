import type { RiskLevelOrUnknown } from '@routecast/shared';
import { MIN_MS } from './time';

interface DepartureSnapshot {
  worst: RiskLevelOrUnknown;
  /** Datos completos, recientes y dentro de la ventana de previsión fiable para toda la ruta. */
  comparable: boolean;
  officialWarning: boolean;
}

export interface LaterDeparture {
  at: number;
  before: 2 | 3;
  after: 0 | 1 | 2;
}

export const LATER_SEARCH_HOURS = 6;

/** Compare the same route at hourly increments. Never infer low risk from missing data or skip known warnings. */
export function findLaterDeparture(
  selectedMs: number,
  latestMs: number,
  start: Pick<DepartureSnapshot, 'worst' | 'comparable'>,
  read: (at: number) => DepartureSnapshot,
): LaterDeparture | null {
  if (!start.comparable || (start.worst !== 2 && start.worst !== 3)) return null;
  const hourMs = 60 * MIN_MS;
  const end = Math.min(latestMs, selectedMs + LATER_SEARCH_HOURS * hourMs);
  for (let at = selectedMs + hourMs; at <= end; at += hourMs) {
    const next = read(at);
    if (
      next.comparable &&
      !next.officialWarning &&
      next.worst !== 'unknown' &&
      next.worst !== 3 &&
      next.worst < start.worst
    ) {
      return { at, before: start.worst, after: next.worst };
    }
  }
  return null;
}
