import {
  cellKey,
  cumulativeDistancesM,
  type Evaluation,
  evaluateRoute,
  hasDistinctCorridor,
  LOW_CONFIDENCE_AFTER_MS,
  type RouteSample,
  type RouteWarningHit,
  rankRoutes,
  resample,
  simplifyRoute,
  uniqueCells,
  warningsOnRoute,
} from '@routecast/core';
import type { HourlyWeather, Place, RiskLevelOrUnknown, Route } from '@routecast/shared';
import type { ProviderError, Result, Warning } from '@routecast/shared/providers';
import { batch, createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js';
import { findLaterDeparture } from './departureAdvice';
import type { Services } from './services';
import {
  daysToCover,
  FORECAST_DAYS,
  horizonEndMs,
  localMidnightMs,
  localMidnightPlus,
  MIN_MS,
  nextStep,
  STEP_MIN,
  seriesEndMs,
} from './time';
import { loadLast, saveLast, WeatherCache } from './weatherCache';

export const LETTERS = ['A', 'B', 'C'] as const;

interface PickerDayLite {
  startMs: number;
  orientative: boolean;
}
export const MAX_ROUTES = 3;

export interface RouteView {
  letter: string;
  route: Route;
  samples: RouteSample[];
  /** Distancias acumuladas de la geometría (m), para cortar tramos al pintar. */
  cumM: number[];
}

export type AdditionalStatus = 'idle' | 'searching' | 'none' | 'unavailable' | 'found';

export type Phase = 'idle' | 'routing' | 'weather' | 'ready' | 'error';

export interface Evaluated {
  view: RouteView;
  ev: Evaluation;
  /** Avisos oficiales que cruzan la ruta a la hora de paso. */
  alerts: RouteWarningHit<Warning>[];
}

/** Estado de los avisos oficiales: «off» = no hay Worker configurado (distinto de «no hay avisos»). */
export type WarningsStatus = 'off' | 'idle' | 'loading' | 'ok' | 'partial' | 'down';

export interface StoreOptions {
  now?: () => number;
  cache?: WeatherCache;
}

/**
 * Estado de la app y orquestación de red. Regla clave (SPEC F10): mover la hora de salida solo re-evalúa en `core`
 * con los datos ya en memoria; la red solo se toca al cambiar origen o destino.
 */
export function createAppStore(services: Services, opts: StoreOptions = {}) {
  const clock = opts.now ?? Date.now;
  const cache = opts.cache ?? new WeatherCache(clock);

  const [nowMs, setNowMs] = createSignal(clock());
  const [from, setFrom] = createSignal<Place | null>(null);
  const [to, setTo] = createSignal<Place | null>(null);
  const [departureMs, setDepartureRaw] = createSignal(nextStep(clock()));
  const [views, setViews] = createSignal<RouteView[]>([]);
  const [additionalStatus, setAdditionalStatus] = createSignal<AdditionalStatus>('idle');
  const [selected, setSelected] = createSignal<string | null>(null);
  const [phase, setPhase] = createSignal<Phase>('idle');
  const [routeError, setRouteError] = createSignal<ProviderError | null>(null);
  const [weatherError, setWeatherError] = createSignal<ProviderError | null>(null);
  /** Hay celdas sin previsión (lote fallido): esos tramos salen sin riesgo calculado. */
  const [weatherPartial, setWeatherPartial] = createSignal(false);
  const [weatherVersion, setWeatherVersion] = createSignal(0);
  /** Celdas con previsión ya resuelta durante la fase 'weather' (caché incluida); null fuera de ella. */
  const [weatherProgress, setWeatherProgress] = createSignal<{ done: number; total: number } | null>(null);
  /** Se está ampliando la previsión al resto de la semana (fase 2, en segundo plano). */
  const [extending, setExtending] = createSignal(false);
  const [usedProvider, setUsedProvider] = createSignal<string | null>(null);
  /** Se muestran rutas guardadas porque no hay conexión. */
  const [offline, setOffline] = createSignal(false);
  const queryKey = (a: Place, b: Place) =>
    `${a.at.lat.toFixed(4)},${a.at.lng.toFixed(4)};${b.at.lat.toFixed(4)},${b.at.lng.toFixed(4)}`;
  const weather = new Map<string, HourlyWeather>();
  const [warnings, setWarnings] = createSignal<Warning[]>([]);
  let warningsAt = 0;
  const [warningsStatus, setWarningsStatus] = createSignal<WarningsStatus>(services.warnings ? 'idle' : 'off');

  /** Avisos de la caja que cubre todas las rutas, para toda la ventana de salida ofrecida (una petición por consulta). */
  async function loadWarnings(views: RouteView[], signal: AbortSignal): Promise<void> {
    const provider = services.warnings;
    if (!provider || !views.length) return;
    let [w, s, e, n] = [180, 90, -180, -90];
    for (const v of views) {
      for (const p of v.route.geometry) {
        if (p.lng < w) w = p.lng;
        if (p.lng > e) e = p.lng;
        if (p.lat < s) s = p.lat;
        if (p.lat > n) n = p.lat;
      }
    }
    const longest = Math.max(...views.map((v) => v.route.durationS)) * 1000;
    const start = clock();
    warningsAt = start;
    setWarningsStatus('loading');
    const res = await provider.getWarnings(
      [w - 0.05, s - 0.05, e + 0.05, n + 0.05],
      [start, horizonEndMs(start) + longest],
      {
        signal,
      },
    );
    if (signal.aborted) return;
    batch(() => {
      if (res.ok) {
        setWarnings(res.value.warnings);
        setWarningsStatus(res.value.partial ? 'partial' : 'ok');
      } else {
        setWarnings([]);
        setWarningsStatus('down');
      }
    });
  }

  const refreshClock = () => setNowMs(clock());
  const tick = setInterval(refreshClock, 60_000);
  onCleanup(() => clearInterval(tick));

  let ctrl: AbortController | undefined;
  let additionalCtrl: AbortController | undefined;
  const cancelAdditional = () => {
    const previous = additionalCtrl;
    additionalCtrl = undefined;
    previous?.abort();
  };
  onCleanup(() => {
    ctrl?.abort();
    cancelAdditional();
  });

  // Con la pestaña abierta, los avisos se refrescan al caducar la caché del Worker (10 min).
  createEffect(() => {
    nowMs();
    const vs = views();
    const status = warningsStatus();
    // La carga inicial (idle) y el refresco manual ya inician su propia petición.
    if (!vs.length || !ctrl || ctrl.signal.aborted || status === 'idle' || status === 'loading' || status === 'off')
      return;
    if (clock() - warningsAt >= 10 * 60_000) void loadWarnings(vs, ctrl.signal);
  });

  /** Pide rutas y previsión para el par origen/destino actual. Cancela lo anterior. */
  async function load(): Promise<void> {
    ctrl?.abort();
    cancelAdditional();
    setAdditionalStatus('idle');
    // Una consulta nueva recupera las series del caché, que sí aplica el TTL.
    // El mapa de trabajo de la consulta anterior no debe saltarse esa comprobación.
    weather.clear();
    const a = from();
    const b = to();
    if (!a || !b) {
      batch(() => {
        setViews([]);
        setPhase('idle');
        setExtending(false);
        setWeatherProgress(null);
        setOffline(false);
        setRouteError(null);
        setWeatherError(null);
        setWeatherPartial(false);
        setUsedProvider(null);
        setWarnings([]);
        if (services.warnings) setWarningsStatus('idle');
      });
      return;
    }
    const c = new AbortController();
    ctrl = c;
    batch(() => {
      setViews([]);
      setPhase('routing');
      setOffline(false);
      setExtending(false);
      setWeatherProgress(null);
      setRouteError(null);
      setWeatherError(null);
      setWeatherPartial(false);
      if (services.warnings) setWarningsStatus('idle');
    });

    let res = await services.routing.getRoutes(a.at, b.at, { alternatives: MAX_ROUTES - 1, signal: c.signal });
    if (c.signal.aborted) return;
    let usingSaved = false;
    if (!res.ok && (res.error.kind === 'unavailable' || res.error.kind === 'timeout')) {
      const last = await loadLast<Route>();
      if (c.signal.aborted) return;
      if (last && last.key === queryKey(a, b) && last.routes.length) {
        res = { ok: true, value: last.routes };
        usingSaved = true;
      }
    }
    setOffline(usingSaved);
    cache.allowStale(usingSaved);
    if (!res.ok) {
      batch(() => {
        setViews([]);
        setRouteError(res.error);
        setPhase('error');
      });
      return;
    }

    if (!usingSaved) void saveLast({ key: queryKey(a, b), routes: res.value.slice(0, MAX_ROUTES), savedAtMs: clock() });
    // Geometría simplificada (15 m): mismas rutas con ~10× menos vértices; muestreo y mapa fluidos en rutas largas.
    const next: RouteView[] = res.value.slice(0, MAX_ROUTES).map(makeRouteView);
    batch(() => {
      setViews(next);
      setUsedProvider(res.value[0]?.provider ?? null);
      setSelected((s) => (s && next.some((v) => v.letter === s) ? s : (next[0]?.letter ?? null)));
      setPhase('weather');
      setWarnings([]);
    });
    // Los avisos van en paralelo: no retrasan la previsión ni la bloquean si el Worker no responde.
    void loadWarnings(next, c.signal);

    await loadWeather(next, c, false);
  }

  function makeRouteView(full: Route, i: number): RouteView {
    const route = simplifyRoute(full, 15);
    return {
      letter: LETTERS[i] ?? String(i + 1),
      route,
      samples: resample(route),
      cumM: cumulativeDistancesM(route.geometry),
    };
  }

  /** Consulta opcional: la ruta actual sigue disponible y nada cambia si no hay otra carretera. */
  async function searchAdditional(): Promise<void> {
    const a = from();
    const b = to();
    const current = views()[0];
    const request = services.additionalRoutes;
    if (!a || !b || !current || !request || views().length !== 1 || phase() !== 'ready' || offline()) return;
    if (additionalStatus() !== 'idle') return;
    const search = new AbortController();
    additionalCtrl = search;
    setAdditionalStatus('searching');
    const timeout = setTimeout(() => search.abort(), 12_000);
    let res: Result<Route[]>;
    try {
      res = await request(a.at, b.at, current.route, search.signal);
    } catch {
      res = { ok: false, error: { kind: 'unavailable' } };
    } finally {
      clearTimeout(timeout);
    }
    // Cambiar el viaje o cerrar la vista invalida esta búsqueda incluso si el proveedor ignora la cancelación.
    if (additionalCtrl !== search) return;
    additionalCtrl = undefined;
    if (search.signal.aborted || !res.ok) {
      setAdditionalStatus(!search.signal.aborted && !res.ok && res.error.kind === 'no_route' ? 'none' : 'unavailable');
      return;
    }

    const extra: Route[] = [];
    for (const candidate of res.value.slice(0, MAX_ROUTES)) {
      if ([current.route, ...extra].every((r) => hasDistinctCorridor(r, candidate))) extra.push(candidate);
      if (extra.length >= MAX_ROUTES - 1) break;
    }
    if (!extra.length) {
      setAdditionalStatus('none');
      return;
    }

    // Con la cobertura ampliada se tienen que volver a comprobar los avisos; no se recomienda antes de tenerla.
    ctrl?.abort();
    const c = new AbortController();
    ctrl = c;
    const next = [current, ...extra.map((route, i) => makeRouteView(route, i + 1))];
    for (const [k, h] of weather) {
      if (clock() - h.fetchedAtMs >= cache.ttlMs) weather.delete(k);
    }
    batch(() => {
      setAdditionalStatus('found');
      setViews(next);
      setPhase('weather');
      if (services.warnings) setWarningsStatus('loading');
      setExtending(false);
      setWeatherProgress(null);
      setWeatherError(null);
      setWeatherPartial(false);
    });
    void saveLast({ key: queryKey(a, b), routes: next.map((v) => v.route), savedAtMs: clock() });
    void loadWarnings(next, c.signal);
    await loadWeather(next, c, false);
  }

  /** Actualiza únicamente la previsión. Si la red falla se conserva la última lectura, identificada como anterior. */
  async function refreshWeather(): Promise<void> {
    const next = views();
    if (phase() !== 'ready' || !next.length) return;
    if (offline()) return load();
    ctrl?.abort();
    const c = new AbortController();
    ctrl = c;
    batch(() => {
      refreshClock();
      setPhase('weather');
      if (services.warnings) setWarningsStatus('loading');
      setExtending(false);
      setWeatherProgress(null);
      setWeatherError(null);
      setWeatherPartial(false);
    });
    void loadWarnings(next, c.signal);
    await loadWeather(next, c, true);
  }

  async function loadWeather(next: RouteView[], c: AbortController, refresh: boolean): Promise<void> {
    // Celdas únicas de todas las rutas: una sola tanda de peticiones (ARCHITECTURE §4.2).
    const cells = uniqueCells(next.flatMap((v) => v.samples.map((s) => s.at)));
    routeCells = cells;
    longestMs = Math.max(...next.map((v) => v.route.durationS)) * 1000;
    if (!refresh) {
      const cached = await cache.getMany(cells.map((x) => x.key));
      if (c.signal.aborted) return;
      // Lo guardado puede cubrir esta salida aunque no el horizonte entero.
      for (const [k, h] of cached) weather.set(k, h);
    }

    // Fase 1: solo los días que necesita la salida elegida (con carga, la latencia crece con celdas × días).
    const quickUntil = untrack(departureMs) + longestMs + 2 * 3_600_000;
    const missing = refresh ? cells : cells.filter((x) => lastStamp(x.key) < quickUntil);
    const have = cells.length - missing.length;
    setWeatherProgress({ done: have, total: cells.length });
    if (missing.length) {
      const w = await services.weather.getHourly(missing, {
        signal: c.signal,
        forecastDays: daysToCover(quickUntil, clock()),
        onProgress: (done) => {
          if (!c.signal.aborted) setWeatherProgress({ done: have + done, total: cells.length });
        },
      });
      if (c.signal.aborted) return;
      if (w.ok) {
        for (const h of w.value) weather.set(h.cell, h);
        void cache.putMany(w.value);
      }
      // Lo que falte (lote fallido) sigue con la serie guardada si la había.
      const refreshed = refresh && w.ok ? new Set(w.value.map((h) => h.cell)) : null;
      const uncovered = missing.filter(
        (x) => lastStamp(x.key) < quickUntil || (refresh && !refreshed?.has(x.key)),
      ).length;
      if (!w.ok && uncovered === missing.length && have === 0) setWeatherError(w.error);
      else if (uncovered > 0) setWeatherPartial(true);
    }
    batch(() => {
      setWeatherVersion((n) => n + 1);
      setWeatherProgress(null);
      setPhase('ready');
    });
    // Fase 2, en segundo plano: el resto de la semana (bandas del dial y otros días).
    // Tras un fallo del refresco manual no relanzamos automáticamente el lote grande.
    if (!refresh || (!weatherError() && !weatherPartial())) void extend(c);
  }

  /** Último sello de la serie de una celda (−∞ si no hay). */
  function lastStamp(key: string): number {
    const h = weather.get(key);
    return h?.timesMs.length ? (h.timesMs[h.timesMs.length - 1] as number) : Number.NEGATIVE_INFINITY;
  }

  let routeCells: { key: string; at: Place['at'] }[] = [];
  let longestMs = 0;
  /** Amplía la previsión de las rutas actuales a todo el horizonte. Sin barra propia: solo se nota si hace falta. */
  async function extend(c: AbortController): Promise<void> {
    if (extending() || c.signal.aborted) return;
    const now = clock();
    const until = Math.min(horizonEndMs(now) + longestMs, seriesEndMs(now));
    const missing = routeCells.filter((x) => lastStamp(x.key) < until);
    if (!missing.length) return;
    setExtending(true);
    const have = routeCells.length - missing.length;
    const w = await services.weather.getHourly(missing, {
      signal: c.signal,
      forecastDays: FORECAST_DAYS,
      onProgress: (done) => {
        if (!c.signal.aborted) setWeatherProgress({ done: have + done, total: routeCells.length });
      },
    });
    // Una ampliación abortada no puede limpiar el estado de otra consulta.
    if (c.signal.aborted) return;
    batch(() => {
      if (w.ok && w.value.length) {
        for (const h of w.value) weather.set(h.cell, h);
        void cache.putMany(w.value);
        setWeatherVersion((n) => n + 1);
      }
      setWeatherProgress(null);
      setExtending(false);
    });
  }

  // --- Evaluación pura (sin red) ---
  const evaluated = createMemo<Evaluated[]>(() => {
    weatherVersion();
    const dep = departureMs();
    const now = nowMs();
    const ws = warnings();
    return views().map((view) => {
      const ev = evaluateRoute({ samples: view.samples, weather, departureMs: dep, nowMs: now });
      return {
        view,
        ev,
        alerts: ws.length
          ? warningsOnRoute(
              ev.points.map((p) => p.sample),
              ws,
            )
          : [],
      };
    });
  });

  const ranked = createMemo(() =>
    rankRoutes(
      evaluated().map((e) => ({ id: e.view.letter, durationS: e.view.route.durationS, risk: e.ev.risk, e })),
    ).map((x) => x.e),
  );

  const expiredRoutes = createMemo(() => {
    weatherVersion();
    const now = nowMs();
    return new Set(
      views()
        .filter((view) =>
          view.samples.some((point) => {
            const row = weather.get(cellKey(point.at));
            return !!row && now - row.fetchedAtMs >= cache.ttlMs;
          }),
        )
        .map((view) => view.letter),
    );
  });

  /** Hasta dónde llega la previsión de todas las celdas de las rutas actuales. */
  const coveredUntil = createMemo(() => {
    weatherVersion();
    views();
    return routeCells.length ? Math.min(...routeCells.map((x) => lastStamp(x.key))) : Number.NEGATIVE_INFINITY;
  });
  /**
   * La salida elegida aún no tiene previsión pero está llegando: la UI muestra «calculando», no «sin datos».
   * Fase 1 en curso, o fase 2 en curso y la salida cae más allá de lo ya descargado.
   */
  const weatherPending = createMemo(
    () =>
      phase() === 'weather' ||
      (phase() === 'ready' && extending() && departureMs() + longestMs + 3_600_000 > coveredUntil()),
  );
  // Si la fase 2 falló y se elige un día sin previsión, se vuelve a intentar al elegirlo.
  createEffect(() => {
    const dep = departureMs();
    if (phase() !== 'ready' || !ctrl || untrack(extending) || untrack(weatherError)) return;
    if (dep + longestMs + 3_600_000 > untrack(coveredUntil)) void extend(ctrl);
  });

  const selectedEval = createMemo(() => evaluated().find((e) => e.view.letter === selected()) ?? evaluated()[0]);

  // --- Dial: minutos desde la medianoche local de hoy. El día se elige aparte; el dial sigue siendo la hora. ---
  const dayStart = createMemo(() => localMidnightMs(nowMs()));
  const horizonEnd = createMemo(() => horizonEndMs(nowMs()));
  const pickerMin = createMemo(() => Math.round((nextStep(nowMs()) - dayStart()) / MIN_MS));
  const pickerMax = createMemo(() => Math.round((horizonEnd() - dayStart()) / MIN_MS));

  /**
   * Hoy y los seis días siguientes que aún caben en la serie. Orientativo si el día cruza las 48 h. Mismo array
   * mientras no cambie nada: si no, el tic del reloj recrearía los botones de día y el foco de teclado se perdería.
   */
  const sameDays = (a: readonly PickerDayLite[], b: readonly PickerDayLite[]) =>
    a.length === b.length && a.every((d, i) => d.startMs === b[i]?.startMs && d.orientative === b[i]?.orientative);
  const laterDeparture = createMemo(() => {
    if (phase() !== 'ready' || offline() || weatherPending() || warningsStatus() !== 'ok') return null;
    const e = selectedEval();
    if (!e?.ev.points.length || (e.ev.risk.worstLevel !== 2 && e.ev.risk.worstLevel !== 3)) return null;
    const now = nowMs();
    const departure = departureMs();
    const latest = Math.min(
      dayStart() + pickerMax() * MIN_MS,
      now + LOW_CONFIDENCE_AFTER_MS - e.view.route.durationS * 1000,
    );
    if (departure >= latest) return null;
    const cells = uniqueCells(e.view.samples.map((p) => p.at));
    if (
      cells.some(({ key }) => {
        const row = weather.get(key);
        return !row || now - row.fetchedAtMs >= cache.ttlMs;
      })
    )
      return null;
    const comparable = (ev: Evaluation) =>
      ev.points.length > 0 &&
      ev.points.every((p) => !p.outOfHorizon && p.confidence === 'normal' && p.risk.unknownFactors.length === 0);
    const currentWarnings = warnings();
    return findLaterDeparture(
      departure,
      latest,
      { worst: e.ev.risk.worstLevel, comparable: comparable(e.ev) },
      (at) => {
        const ev = evaluateRoute({ samples: e.view.samples, weather, departureMs: at, nowMs: now });
        return {
          worst: ev.risk.worstLevel,
          comparable: comparable(ev),
          officialWarning:
            warningsOnRoute(
              ev.points.map((p) => p.sample),
              currentWarnings,
            ).length > 0,
        };
      },
    );
  });

  const days = createMemo<PickerDayLite[]>(
    () => {
      const start = dayStart();
      const now = nowMs();
      const hi = horizonEnd();
      const lo = start + pickerMin() * MIN_MS;
      const limit = now + LOW_CONFIDENCE_AFTER_MS;
      const out: { startMs: number; orientative: boolean }[] = [];
      for (let i = 0; i < FORECAST_DAYS; i++) {
        const day0 = localMidnightPlus(start, i);
        if (day0 > hi) break;
        const dayLo = Math.max(lo, day0);
        const dayHi = Math.min(hi, localMidnightPlus(start, i + 1) - STEP_MIN * MIN_MS);
        if (dayHi < dayLo) continue;
        out.push({ startMs: day0, orientative: dayHi > limit });
      }
      return out;
    },
    [],
    { equals: sameDays },
  );

  /**
   * Peor nivel por hora de salida para cada ruta (banda del dial). Son ~170 horas × rutas evaluaciones completas:
   * se calculan a trozos de ~12 ms (primero las horas alrededor de la salida elegida, que son las visibles en el dial)
   * para no bloquear el hilo principal. No depende del tic del reloj ni de la hora elegida, solo de rutas y datos.
   */
  const [bands, setBands] = createSignal<{ id: string; levels: RiskLevelOrUnknown[] }[]>([]);
  let bandsJob = 0;
  onCleanup(() => {
    bandsJob++;
  });
  createEffect(() => {
    weatherVersion();
    const vs = views();
    const day0 = dayStart();
    const startHour = Math.floor(pickerMin() / 60) * 60;
    const hours = Math.max(0, Math.ceil((pickerMax() - startHour) / 60) + 1);
    const now = untrack(nowMs);
    const current = untrack(() => Math.floor(((departureMs() - day0) / MIN_MS - startHour) / 60));
    const job = ++bandsJob;
    const levels = vs.map(() => new Array<RiskLevelOrUnknown>(hours).fill('unknown'));
    const order = Array.from({ length: hours }, (_, h) => h).sort(
      (a, b) => Math.abs(a - current) - Math.abs(b - current),
    );
    let k = 0;
    const step = () => {
      if (job !== bandsJob) return;
      const t0 = performance.now();
      while (k < order.length && performance.now() - t0 < 12) {
        const h = order[k++] as number;
        const dep = day0 + (startHour + h * 60 + 30) * MIN_MS;
        vs.forEach((view, i) => {
          (levels[i] as RiskLevelOrUnknown[])[h] = evaluateRoute({
            samples: view.samples,
            weather,
            departureMs: dep,
            nowMs: now,
          }).risk.worstLevel;
        });
      }
      setBands(vs.map((view, i) => ({ id: view.letter, levels: [...(levels[i] as RiskLevelOrUnknown[])] })));
      if (k < order.length) setTimeout(step, 0);
    };
    step();
  });

  /** Toda hora de salida (dial, URL) se acota al horizonte ofrecido. */
  const setDepartureMs = (ms: number) => {
    const lo = dayStart() + pickerMin() * MIN_MS;
    const hi = dayStart() + pickerMax() * MIN_MS;
    setDepartureRaw(Math.min(hi, Math.max(lo, Math.round(ms / (STEP_MIN * MIN_MS)) * STEP_MIN * MIN_MS)));
  };

  // Con la pestaña abierta el tiempo avanza: una salida que queda en el pasado sube a «ahora».
  createEffect(() => {
    const lo = dayStart() + pickerMin() * MIN_MS;
    if (departureMs() < lo) setDepartureRaw(lo);
  });

  const setDepartureMinutes = (m: number) => {
    const clamped = Math.min(pickerMax(), Math.max(pickerMin(), Math.round(m / STEP_MIN) * STEP_MIN));
    setDepartureMs(dayStart() + clamped * MIN_MS);
  };
  /** Cambia de día y conserva la hora del reloj. Si cae en el pasado o fuera de la serie, se acota. */
  const setDepartureDay = (startMs: number) => {
    const cur = new Date(departureMs());
    const next = new Date(startMs);
    next.setHours(cur.getHours(), cur.getMinutes(), 0, 0);
    setDepartureMs(next.getTime());
  };
  const departureMinutes = () => Math.round((departureMs() - dayStart()) / MIN_MS);

  return {
    // estado
    nowMs,
    from,
    to,
    departureMs,
    views,
    selected,
    phase,
    weatherProgress,
    weatherPending,
    routeError,
    weatherError,
    weatherPartial,
    offline,
    warningsStatus,
    usedProvider,
    additionalStatus,
    // derivados
    evaluated,
    ranked,
    selectedEval,
    laterDeparture,
    expiredRoutes,
    bands,
    dayStart,
    days,
    pickerMin,
    pickerMax,
    departureMinutes,
    // acciones
    setFrom,
    setTo,
    setSelected,
    setDepartureMs,
    setDepartureMinutes,
    setDepartureDay,
    load,
    searchAdditional,
    refreshWeather,
    refreshClock,
    swap: () => {
      const a = from();
      batch(() => {
        setFrom(to());
        setTo(a);
      });
    },
  };
}

export type AppStore = ReturnType<typeof createAppStore>;
