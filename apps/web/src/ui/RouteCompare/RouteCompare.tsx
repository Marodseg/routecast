import type { Factor, RiskLevel, RiskLevelOrUnknown } from '@routecast/shared';
import { For, Show } from 'solid-js';
import type { AdditionalStatus } from '../../app/store';
import { t } from '../../i18n';
import { duration } from '../../lib/format';
import { Icon } from '../Icon/Icon';
import { Odometer } from '../Odometer/Odometer';
import { RiskChip } from '../RiskChip/RiskChip';
import { type ProfileSegment, RiskProfile } from '../RiskProfile/RiskProfile';
import { routeDecision } from './decision';
import s from './RouteCompare.module.css';

export interface CompareRoute {
  id: string;
  name: string;
  via: string;
  distanceKm: number;
  durationMin: number;
  arrival: string;
  worst: RiskLevelOrUnknown;
  /** Qué es el peligro del peor punto («Poca visibilidad»): el nivel solo no dice nada. */
  cause?: { factor: Factor; label: string };
  /** La previsión acaba antes del destino (salida tardía del último día): el nivel solo vale hasta este km. */
  dataUntilKm?: number;
  /** Falta al menos una variable o un punto, aunque haya riesgo medible en otros tramos. */
  forecastGap?: boolean;
  hazards?: { factor: Factor; level: RiskLevel; label: string }[];
  expired?: boolean;
  orientative?: boolean;
  kmHigh: number;
  profile: ProfileSegment[];
  /** «17:24 · Racha cruzada de 62 km/h (racha 82)»; vacío si no hay riesgo. */
  worstText?: string;
  /** Avisos oficiales en la ruta a la hora de paso. */
  alerts?: number;
}

export interface RouteCompareProps {
  /** Ya ordenadas por core (peor nivel, km en riesgo alto, duración; SPEC §6.4). */
  routes: CompareRoute[];
  selected?: string;
  onSelect?: (id: string) => void;
  loading?: boolean;
  offline?: boolean;
  officialWarningsReady?: boolean;
  onChooseTime?: () => void;
  additionalStatus?: AdditionalStatus;
  onSearchAdditional?: () => Promise<void>;
  later?: { when: string; route: string; before: RiskLevel; after: RiskLevel; apply: () => void };
}

/** Comparador: tres lecturas por ruta (tiempo, peor nivel, km en riesgo alto) + perfil. Sin nota opaca. */
export function RouteCompare(props: RouteCompareProps) {
  let choiceSummary: HTMLParagraphElement | undefined;
  let compareHeading: HTMLHeadingElement | undefined;
  const searchStatus = () => props.additionalStatus ?? 'idle';
  const picked = () => props.routes.find((r) => r.id === props.selected);
  const summary = () => {
    if (props.loading) return null;
    const copy = t().compare.decision;
    if (props.offline) return { title: copy.offline };
    if (props.routes.length === 1 && !props.routes[0]?.expired) {
      return { title: copy.oneRoute, detail: copy.oneRouteDetail };
    }
    const d = routeDecision(props.routes);
    switch (d?.kind) {
      case 'expired':
        return null; // La app muestra el estado y la acción inmediatamente sobre la comparación.
      case 'incomplete':
        return { title: copy.incomplete };
      case 'orientative':
        return { title: copy.orientative };
      case 'warning':
        return { title: copy.warning(d.route.id) };
      case 'similar':
        return {
          title: copy.similar,
          alternative: d.hasTimeDifference && !d.fastest.alerts ? d.fastest.id : undefined,
          detail: d.hasTimeDifference ? copy.fastest(d.fastest.id, duration(d.fastest.durationMin)) : copy.similarTime,
        };
      case 'tradeoff':
        return {
          title: d.tied ? copy.tiedRisk(d.route.id) : copy.lowerRisk(d.route.id),
          alternative: d.route.id,
          detail:
            d.extraMinutes > 0
              ? copy.extra(d.fastest.id, duration(d.extraMinutes))
              : props.routes.some((r) => r.durationMin > d.route.durationMin)
                ? copy.fastest(d.route.id, duration(d.route.durationMin))
                : copy.similarTime,
        };
      default:
        return null;
    }
  };
  return (
    <section class={s.compare} aria-busy={props.loading ? 'true' : undefined}>
      <h2
        class="visually-hidden"
        tabIndex={-1}
        ref={(el) => {
          compareHeading = el;
        }}
      >
        {t().compare.caption}
      </h2>
      <div role="status" class={s.additionalStatus}>
        {(() => {
          const state = searchStatus();
          const copy = t().compare.additional;
          if (state === 'found') return <span class="visually-hidden">{copy.found(props.routes.length - 1)}</span>;
          if (state === 'idle') return null;
          return <p>{copy[state]}</p>;
        })()}
      </div>
      <Show when={summary()}>
        {(info) => (
          <div class={s.decision}>
            <span class="label">{t().compare.decision.label}</span>
            <p class={s.decisionTitle}>{info().title}</p>
            <Show when={info().detail}>{(detail) => <p class={s.decisionDetail}>{detail()}</p>}</Show>
            <Show when={picked()}>
              {(route) => (
                <p
                  class={s.picked}
                  tabIndex={-1}
                  ref={(el) => {
                    choiceSummary = el;
                  }}
                >
                  {t().compare.decision.selected(route().id, duration(route().durationMin))}
                  <Show
                    when={
                      !props.offline &&
                      !route().expired &&
                      !route().forecastGap &&
                      route().dataUntilKm === undefined &&
                      route().kmHigh > 0
                    }
                  >
                    {' '}
                    {t().compare.decision.selectedRisk(route().kmHigh)}
                  </Show>
                </p>
              )}
            </Show>
            <Show
              when={
                props.onSelect &&
                props.officialWarningsReady &&
                info().alternative &&
                info().alternative !== props.selected
                  ? info().alternative
                  : undefined
              }
            >
              {(id) => (
                <button
                  type="button"
                  class={s.changeTime}
                  onClick={() => {
                    props.onSelect?.(id());
                    queueMicrotask(() => choiceSummary?.focus({ preventScroll: true }));
                  }}
                >
                  {t().compare.decision.choose(id())}
                </button>
              )}
            </Show>
            <Show when={props.routes.length === 1 && !props.offline && props.onChooseTime}>
              <div class={s.singleActions}>
                <Show when={props.onSearchAdditional && searchStatus() !== 'found'}>
                  <button
                    type="button"
                    class={s.changeTime}
                    aria-disabled={searchStatus() !== 'idle' ? 'true' : undefined}
                    onClick={(event) => {
                      if (searchStatus() !== 'idle' || !props.onSearchAdditional) return;
                      const button = event.currentTarget;
                      void props.onSearchAdditional().then(() => {
                        if (
                          !button.isConnected &&
                          document.activeElement === document.body &&
                          searchStatus() === 'found'
                        ) {
                          compareHeading?.focus({ preventScroll: true });
                        }
                      });
                    }}
                  >
                    {t().compare.additional.search}
                  </button>
                </Show>
                <button type="button" class={s.changeTime} onClick={() => props.onChooseTime?.()}>
                  {t().compare.changeTime}
                </button>
              </div>
            </Show>
          </div>
        )}
      </Show>
      <Show when={props.later}>
        {(later) => (
          <div class={s.later}>
            <p>
              <span class="label">{t().compare.later.title}</span>
              <strong>
                {t().compare.later.change(
                  later().route,
                  t().risk.short[later().before]?.toLocaleLowerCase(t().locale) ?? t().risk.unknown,
                  t().risk.short[later().after]?.toLocaleLowerCase(t().locale) ?? t().risk.unknown,
                )}
              </strong>
            </p>
            <button type="button" class={s.tryLater} onClick={() => later().apply()}>
              {t().compare.later.apply(later().when)}
            </button>
          </div>
        )}
      </Show>
      <div class={s.head} aria-hidden="true">
        <span class="label">{t().compare.route}</span>
        <span class="label">{t().compare.time}</span>
        <span class="label">{t().compare.worst}</span>
        <span class="label">{t().compare.high}</span>
      </div>
      <ol class={s.list}>
        <For each={props.routes}>
          {(r, i) => (
            <li class={s.item} style={{ '--i': i() }}>
              <button
                type="button"
                class={s.row}
                classList={{ [s.selected ?? '']: r.id === props.selected }}
                aria-pressed={r.id === props.selected}
                onClick={() => props.onSelect?.(r.id)}
              >
                <span class={s.name}>
                  <span class={s.id}>{r.id}</span>
                  <span class={s.roads}>{r.name}</span>
                </span>
                <span class={s.num}>{duration(r.durationMin)}</span>
                <Show
                  when={!props.loading}
                  fallback={
                    <>
                      <span class={[s.risk, s.pending].join(' ')}>{t().compare.pending}</span>
                      <span class={[s.num, s.pending].join(' ')} aria-hidden="true">
                        —
                      </span>
                    </>
                  }
                >
                  <span class={[s.risk, s.reveal].join(' ')}>
                    <RiskChip level={r.worst} short noIcon />
                    <Show when={r.expired}>
                      <span class={s.cause}>
                        <Icon name="clock" size={13} />
                        {t().compare.previous}
                      </span>
                    </Show>
                    <Show when={r.cause}>
                      {(c) => (
                        <span class={s.cause}>
                          <Icon name={c().factor} size={13} />
                          {c().label}
                        </span>
                      )}
                    </Show>
                    <Show when={r.forecastGap && r.worst !== 'unknown' && r.dataUntilKm === undefined}>
                      <span class={s.cause}>
                        <Icon name="unknown" size={13} />
                        {t().compare.incomplete}
                      </span>
                    </Show>
                    <Show when={r.dataUntilKm !== undefined}>
                      <span class={s.cause}>
                        <Icon name="unknown" size={13} />
                        {t().compare.dataUntil(r.dataUntilKm ?? 0)}
                      </span>
                    </Show>
                  </span>
                  <span class={[s.num, s.reveal].join(' ')}>
                    <Show
                      when={r.worst !== 'unknown' && (r.kmHigh > 0 || (!r.forecastGap && r.dataUntilKm === undefined))}
                      fallback={
                        <>
                          <span aria-hidden="true">—</span>
                          <span class="visually-hidden">{t().compare.incomplete}</span>
                        </>
                      }
                    >
                      <Show when={r.forecastGap || r.dataUntilKm !== undefined}>
                        <span aria-hidden="true">≥</span>
                      </Show>
                      <Odometer value={String(r.kmHigh)} />
                      <small> {t().units.km}</small>
                      <span class="visually-hidden">
                        {r.forecastGap || r.dataUntilKm !== undefined
                          ? t().compare.kmAtLeast(r.kmHigh)
                          : t().compare.kmHigh(r.kmHigh)}
                      </span>
                    </Show>
                  </span>
                </Show>
                <span class={s.sub}>
                  {r.via} · {r.distanceKm} {t().units.km} · {t().compare.arrival('')}
                  <Odometer value={r.arrival} />
                </span>
                <Show when={!props.loading && r.hazards && r.hazards.length > 1}>
                  <span class={s.hazards}>
                    <span class="label">{t().compare.otherHazards}</span>
                    <For each={r.hazards?.filter((h) => h.factor !== r.cause?.factor)}>
                      {(h) => (
                        <span class={s.hazard}>
                          <Icon name={h.factor} size={13} />
                          {h.label}
                          <span class="visually-hidden">: {t().risk.short[h.level]}</span>
                        </span>
                      )}
                    </For>
                  </span>
                </Show>
                <span class={s.profile}>
                  <Show when={!props.loading} fallback={<span class={s.scan} aria-hidden="true" />}>
                    <span class={s.reveal}>
                      <RiskProfile
                        segments={r.profile}
                        totalKm={r.distanceKm}
                        routeId={r.id}
                        variant="mini"
                        thin={r.worst === 0}
                      />
                    </span>
                  </Show>
                </span>
                <Show when={r.alerts}>
                  <span class={s.alerts}>
                    <Icon name="warning" size={14} /> {t().alerts.onRoute(r.alerts ?? 0)}
                  </span>
                </Show>
                {/* Solo con un riesgo concreto: «Bajo» o «Sin datos» ya lo dice el nivel, en texto. */}
                <Show when={!props.loading && r.worstText}>
                  <span class={[s.worst, s.reveal].join(' ')}>{r.worstText}</span>
                </Show>
              </button>
            </li>
          )}
        </For>
      </ol>
    </section>
  );
}
