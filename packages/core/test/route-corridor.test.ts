import type { Route } from '@routecast/shared';
import { describe, expect, it } from 'vitest';
import { hasDistinctCorridor } from '../src/route-corridor';

function route(line: [number, number][]): Route {
  return {
    id: 'r',
    provider: 'test',
    durationS: 1000,
    distanceM: 30_000,
    geometry: line.map(([lng, lat]) => ({ lat, lng })),
    cumDurationS: line.map((_, i) => (i * 1000) / (line.length - 1)),
  };
}

const main = route([
  [-4.5, 37],
  [-4.25, 37],
  [-4, 37],
]);
const distinct = route([
  [-4.5, 37],
  [-4.25, 37.09],
  [-4, 37],
]);
describe('hasDistinctCorridor', () => {
  it('detecta una carretera alternativa en ambas direcciones', () => {
    expect(hasDistinctCorridor(main, distinct)).toBe(true);
    expect(hasDistinctCorridor(distinct, main)).toBe(true);
  });

  it('descarta el mismo corredor con distinto nombre, ETA y densidad de puntos', () => {
    const resnapped = route([
      [-4.5, 37.0002],
      [-4.3, 37.0005],
      [-4.2, 36.9997],
      [-4.1, 37],
      [-4, 37.001],
    ]);
    expect(hasDistinctCorridor(main, { ...resnapped, id: 'otra', durationS: 4700, provider: 'other' })).toBe(false);
  });

  it('un bucle añadido o una salida distinta no forman otra carretera', () => {
    const loop = route([
      [-4.5, 37],
      [-4.25, 37],
      [-4.25, 37.09],
      [-4.25, 37],
      [-4, 37],
    ]);
    const exit = route([
      [-4.508, 37],
      [-4.5, 37],
      [-4, 37],
    ]);
    expect(hasDistinctCorridor(main, loop)).toBe(false);
    expect(hasDistinctCorridor(main, exit)).toBe(false);
  });

  it('no incorpora geometrías sin longitud', () => {
    expect(hasDistinctCorridor(main, route([]))).toBe(false);
    expect(
      hasDistinctCorridor(
        main,
        route([
          [-4.5, 37],
          [-4.5, 37],
        ]),
      ),
    ).toBe(false);
  });
});
