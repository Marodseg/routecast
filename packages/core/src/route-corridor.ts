import type { Route } from '@routecast/shared';
import { cumulativeDistancesM, pointAtDistance } from './geo';
import { simplifyRoute } from './simplify';

const CORRIDOR_M = 350;
const METRES_PER_DEG = 111_320;

/** Comparación deliberadamente conservadora: dos motores pueden dibujar la misma carretera de forma distinta. */
export function hasDistinctCorridor(a: Route, b: Route): boolean {
  const shapeA = simplifyRoute(a, 50).geometry;
  const shapeB = simplifyRoute(b, 50).geometry;
  const origin = shapeA[0];
  if (!origin || shapeA.length < 2 || shapeB.length < 2) return false;
  const kx = Math.cos((origin.lat * Math.PI) / 180) * METRES_PER_DEG;
  const project = ({ lat, lng }: (typeof shapeA)[number]) => ({
    x: (((lng - origin.lng + 540) % 360) - 180) * kx,
    y: (lat - origin.lat) * METRES_PER_DEG,
  });
  const cumA = cumulativeDistancesM(shapeA);
  const cumB = cumulativeDistancesM(shapeB);
  const lengthA = cumA.at(-1) ?? 0;
  const lengthB = cumB.at(-1) ?? 0;
  const minimum = Math.max(1000, Math.min(3000, Math.min(lengthA, lengthB) * 0.1));

  function diverges(shape: typeof shapeA, cum: number[], length: number, other: typeof shapeA): boolean {
    const line = other.map(project);
    // Muestreo acotado y paso fijo por ruta; un desvío de salida o una variante de carril no cuenta.
    const count = Math.min(1000, Math.ceil(length / 200));
    const step = length / count;
    let stretch = 0;
    for (let i = 0; i < count; i++) {
      const p = project(pointAtDistance(shape, cum, (i + 0.5) * step).at);
      const near = line.some((q, j) => {
        const r = line[j + 1];
        if (!r) return false;
        const dx = r.x - q.x;
        const dy = r.y - q.y;
        const len2 = dx * dx + dy * dy;
        const t = len2 > 0 ? Math.max(0, Math.min(1, ((p.x - q.x) * dx + (p.y - q.y) * dy) / len2)) : 0;
        return (q.x + t * dx - p.x) ** 2 + (q.y + t * dy - p.y) ** 2 <= CORRIDOR_M ** 2;
      });
      stretch = near ? 0 : stretch + step;
      if (stretch >= minimum) return true;
    }
    return false;
  }

  // Ambas trazas deben aportar un tramo propio: no se considera alternativa un bucle añadido a la misma carretera.
  return diverges(shapeA, cumA, lengthA, shapeB) && diverges(shapeB, cumB, lengthB, shapeA);
}
