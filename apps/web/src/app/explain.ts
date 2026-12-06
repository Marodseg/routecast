import type { EvaluatedPoint } from '@routecast/core';
import { FACTORS, type Factor, type RiskLevel } from '@routecast/shared';
import type { Dict } from '../i18n';

const fmt1 = (n: number, locale: string) => n.toLocaleString(locale, { maximumFractionDigits: 1 });

/** Frase concreta del factor dominante de un punto (DESIGN §6.4: voz sobria, sin falsa precisión). */
export function explainFactor(p: EvaluatedPoint, t: Dict, factor = p.risk.dominant): string {
  const r = p.risk;
  if (r.level === 'unknown') return t.explain.unknown;
  const v = r.values;
  const round = (x: number | null | undefined) => Math.round(x ?? 0);
  const byFactor: Record<Factor, () => string> = {
    crosswind: () => t.explain.crosswind(round(v.crossGustKmH), round(v.gustsKmH)),
    gust: () => t.explain.gust(round(v.gustsKmH)),
    rain: () => t.explain.rain(fmt1(v.precipitationMmH ?? 0, t.locale)),
    snow: () => t.explain.snow(fmt1(v.snowfallCmH ?? 0, t.locale)),
    ice: () => (r.factors.ice === 2 ? t.explain.freezing : t.explain.ice(fmt1(v.tempC ?? 0, t.locale))),
    visibility: () => t.explain.visibility(Math.round((v.visibilityM ?? 0) / 10) * 10),
    storm: () => (r.hailRisk ? t.explain.hail : t.explain.storm),
  };
  return factor ? byFactor[factor]() : '';
}

/** Qué es el peligro de un punto, en pocas palabras («Poca visibilidad»), o null si no hay riesgo. */
export function causeOf(p: EvaluatedPoint, t: Dict): { factor: Factor; label: string } | null {
  const r = p.risk;
  if (r.level === 'unknown' || r.level === 0 || !r.dominant) return null;
  return { factor: r.dominant, label: hazardLabel(r.dominant, p, t) };
}

export function hazardLabel(factor: Factor, point: EvaluatedPoint, t: Dict): string {
  return factor === 'storm' && point.risk.hailRisk ? t.cause.hail : t.cause[factor];
}

export interface RouteHazard {
  factor: Factor;
  level: Exclude<RiskLevel, 0>;
  point: EvaluatedPoint;
}

/** One representative peak per phenomenon. Do not mix different locations into one event. */
export function routeHazards(points: readonly EvaluatedPoint[]): RouteHazard[] {
  const found = new Map<Factor, RouteHazard>();
  for (const point of points) {
    for (const factor of FACTORS) {
      const level = point.risk.factors[factor];
      if (level === 'unknown' || level === 0) continue;
      const previous = found.get(factor);
      if (!previous || level > previous.level) found.set(factor, { factor, level, point });
    }
  }
  return [...found.values()].sort((a, b) => b.level - a.level);
}

/**
 * Nota de datos parciales («Sin datos de visibilidad en algún tramo.»). Los tramos más allá del final de la previsión
 * no cuentan: les falta todo y tienen su propia nota (`horizonNote`).
 */
export function partialNote(points: readonly EvaluatedPoint[], t: Dict): string | null {
  const missing = new Set<Factor>();
  for (const p of points) if (!p.outOfHorizon) for (const f of p.risk.unknownFactors) missing.add(f);
  if (!missing.size) return null;
  return t.explain.partial([...missing].map((f) => t.factor[f].toLowerCase()).join(', '));
}

/** La previsión horaria no llega al final del viaje (salidas tardías del último día): desde qué km sale sin datos. */
export function horizonNote(points: readonly EvaluatedPoint[], t: Dict): string | null {
  const first = points.find((p) => p.outOfHorizon);
  return first ? t.explain.beyondForecast(Math.round(first.sample.kmFromStart)) : null;
}
