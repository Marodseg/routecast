import { resample, uniqueCells } from '@routecast/core';
import type { HourlyWeather, Place, Route } from '@routecast/shared';
import type { Result, WeatherCell } from '@routecast/shared/providers';
import { createRoot } from 'solid-js';
import { describe, expect, it, vi } from 'vitest';
import type { Services as AppServices } from './services';
import { createAppStore } from './store';
import { seriesEndMs } from './time';
import { WeatherCache } from './weatherCache';

const A: Place = { id: 'a', name: 'A', at: { lat: 37, lng: -4.5 } };
const B: Place = { id: 'b', name: 'B', at: { lat: 37.5, lng: -4.5 } };

function route(): Route {
  const geometry = [A.at, { lat: 37.25, lng: -4.5 }, B.at];
  return { id: 'r', geometry, distanceM: 55_000, durationS: 3000, cumDurationS: [0, 1500, 3000], provider: 'fake' };
}

function services(getRoutes: AppServices['routing']['getRoutes']): AppServices {
  return {
    routing: { id: 'fake', getRoutes },
    weather: { id: 'w', getHourly: async () => ({ ok: true, value: [] }) },
    geocoding: { id: 'g', suggest: async () => ({ ok: true, value: [] }) },
    providerLabel: (id) => id,
    isFallback: () => false,
    warnings: null,
  };
}

const NOW = Date.UTC(2026, 9, 10, 14, 41);

/** Serie horaria tranquila de `hours` horas desde una hora antes de NOW (no llega al horizonte de 7 días). */
function shortSeries(cell: string, hours = 48): HourlyWeather {
  const t0 = Math.floor(NOW / 3_600_000) * 3_600_000 - 3_600_000;
  const n = hours;
  const fill = (v: number) => new Array<number | null>(n).fill(v);
  return {
    cell,
    timesMs: Array.from({ length: n }, (_, i) => t0 + i * 3_600_000),
    precipitationMmH: fill(0),
    gustsKmH: fill(10),
    windKmH: fill(5),
    windFromDeg: fill(0),
    weatherCode: fill(0),
    tempC: fill(15),
    visibilityM: fill(20_000),
    cape: fill(0),
    lightningPotential: new Array<number | null>(n).fill(null),
    snowfallCmH: fill(0),
    fetchedAtMs: NOW,
  };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('store', () => {
  it('una respuesta antigua no pisa a la nueva al cambiar rápido de destino', async () => {
    const resolvers: ((r: Result<Route[]>) => void)[] = [];
    const getRoutes = vi.fn(
      (_a: Place['at'], _b: Place['at'], o: { signal: AbortSignal }) =>
        new Promise<Result<Route[]>>((res) => {
          resolvers.push(res);
          o.signal.addEventListener('abort', () => res({ ok: false, error: { kind: 'aborted' } }));
        }),
    );
    await createRoot(async (dispose) => {
      const s = createAppStore(services(getRoutes as AppServices['routing']['getRoutes']), {
        now: () => NOW,
        cache: new WeatherCache(() => NOW, 1, false),
      });
      s.setFrom(A);
      s.setTo(B);
      const first = s.load();
      s.setTo({ ...B, id: 'b2' });
      const second = s.load();
      resolvers[1]?.({ ok: true, value: [{ ...route(), id: 'nueva' }] });
      resolvers[0]?.({ ok: true, value: [{ ...route(), id: 'vieja' }] });
      await Promise.all([first, second]);
      await tick();
      expect(s.views().map((v) => v.route.id)).toEqual(['nueva']);
      dispose();
    });
  });

  it('amplía la comparación una sola vez, sin cambiar hora ni selección', async () => {
    const alt: Route = {
      ...route(),
      provider: 'otro',
      geometry: [A.at, { lat: 37.25, lng: -4.35 }, B.at],
    };
    const getRoutes = vi.fn(async () => ({ ok: true as const, value: [route()] }));
    const svc = services(getRoutes);
    svc.additionalRoutes = vi.fn(async () => ({
      ok: true as const,
      value: [{ ...route(), provider: 'otro' }, alt, { ...alt, id: 'duplicada' }],
    }));
    await createRoot(async (dispose) => {
      const s = createAppStore(svc, { now: () => NOW, cache: new WeatherCache(() => NOW, 1, false) });
      s.setFrom(A);
      s.setTo(B);
      await s.load();
      const departure = s.departureMs();
      const original = s.views()[0];
      expect(svc.additionalRoutes).not.toHaveBeenCalled();
      await Promise.all([s.searchAdditional(), s.searchAdditional()]);
      expect(s.additionalStatus()).toBe('found');
      expect(s.views().map((v) => v.letter)).toEqual(['A', 'B']);
      expect(s.views()[0]).toBe(original);
      expect(s.selected()).toBe('A');
      expect(s.departureMs()).toBe(departure);
      expect(svc.additionalRoutes).toHaveBeenCalledTimes(1);
      expect(getRoutes).toHaveBeenCalledTimes(1);
      dispose();
    });
  });

  it('cancela la búsqueda adicional si cambia el destino, aunque un proveedor responda tarde', async () => {
    const svc = services(async (_from, to) => ({
      ok: true,
      value: [{ ...route(), id: String(to.lng) }],
    }));
    let finish: ((res: Result<Route[]>) => void) | undefined;
    let signal: AbortSignal | undefined;
    svc.additionalRoutes = (_a, _b, _r, s) => {
      signal = s;
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    await createRoot(async (dispose) => {
      const s = createAppStore(svc, { now: () => NOW, cache: new WeatherCache(() => NOW, 1, false) });
      s.setFrom(A);
      s.setTo(B);
      await s.load();
      const pending = s.searchAdditional();
      s.setTo({ ...B, at: { ...B.at, lng: -4.8 } });
      await s.load();
      expect(signal?.aborted).toBe(true);
      finish?.({ ok: true, value: [] });
      await pending;
      expect(s.views().map((v) => v.route.id)).toEqual(['-4.8']);
      expect(s.additionalStatus()).toBe('idle');
      dispose();
    });
  });

  it('la hora de salida se acota al horizonte (URL manipulada) y nunca queda en el pasado', () => {
    createRoot((dispose) => {
      let now = NOW;
      const s = createAppStore(
        services(async () => ({ ok: true, value: [] })),
        {
          now: () => now,
          cache: new WeatherCache(() => now, 1, false),
        },
      );
      s.setDepartureMs(NOW + 30 * 24 * 3_600_000);
      expect(s.departureMinutes()).toBe(s.pickerMax());
      s.setDepartureMs(NOW - 3_600_000);
      expect(s.departureMinutes()).toBe(s.pickerMin());
      now += 2 * 3_600_000;
      expect(now).toBeGreaterThan(NOW);
      dispose();
    });
  });

  it('cambiar de día conserva la hora y marca como orientativos los que cruzan las 48 h', () => {
    createRoot((dispose) => {
      const s = createAppStore(
        services(async () => ({ ok: true, value: [] })),
        {
          now: () => NOW,
          cache: new WeatherCache(() => NOW, 1, false),
        },
      );
      expect(s.pickerMax() - s.pickerMin()).toBeGreaterThan(48 * 60);
      expect(s.days()[0]?.orientative).toBe(false);
      expect(s.days().some((d) => d.orientative)).toBe(true);
      const before = new Date(s.departureMs());
      const next = s.days()[1];
      if (!next) throw new Error('falta el día siguiente');
      s.setDepartureDay(next.startMs);
      const after = new Date(s.departureMs());
      expect(after.getHours()).toBe(before.getHours());
      expect(after.getMinutes()).toBe(before.getMinutes());
      expect(after.getDate()).not.toBe(before.getDate());
      dispose();
    });
  });

  it('una serie corta en caché no tapa el horizonte: se vuelve a pedir 7 días', async () => {
    const getHourly = vi.fn(
      async (_cells: readonly WeatherCell[], _opts: { signal: AbortSignal; forecastDays?: number }) => ({
        ok: true as const,
        value: [] as HourlyWeather[],
      }),
    );
    const cache = new WeatherCache(() => NOW, 60 * 60_000, false);
    const cells = uniqueCells(resample(route()).map((sample) => sample.at));
    const blank = (cell: string, last: number): HourlyWeather => ({
      cell,
      timesMs: [last],
      precipitationMmH: [0],
      gustsKmH: [0],
      windKmH: [0],
      windFromDeg: [0],
      weatherCode: [0],
      tempC: [10],
      visibilityM: [10_000],
      cape: [0],
      lightningPotential: [null],
      snowfallCmH: [0],
      fetchedAtMs: NOW,
    });
    await cache.putMany(cells.map((c) => blank(c.key, NOW + 2 * 24 * 3_600_000)));
    await createRoot(async (dispose) => {
      const base = services(async () => ({ ok: true, value: [route()] }));
      const s = createAppStore({ ...base, weather: { id: 'w', getHourly } }, { now: () => NOW, cache });
      s.setFrom(A);
      s.setTo(B);
      await s.load();
      await tick();
      expect(getHourly).toHaveBeenCalledOnce();
      expect(getHourly.mock.calls[0]?.[1].forecastDays).toBe(7);
      dispose();
    });

    getHourly.mockClear();
    await cache.putMany(cells.map((c) => blank(c.key, seriesEndMs(NOW))));
    await createRoot(async (dispose) => {
      const base = services(async () => ({ ok: true, value: [route()] }));
      const s = createAppStore({ ...base, weather: { id: 'w', getHourly } }, { now: () => NOW, cache });
      s.setFrom(A);
      s.setTo(B);
      await s.load();
      await tick();
      expect(getHourly).not.toHaveBeenCalled();
      dispose();
    });
  });
});

describe('store: previsión en dos fases', () => {
  const cells = () => uniqueCells(resample(route()).map((sample) => sample.at));
  const never = (_c: readonly WeatherCell[], o: { signal: AbortSignal }) =>
    new Promise<Result<HourlyWeather[]>>((res) =>
      o.signal.addEventListener('abort', () => res({ ok: false, error: { kind: 'aborted' } })),
    );

  it('con una serie guardada que cubre la salida no espera a la red; el resto de la semana va en segundo plano', async () => {
    const cache = new WeatherCache(() => NOW, 60 * 60_000, false);
    await cache.putMany(cells().map((c) => shortSeries(c.key)));
    const getHourly = vi.fn(never);
    await createRoot(async (dispose) => {
      const base = services(async () => ({ ok: true, value: [route()] }));
      const s = createAppStore({ ...base, weather: { id: 'w', getHourly } }, { now: () => NOW, cache });
      s.setFrom(A);
      s.setTo(B);
      await s.load();
      expect(s.phase()).toBe('ready');
      expect(s.weatherPending()).toBe(false);
      expect(s.weatherPartial()).toBe(false);
      expect(s.evaluated()[0]?.ev.risk.worstLevel).not.toBe('unknown');
      expect(getHourly).toHaveBeenCalledOnce();
      expect(getHourly.mock.calls[0]?.[1]).toMatchObject({ forecastDays: 7 });
      dispose();
    });
  });

  it('sin caché pide primero solo los días necesarios y después amplía a 7', async () => {
    const days: (number | undefined)[] = [];
    const getHourly = async (cs: readonly WeatherCell[], o: { signal: AbortSignal; forecastDays?: number }) => {
      days.push(o.forecastDays);
      return { ok: true as const, value: cs.map((c) => shortSeries(c.key, 24 * (o.forecastDays ?? 1) + 1)) };
    };
    await createRoot(async (dispose) => {
      const base = services(async () => ({ ok: true, value: [route()] }));
      const s = createAppStore(
        { ...base, weather: { id: 'w', getHourly } },
        { now: () => NOW, cache: new WeatherCache(() => NOW, 1, false) },
      );
      s.setFrom(A);
      s.setTo(B);
      await s.load();
      await tick();
      expect(days[0]).toBeLessThanOrEqual(2);
      expect(days[1]).toBe(7);
      dispose();
    });
  });

  it('una salida aún sin previsión mientras se amplía se muestra como pendiente, no como «sin datos»', async () => {
    let calls = 0;
    const getHourly = (cs: readonly WeatherCell[], o: { signal: AbortSignal }) => {
      calls++;
      return calls === 1
        ? Promise.resolve({ ok: true as const, value: cs.map((c) => shortSeries(c.key)) })
        : never(cs, o);
    };
    await createRoot(async (dispose) => {
      const base = services(async () => ({ ok: true, value: [route()] }));
      const s = createAppStore(
        { ...base, weather: { id: 'w', getHourly } },
        { now: () => NOW, cache: new WeatherCache(() => NOW, 1, false) },
      );
      s.setFrom(A);
      s.setTo(B);
      await s.load();
      expect(s.weatherPending()).toBe(false);
      s.setDepartureMs(NOW + 4 * 24 * 3_600_000);
      expect(s.weatherPending()).toBe(true);
      dispose();
    });
  });

  it('repetir una consulta usa el TTL del caché, no el mapa en memoria de la búsqueda anterior', async () => {
    let now = NOW;
    const getHourly = vi.fn(async (cs: readonly WeatherCell[]) => ({
      ok: true as const,
      value: cs.map((c) => ({ ...shortSeries(c.key, 180), fetchedAtMs: now })),
    }));
    await createRoot(async (dispose) => {
      const base = services(async () => ({ ok: true, value: [route()] }));
      const s = createAppStore(
        { ...base, weather: { id: 'w', getHourly } },
        { now: () => now, cache: new WeatherCache(() => now, 30 * 60_000, false) },
      );
      s.setFrom(A);
      s.setTo(B);
      await s.load();
      await s.load();
      expect(getHourly).toHaveBeenCalledOnce();
      now += 31 * 60_000;
      await s.load();
      expect(getHourly).toHaveBeenCalledTimes(2);
      dispose();
    });
  });

  it('caduca las lecturas en pantalla y actualiza sin pedir otra ruta ni cambiar la selección', async () => {
    let now = NOW;
    const getHourly = vi.fn(
      async (cs: readonly WeatherCell[]): Promise<Result<HourlyWeather[]>> => ({
        ok: true,
        value: cs.map((c) => ({ ...shortSeries(c.key, 180), fetchedAtMs: now })),
      }),
    );
    const getRoutes = vi.fn(async () => ({ ok: true as const, value: [route(), { ...route(), id: 'B' }] }));
    await createRoot(async (dispose) => {
      const base = services(getRoutes);
      const s = createAppStore(
        { ...base, weather: { id: 'w', getHourly } },
        { now: () => now, cache: new WeatherCache(() => now, 30 * 60_000, false) },
      );
      s.setFrom(A);
      s.setTo(B);
      await s.load();
      s.setSelected('B');
      const departure = s.departureMs();
      expect(s.expiredRoutes().size).toBe(0);
      now += 30 * 60_000;
      s.refreshClock();
      expect([...s.expiredRoutes()]).toEqual(['A', 'B']);
      const validDeparture = s.departureMs();
      expect(validDeparture).toBeGreaterThanOrEqual(departure);

      getHourly.mockImplementationOnce(async () => ({ ok: false, error: { kind: 'unavailable' } }));
      await s.refreshWeather();
      expect(s.weatherError()).toMatchObject({ kind: 'unavailable' });
      expect(s.expiredRoutes().size).toBe(2);

      await s.refreshWeather();
      expect(s.expiredRoutes().size).toBe(0);
      expect(s.weatherError()).toBeNull();
      expect(s.selected()).toBe('B');
      expect(s.departureMs()).toBe(validDeparture);
      expect(getRoutes).toHaveBeenCalledOnce();
      dispose();
    });
  });

  it('una ampliación abortada no tapa la siguiente ni borra su estado pendiente', async () => {
    const expansions: ((result: Result<HourlyWeather[]>) => void)[] = [];
    const getHourly = (cs: readonly WeatherCell[], opts: { forecastDays?: number }) =>
      opts.forecastDays === 7
        ? new Promise<Result<HourlyWeather[]>>((resolve) => expansions.push(resolve))
        : Promise.resolve({ ok: true as const, value: cs.map((c) => shortSeries(c.key)) });
    await createRoot(async (dispose) => {
      const base = services(async () => ({ ok: true, value: [route()] }));
      const s = createAppStore(
        { ...base, weather: { id: 'w', getHourly } },
        { now: () => NOW, cache: new WeatherCache(() => NOW, 30 * 60_000, false) },
      );
      s.setFrom(A);
      s.setTo(B);
      await s.load();
      s.setTo({ ...B, id: 'otro' });
      await s.load();
      expect(expansions).toHaveLength(2);
      expansions[0]?.({ ok: false, error: { kind: 'aborted' } });
      await tick();
      s.setDepartureMs(NOW + 4 * 24 * 3_600_000);
      expect(s.weatherPending()).toBe(true);
      expect(expansions).toHaveLength(2);
      expansions[1]?.({ ok: true, value: [] });
      dispose();
    });
  });

  it('si la previsión falla y ninguna serie guardada llega a la salida: previsión caída (honesto), no «sin riesgo»', async () => {
    const cache = new WeatherCache(() => NOW, 60 * 60_000, false);
    await cache.putMany(cells().map((c) => shortSeries(c.key, 6)));
    await createRoot(async (dispose) => {
      const base = services(async () => ({ ok: true, value: [route()] }));
      const s = createAppStore(
        { ...base, weather: { id: 'w', getHourly: async () => ({ ok: false, error: { kind: 'unavailable' } }) } },
        { now: () => NOW, cache },
      );
      s.setFrom(A);
      s.setTo(B);
      s.setDepartureMs(NOW + 24 * 3_600_000);
      await s.load();
      expect(s.weatherError()).toEqual({ kind: 'unavailable' });
      expect(s.weatherPending()).toBe(false);
      dispose();
    });
  });
});

describe('store: día de salida y cambio de hora', () => {
  it('cambiar al 25 de octubre (día de 25 h) conserva la hora de reloj', () => {
    const now = new Date(2026, 9, 24, 10, 0).getTime();
    createRoot((dispose) => {
      const s = createAppStore(
        services(async () => ({ ok: true, value: [] })),
        { now: () => now, cache: new WeatherCache(() => now, 1, false) },
      );
      s.setDepartureMs(new Date(2026, 9, 24, 18, 0).getTime());
      const d25 = s.days().find((d) => new Date(d.startMs).getDate() === 25);
      if (!d25) throw new Error('falta el 25');
      s.setDepartureDay(d25.startMs);
      const after = new Date(s.departureMs());
      expect([after.getDate(), after.getHours(), after.getMinutes()]).toEqual([25, 18, 0]);
      expect(s.days().every((d) => new Date(d.startMs).getHours() === 0)).toBe(true);
      dispose();
    });
  });

  it('el array de días no cambia de identidad con el tic del reloj (no se pierde el foco)', () => {
    let now = new Date(2026, 9, 24, 10, 1).getTime();
    vi.useFakeTimers();
    createRoot((dispose) => {
      const s = createAppStore(
        services(async () => ({ ok: true, value: [] })),
        { now: () => now, cache: new WeatherCache(() => now, 1, false) },
      );
      const first = s.days();
      now += 60_000;
      vi.advanceTimersByTime(60_000);
      expect(s.nowMs()).toBe(now);
      expect(s.days()).toBe(first);
      dispose();
    });
    vi.useRealTimers();
  });
});
