import { ifNaN } from '@openpanel/common';
import type {
  IChartEvent,
  IChartEventItem,
  ICustomEventComponent,
  IReportInput,
} from '@openpanel/validation';
import { last, reverse, uniq } from 'ramda';
import sqlstring from 'sqlstring';
import { ch, chQuery } from '../clickhouse/client';
import { TABLE_NAMES } from '../clickhouse/client';
import { clix } from '../clickhouse/query-builder';
import { db } from '../prisma-client';
import { resolveCohortFilters } from './custom-cohort.service';
import { createSqlBuilder } from '../sql-builder';
import {
  getCustomEventWhereClause,
  getEventFiltersWhereClause,
  getSelectPropertyKey,
  getTraitBreakdownDescriptor,
  type TraitBreakdown,
} from './chart.service';

/** Display label for null/empty breakdown values (e.g. property not set). */
export const EMPTY_BREAKDOWN_LABEL = 'Not set';

/**
 * How many days past `endDate` the MV day pre-filter must admit.
 *
 * Step 1 is anchored to [start, end], but steps 2..N may land up to the funnel
 * window after `end` — the raw path scans `created_at <= end + window`, and the
 * MV path's own `ts` predicate does too. The `day` pre-filter used to stop at
 * end + 1 day regardless of the window, silently dropping late conversions on
 * any closed range with a multi-day window (invisible on ranges that end
 * today, which is why the byte-identical comparisons never caught it).
 */
//
// The LOWER bound is `toDate(start) - 1` for the mirror-image reason: `day` is
// the event's calendar day in the SERVER timezone (UTC), while `start` is a
// wall-clock instant in the project timezone. For Asia/Calcutta the first
// 5h30 of the range's first day live on the previous UTC day, and a
// pre-filter starting at `toDate(start)` silently dropped them — measured
// 226,514 vs 226,194 step-1 users on a 30-day unfiltered funnel.
/**
 * Which pre-aggregated table feeds the funnel fast path, and how one row of
 * it unpacks into the timestamp stream the windowFunnel / chain read.
 *
 * - `firsts`: event_profile_firsts_local, (min, max) identified timestamp per
 *   profile/name/day/app_version/country. An APPROXIMATION: a repeated middle
 *   step can hide the occurrence that bridges the funnel, and timing medians
 *   shift on high-repeat steps.
 * - `ts`: event_profile_ts_local, EVERY identified timestamp at the same
 *   grain. Exact for windowFunnel and for the timing chain. Duplicate
 *   timestamps (the source table is ReplacingMergeTree, so an event can be
 *   inserted twice before its merge) are collapsed with arrayDistinct.
 */
export type MvSource = {
  kind: 'firsts' | 'ts';
  table: string;
  /** SELECT expression producing one `ts` per event occurrence. */
  tsSelect: string;
  /** Row predicate: keep only rows that carry identified timestamps. */
  rowFilter: string;
  /**
   * Hybrid mode: event names read from the raw `events` table instead of
   * the view, because a step on them filters on an event property the view
   * does not carry (e.g. `properties.currency = 'INR'` on Server: Purchase).
   * Every other name still comes from the view. Empty/undefined = pure view.
   */
  rawEventNames?: string[];
};

export const MV_SOURCE_FIRSTS: MvSource = {
  kind: 'firsts',
  table: TABLE_NAMES.event_profile_firsts,
  tsSelect:
    'arrayJoin([min_created_at_identified, max_created_at_identified]) AS ts',
  rowFilter: "min_created_at_identified > toDateTime64('1970-01-02', 3)",
};

export const MV_SOURCE_TS: MvSource = {
  kind: 'ts',
  table: TABLE_NAMES.event_profile_ts,
  tsSelect: 'arrayJoin(arrayDistinct(ts_identified)) AS ts',
  rowFilter: 'notEmpty(ts_identified)',
};

export function mvDayRangeTail(funnelWindowSeconds: number): number {
  return Math.ceil(Math.max(0, funnelWindowSeconds) / 86_400) + 1;
}

/**
 * The per-occurrence timestamp stream every MV consumer reads: one row per
 * identified event occurrence with (project_id, name, profile_id,
 * app_version, country, ts, properties).
 *
 * Pure view: `properties` is absent (callers never reference it, because
 * resolveMvSource rejects property filters unless they go hybrid).
 *
 * Hybrid (`mvSource.rawEventNames`): those names are read from `events`
 * with exactly the view's row semantics — the view is
 * `groupArrayIf(created_at, profile_id != device_id)` grouped by UTC
 * `toDate(created_at)`, so the raw arm keeps identified rows only and
 * admits the same UTC day range. The view arm excludes the raw names so no
 * occurrence is counted twice. Rows read from `events` are a strict subset
 * of what the all-raw path reads (same names, same window, fewer of them),
 * so this can only be cheaper than falling back.
 */
export function buildMvEventStream({
  mvSource,
  escapedProject,
  eventNames,
  escapedStart,
  escapedEnd,
  funnelWindowSeconds,
}: {
  mvSource: MvSource;
  escapedProject: string;
  eventNames: string[];
  escapedStart: string;
  escapedEnd: string;
  funnelWindowSeconds: number;
}): string {
  const tail = mvDayRangeTail(funnelWindowSeconds);
  const rawNames = new Set(mvSource.rawEventNames ?? []);
  const viewNames = eventNames.filter((n) => !rawNames.has(n));
  const rawOnly = eventNames.filter((n) => rawNames.has(n));
  const list = (names: string[]) =>
    names.map((n) => sqlstring.escape(n)).join(', ');
  const viewArm = (withProperties: boolean) => `SELECT project_id, name, profile_id, app_version, country,
          ${mvSource.tsSelect}${withProperties ? ", CAST(map(), 'Map(String, String)') AS properties" : ''}
        FROM ${mvSource.table}
        WHERE project_id = ${escapedProject}
          AND name IN (${list(viewNames)})
          AND day BETWEEN addDays(toDate(${escapedStart}), -1) AND addDays(toDate(${escapedEnd}), ${tail})
          AND ${mvSource.rowFilter}`;
  if (rawOnly.length === 0) {
    return viewArm(false);
  }
  const rawArm = `SELECT project_id, name, profile_id, app_version,
          CAST(country, 'LowCardinality(String)') AS country,
          created_at AS ts, properties
        FROM ${TABLE_NAMES.events}
        WHERE project_id = ${escapedProject}
          AND name IN (${list(rawOnly)})
          AND created_at >= toDateTime64(addDays(toDate(${escapedStart}), -1), 3, 'UTC')
          AND created_at < toDateTime64(addDays(toDate(${escapedEnd}), ${tail + 1}), 3, 'UTC')
          AND profile_id != device_id`;
  if (viewNames.length === 0) {
    return rawArm;
  }
  return `SELECT * FROM (
        ${viewArm(true)}
        UNION ALL
        ${rawArm}
      )`;
}

function normalizeBreakdownValue(value: unknown): string {
  if (value == null || value === '') {
    return EMPTY_BREAKDOWN_LABEL;
  }
  const s = String(value).trim();
  return s === '' ? EMPTY_BREAKDOWN_LABEL : s;
}

/**
 * Qualify bare event-table column references with an alias when a trait CTE
 * (or other sibling alias) is joined into a funnel CTE. Required to prevent
 * AMBIGUOUS_IDENTIFIER errors and silently wrong resolution once the main
 * events source has multiple sibling tables that expose `profile_id`.
 *
 * Conservative: walks the string and only qualifies identifiers at the outer
 * scope. It explicitly:
 *   - skips the contents of `'...'` string literals (so event names with
 *     spaces, reserved words, etc. pass through unchanged)
 *   - skips the contents of `IN (...)` / `NOT IN (...)` subqueries (the
 *     inner `profile_id FROM profile_traits` stays bare, bound to the
 *     subquery's own FROM)
 *   - leaves already-qualified references alone (anything preceded by `.`)
 *   - leaves identifier suffixes alone (anything preceded by a word char,
 *     e.g. `ft_profile_id` from the first-time-ever JOIN alias must not be
 *     split into `ft_` + `events.profile_id`)
 *
 * Covers the event columns that funnel condition builders actually emit:
 * profile_id, device_id, created_at, name, properties. Other columns pass
 * through untouched.
 */
export function qualifyFunnelCondition(expr: string, alias = 'events'): string {
  const columnPattern =
    /^\b(profile_id|device_id|created_at|name|properties)\b/;
  const wordChar = /\w/;
  let result = '';
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;

    // String literal — emit verbatim up to the closing quote
    if (ch === "'") {
      result += ch;
      i++;
      while (i < expr.length && expr[i] !== "'") {
        if (expr[i] === '\\' && i + 1 < expr.length) {
          result += expr[i]! + expr[i + 1]!;
          i += 2;
        } else {
          result += expr[i]!;
          i++;
        }
      }
      if (i < expr.length) {
        result += expr[i]!;
        i++;
      }
      continue;
    }

    // `IN (...)` / `NOT IN (...)` subquery — skip its contents so inner
    // profile_id references stay bound to the subquery's own FROM.
    const inMatch = expr.slice(i).match(/^(\s+(?:NOT\s+)?IN\s*)\(/i);
    if (inMatch) {
      result += inMatch[0];
      i += inMatch[0].length;
      let depth = 1;
      while (i < expr.length && depth > 0) {
        const cc = expr[i]!;
        if (cc === "'") {
          // Pass through inner string literals untouched
          result += cc;
          i++;
          while (i < expr.length && expr[i] !== "'") {
            if (expr[i] === '\\' && i + 1 < expr.length) {
              result += expr[i]! + expr[i + 1]!;
              i += 2;
            } else {
              result += expr[i]!;
              i++;
            }
          }
          if (i < expr.length) {
            result += expr[i]!;
            i++;
          }
          continue;
        }
        if (cc === '(') depth++;
        else if (cc === ')') depth--;
        result += cc;
        i++;
      }
      continue;
    }

    // Bare column identifier at a word boundary — qualify unless already
    // prefixed (`profile.profile_id`) OR mid-identifier (`ft_profile_id`).
    // The regex's `\b` anchor matches at slice-start regardless of what
    // precedes it in the full string, so we must inspect prevChar ourselves.
    const colMatch = expr.slice(i).match(columnPattern);
    if (colMatch) {
      const prevChar = i > 0 ? expr[i - 1]! : '';
      if (prevChar === '.' || wordChar.test(prevChar)) {
        result += colMatch[1]!;
      } else {
        result += `${alias}.${colMatch[1]!}`;
      }
      i += colMatch[1]!.length;
      continue;
    }

    result += ch;
    i++;
  }
  return result;
}

/**
 * A resolved funnel step — either a regular event or a custom event
 * with its components resolved from PostgreSQL.
 */
export type ResolvedFunnelStep = IChartEvent & {
  customEventComponents?: ICustomEventComponent[];
};

/**
 * ClickHouse windowFunnel cannot advance through two conditions that can match
 * the same raw event name: the row is consumed by the earliest matching step,
 * so a funnel such as A -> B -> B always reports zero at step 3. Custom events
 * can create the same overlap when their component event-name sets intersect.
 */
export function funnelStepsShareEventName(
  eventSeries: ResolvedFunnelStep[]
): boolean {
  const seen = new Set<string>();

  for (const step of eventSeries) {
    const stepNames = new Set(
      step.customEventComponents
        ? step.customEventComponents.map((component) => component.eventName)
        : [step.name]
    );

    for (const name of stepNames) {
      if (seen.has(name)) return true;
    }
    for (const name of stepNames) seen.add(name);
  }

  return false;
}

/**
 * `properties` holds ~94% of the bytes in `events`, yet a funnel only needs it
 * on the rows of the steps whose filters (or breakdown / summed property) read
 * it. With FUNNEL_PROPERTIES_SPLIT=1 the raw-events funnel queries read the
 * events table as two UNION ALL arms split by event name: the names that need
 * `properties` keep it, every other name gets an empty map. Every step
 * condition is gated on its own event names, so on a row of another name it
 * is false whatever `properties` holds; the results are unchanged.
 * Off (the default), every query is byte-identical to the unsplit SQL.
 */
export function isFunnelPropertiesSplitEnabled(): boolean {
  return process.env.FUNNEL_PROPERTIES_SPLIT === '1';
}

/** query_log tag for a funnel query: v1 = split off, v2 = split applied. */
export function funnelLogComment(
  kind: 'funnel' | 'funnel-timing' | 'funnel-props' | 'funnel-drill',
  split: boolean
): string {
  if (split) return `${kind}:v2`;
  return isFunnelPropertiesSplitEnabled() ? `${kind}:v2-nosplit` : `${kind}:v1`;
}

// Deliberately broad: any mention (a filter, a wildcard mapExtractKeyLike,
// profile.properties) counts as a read, which only ever keeps more names whole.
const READS_PROPERTIES = /properties/i;

function stepEventNames(step: ResolvedFunnelStep): string[] {
  return step.customEventComponents
    ? step.customEventComponents.map((component) => component.eventName)
    : [step.name];
}

/**
 * Decide which event names must keep `properties`. Returns null (read the
 * table as today) when nothing would be gained or a read cannot be tied to
 * one step's rows.
 *
 * @param stepConditions per-step SQL, each gated on that step's event names
 * @param gatedReads row expressions evaluated only where step `step`'s
 *   condition holds (argMaxIf breakdowns, the summed property). `step`
 *   undefined = evaluated on every row (GROUP BY breakdowns): if such an
 *   expression reads properties, no split.
 */
export function planFunnelPropertiesSplit({
  eventSeries,
  stepConditions,
  allEventNames,
  gatedReads = [],
}: {
  eventSeries: ResolvedFunnelStep[];
  stepConditions: string[];
  allEventNames: string[];
  gatedReads?: { expr: string; step: number | undefined }[];
}): { fullNames: string[]; narrowNames: string[] } | null {
  if (!isFunnelPropertiesSplitEnabled()) return null;
  if (eventSeries.length === 0 || eventSeries.length !== stepConditions.length) {
    return null;
  }
  const full = new Set<string>();
  for (const [index, condition] of stepConditions.entries()) {
    if (READS_PROPERTIES.test(condition)) {
      for (const name of stepEventNames(eventSeries[index]!)) full.add(name);
    }
  }
  for (const { expr, step } of gatedReads) {
    if (!READS_PROPERTIES.test(expr)) continue;
    const gatingStep = step === undefined ? undefined : eventSeries[step];
    if (!gatingStep) return null;
    for (const name of stepEventNames(gatingStep)) full.add(name);
  }
  const names = uniq(allEventNames);
  const narrowNames = names.filter((name) => !full.has(name));
  if (narrowNames.length === 0) return null;
  return {
    fullNames: names.filter((name) => full.has(name)),
    narrowNames,
  };
}

/**
 * The events table as a parenthesised UNION ALL, to use in place of
 * `events` in a FROM / JOIN (the caller adds the alias). Each arm repeats the
 * scan's own project / time / name / identified filters so it prunes by the
 * primary key on its own; the caller's WHERE stays as it is.
 */
export function buildSplitEventsSource({
  plan,
  projectId,
  startDate,
  endDate,
  funnelWindowSeconds,
  identifiedOnly,
}: {
  plan: { fullNames: string[]; narrowNames: string[] };
  projectId: string;
  startDate: string;
  endDate: string;
  funnelWindowSeconds: number;
  identifiedOnly: boolean;
}): string {
  const where = (names: string[]) =>
    [
      `project_id = ${sqlstring.escape(projectId)}`,
      `created_at >= toDateTime(${sqlstring.escape(startDate)})`,
      `created_at <= addSeconds(toDateTime(${sqlstring.escape(endDate)}), ${funnelWindowSeconds})`,
      `name IN (${names.map((name) => sqlstring.escape(name)).join(', ')})`,
      ...(identifiedOnly ? ['profile_id != device_id'] : []),
    ].join(' AND ');
  const arms: string[] = [];
  if (plan.fullNames.length > 0) {
    arms.push(
      `SELECT * FROM ${TABLE_NAMES.events} WHERE ${where(plan.fullNames)}`
    );
  }
  arms.push(
    `SELECT * REPLACE (CAST(map(), 'Map(String, String)') AS properties) FROM ${TABLE_NAMES.events} WHERE ${where(plan.narrowNames)}`
  );
  return `(${arms.join(' UNION ALL ')})`;
}

/**
 * Resolves a series array (which may contain custom events) into
 * ResolvedFunnelStep[] that the funnel query builder can consume.
 */
export async function resolveSeriesForFunnel(
  series: IChartEventItem[],
  projectId: string
): Promise<ResolvedFunnelStep[]> {
  const resolved: ResolvedFunnelStep[] = [];
  for (const item of series) {
    if (item.type === 'event') {
      resolved.push(item);
    } else if (item.type === 'custom_event') {
      const ce = await db.customEvent.findUnique({
        where: { id: item.customEventId },
      });
      if (!ce || ce.projectId !== projectId) {
        throw new Error(
          `Custom event "${item.displayName ?? item.customEventId}" not found or not accessible`
        );
      }
      const components = ce.components as ICustomEventComponent[];
      if (!Array.isArray(components) || components.length === 0) {
        throw new Error(`Custom event "${ce.name}" has no components`);
      }
      resolved.push({
        id: item.id,
        name: ce.name,
        displayName: item.displayName ?? ce.name,
        filters: item.filters ?? [],
        segment: item.segment ?? 'event',
        firstTimeFilter: item.firstTimeFilter,
        customEventComponents: components,
      });
    }
    // Skip 'formula' type — not relevant for funnels
  }
  return resolved;
}

export class FunnelService {
  constructor(private client: typeof ch) {}

  /**
   * Returns the grouping strategy for the funnel.
   * Note: windowFunnel is ALWAYS computed per session_id first to handle
   * identity changes mid-session (anonymous → logged-in).
   * The returned group is used for the final aggregation step.
   */
  getFunnelGroup(group?: string): 'profile_id' | 'session_id' {
    return group === 'session_id' ? 'session_id' : 'profile_id';
  }

  /**
   * @param firstTimeCteAliases — per-step CTE join alias (e.g. 'ft_0') when
   *   firstTimeFilter is enabled, or empty string when not. The alias is used
   *   to append `AND ft_0.ft_profile_id != ''` to the step condition.
   */
  getFunnelConditions(
    events: ResolvedFunnelStep[] = [],
    projectId?: string,
    firstTimeCteAliases: string[] = []
  ): string[] {
    return events.map((event, index) => {
      let condition: string;
      if (event.customEventComponents) {
        // Custom event: use OR-combined component conditions
        const componentClause = getCustomEventWhereClause(
          event.customEventComponents,
          projectId
        );
        // Also apply any outer series-level filters
        if (event.filters && event.filters.length > 0) {
          const outerWhere = getEventFiltersWhereClause(
            event.filters,
            projectId
          );
          const outerClauses = Object.values(outerWhere);
          if (outerClauses.length > 0) {
            condition = `(${componentClause} AND ${outerClauses.join(' AND ')})`;
          } else {
            condition = componentClause;
          }
        } else {
          condition = componentClause;
        }
      } else {
        // Regular event
        const { sb, getWhere } = createSqlBuilder();
        sb.where = getEventFiltersWhereClause(event.filters, projectId);
        sb.where.name = `name = ${sqlstring.escape(event.name)}`;
        condition = getWhere().replace('WHERE ', '');
      }

      // Append first-time-ever check if CTE alias is provided
      const ftAlias = firstTimeCteAliases[index];
      if (ftAlias) {
        condition = `(${condition} AND ${ftAlias}.ft_profile_id != '')`;
      }

      return condition;
    });
  }

  /**
   * Profiles whose FIRST-EVER occurrence of the step's event falls inside
   * [startDate, endDate] — the "First time ever" rule. Matches on the event
   * name only (not the step's filters), exactly as the funnel's own
   * first_time_step_N CTEs do.
   */
  private firstTimeProfilesSql(
    step: ResolvedFunnelStep,
    projectId: string,
    startDate: string,
    endDate: string
  ): string {
    const stepPredicate = step.customEventComponents
      ? getCustomEventWhereClause(step.customEventComponents, projectId)
      : `name = ${sqlstring.escape(step.name)}`;
    return `SELECT profile_id as ft_profile_id FROM ${TABLE_NAMES.events} WHERE project_id = ${sqlstring.escape(projectId)} AND ${stepPredicate} GROUP BY ft_profile_id HAVING min(created_at) >= toDateTime(${sqlstring.escape(startDate)}) AND min(created_at) <= toDateTime(${sqlstring.escape(endDate)})`;
  }

  /**
   * Step conditions for the property/timing side queries, with each
   * "First time ever" step restricted by a profile_id semi-join. Those
   * queries chain steps with their own CTEs instead of the funnel's
   * first_time LEFT JOINs, so without this they counted every entrant —
   * reinstallers included — while the funnel above them did not (regain
   * 30 Sep google-ads install→purchase: sum over 406 buyers, funnel 351).
   */
  getFunnelConditionsWithFirstTime(
    events: ResolvedFunnelStep[],
    projectId: string,
    startDate: string,
    endDate: string
  ): string[] {
    return this.getFunnelConditions(events, projectId).map(
      (condition, index) =>
        events[index]?.firstTimeFilter
          ? `(${condition} AND profile_id IN (${this.firstTimeProfilesSql(events[index]!, projectId, startDate, endDate)}))`
          : condition
    );
  }

  /**
   * Builds the funnel CTE.
   *
   * Session mode (default): computes windowFunnel per session_id and extracts
   * profile_id via argMax. Handles anonymous → identified transitions within
   * a single session.
   *
   * Profile mode: computes windowFunnel per profile_id directly, filtering
   * to identified users only (profile_id != device_id). Required for
   * cross-source funnels where steps come from different session_ids
   * (e.g. app SDK events + server webhook events).
   */
  /**
   * MV fast path: swap FROM `openpanel.events` with a subquery over
   * `openpanel.event_profile_firsts_local` that unpacks each row's
   * (min, max) identified-timestamps via `arrayJoin([min, max])` and
   * feeds the resulting stream to the SAME `windowFunnel` operator
   * used by the raw-events path. Identical outer aggregation logic —
   * only the source of timestamps changes.
   *
   * The MV drops event properties, so this only applies to "simple"
   * funnels (no per-event property filters, no firstTimeFilter, no
   * event-property breakdowns, no session grouping, no profile-scalar
   * filters). Anything else falls back to `buildFunnelCte` unchanged.
   *
   * Which projects qualify at all is auto-detected from the MV itself
   * (see `getMvProjectCoverage`) — no per-project env-var maintenance.
   * A project qualifies when the MV has data for it AND that data
   * covers the requested query range AND the MV is fresh (max_day
   * within OP_FUNNEL_MV_MAX_STALENESS_HOURS of "now"). Set
   * OP_FUNNEL_MV_DISABLED=1 to hard-disable the fast path globally.
   *
   * Correctness parity verified against the raw path at 7d/14d/30d for
   * brainrot-app on 2026-07-15: exact match modulo live-event drift
   * of ±few users (see scratchpad/mv_baseline.md). Latency drops from
   * ~45s to ~1s on the reference 30-day install→engagement funnel.
   */
  async isMvEligibleFunnel(
    params: Parameters<FunnelService['resolveMvSource']>[0],
  ): Promise<boolean> {
    return (await this.resolveMvSource(params)) !== null;
  }

  /**
   * Decide whether the funnel can leave the raw events table, and which
   * pre-aggregated source to read. Preference order when eligible:
   *   1. the exact timestamp view (OP_FUNNEL_TS_MV=1 and its backfill covers
   *      the range and is fresh),
   *   2. the (min, max) view,
   *   3. null → raw path.
   */
  async resolveMvSource(params: {
    eventSeries: ResolvedFunnelStep[];
    breakdowns: { name: string }[];
    groupBy: 'session_id' | 'profile_id';
    anyFilterOnProfile: boolean;
    anyBreakdownOnProfile: boolean;
    projectId: string;
    traitDescriptors: Map<string, TraitBreakdown>;
    startDate: string;
    hasCohortRestriction?: boolean;
  }): Promise<MvSource | null> {
    // Global kill switch (no code change needed to revert everywhere).
    if (
      process.env.OP_FUNNEL_MV_DISABLED === '1' ||
      process.env.OP_FUNNEL_MV_DISABLED === 'true'
    ) {
      return null;
    }

    // A cohort restriction compiles to a SESSION-eligibility semi-join, and the MV
    // (event_profile_firsts_local) has no session_id at all, so the predicate
    // cannot be expressed there. Filtering the MV on profile_id instead would
    // be exactly the row-filter semantics the session semi-join exists to
    // avoid, and would mix two sources whose coverage drifts independently —
    // the failure already measured on cohort_events_mv. Take the raw path.
    if (params.hasCohortRestriction) return null;

    // MV is per profile_id — no session mode.
    if (params.groupBy !== 'profile_id') return null;

    // The MV keeps only min/max timestamps per event/day. Repeated or
    // overlapping event names need every physical occurrence so that one row
    // can advance at most one funnel step; force the raw-events fallback.
    if (funnelStepsShareEventName(params.eventSeries)) return null;

    // Filters/breakdowns on this whitelist of top-level event columns are
    // supported because they are stored directly in the MV grain
    // (event_profile_firsts_local's ORDER BY / GROUP BY). Anything else
    // (event properties like `properties.foo`, uncommon top-level cols like
    // `os_version`, `brand`) forces the raw path. See the funnel audit in
    // scratchpad/mv_baseline.md — this whitelist covers ~66% of brainpal +
    // 79% of regain funnels while keeping MV row growth under ~1.5×.
    const MV_ALLOWED_COLUMNS = new Set(['app_version', 'country']);
    // Profile-trait filters (profile.properties.<key>) compile to
    // `profile_id IN (SELECT profile_id FROM profile_traits ...)` (see
    // traitSubquery) — a semi-join keyed only on profile_id, which the
    // MV grain carries. They never reference event columns, so they pass
    // through toMvCondition untouched. Without this, any step-1 filter on
    // e.g. profile.properties.country forced the raw path, whose chained
    // timing JOINs take 90-180 s (and OOM) on regain-app.
    const isMvSupportedFilter = (f: { name: string }) =>
      MV_ALLOWED_COLUMNS.has(f.name) ||
      getTraitBreakdownDescriptor(f.name) !== null;

    // Event-property filters (`properties.<key>`) are not in the view, but
    // the step that carries one can be read from raw `events` while every
    // other step stays on the view (hybrid, see buildMvEventStream). On the
    // regain launch boards nearly every revenue funnel filters Server:
    // Purchase on `properties.currency = 'INR'`, which used to send the
    // WHOLE funnel — install and paywall steps included — to the raw path
    // and its step_N timing ladder (10-40 s per report).
    const hybridDisabled =
      process.env.OP_FUNNEL_MV_HYBRID_DISABLED === '1' ||
      process.env.OP_FUNNEL_MV_HYBRID_DISABLED === 'true';
    const isEventPropertyFilter = (f: { name: string }) =>
      f.name.startsWith('properties.');
    const rawEventNames = new Set<string>();
    for (const step of params.eventSeries) {
      if (step.firstTimeFilter) return null;
      const stepNames = step.customEventComponents
        ? step.customEventComponents.map((c) => c.eventName)
        : [step.name];
      for (const f of step.filters ?? []) {
        if (isMvSupportedFilter(f)) continue;
        if (hybridDisabled || !isEventPropertyFilter(f)) return null;
        for (const n of stepNames) rawEventNames.add(n);
      }
      for (const c of step.customEventComponents ?? []) {
        for (const f of c.filters ?? []) {
          if (isMvSupportedFilter(f)) continue;
          if (hybridDisabled || !isEventPropertyFilter(f)) return null;
          rawEventNames.add(c.eventName);
        }
      }
    }

    // Breakdown on any column outside the whitelist → raw. Trait
    // (profile.properties.*) breakdowns are allowed: the MV subquery joins the
    // same per-profile trait CTE the raw path uses, keyed on profile_id, which
    // the MV grain carries, so the breakdown value resolves identically.
    // Measured 2026-09-09 on the c66 launch board: raw vs MV counts per trait
    // bucket were byte-identical, while the raw path's timing ladder cost
    // 10-56 s per report against 1-3 s on the MV.
    for (const b of params.breakdowns) {
      if (
        !MV_ALLOWED_COLUMNS.has(b.name) &&
        getTraitBreakdownDescriptor(b.name) === null
      ) {
        return null;
      }
    }

    if (params.anyFilterOnProfile || params.anyBreakdownOnProfile) return null;

    // Auto-detect: a view must have data for this project, covering the
    // query range, AND be fresh (writer not stalled). The exact view is
    // opt-in (OP_FUNNEL_TS_MV=1) so it can be backfilled newest-day-first
    // and validated with the equivalence harness before it takes traffic;
    // until its coverage reaches the report's start day the (min, max) view
    // keeps serving, and the raw path remains the floor.
    const startDay = params.startDate.slice(0, 10); // 'YYYY-MM-DD'
    const maxStalenessHours = Number(
      process.env.OP_FUNNEL_MV_MAX_STALENESS_HOURS || 24,
    );
    const candidates: MvSource[] =
      process.env.OP_FUNNEL_TS_MV === '1' ||
      process.env.OP_FUNNEL_TS_MV === 'true'
        ? [MV_SOURCE_TS, MV_SOURCE_FIRSTS]
        : [MV_SOURCE_FIRSTS];
    for (const source of candidates) {
      const coverage = await this.getMvProjectCoverage(
        params.projectId,
        source.table,
      );
      if (!coverage) continue;
      if (coverage.minDay > startDay) continue; // backfill doesn't cover range
      if (coverage.stalenessHours > maxStalenessHours) continue;
      if (rawEventNames.size === 0) return source;
      // Hybrid only on the exact view: mixing raw occurrences with the
      // (min, max) approximation would give a result that matches neither.
      if (source.kind !== 'ts') continue;
      return { ...source, rawEventNames: Array.from(rawEventNames) };
    }
    return null;
  }

  /**
   * Per-project MV coverage cache with TTL. Populated lazily on first
   * funnel request. Key insight: the MV auto-discovers which projects
   * are eligible (any project with rows in event_profile_firsts_local),
   * so onboarding a new app is just "backfill the MV" — no env-var edit
   * or code change needed. Cache TTL (default 15 min) governs how
   * quickly a freshly-backfilled project becomes visible.
   *
   * Failure modes handled:
   * - MV table missing (fresh install / self-hosted): returns null,
   *   falls back to raw-events path. No boot-time crash.
   * - MV writer stalled (max day too old): caller filters via
   *   OP_FUNNEL_MV_MAX_STALENESS_HOURS to avoid serving gap-riddled
   *   funnels.
   */
  private mvMinDayCache = new Map<
    string,
    { fetchedAt: number; minDays: Map<string, string> }
  >();

  private mvCoverageCache = new Map<
    string,
    {
      fetchedAt: number;
      coverage: Map<
        string,
        { minDay: string; maxDay: string; stalenessHours: number }
      >;
    }
  >();

  private async getMvProjectCoverage(
    projectId: string,
    table: string = TABLE_NAMES.event_profile_firsts,
  ): Promise<
    { minDay: string; maxDay: string; stalenessHours: number } | null
  > {
    const ttlSec = Number(process.env.OP_FUNNEL_MV_CACHE_TTL_SECONDS || 900);
    const nowMs = Date.now();
    const cached = this.mvCoverageCache.get(table);
    if (!cached || nowMs - cached.fetchedAt > ttlSec * 1000) {
      const coverage = new Map<
        string,
        { minDay: string; maxDay: string; stalenessHours: number }
      >();
      try {
        // Two cheap reads instead of one full scan. `min(day)` needs every
        // row of the MV (3.6B rows / ~10 GiB read, 6-7 s) but only moves
        // when a backfill runs, so it is refreshed once a day. `max(day)` is
        // what freshness is judged on and only needs the recent tail — the
        // MV is ordered (project_id, name, day, …), so a lower bound on `day`
        // prunes to a handful of granules per (project, name).
        const maxStalenessHours = Number(
          process.env.OP_FUNNEL_MV_MAX_STALENESS_HOURS || 24,
        );
        const lookbackDays = Math.ceil(maxStalenessHours / 24) + 2;
        // The exact view is backfilled newest-day-first, so its min(day)
        // moves every few minutes while the backfill runs: cache it for the
        // coverage TTL only. The (min, max) view's backfill finished long
        // ago; a day is fine there.
        const minDayTtlMs =
          table === TABLE_NAMES.event_profile_ts
            ? ttlSec * 1000
            : 24 * 60 * 60 * 1000;
        const minCached = this.mvMinDayCache.get(table);
        const minDayFresh =
          minCached && nowMs - minCached.fetchedAt <= minDayTtlMs;
        const minDays = minDayFresh
          ? minCached!.minDays
          : new Map(
              (
                await chQuery<{ project_id: string; min_day: string }>(
                  `SELECT project_id, toString(min(day)) AS min_day
                   FROM ${table}
                   GROUP BY project_id`,
                )
              ).map((r) => [r.project_id, r.min_day] as const),
            );
        if (!minDayFresh) {
          this.mvMinDayCache.set(table, { fetchedAt: nowMs, minDays });
        }
        const rows = await chQuery<{
          project_id: string;
          max_day: string;
          staleness_hours: number;
        }>(
          `SELECT project_id,
                  toString(max(day)) AS max_day,
                  dateDiff('hour', toDateTime(max(day)) + INTERVAL 1 DAY, now()) AS staleness_hours
           FROM ${table}
           WHERE day >= today() - ${lookbackDays}
           GROUP BY project_id`,
        );
        for (const r of rows) {
          const minDay = minDays.get(r.project_id);
          // A project with no MV row inside the lookback is by definition
          // staler than the threshold: leave it out so it takes the raw path.
          if (!minDay) continue;
          coverage.set(r.project_id, {
            minDay,
            maxDay: r.max_day,
            stalenessHours: Number(r.staleness_hours),
          });
        }
      } catch {
        // MV table doesn't exist (fresh install / self-hosted). Leave
        // cache empty — all funnels route through raw-events path.
      }
      this.mvCoverageCache.set(table, { fetchedAt: nowMs, coverage });
    }
    return this.mvCoverageCache.get(table)!.coverage.get(projectId) ?? null;
  }

  /**
   * MV-backed drop-in for `buildFunnelCte`'s session_funnel body. Returns
   * a raw SQL string (register via `funnelQuery.with('session_funnel', sql)`).
   * Same shape as buildFunnelCte's return so callers can branch cleanly.
   */
  buildFunnelCteFromMv({
    projectId,
    startDate,
    endDate,
    eventSeries,
    funnelWindowMilliseconds,
    additionalSelects = [],
    additionalGroupBy = [],
    traitDescriptors = new Map<string, TraitBreakdown>(),
    mvSource = MV_SOURCE_FIRSTS,
  }: {
    projectId: string;
    startDate: string;
    endDate: string;
    eventSeries: ResolvedFunnelStep[];
    funnelWindowMilliseconds: number;
    mvSource?: MvSource;
    /**
     * Breakdown expression selects like `app_version as b_0` or
     * `argMaxIf(app_version, created_at, name = 'X') as b_0`. `created_at`
     * refs are rewritten to `ts` (the arrayJoin output). Top-level cols
     * (app_version, country) resolve against the MV subquery's projection;
     * trait columns (`trait_<key>.value`) resolve against the joined trait
     * CTE. When a trait join is attached the caller qualifies bare event
     * columns with the `mv` alias (see getFunnel's baseAlias).
     */
    additionalSelects?: string[];
    additionalGroupBy?: string[];
    /**
     * profile.properties.* breakdowns. Each becomes a top-level CTE (returned
     * in `traitCtes`, register them on the outer query) and a
     * `LEFT ANY JOIN ... ON trait.profile_id = mv.profile_id` inside this CTE
     * — the same shape buildFunnelCte uses, so the value per profile is the
     * same on both paths.
     */
    traitDescriptors?: Map<string, TraitBreakdown>;
  }): {
    sql: string;
    firstTimeCtes: never[];
    traitCtes: { name: string; sql: string }[];
  } {
    const escapedProject = sqlstring.escape(projectId);
    const escapedStart = sqlstring.escape(startDate);
    const escapedEnd = sqlstring.escape(endDate);
    const funnelWindowSeconds = Math.ceil(funnelWindowMilliseconds / 1000);
    const hasTraitJoins = traitDescriptors.size > 0;

    const rawFunnels = this.getFunnelConditions(eventSeries, projectId);
    if (rawFunnels.length === 0) {
      throw new Error('MV funnel requires at least one step');
    }

    // Anchor step 1 to the report range. Steps 2..N are gated by the
    // windowFunnel operator itself (funnelWindowMilliseconds).
    // Rewrite `created_at` -> `ts` since the MV subquery aliases the
    // unpacked timestamp as `ts`. `name` and `properties` refs pass
    // through unchanged (MV subquery exposes `name`).
    //
    // With a trait CTE joined, a bare `profile_id` (e.g. inside a
    // `profile_id IN (SELECT profile_id FROM profile_traits …)` trait filter)
    // is ambiguous between the MV subquery and the trait CTE — qualify it
    // with the subquery alias first, exactly as the raw path qualifies with
    // `events`. String literals and subquery bodies are preserved.
    const funnels = rawFunnels.map((f) =>
      (hasTraitJoins ? qualifyFunnelCondition(f, 'mv') : f).replace(
        /\bcreated_at\b/g,
        'ts',
      ),
    );
    funnels[0] =
      `(${funnels[0]}) AND ts >= toDateTime64(${escapedStart}, 3) AND ts <= toDateTime64(${escapedEnd}, 3)`;

    const allEventNames = uniq(
      eventSeries.flatMap((e) =>
        e.customEventComponents
          ? e.customEventComponents.map((c) => c.eventName)
          : [e.name],
      ),
    );
    // Project the MV whitelist columns (app_version, country) alongside
    // the timestamp so step conditions like `app_version = '9.8.415'` and
    // WITH FILL breakdowns on `country` resolve to real column refs. If we
    // later widen the whitelist, add columns here AND in the MV schema.
    //
    // Breakdown SELECTs (additionalSelects) come from the outer breakdown
    // builder as `<expr> as b_0` or `argMaxIf(<expr>, created_at, <cond>) as b_0`.
    // Rewrite `created_at` -> `ts` in both — same as step conditions — so
    // argMaxIf's timestamp arg resolves to the arrayJoin output. Bare
    // column refs (app_version, country) pass through unchanged.
    const rewriteCreatedAt = (expr: string) =>
      expr.replace(/\bcreated_at\b/g, 'ts');
    const mvSelects = additionalSelects.map(rewriteCreatedAt);
    const extraSelectsClause =
      mvSelects.length > 0 ? `, ${mvSelects.join(', ')}` : '';
    const extraGroupByClause =
      additionalGroupBy.length > 0 ? `, ${additionalGroupBy.join(', ')}` : '';

    const profileIdExpr = hasTraitJoins ? 'mv.profile_id' : 'profile_id';
    const traitJoins = Array.from(traitDescriptors.values())
      .map(
        (desc) =>
          `LEFT ANY JOIN ${desc.cteName} ON ${desc.cteName}.profile_id = mv.profile_id`,
      )
      .join('\n      ');

    const sql = `SELECT ${profileIdExpr} AS profile_id,
        windowFunnel(${funnelWindowMilliseconds}, 'strict_increase')(
          toUInt64(toUnixTimestamp64Milli(ts)),
          ${funnels.join(', ')}
        ) AS level${extraSelectsClause}
      FROM (
        ${buildMvEventStream({
          mvSource,
          escapedProject,
          eventNames: allEventNames,
          escapedStart,
          escapedEnd,
          funnelWindowSeconds,
        })}
      )${hasTraitJoins ? ' AS mv' : ''}
      ${traitJoins}
      WHERE ts >= toDateTime64(${escapedStart}, 3)
        AND ts <= addSeconds(toDateTime64(${escapedEnd}, 3), ${funnelWindowSeconds})
      GROUP BY ${profileIdExpr}${extraGroupByClause}`;

    const traitCtes = Array.from(traitDescriptors.values()).map((desc) => ({
      name: desc.cteName,
      sql: `SELECT profile_id, argMax(value, updated_at) AS value FROM ${TABLE_NAMES.profile_traits} WHERE project_id = ${escapedProject} AND key = ${sqlstring.escape(desc.key)} GROUP BY profile_id`,
    }));

    return { sql, firstTimeCtes: [], traitCtes };
  }

  buildFunnelCte({
    projectId,
    startDate,
    endDate,
    eventSeries,
    funnelWindowMilliseconds,
    timezone,
    groupBy = 'session_id',
    additionalSelects = [],
    additionalGroupBy = [],
    traitDescriptors = new Map(),
    expectProfilesFinalJoin = false,
    audiencePredicate = null,
    additionalSelectsStep,
  }: {
    projectId: string;
    startDate: string;
    endDate: string;
    eventSeries: ResolvedFunnelStep[];
    funnelWindowMilliseconds: number;
    timezone: string;
    groupBy?: 'session_id' | 'profile_id';
    additionalSelects?: string[];
    additionalGroupBy?: string[];
    traitDescriptors?: Map<string, TraitBreakdown>;
    /**
     * When true, the caller intends to attach `LEFT JOIN (SELECT ...
     * FROM profiles FINAL)` to the returned `query` AFTER this method
     * returns. That join can expose a second `properties` / `profile_id`
     * column, so this method must qualify its internal `windowFunnel`
     * step conditions (and the SELECT/WHERE/GROUP BY event-column refs)
     * with the `events` alias proactively — otherwise the caller's
     * later join silently creates `AMBIGUOUS_IDENTIFIER` failures on any
     * step condition that references `properties[...]`, `profile_id`,
     * `name`, `created_at`, etc. without an alias prefix. Trait CTE
     * joins trigger the same qualification path through
     * `traitDescriptors.size > 0`.
     */
    expectProfilesFinalJoin?: boolean;
    /**
     * Server-compiled cohort membership predicate (`profile_id IN (...)`).
     * Applied as SESSION ELIGIBILITY, never as a row filter — see below.
     */
    audiencePredicate?: string | null;
    /**
     * The step whose condition gates every additionalSelect (argMaxIf
     * breakdowns). Undefined = the selects read every row (GROUP BY
     * breakdowns), so a select that reads `properties` turns the
     * FUNNEL_PROPERTIES_SPLIT off for this query.
     */
    additionalSelectsStep?: number;
  }) {
    // Build first-time-ever CTEs and JOIN aliases for steps that have firstTimeFilter
    const firstTimeCteAliases: string[] = [];
    const firstTimeCtes: { name: string; sql: string }[] = [];
    const escapedProject = sqlstring.escape(projectId);
    const escapedStart = sqlstring.escape(startDate);
    const escapedEnd = sqlstring.escape(endDate);

    for (let i = 0; i < eventSeries.length; i++) {
      const step = eventSeries[i]!;
      if (step.firstTimeFilter) {
        const alias = `ft_${i}`;
        firstTimeCteAliases.push(alias);
        firstTimeCtes.push({
          name: `first_time_step_${i}`,
          sql: this.firstTimeProfilesSql(step, projectId, startDate, endDate),
        });
      } else {
        firstTimeCteAliases.push('');
      }
    }

    const rawFunnels = this.getFunnelConditions(
      eventSeries,
      projectId,
      firstTimeCteAliases
    );

    // When a trait CTE is joined, OR the caller has signalled it will
    // attach a profiles FINAL join after this method returns, every bare
    // event-column reference in this query becomes ambiguous. Qualify
    // step conditions and static column refs with the `events.` alias
    // (the bare table name, since clix's .from() does not apply an
    // explicit alias). Subqueries inside `profile_id IN (...)` are
    // preserved by qualifyFunnelCondition's subquery-skip logic.
    const needsQualify = traitDescriptors.size > 0 || expectProfilesFinalJoin;
    const qualify = (expr: string) =>
      needsQualify ? qualifyFunnelCondition(expr, 'events') : expr;
    const col = (c: string) => (needsQualify ? `events.${c}` : c);

    const funnels = needsQualify
      ? rawFunnels.map((c) => qualify(c))
      : rawFunnels;

    // Mixpanel-parity attribution window: the report date range controls
    // funnel ENTRIES (step 1 only), while steps 2..N may complete after
    // endDate as long as they fall within funnelWindow of step 1's
    // timestamp. Anchor step 1 to [startDate, endDate] and let the outer
    // WHERE (extended below to endDate + funnelWindow) include later-step
    // events that windowFunnel itself will gate via the window parameter.
    if (funnels.length > 0) {
      funnels[0] = `(${funnels[0]}) AND ${col('created_at')} >= toDateTime(${escapedStart}) AND ${col('created_at')} <= toDateTime(${escapedEnd})`;
    }
    const funnelWindowSeconds = Math.ceil(funnelWindowMilliseconds / 1000);

    // Collect all real event names for the IN pre-filter.
    const allEventNames = uniq(
      eventSeries.flatMap((e) =>
        e.customEventComponents
          ? e.customEventComponents.map((c) => c.eventName)
          : [e.name]
      )
    );

    // Wrap the aggregate expression in clix.exp() so clix's select
    // serializer (which regex-escapes any embedded date-like substring
    // in plain strings via escapeDate → sqlstring.escape) leaves the
    // raw SQL alone. Since the Mixpanel-parity fix now embeds
    // `toDateTime('YYYY-MM-DD ...')` literals inside the step-1
    // predicate, a plain string here would get double-escaped to
    // `toDateTime(''YYYY-MM-DD ...'')` — which CH rejects with a
    // syntax error at the empty-string literal. See query-builder.ts
    // escapeDate + the comment on the SELECT serializer branch.
    const eventTimestamp = `toUInt64(toUnixTimestamp64Milli(${col('created_at')}))`;
    const hasOverlappingSteps = funnelStepsShareEventName(eventSeries);
    // windowFunnel assigns an overlapping row to the earliest matching step.
    // Expand each physical event into the step numbers it matches, ordering
    // later steps before earlier ones within the same millisecond. The same row
    // therefore cannot satisfy two consecutive steps, while native
    // windowFunnel retains its bounded aggregation state and restart/window
    // semantics. Scaling keeps physical milliseconds strictly ordered.
    const timestampScale = funnels.length + 1;
    const funnelLevelSql = hasOverlappingSteps
      ? `windowFunnel(${funnelWindowMilliseconds * timestampScale}, 'strict_increase')(
          toUInt64(${eventTimestamp} * ${timestampScale} + (${funnels.length} - funnel_step)),
          ${funnels.map((_, index) => `funnel_step = ${index + 1}`).join(', ')}
        ) AS level`
      : `windowFunnel(${funnelWindowMilliseconds}, 'strict_increase')(${eventTimestamp}, ${funnels.join(', ')}) AS level`;
    const funnelLevelExpr = clix.exp(funnelLevelSql);
    const selects =
      groupBy === 'profile_id'
        ? [
            `${col('profile_id')} AS profile_id`,
            funnelLevelExpr,
            ...additionalSelects,
          ]
        : [
            `${col('session_id')} AS session_id`,
            funnelLevelExpr,
            `argMax(${col('profile_id')}, ${col('created_at')}) AS profile_id`,
            ...additionalSelects,
          ];

    // Attachment is MODE-DEPENDENT; see cohortEligibilityClause.
    const eligibilityClause = this.cohortEligibilityClause({
      predicate: audiencePredicate,
      groupBy,
      projectId,
      startDate: startDate,
      endDate: endDate,
      funnelWindowSeconds,
      sessionColumn: col('session_id'),
      qualifyPredicate: qualify,
    });

    const propertiesSplit = planFunnelPropertiesSplit({
      eventSeries,
      stepConditions: funnels,
      allEventNames,
      gatedReads: additionalSelects.map((expr) => ({
        expr,
        step: additionalSelectsStep,
      })),
    });
    const eventsSource = propertiesSplit
      ? `${buildSplitEventsSource({
          plan: propertiesSplit,
          projectId,
          startDate,
          endDate,
          funnelWindowSeconds,
          identifiedOnly: groupBy === 'profile_id',
        })} AS events`
      : TABLE_NAMES.events;

    const query = clix(this.client, timezone)
      .select(selects)
      .from(eventsSource, false)
      .where('project_id', '=', projectId)
      .rawWhere(
        `${col('created_at')} >= toDateTime(${escapedStart}) AND ${col('created_at')} <= addSeconds(toDateTime(${escapedEnd}), ${funnelWindowSeconds})`
      )
      .where('name', 'IN', allEventNames)
      .rawWhere(eligibilityClause ?? '1 = 1')
      // When trait CTEs are joined, group by the qualified column (the select
      // aliases it back to the bare name, so downstream refs still work).
      .groupBy([
        needsQualify && (groupBy === 'profile_id' || groupBy === 'session_id')
          ? `events.${groupBy}`
          : groupBy,
        ...additionalGroupBy,
      ]);

    if (hasOverlappingSteps) {
      query.arrayJoin(
        clix.exp(`arrayFilter(
          step -> [${funnels.map((condition) => `(${condition})`).join(', ')}][step],
          range(1, ${funnels.length + 1})
        )`),
        'funnel_step'
      );
    }

    // Add first-time LEFT JOINs (CTEs are returned separately for the outer query)
    for (let i = 0; i < firstTimeCteAliases.length; i++) {
      const alias = firstTimeCteAliases[i];
      if (alias) {
        query.leftJoin(
          `first_time_step_${i}`,
          `${alias}.ft_profile_id = events.profile_id`,
          alias
        );
      }
    }

    // Add trait LEFT ANY JOINs for profile trait breakdowns.
    // Each trait CTE is registered at the outer query level; the JOIN here
    // is inside the session_funnel CTE so trait_<key>.profile_id joins
    // unambiguously against events.profile_id.
    for (const desc of traitDescriptors.values()) {
      query.leftAnyJoin(
        desc.cteName,
        `${desc.cteName}.profile_id = events.profile_id`
      );
    }

    // In profile mode, only include identified users to avoid
    // double-counting anonymous device_id-based profiles.
    if (groupBy === 'profile_id') {
      query.rawWhere(
        needsQualify
          ? 'events.profile_id != events.device_id'
          : 'profile_id != device_id'
      );
    }

    // Build the top-level CTE SQL for each trait descriptor so callers
    // can register them unconditionally. Returning the CTEs here — rather
    // than leaving each caller to loop over `traitDescriptors` again and
    // compose the same SELECT — removes the "passed traitDescriptors but
    // forgot to register the CTE" footgun that reached getFunnelProfiles.
    const traitCtes: { name: string; sql: string }[] = [];
    for (const desc of traitDescriptors.values()) {
      traitCtes.push({
        name: desc.cteName,
        sql: `SELECT profile_id, argMax(value, updated_at) AS value FROM ${TABLE_NAMES.profile_traits} WHERE project_id = ${escapedProject} AND key = ${sqlstring.escape(desc.key)} GROUP BY profile_id`,
      });
    }

    return {
      query,
      firstTimeCtes,
      traitCtes,
      propertiesSplit: propertiesSplit !== null,
    };
  }

  buildSessionsCte({
    projectId,
    startDate,
    endDate,
    timezone,
  }: {
    projectId: string;
    startDate: string;
    endDate: string;
    timezone: string;
  }) {
    return clix(this.client, timezone)
      .select(['profile_id as pid', 'id as sid'])
      .from(TABLE_NAMES.sessions)
      .where('project_id', '=', projectId)
      .where('created_at', 'BETWEEN', [
        clix.datetime(startDate, 'toDateTime'),
        clix.datetime(endDate, 'toDateTime'),
      ]);
  }

  private fillFunnel(
    funnel: { level: number; count: number }[],
    steps: number
  ) {
    const filled = Array.from({ length: steps }, (_, index) => {
      const level = index + 1;
      const matchingResult = funnel.find((res) => res.level === level);
      return {
        level,
        count: matchingResult ? matchingResult.count : 0,
      };
    });

    // Accumulate counts from top to bottom of the funnel
    for (let i = filled.length - 1; i >= 0; i--) {
      const step = filled[i];
      const prevStep = filled[i + 1];
      // If there's a previous step, add the count to the current step
      if (step && prevStep) {
        step.count += prevStep.count;
      }
    }
    return filled.reverse();
  }

  toSeries(
    funnel: { level: number; count: number; [key: string]: any }[],
    breakdowns: { name: string }[] = [],
    limit: number | undefined = undefined
  ) {
    if (!breakdowns.length) {
      return [
        funnel.map((f) => ({
          level: f.level,
          count: f.count,
          id: 'none',
          breakdowns: [],
        })),
      ];
    }

    // Group by breakdown values (normalize empty/null to "Not set")
    const series = funnel.reduce(
      (acc, f) => {
        if (limit && Object.keys(acc).length >= limit) {
          return acc;
        }

        const key = breakdowns
          .map((b, index) => normalizeBreakdownValue(f[`b_${index}`]))
          .join('|');
        if (!acc[key]) {
          acc[key] = [];
        }
        acc[key]!.push({
          id: key,
          breakdowns: breakdowns.map((b, index) =>
            normalizeBreakdownValue(f[`b_${index}`])
          ),
          level: f.level,
          count: f.count,
        });
        return acc;
      },
      {} as Record<
        string,
        {
          id: string;
          breakdowns: string[];
          level: number;
          count: number;
        }[]
      >
    );

    return Object.values(series);
  }

  getProfileFilters(events: ResolvedFunnelStep[]) {
    return events.flatMap((e) => {
      const outerProfileFilters = (e.filters ?? [])
        .filter((f) => f.name.startsWith('profile.'))
        .map((f) => f.name.replace('profile.', ''));
      const componentProfileFilters = (e.customEventComponents ?? [])
        .flatMap((c) => c.filters)
        .filter((f) => f.name.startsWith('profile.'))
        .map((f) => f.name.replace('profile.', ''));
      return [...outerProfileFilters, ...componentProfileFilters];
    });
  }

  async getFunnel({
    projectId,
    startDate,
    endDate,
    series,
    options,
    breakdowns = [],
    limit,
    timezone = 'UTC',
    cohortFilters,
    membershipAsOf,
    extraCohortPredicate = null,
    skipTimingOnRawPath = false,
  }: IReportInput & {
    timezone: string;
    events?: IChartEvent[];
    /**
     * Skip the time-between-steps median query when the funnel runs on the
     * raw `events` table. Used for the auxiliary "overall" run that
     * accompanies a breakdown funnel: on the MV path the timing query is
     * ~1-3 s, but on the raw path the step_N JOIN ladder is the slowest shape
     * we have (90 s+), and doubling it for a supplementary row is not worth
     * it. Steps then carry `medianTimeToConvertSeconds: null`.
     */
    skipTimingOnRawPath?: boolean;
    /**
     * The canonical instant cohort membership is evaluated at, supplied by the
     * caller. NOT defaulted to this call's own `endDate`: the router invokes
     * getFunnel twice — current and previous period — and resolving from each
     * invocation's end would compare two different populations and read the
     * difference as behaviour change.
     */
    membershipAsOf?: string;
    /**
     * An already-compiled cohort predicate to AND onto the report's filter —
     * one breakdown bucket (`In 'X'` / `Not In 'X'`).
     *
     * It joins the SAME `audiencePredicate` the filter produces, which is what
     * feeds both the funnel CTE and `isMvEligibleFunnel`. Attaching it anywhere
     * else would let a bucketed funnel reach the materialized view, which has no
     * session_id and cannot express the restriction — a confidently unfiltered
     * number.
     */
    extraCohortPredicate?: string | null;
  }) {
    if (!startDate || !endDate) {
      throw new Error('startDate and endDate are required');
    }

    // Resolve the report's cohort filter rows once, at the canonical instant.
    const resolvedFilters = await resolveCohortFilters(
      cohortFilters,
      projectId,
      membershipAsOf ?? endDate,
    );
    const audiencePredicate =
      [resolvedFilters.predicate(null), extraCohortPredicate]
        .filter(Boolean)
        .join(' AND ') || null;

    const funnelOptions = options?.type === 'funnel' ? options : undefined;
    const funnelWindowUnit = funnelOptions?.funnelWindowUnit ?? 'hour';
    // Default window is 24 hours. When unit is set but window is not,
    // convert 24 hours into the selected unit for a sensible default.
    const defaultWindowByUnit: Record<string, number> = {
      second: 86400, // 24h in seconds
      minute: 1440, // 24h in minutes
      hour: 24, // 24h
      day: 1, // 1 day
      week: 1, // 1 week
      month: 1, // 1 month
    };
    const funnelWindow =
      funnelOptions?.funnelWindow ??
      defaultWindowByUnit[funnelWindowUnit] ??
      24;
    const funnelGroup = funnelOptions?.funnelGroup;

    const eventSeries = await resolveSeriesForFunnel(series, projectId);

    if (eventSeries.length === 0) {
      throw new Error('events are required');
    }

    const unitMultipliers: Record<string, number> = {
      second: 1,
      minute: 60,
      hour: 3600,
      day: 86400,
      week: 604800,
      month: 2592000, // 30 days
    };
    const funnelWindowSeconds =
      funnelWindow * (unitMultipliers[funnelWindowUnit] ?? 3600);
    const funnelWindowMilliseconds = funnelWindowSeconds * 1000;
    const group = this.getFunnelGroup(funnelGroup);
    // getProfileFilters returns every profile.* filter, including
    // profile.properties.<trait> filters. Trait filters are already
    // handled via `profile_id IN (SELECT profile_id FROM profile_traits
    // ...)` in the step condition; they do NOT need the profiles FINAL
    // join. Including them here was wasteful (attached an unused join)
    // AND actively harmful (exposed a second `properties` column that
    // made bare `properties[...]` references ambiguous in windowFunnel
    // step conditions and argMaxIf breakdown selects).
    const profileFiltersRaw = this.getProfileFilters(eventSeries);
    const profileFilters = profileFiltersRaw.filter(
      (f) => getTraitBreakdownDescriptor(`profile.${f}`) === null
    );
    const anyFilterOnProfile = profileFilters.length > 0;
    // profile.properties.* breakdowns use profile_traits CTE (traitDescriptors);
    // only profile.<scalar> breakdowns like profile.email still need the profiles CTE.
    const anyBreakdownOnProfile = breakdowns.some(
      (b) =>
        b.name.startsWith('profile.') &&
        getTraitBreakdownDescriptor(b.name) === null
    );

    // Breakdown step: which step's event to extract breakdown values from.
    // undefined = use GROUP BY (all steps, current behavior).
    // 0-based index = use argMaxIf to extract from that step's event only.
    const breakdownStep = funnelOptions?.breakdownStep;

    // Build trait CTE descriptors for all profile.properties.* breakdowns.
    // The old path used getTraitBreakdownExpression() which emitted a correlated
    // subquery where the unqualified profile_id resolved to the inner table alias,
    // producing a global scalar (same value for every row) instead of per-profile
    // values. Replace with a CTE + LEFT ANY JOIN approach (same fix as d4f4e544
    // for chart.service.ts).
    const traitDescriptors = new Map<string, TraitBreakdown>();
    for (const b of breakdowns) {
      const desc = getTraitBreakdownDescriptor(b.name);
      if (desc && !traitDescriptors.has(desc.key)) {
        traitDescriptors.set(desc.key, desc);
      }
    }

    // Helper: return the correct SQL expression for a breakdown column.
    // Trait breakdowns use the CTE column reference; event-property breakdowns
    // fall back to getSelectPropertyKey (unchanged behaviour).
    const breakdownExpr = (name: string): string => {
      const desc = getTraitBreakdownDescriptor(name);
      if (desc && traitDescriptors.has(desc.key)) {
        return desc.column; // fully-qualified: trait_<key>.value
      }
      return getSelectPropertyKey(name);
    };

    // Build breakdown selects.
    // When a specific step is selected, use argMaxIf to extract the breakdown
    // value from that step's event condition only. This prevents cross-event
    // property mismatches (e.g. app events vs webhook events with different properties).
    let breakdownSelects: string[];
    let breakdownGroupBy: string[];

    // When any extra join is attached to session_funnel (trait CTEs,
    // or profiles FINAL for scalar profile filters / scalar profile
    // breakdowns), bare event-column references inside argMaxIf
    // arguments become ambiguous — every join can expose overlapping
    // column names (profile.properties vs events.properties,
    // profile_id in the trait CTE, etc.). Qualify `created_at` AND the
    // full step condition with the `events` alias so references
    // resolve to the event row.
    //
    // Note: profile-trait filters like profile.properties.country are
    // already filtered out of `profileFilters` above, so they no
    // longer trigger the profiles FINAL join on their own. But a
    // scalar profile filter (e.g. profile.email) or a scalar profile
    // breakdown (e.g. profile.email) still will — hence this broader
    // trigger covers both trait CTE joins and that remaining path.
    // MV fast path — swap FROM events with a subquery over the aggregating
    // MV when the funnel is "simple" (see isMvEligibleFunnel). Same
    // windowFunnel semantics, ~90× faster on install→engagement funnels.
    //
    // Decided BEFORE the breakdown selects are built: with a trait join
    // attached, the selects qualify their column references with the
    // base-table alias, and that alias is `mv` on the MV path but `events`
    // on the raw path.
    const mvSource = await this.resolveMvSource({
      hasCohortRestriction: Boolean(audiencePredicate),
      eventSeries,
      breakdowns,
      groupBy: group,
      anyFilterOnProfile,
      anyBreakdownOnProfile,
      projectId,
      traitDescriptors,
      startDate: startDate!,
    });
    const useMv = mvSource !== null;
    const baseAlias = useMv ? 'mv' : 'events';

    const needsBreakdownQualify =
      traitDescriptors.size > 0 || anyFilterOnProfile || anyBreakdownOnProfile;
    const argMaxIfCreatedAt = needsBreakdownQualify
      ? `${baseAlias}.created_at`
      : 'created_at';

    if (breakdownStep !== undefined && breakdownStep < eventSeries.length) {
      const stepConditions = this.getFunnelConditions(eventSeries, projectId);
      const rawStepCondition = stepConditions[breakdownStep]!;
      const stepCondition = needsBreakdownQualify
        ? qualifyFunnelCondition(rawStepCondition, baseAlias)
        : rawStepCondition;
      breakdownSelects = breakdowns.map(
        (b, index) =>
          `argMaxIf(${breakdownExpr(b.name)}, ${argMaxIfCreatedAt}, ${stepCondition}) as b_${index}`
      );
      // No GROUP BY for breakdown columns — argMaxIf aggregates them
      breakdownGroupBy = [];
    } else {
      breakdownSelects = breakdowns.map(
        (b, index) => `${breakdownExpr(b.name)} as b_${index}`
      );
      breakdownGroupBy = breakdowns.map((_, index) => `b_${index}`);
    }

    // Only the timing side query reads these. A "First time ever" step never
    // takes the MV path (resolveMvSource), so the semi-join stays raw-only.
    const stepConditions =
      startDate && endDate
        ? this.getFunnelConditionsWithFirstTime(
            eventSeries,
            projectId,
            startDate,
            endDate
          )
        : this.getFunnelConditions(eventSeries, projectId);

    let funnelCte: ReturnType<typeof clix> | string;
    let firstTimeCtes: { name: string; sql: string }[];
    let traitCtes: { name: string; sql: string }[];
    let funnelPropertiesSplit = false;

    if (useMv) {
      const mv = this.buildFunnelCteFromMv({
        projectId,
        startDate: startDate!,
        endDate: endDate!,
        eventSeries,
        funnelWindowMilliseconds,
        additionalSelects: breakdownSelects,
        additionalGroupBy: breakdownGroupBy,
        traitDescriptors,
        mvSource: mvSource!,
      });
      funnelCte = mv.sql;
      firstTimeCtes = mv.firstTimeCtes;
      traitCtes = mv.traitCtes;
    } else {
      const built = this.buildFunnelCte({
        projectId,
        startDate: startDate!,
        endDate: endDate!,
        eventSeries,
        funnelWindowMilliseconds,
        timezone,
        groupBy: group,
        additionalSelects: breakdownSelects,
        additionalGroupBy: breakdownGroupBy,
        traitDescriptors,
        // If we're going to attach profiles FINAL below, tell
        // buildFunnelCte so its internal windowFunnel step conditions
        // pre-qualify their event columns with `events.`.
        expectProfilesFinalJoin: anyFilterOnProfile || anyBreakdownOnProfile,
        audiencePredicate,
        additionalSelectsStep:
          breakdownStep !== undefined && breakdownStep < eventSeries.length
            ? breakdownStep
            : undefined,
      });
      funnelCte = built.query;
      firstTimeCtes = built.firstTimeCtes;
      traitCtes = built.traitCtes;
      funnelPropertiesSplit = built.propertiesSplit;
    }

    if (anyFilterOnProfile || anyBreakdownOnProfile) {
      // Only reachable in the raw-events path. isMvEligibleFunnel returns
      // false when profile filters/breakdowns exist, so funnelCte is Query.
      if (useMv || typeof funnelCte === 'string') {
        throw new Error(
          'Unreachable: MV path is not chosen when profile filters/breakdowns exist',
        );
      }
      // Collect profile columns needed for filters and breakdowns (same as conversion.service)
      const profileFields = new Set<string>(['id']);
      for (const f of profileFilters) {
        profileFields.add(f.split('.')[0]!);
      }
      // Only scalar profile.<field> breakdowns need columns from profiles FINAL.
      // Trait breakdowns (profile.properties.*) resolve via the trait CTE.
      for (const b of breakdowns.filter(
        (x) =>
          x.name.startsWith('profile.') &&
          getTraitBreakdownDescriptor(x.name) === null
      )) {
        const fieldName = b.name.replace('profile.', '').split('.')[0];
        if (fieldName === 'properties') {
          profileFields.add('properties');
        } else if (['email', 'first_name', 'last_name'].includes(fieldName!)) {
          profileFields.add(fieldName!);
        }
      }
      const profileSelectColumns = Array.from(profileFields).join(', ');
      funnelCte.leftJoin(
        `(SELECT ${profileSelectColumns} FROM ${TABLE_NAMES.profiles} FINAL
          WHERE project_id = ${sqlstring.escape(projectId)}) as profile`,
        'profile.id = events.profile_id'
      );
    }

    // Base funnel query with CTEs
    const funnelQuery = clix(this.client, timezone);

    // Add first-time CTEs at the top level (NOT nested inside session_funnel)
    for (const cte of firstTimeCtes) {
      funnelQuery.with(cte.name, cte.sql);
    }

    // Register trait CTEs at the top level so they are visible inside
    // session_funnel. buildFunnelCte returns them alongside firstTimeCtes
    // so callers can't forget the outer registration (see getFunnelProfiles
    // router path for the bug this defends against).
    for (const cte of traitCtes) {
      funnelQuery.with(cte.name, cte.sql);
    }

    funnelQuery.with('session_funnel', funnelCte);

    if (group === 'profile_id') {
      // Profile mode: CTE already groups by profile_id, just filter level != 0.
      funnelQuery.with(
        'funnel',
        'SELECT * FROM session_funnel WHERE level != 0'
      );
    } else {
      // Session mode: filter out level = 0
      funnelQuery.with(
        'funnel',
        'SELECT * FROM session_funnel WHERE level != 0'
      );
    }

    funnelQuery
      .select<{
        level: number;
        count: number;
        [key: string]: any;
      }>([
        'level',
        ...breakdowns.map((b, index) => `b_${index}`),
        'count() as count',
      ])
      .from('funnel')
      .groupBy(['level', ...breakdowns.map((b, index) => `b_${index}`)])
      .orderBy('level', 'DESC');

    // Compute time-to-convert metrics using chained step timestamps.
    // Returns a map keyed by breakdown identity (e.g. 'none' or 'FOCUS_BADGE').
    // Independent of the funnel counts, so it runs concurrently with the
    // funnel query instead of after it: the report's latency becomes the
    // slower of the two rather than their sum.
    const runTiming =
      stepConditions.length >= 2 && !(skipTimingOnRawPath && !useMv);
    const timingPromise: Promise<
      Map<string, Record<string, number | null>>
    > = (async () => {
      if (!runTiming) return new Map();
      try {
        const allTimingEventNames = uniq(
          eventSeries.flatMap((e) =>
            e.customEventComponents
              ? e.customEventComponents.map((c) => c.eventName)
              : [e.name],
          ),
        );
        return useMv
          ? await this.getFunnelTimingStatsFromMv({
              projectId,
              startDate: startDate!,
              endDate: endDate!,
              stepConditions,
              funnelWindowSeconds,
              allEventNames: allTimingEventNames,
              breakdowns,
              breakdownStep,
              traitDescriptors,
              mvSource: mvSource!,
              timezone,
            })
          : await this.getFunnelTimingStats({
              projectId,
              startDate: startDate!,
              endDate: endDate!,
              stepConditions,
              funnelWindowSeconds,
              groupBy: group,
              allEventNames: allTimingEventNames,
              breakdowns,
              breakdownSelects,
              breakdownStep,
              eventSeries,
              timezone,
            });
      } catch {
        // Timing query failed — continue without timing data
        return new Map();
      }
    })();

    const queries = [funnelQuery.toSQL()];
    const funnelData = await funnelQuery
      .logComment(
        useMv ? undefined : funnelLogComment('funnel', funnelPropertiesSplit)
      )
      .execute();
    const funnelSeries = this.toSeries(funnelData, breakdowns, limit);

    const data = funnelSeries
      .map((data) => {
        const maxLevel = eventSeries.length;
        const filledFunnelRes = this.fillFunnel(
          data.map((d) => ({ level: d.level, count: d.count })),
          maxLevel
        );

        const totalSessions = last(filledFunnelRes)?.count ?? 0;
        const steps = reverse(filledFunnelRes)
          .reduce(
            (acc, item, index, list) => {
              const prev = list[index - 1] ?? { count: totalSessions };
              const next = list[index + 1];
              const event = eventSeries[item.level - 1]!;
              return [
                ...acc,
                {
                  event: {
                    ...event,
                    displayName: event.displayName || event.name,
                  },
                  count: item.count,
                  percent: (item.count / totalSessions) * 100,
                  dropoffCount: next ? item.count - next.count : null,
                  dropoffPercent: next
                    ? ((item.count - next.count) / item.count) * 100
                    : null,
                  previousCount: prev.count,
                  nextCount: next?.count ?? null,
                  medianTimeToConvertSeconds: null,
                  totalConversionCount: 0,
                  totalConversionPercent: 0,
                  stepConversionCount: 0,
                  stepConversionPercent: 0,
                },
              ];
            },
            [] as {
              event: IChartEvent & { displayName: string };
              count: number;
              percent: number;
              dropoffCount: number | null;
              dropoffPercent: number | null;
              previousCount: number;
              nextCount: number | null;
              medianTimeToConvertSeconds: number | null;
              totalConversionCount: number;
              totalConversionPercent: number;
              stepConversionCount: number;
              stepConversionPercent: number;
            }[]
          )
          .map((step, index, list) => {
            return {
              ...step,
              percent: ifNaN(step.percent, 0),
              dropoffPercent: ifNaN(step.dropoffPercent, 0),
              isHighestDropoff: (() => {
                // Skip if current step has no dropoff
                if (!step?.dropoffCount) return false;

                // Get maximum dropoff count, excluding 0s
                const maxDropoff = Math.max(
                  ...list
                    .map((s) => s.dropoffCount || 0)
                    .filter((count) => count > 0)
                );

                // Check if this is the first step with the highest dropoff
                return (
                  step.dropoffCount === maxDropoff &&
                  list.findIndex((s) => s.dropoffCount === maxDropoff) === index
                );
              })(),
            };
          });

        return {
          id: data[0]?.id ?? 'none',
          breakdowns: data[0]?.breakdowns ?? [],
          steps,
          totalSessions,
          lastStep: last(steps)!,
          mostDropoffsStep: steps.find((step) => step.isHighestDropoff)!,
        };
      })
      .sort((a, b) => {
        const aTotal = a.steps.reduce((acc, step) => acc + step.count, 0);
        const bTotal = b.steps.reduce((acc, step) => acc + step.count, 0);
        return bTotal - aTotal;
      });

    // Started alongside the funnel query above; both only read the inputs.
    const timingByBreakdown = await timingPromise;

    // Merge timing + conversion data into funnel steps.
    for (const series of data) {
      const lastStep = last(series.steps);
      const totalCount = lastStep?.count ?? 0;
      const firstCount = series.steps[0]?.count ?? 0;

      // Look up timing for this breakdown series
      const timingKey = series.id === 'none' ? 'none' : series.id;
      const timingData = timingByBreakdown.get(timingKey) ?? {};

      for (let i = 0; i < series.steps.length; i++) {
        const step = series.steps[i]!;
        const prevStep = i > 0 ? series.steps[i - 1] : null;

        const rawMedian = timingData[`step_${i}_median`];
        step.medianTimeToConvertSeconds =
          i === 0
            ? null
            : rawMedian != null && rawMedian >= 0
              ? Math.round(rawMedian)
              : null;
        step.totalConversionCount = totalCount;
        step.totalConversionPercent =
          firstCount > 0 ? (totalCount / firstCount) * 100 : 0;
        step.stepConversionCount = step.count;
        step.stepConversionPercent =
          i === 0
            ? 100
            : prevStep && prevStep.count > 0
              ? (step.count / prevStep.count) * 100
              : 0;
      }
    }

    return {
      data,
      queries,
      /**
       * The compiled cohort restriction this funnel actually ran with. Handed
       * back so the property-stats side query reuses the SAME predicate,
       * resolved at the SAME instant, instead of resolving its own and
       * silently disagreeing with the funnel above it.
       */
      cohortPredicate: audiencePredicate,
    };
  }

  /**
   * Compute median time-to-convert for each funnel step using chained
   * timestamp extraction. Each step's timestamp is the earliest occurrence
   * AFTER the previous step's timestamp, within the funnel window.
   * Returns a Map keyed by breakdown identity (or 'none' if no breakdowns).
   */
  private async getFunnelTimingStats({
    projectId,
    startDate,
    endDate,
    stepConditions,
    funnelWindowSeconds,
    groupBy,
    allEventNames,
    breakdowns = [],
    breakdownSelects = [],
    breakdownStep,
    eventSeries,
    timezone,
  }: {
    projectId: string;
    startDate: string;
    endDate: string;
    stepConditions: string[];
    funnelWindowSeconds: number;
    groupBy: 'session_id' | 'profile_id';
    allEventNames: string[];
    breakdowns?: { name: string }[];
    breakdownSelects?: string[];
    breakdownStep?: number;
    eventSeries?: ResolvedFunnelStep[];
    timezone: string;
  }): Promise<Map<string, Record<string, number | null>>> {
    const result = new Map<string, Record<string, number | null>>();
    if (stepConditions.length < 2) {
      return result;
    }

    const entityKey = groupBy;
    const nameList = allEventNames.map((n) => sqlstring.escape(n)).join(', ');
    const identifiedFilter =
      groupBy === 'profile_id' ? 'AND profile_id != device_id' : '';

    const ctes: string[] = [];
    const hasBreakdowns = breakdowns.length > 0;

    // Mixpanel-parity attribution window: step_1 stays anchored to the
    // report range; step 2..N may land up to funnelWindowSeconds after
    // endDate. See the matching comment in getFunnelPropertySums.
    const escapedExtendedEnd = `addSeconds(toDateTime(${sqlstring.escape(endDate)}), ${funnelWindowSeconds})`;

    // Breakdowns read the breakdown step's rows (argMaxIf), or every row in
    // GROUP BY mode — mirrors timing_bd below.
    const timingBdStep =
      breakdownStep === undefined
        ? undefined
        : stepConditions[breakdownStep] !== undefined
          ? breakdownStep
          : 0;
    const propertiesSplit = eventSeries
      ? planFunnelPropertiesSplit({
          eventSeries,
          stepConditions,
          allEventNames,
          gatedReads: breakdowns.map((b) => ({
            expr: getTraitBreakdownDescriptor(b.name)
              ? ''
              : getSelectPropertyKey(b.name),
            step: timingBdStep,
          })),
        })
      : null;
    const eventsSource = propertiesSplit
      ? buildSplitEventsSource({
          plan: propertiesSplit,
          projectId,
          startDate,
          endDate,
          funnelWindowSeconds,
          identifiedOnly: groupBy === 'profile_id',
        })
      : TABLE_NAMES.events;
    const eventsTable = propertiesSplit
      ? `${eventsSource} AS events`
      : TABLE_NAMES.events;

    // Step 1 CTE (no breakdown columns — timing CTEs are entity-scoped)
    ctes.push(`step_1 AS (
      SELECT ${entityKey},
        min(created_at) as step_1_ts
      FROM ${eventsTable}
      WHERE project_id = ${sqlstring.escape(projectId)}
        AND created_at BETWEEN toDateTime(${sqlstring.escape(startDate)}) AND toDateTime(${sqlstring.escape(endDate)})
        AND name IN (${nameList})
        ${identifiedFilter}
        AND (${stepConditions[0]})
      GROUP BY ${entityKey}
    )`);

    // Steps 2..N — scan extended so cross-day conversions are captured.
    for (let i = 1; i < stepConditions.length; i++) {
      const prevCte = `step_${i}`;
      const currCte = `step_${i + 1}`;
      ctes.push(`${currCte} AS (
        SELECT prev.${entityKey} as ${entityKey},
          min(e.created_at) as ${currCte}_ts
        FROM ${prevCte} prev
        JOIN ${eventsSource} e ON e.${entityKey} = prev.${entityKey}
        JOIN step_1 s1 ON s1.${entityKey} = prev.${entityKey}
        WHERE e.project_id = ${sqlstring.escape(projectId)}
          AND e.created_at BETWEEN toDateTime(${sqlstring.escape(startDate)}) AND ${escapedExtendedEnd}
          AND e.name IN (${nameList})
          ${groupBy === 'profile_id' ? 'AND e.profile_id != e.device_id' : ''}
          AND (${stepConditions[i]})
          AND e.created_at > prev.${prevCte}_ts
          AND dateDiff('second', s1.step_1_ts, e.created_at) <= ${funnelWindowSeconds}
        GROUP BY prev.${entityKey}
      )`);
    }

    // If breakdowns exist, add a separate CTE that extracts breakdown values
    // from the correct step's events (determined by breakdownStep).
    // This avoids the bug where argMaxIf for step 2 would be applied inside
    // the step_1 CTE which only has step 1 events.
    //
    // Known limitations:
    // - When breakdownStep is unset, timing_bd scans all events per entity,
    //   so if a user's breakdown value changes between steps, the same
    //   conversion time may appear in multiple groups. Use breakdownStep
    //   for precise segmented timing.
    // - In session_id groupBy mode, the trait CTE joins on raw events.profile_id
    //   (per-event), so sessions that transition from anonymous to identified
    //   may pick the trait from either profile.
    if (hasBreakdowns) {
      const bdStepIdx = breakdownStep ?? 0;
      const rawBdStepCondition =
        stepConditions[bdStepIdx] ?? stepConditions[0]!;

      // Build trait CTE descriptors + LEFT ANY JOINs for profile trait
      // breakdowns (same fix as d4f4e544 for chart.service.ts). Trait values
      // come from the pre-aggregated CTE via a qualified join on
      // trait_<key>.profile_id = e.profile_id, replacing the buggy correlated
      // subquery path that resolved to a global scalar.
      const traitDescriptors = new Map<string, TraitBreakdown>();
      for (const b of breakdowns) {
        const desc = getTraitBreakdownDescriptor(b.name);
        if (desc && !traitDescriptors.has(desc.key)) {
          traitDescriptors.set(desc.key, desc);
        }
      }
      // Register trait CTEs BEFORE timing_bd (CTEs must precede their refs)
      for (const desc of traitDescriptors.values()) {
        ctes.push(
          `${desc.cteName} AS (SELECT profile_id, argMax(value, updated_at) AS value FROM ${TABLE_NAMES.profile_traits} WHERE project_id = ${sqlstring.escape(projectId)} AND key = ${sqlstring.escape(desc.key)} GROUP BY profile_id)`
        );
      }
      const traitJoins = Array.from(traitDescriptors.values())
        .map(
          (desc) =>
            `LEFT ANY JOIN ${desc.cteName} ON ${desc.cteName}.profile_id = e.profile_id`
        )
        .join('\n          ');

      // Once a trait CTE is joined, bare column references in bdStepCondition
      // (profile_id, device_id, etc.) become ambiguous. Qualify with the `e`
      // alias; subqueries and string literals are preserved.
      const needsQualify = traitDescriptors.size > 0;
      const bdStepCondition = needsQualify
        ? qualifyFunnelCondition(rawBdStepCondition, 'e')
        : rawBdStepCondition;

      // Helper: return the correct SQL expression for each breakdown column.
      // Trait breakdowns use the fully-qualified CTE column; other breakdowns
      // fall back to getSelectPropertyKey (event property expression).
      const breakdownExpr = (name: string): string => {
        const desc = getTraitBreakdownDescriptor(name);
        if (desc && traitDescriptors.has(desc.key)) {
          return desc.column;
        }
        return getSelectPropertyKey(name);
      };

      // Build breakdown expressions for the breakdown CTE.
      // For GROUP BY mode (breakdownStep undefined): use raw property + GROUP BY
      // For argMaxIf mode (breakdownStep set): use argMaxIf tied to the step condition
      let bdExprs: string[];
      let bdGroup: string[];
      if (breakdownStep !== undefined) {
        bdExprs = breakdowns.map(
          (b, i) =>
            `argMaxIf(${breakdownExpr(b.name)}, e.created_at, ${bdStepCondition}) as b_${i}`
        );
        bdGroup = [];
      } else {
        bdExprs = breakdowns.map(
          (b, i) => `${breakdownExpr(b.name)} as b_${i}`
        );
        bdGroup = breakdowns.map((_, i) => `b_${i}`);
      }

      const timingIdentifiedFilter =
        groupBy === 'profile_id' ? 'AND e.profile_id != e.device_id' : '';

      ctes.push(`timing_bd AS (
        SELECT e.${entityKey} AS ${entityKey}
          ${bdExprs.length > 0 ? `, ${bdExprs.join(', ')}` : ''}
        FROM ${eventsSource} AS e
          ${traitJoins}
        WHERE e.project_id = ${sqlstring.escape(projectId)}
          AND e.created_at BETWEEN toDateTime(${sqlstring.escape(startDate)}) AND ${escapedExtendedEnd}
          AND e.name IN (${nameList})
          ${timingIdentifiedFilter}
        GROUP BY e.${entityKey}${bdGroup.length > 0 ? `, ${bdGroup.join(', ')}` : ''}
      )`);
    }

    // Final aggregation
    const stepJoins: string[] = [];
    const medianSelects: string[] = [];

    for (let i = 1; i < stepConditions.length; i++) {
      const stepCte = `step_${i + 1}`;
      const tsCol = `${stepCte}.${stepCte}_ts`;
      const nullableTs = `nullIf(${tsCol}, toDateTime64(0, 3))`;
      stepJoins.push(
        `LEFT JOIN ${stepCte} ON s1.${entityKey} = ${stepCte}.${entityKey}`
      );
      medianSelects.push(
        `quantileTDigestIf(0.5)(dateDiff('second', s1.step_1_ts, ${nullableTs}), isNotNull(${nullableTs})) as step_${i}_median`
      );
    }

    // Join breakdown CTE if breakdowns exist
    let bdSelectsInFinal = '';
    let bdGroupByInFinal = '';
    if (hasBreakdowns) {
      stepJoins.push(
        `LEFT JOIN timing_bd bd ON s1.${entityKey} = bd.${entityKey}`
      );
      bdSelectsInFinal = breakdowns.map((_, i) => `bd.b_${i}`).join(', ') + ',';
      bdGroupByInFinal = `GROUP BY ${breakdowns.map((_, i) => `bd.b_${i}`).join(', ')}`;
    }

    const sql = `
      WITH ${ctes.join(',\n')}
      SELECT
        ${bdSelectsInFinal}
        ${medianSelects.join(',\n')}
      FROM step_1 s1
      ${stepJoins.join('\n')}
      ${bdGroupByInFinal}
    `;

    const rows = await chQuery<Record<string, any>>(sql, {
      session_timezone: timezone,
      log_comment: funnelLogComment('funnel-timing', propertiesSplit !== null),
    });

    if (breakdowns.length === 0) {
      result.set('none', rows[0] ?? {});
    } else {
      for (const row of rows) {
        const key = breakdowns
          .map((_, i) => normalizeBreakdownValue(row[`b_${i}`]))
          .join('|');
        result.set(key, row);
      }
    }

    return result;
  }

  /**
   * MV-backed drop-in for getFunnelTimingStats, sourced from
   * `event_profile_firsts_local` via an mv_events CTE that unpacks each
   * row's (min, max) identified timestamps via arrayJoin. Only callable
   * when isMvEligibleFunnel() has already accepted the funnel
   * (guarantees: profile_id grouping, no breakdowns, filters only on
   * whitelisted top-level cols or profile-trait semi-joins).
   *
   * Shape: SINGLE PASS, not the chained step_N JOIN ladder the raw path
   * uses. The ladder put `mv_events` on the build side of N-1 hash joins,
   * so ClickHouse re-materialised the whole (project, names, range) slice
   * once per step: on regain-app a 7-day, 6-step funnel read 105 M rows
   * and took 81 s. Here the slice is read once, pre-filtered to step-1
   * entrants, and each profile's events are folded into a sorted
   * (ts, stepMask) array; the strict step chain (step k must land after
   * step k-1 and within funnelWindow of step 1) is then walked with
   * arrayFirst. Same query on the same data: 1.5 s, identical medians.
   *
   * stepMask bit i (1 << i) is set when the event satisfies step i+1's
   * condition, so one event can satisfy several steps (custom events
   * whose components overlap) exactly as the ladder allowed.
   */
  /**
   * Shared MV-side skeleton for the per-profile step chain: `mv_events`
   * (the (min,max)-per-day timestamp stream), `step_1` (anchored to the
   * report range), `per_profile` (sorted (ts, stepMask) array per step-1
   * entrant), and `chain` (step_k_ts walked with arrayFirst; ZERO_TS means
   * "did not reach"). Timing stats and property stats both consume it, so
   * the two can never disagree about who converted and when.
   *
   * Optional `breakdowns` adds a `timing_bd` CTE with the same argMaxIf /
   * GROUP BY semantics as the raw path's breakdown CTE, plus any trait CTEs
   * it needs (returned first so they precede their references).
   */
  private buildMvFunnelChainCtes({
    projectId,
    startDate,
    endDate,
    stepConditions,
    funnelWindowSeconds,
    allEventNames,
    breakdowns = [],
    breakdownStep,
    traitDescriptors = new Map<string, TraitBreakdown>(),
    mvSource = MV_SOURCE_FIRSTS,
  }: {
    projectId: string;
    startDate: string;
    endDate: string;
    stepConditions: string[];
    funnelWindowSeconds: number;
    allEventNames: string[];
    breakdowns?: { name: string }[];
    breakdownStep?: number;
    traitDescriptors?: Map<string, TraitBreakdown>;
    mvSource?: MvSource;
  }): { ctes: string[]; hasBreakdowns: boolean; zeroTs: string } {
    const escapedProject = sqlstring.escape(projectId);
    const escapedStart = sqlstring.escape(startDate);
    const escapedEnd = sqlstring.escape(endDate);
    const ZERO_TS = 'toDateTime64(0, 3)';

    // Rewrite step-condition column refs from `created_at` (raw column)
    // to `ts` (arrayJoin output). All other refs (name, profile_id,
    // app_version, country) pass through — they're projected verbatim
    // in the mv_events subquery.
    const toMvCondition = (cond: string) =>
      cond.replace(/\bcreated_at\b/g, 'ts');

    const mvEventsCte = `mv_events AS (
      ${buildMvEventStream({
        mvSource,
        escapedProject,
        eventNames: allEventNames,
        escapedStart,
        escapedEnd,
        funnelWindowSeconds,
      })}
    )`;

    // Step 1: anchored to [startDate, endDate].
    const step1Cte = `step_1 AS (
      SELECT profile_id, min(ts) as step_1_ts
      FROM mv_events
      WHERE ts >= toDateTime64(${escapedStart}, 3)
        AND ts <= toDateTime64(${escapedEnd}, 3)
        AND (${toMvCondition(stepConditions[0]!)})
      GROUP BY profile_id
    )`;

    // Steps 2..N as a bitmask per event. Bit i ↔ step i+1.
    const maskExpr = stepConditions
      .slice(1)
      .map((cond, idx) => `toUInt64(${toMvCondition(cond)}) * ${1 << (idx + 1)}`)
      .join(' + ');

    // Only step-1 entrants' events are folded; drop events that cannot
    // participate (no step bit, at/before step 1, outside the window).
    const perProfileCte = `per_profile AS (
      SELECT s1.profile_id AS profile_id,
        any(s1.step_1_ts) AS step_1_ts,
        arraySort(x -> x.1, groupArrayIf(
          (e.ts, e.mask),
          e.mask != 0
            AND e.ts > s1.step_1_ts
            AND dateDiff('second', s1.step_1_ts, e.ts) <= ${funnelWindowSeconds}
        )) AS arr
      FROM (
        SELECT profile_id, ts, ${maskExpr || '0'} AS mask
        FROM mv_events
        WHERE profile_id IN (SELECT profile_id FROM step_1)
      ) e
      JOIN step_1 s1 ON e.profile_id = s1.profile_id
      GROUP BY s1.profile_id
    )`;

    // Walk the chain: step_k_ts = first event with bit k-1 set strictly
    // after step_{k-1}_ts; ZERO_TS means "did not reach", and short-circuits
    // every later step. `arr` is sorted by ts, so one left-to-right fold that
    // appends each step's timestamp as soon as it is reached gives exactly
    // the arrayFirst chain. The earlier form nested every step_k_ts inside
    // step_{k+1}_ts twice (the if-guard and the lambda), which ClickHouse
    // expands inline: 2^N expression copies, 17 s of pure CPU on an 11-step
    // onboarding funnel whose data read took 0.3 s. The fold is linear.
    const chainSteps = stepConditions.length - 1;
    const chainSelects: string[] = [];
    for (let i = 1; i <= chainSteps; i++) {
      chainSelects.push(
        `if(length(reached) >= ${i}, reached[${i}], ${ZERO_TS}) AS step_${i + 1}_ts`,
      );
    }
    const reachedExpr = `arrayFold(
          (acc, x) -> if(
            length(acc) < ${chainSteps}
              AND bitAnd(x.2, bitShiftLeft(toUInt64(1), length(acc) + 1)) != 0
              AND x.1 > if(length(acc) = 0, step_1_ts, acc[-1]),
            arrayPushBack(acc, x.1),
            acc
          ),
          arr,
          arrayResize([step_1_ts], 0)
        )`;
    const chainCte = chainSteps > 0
      ? `chain AS (
      SELECT profile_id, step_1_ts,
        ${chainSelects.join(',\n        ')}
      FROM (
        SELECT profile_id, step_1_ts, ${reachedExpr} AS reached
        FROM per_profile
      )
    )`
      : `chain AS (
      SELECT profile_id, step_1_ts
      FROM per_profile
    )`;

    // Breakdown values per step-1 entrant, mirroring the raw path's
    // breakdown CTE (same argMaxIf-on-breakdown-step semantics, same
    // trait CTE join, same known limitation when breakdownStep is unset).
    const hasBreakdowns = breakdowns.length > 0;
    const traitCteSqls = Array.from(traitDescriptors.values()).map(
      (desc) =>
        `${desc.cteName} AS (SELECT profile_id, argMax(value, updated_at) AS value FROM ${TABLE_NAMES.profile_traits} WHERE project_id = ${escapedProject} AND key = ${sqlstring.escape(desc.key)} GROUP BY profile_id)`,
    );
    let timingBdCte = '';
    if (hasBreakdowns) {
      const bdStepIdx = breakdownStep ?? 0;
      const rawBdStepCondition =
        stepConditions[bdStepIdx] ?? stepConditions[0]!;
      const bdStepCondition = toMvCondition(
        traitDescriptors.size > 0
          ? qualifyFunnelCondition(rawBdStepCondition, 'e')
          : rawBdStepCondition,
      );
      const breakdownExpr = (name: string): string => {
        const desc = getTraitBreakdownDescriptor(name);
        if (desc && traitDescriptors.has(desc.key)) {
          return desc.column;
        }
        return getSelectPropertyKey(name);
      };
      const bdExprs =
        breakdownStep !== undefined
          ? breakdowns.map(
              (b, i) =>
                `argMaxIf(${breakdownExpr(b.name)}, e.ts, ${bdStepCondition}) as b_${i}`,
            )
          : breakdowns.map((b, i) => `${breakdownExpr(b.name)} as b_${i}`);
      const bdGroup =
        breakdownStep !== undefined ? [] : breakdowns.map((_, i) => `b_${i}`);
      const traitJoins = Array.from(traitDescriptors.values())
        .map(
          (desc) =>
            `LEFT ANY JOIN ${desc.cteName} ON ${desc.cteName}.profile_id = e.profile_id`,
        )
        .join('\n        ');
      timingBdCte = `timing_bd AS (
        SELECT e.profile_id AS profile_id, ${bdExprs.join(', ')}
        FROM mv_events AS e
        ${traitJoins}
        WHERE e.profile_id IN (SELECT profile_id FROM step_1)
        GROUP BY e.profile_id${bdGroup.length > 0 ? `, ${bdGroup.join(', ')}` : ''}
      )`;
    }

    return {
      ctes: [
        ...traitCteSqls,
        mvEventsCte,
        step1Cte,
        perProfileCte,
        chainCte,
        timingBdCte,
      ].filter(Boolean),
      hasBreakdowns,
      zeroTs: ZERO_TS,
    };
  }

  /**
   * MV-backed drop-in for getFunnelTimingStats, sourced from
   * `event_profile_firsts_local` via an mv_events CTE that unpacks each
   * profile/day (min, max) pair into a timestamp stream. Only reachable
   * when isMvEligibleFunnel() has already accepted the funnel.
   *
   * Single pass over mv_events (see buildMvFunnelChainCtes) instead of the
   * chained step_N JOIN ladder the raw path uses — measured 1.5-2.8 s vs
   * 81-178 s on regain-app.
   */
  private async getFunnelTimingStatsFromMv({
    projectId,
    startDate,
    endDate,
    stepConditions,
    funnelWindowSeconds,
    allEventNames,
    breakdowns = [],
    breakdownStep,
    traitDescriptors = new Map<string, TraitBreakdown>(),
    mvSource = MV_SOURCE_FIRSTS,
    timezone,
  }: {
    projectId: string;
    startDate: string;
    endDate: string;
    stepConditions: string[];
    funnelWindowSeconds: number;
    allEventNames: string[];
    /**
     * Same contract as getFunnelTimingStats: with breakdowns the result is
     * keyed by the normalized breakdown values joined with `|`, otherwise by
     * `'none'`. Previously the MV path always returned `'none'`, so every
     * breakdown series on an MV-eligible funnel lost its time-to-convert.
     */
    breakdowns?: { name: string }[];
    breakdownStep?: number;
    traitDescriptors?: Map<string, TraitBreakdown>;
    mvSource?: MvSource;
    timezone: string;
  }): Promise<Map<string, Record<string, number | null>>> {
    const result = new Map<string, Record<string, number | null>>();
    if (stepConditions.length < 2) return result;

    const { ctes, hasBreakdowns, zeroTs } = this.buildMvFunnelChainCtes({
      projectId,
      startDate,
      endDate,
      stepConditions,
      funnelWindowSeconds,
      allEventNames,
      breakdowns,
      breakdownStep,
      traitDescriptors,
      mvSource,
    });

    // Final aggregation — quantileTDigestIf medians (same as raw path).
    const medianSelects: string[] = [];
    for (let i = 1; i < stepConditions.length; i++) {
      const tsCol = `step_${i + 1}_ts`;
      medianSelects.push(
        `quantileTDigestIf(0.5)(dateDiff('second', step_1_ts, ${tsCol}), ${tsCol} != ${zeroTs}) as step_${i}_median`,
      );
    }

    const bdSelectsInFinal = hasBreakdowns
      ? `${breakdowns.map((_, i) => `bd.b_${i}`).join(', ')},`
      : '';
    const bdJoinInFinal = hasBreakdowns
      ? 'LEFT JOIN timing_bd bd ON chain.profile_id = bd.profile_id'
      : '';
    const bdGroupByInFinal = hasBreakdowns
      ? `GROUP BY ${breakdowns.map((_, i) => `bd.b_${i}`).join(', ')}`
      : '';

    const sql = `
      WITH ${ctes.join(',\n')}
      SELECT ${bdSelectsInFinal}
        ${medianSelects.join(',\n')}
      FROM chain
      ${bdJoinInFinal}
      ${bdGroupByInFinal}
    `;

    const rows = await chQuery<Record<string, any>>(sql, {
      session_timezone: timezone,
    });
    if (!hasBreakdowns) {
      result.set('none', rows[0] ?? {});
    } else {
      for (const row of rows) {
        const key = breakdowns
          .map((_, i) => normalizeBreakdownValue(row[`b_${i}`]))
          .join('|');
        result.set(key, row);
      }
    }
    return result;
  }

  /**
   * MV-backed drop-in for getFunnelPropertyStats. The step chain comes from
   * buildMvFunnelChainCtes (so "who converted and when" is the same answer
   * the timing stats give); only the property value itself is read from the
   * raw events table, and only for converters at the LAST step's event
   * name(s) and exact timestamp. That replaces N chained joins over every
   * step event in the window with one name-pruned lookup — on regain-app
   * "Server: Purchase" is ~18K user-days a month against 800K+ paywall views.
   */
  private async getFunnelPropertyStatsFromMv({
    projectId,
    startDate,
    endDate,
    stepConditions,
    funnelWindowSeconds,
    allEventNames,
    lastStepEventNames,
    propertyKey,
    breakdowns = [],
    breakdownStep,
    traitDescriptors = new Map<string, TraitBreakdown>(),
    mvSource = MV_SOURCE_FIRSTS,
    timezone,
  }: {
    projectId: string;
    startDate: string;
    endDate: string;
    stepConditions: string[];
    funnelWindowSeconds: number;
    allEventNames: string[];
    lastStepEventNames: string[];
    propertyKey: string;
    breakdowns?: { name: string }[];
    breakdownStep?: number;
    traitDescriptors?: Map<string, TraitBreakdown>;
    mvSource?: MvSource;
    timezone: string;
  }): Promise<Map<string, { sum: number; average: number; count: number }>> {
    const result = new Map<
      string,
      { sum: number; average: number; count: number }
    >();
    if (stepConditions.length < 1) return result;

    const { ctes, hasBreakdowns, zeroTs } = this.buildMvFunnelChainCtes({
      projectId,
      startDate,
      endDate,
      stepConditions,
      funnelWindowSeconds,
      allEventNames,
      breakdowns,
      breakdownStep,
      traitDescriptors,
      mvSource,
    });

    const escapedProject = sqlstring.escape(projectId);
    const escapedStart = sqlstring.escape(startDate);
    const escapedEnd = sqlstring.escape(endDate);
    const lastStepIdx = stepConditions.length;
    const lastStepTs = lastStepIdx === 1 ? 'step_1_ts' : `step_${lastStepIdx}_ts`;
    const lastNames = lastStepEventNames
      .map((n) => sqlstring.escape(n))
      .join(', ');
    // Qualified so a trait filter's bare `profile_id` on the last step
    // resolves to the event row rather than the `completed` CTE.
    const lastStepCondition = qualifyFunnelCondition(
      stepConditions[stepConditions.length - 1]!,
      'e',
    );
    const propExpr = getSelectPropertyKey(propertyKey);

    const completedCte = `completed AS (
      SELECT profile_id, ${lastStepTs} AS last_step_ts
      FROM chain
      WHERE ${lastStepTs} != ${zeroTs}
    )`;
    // Same anyIf shape as the raw path: the value at exactly the last-step
    // timestamp, NULL (and therefore not counted) if the event carries none.
    // The `profile_id IN (SELECT … FROM completed)` predicate is what keeps
    // the JOIN's build side small: ClickHouse hashes the RIGHT table, and
    // without it every row of the last-step event in the window — with its
    // `properties` map — is materialised first (OOM at 6 GiB on a brainrot
    // 16-variant funnel_metric). The semi-join prunes it to converters.
    const propValsCte = `prop_vals AS (
      SELECT c.profile_id AS profile_id,
        anyIf(
          toFloat64OrNull(toString(e.${propExpr})),
          e.created_at = c.last_step_ts AND (${lastStepCondition})
        ) AS prop_value
      FROM completed c
      JOIN ${TABLE_NAMES.events} e ON e.profile_id = c.profile_id
      WHERE e.project_id = ${escapedProject}
        AND e.name IN (${lastNames})
        AND e.created_at BETWEEN toDateTime(${escapedStart}) AND addSeconds(toDateTime(${escapedEnd}), ${funnelWindowSeconds})
        AND e.profile_id != e.device_id
        AND e.profile_id IN (SELECT profile_id FROM completed)
      GROUP BY c.profile_id
    )`;

    const bdSelectsInFinal = hasBreakdowns
      ? `${breakdowns.map((_, i) => `bd.b_${i}`).join(', ')},`
      : '';
    const bdJoinInFinal = hasBreakdowns
      ? 'LEFT JOIN timing_bd bd ON pv.profile_id = bd.profile_id'
      : '';
    const bdGroupByInFinal = hasBreakdowns
      ? `GROUP BY ${breakdowns.map((_, i) => `bd.b_${i}`).join(', ')}`
      : '';

    const sql = `
      WITH ${[...ctes, completedCte, propValsCte].join(',\n')}
      SELECT
        ${bdSelectsInFinal}
        sum(pv.prop_value) as total_sum,
        avg(pv.prop_value) as property_average,
        count(pv.prop_value) as property_count
      FROM prop_vals pv
      ${bdJoinInFinal}
      ${bdGroupByInFinal}
    `;

    const rows = await chQuery<Record<string, any>>(sql, {
      session_timezone: timezone,
    });
    const toStats = (row: Record<string, any> | undefined) => ({
      sum: typeof row?.total_sum === 'number' ? row.total_sum : 0,
      average:
        typeof row?.property_average === 'number' ? row.property_average : 0,
      count: typeof row?.property_count === 'number' ? row.property_count : 0,
    });
    if (!hasBreakdowns) {
      result.set('none', toStats(rows[0]));
    } else {
      for (const row of rows) {
        const key = breakdowns
          .map((_, i) => normalizeBreakdownValue(row[`b_${i}`]))
          .join('|');
        result.set(key, toStats(row));
      }
    }
    return result;
  }

  /**
   * The cohort restriction, attached the way this funnel GROUPS.
   *
   * Session mode: eligible SESSIONS (semi-join). Filtering base rows by
   * profile_id would delete the pre-login rows of a user identified mid-funnel,
   * who must still count.
   *
   * Profile mode: the profile predicate itself. A session semi-join here would
   * be WRONG — it admits every row of an eligible session, so another profile
   * sharing that session would get its own funnel group and be counted despite
   * not being a member.
   *
   * Session eligibility spans the funnel's EXPANDED scan (endDate +
   * funnelWindow), derived from the same funnelWindowSeconds as the scan so the
   * two cannot drift: step 1 is anchored to [start, end] but steps 2..N may land
   * later, and a user who identifies in that tail would otherwise be dropped.
   *
   * `session_id != ''` guards against one member with an empty session id making
   * every other empty-session event in the project eligible.
   */
  private cohortEligibilityClause({
    predicate,
    groupBy,
    projectId,
    startDate,
    endDate,
    funnelWindowSeconds,
    sessionColumn = 'session_id',
    qualifyPredicate = (expr: string) => expr,
  }: {
    predicate: string | null;
    groupBy: 'session_id' | 'profile_id';
    projectId: string;
    startDate: string;
    endDate: string;
    funnelWindowSeconds: number;
    sessionColumn?: string;
    qualifyPredicate?: (expr: string) => string;
  }): string | null {
    if (!predicate) return null;
    if (groupBy !== 'session_id') return qualifyPredicate(predicate);
    return `${sessionColumn} IN (
          SELECT DISTINCT session_id FROM ${TABLE_NAMES.events}
          WHERE project_id = ${sqlstring.escape(projectId)}
            AND created_at >= toDateTime(${sqlstring.escape(startDate)})
            AND created_at <= addSeconds(toDateTime(${sqlstring.escape(endDate)}), ${funnelWindowSeconds})
            AND session_id != ''
            AND ${predicate}
        )`;
  }

  /**
   * Compute numeric property aggregates for entities that completed the
   * entire funnel. Uses chained CTEs (same pattern as getFunnelTimingStats)
   * to pin the exact last-step timestamp per entity, then extracts the
   * property value at that timestamp.
   *
   * Returns a Map keyed by breakdown identity (or 'none' if no breakdowns).
   */
  async getFunnelPropertyStats({
    projectId,
    startDate,
    endDate,
    stepConditions,
    funnelWindowSeconds,
    groupBy,
    allEventNames,
    propertyKey,
    breakdowns = [],
    breakdownStep,
    timezone,
    cohortPredicate = null,
    eventSeries,
  }: {
    projectId: string;
    startDate: string;
    endDate: string;
    stepConditions: string[];
    funnelWindowSeconds: number;
    groupBy: 'session_id' | 'profile_id';
    allEventNames: string[];
    propertyKey: string;
    breakdowns?: { name: string }[];
    breakdownStep?: number;
    timezone: string;
    /**
     * The resolved steps. When given, the MV fast path is used under exactly
     * the same eligibility rules as the funnel itself (isMvEligibleFunnel),
     * so a funnel_metric never takes a different route than its funnel.
     */
    eventSeries?: ResolvedFunnelStep[];
    /**
     * Compiled cohort restriction for the report, already resolved at the
     * canonical membership instant. Without it these aggregates would be
     * computed over the FULL population while the funnel above them was
     * filtered — a funnel_metric that silently contradicts its own funnel.
     */
    cohortPredicate?: string | null;
  }): Promise<Map<string, { sum: number; average: number; count: number }>> {
    const result = new Map<
      string,
      { sum: number; average: number; count: number }
    >();
    if (stepConditions.length < 1) {
      return result;
    }

    if (eventSeries && eventSeries.length === stepConditions.length) {
      const profileFilters = this.getProfileFilters(eventSeries).filter(
        (f) => getTraitBreakdownDescriptor(`profile.${f}`) === null,
      );
      const traitDescriptors = new Map<string, TraitBreakdown>();
      for (const b of breakdowns) {
        const desc = getTraitBreakdownDescriptor(b.name);
        if (desc && !traitDescriptors.has(desc.key)) {
          traitDescriptors.set(desc.key, desc);
        }
      }
      const mvSource = await this.resolveMvSource({
        hasCohortRestriction: Boolean(cohortPredicate),
        eventSeries,
        breakdowns,
        groupBy,
        anyFilterOnProfile: profileFilters.length > 0,
        anyBreakdownOnProfile: breakdowns.some(
          (b) =>
            b.name.startsWith('profile.') &&
            getTraitBreakdownDescriptor(b.name) === null,
        ),
        projectId,
        traitDescriptors,
        startDate,
      });
      if (mvSource) {
        const lastStep = eventSeries[eventSeries.length - 1]!;
        const lastStepEventNames = lastStep.customEventComponents
          ? lastStep.customEventComponents.map((c) => c.eventName)
          : [lastStep.name];
        return this.getFunnelPropertyStatsFromMv({
          projectId,
          startDate,
          endDate,
          stepConditions,
          funnelWindowSeconds,
          allEventNames,
          lastStepEventNames,
          propertyKey,
          breakdowns,
          breakdownStep,
          traitDescriptors,
          mvSource,
          timezone,
        });
      }
    }

    const entityKey = groupBy;
    const nameList = allEventNames.map((n) => sqlstring.escape(n)).join(', ');
    const identifiedFilter =
      groupBy === 'profile_id' ? 'AND profile_id != device_id' : '';

    const ctes: string[] = [];
    const lastStepIdx = stepConditions.length; // 1-based
    const hasBreakdowns = breakdowns.length > 0;

    // Mixpanel-parity attribution window: step_1 must fire inside the
    // report range [startDate, endDate], but step 2..N + the property
    // lookup may land up to funnelWindowSeconds AFTER endDate. The per-user
    // `dateDiff` gate further down still caps each completer to
    // step1_ts + funnelWindow, so extending the scan here only widens the
    // *candidate* set — it does not change which users count.
    const escapedExtendedEnd = `addSeconds(toDateTime(${sqlstring.escape(endDate)}), ${funnelWindowSeconds})`;

    // Cohort restriction, attached exactly as the funnel itself attaches it
    // (same helper, so the two cannot drift). Applied to step_1: every later
    // step joins on this entity key, so restricting entry restricts the chain.
    const eligibilityClause = this.cohortEligibilityClause({
      predicate: cohortPredicate,
      groupBy,
      projectId,
      startDate,
      endDate,
      funnelWindowSeconds,
    });
    const eligibilityFilter = eligibilityClause ? `AND ${eligibilityClause}` : '';

    // The summed property is read on the last step's rows; breakdowns on the
    // breakdown step's rows (argMaxIf) or every row (GROUP BY) — mirrors
    // prop_vals and prop_bd below.
    const propBdStep =
      breakdownStep === undefined
        ? undefined
        : stepConditions[breakdownStep] !== undefined
          ? breakdownStep
          : 0;
    const propertiesSplit =
      eventSeries && eventSeries.length === stepConditions.length
        ? planFunnelPropertiesSplit({
            eventSeries,
            stepConditions,
            allEventNames,
            gatedReads: [
              {
                expr: getSelectPropertyKey(propertyKey),
                step: stepConditions.length - 1,
              },
              ...breakdowns.map((b) => ({
                expr: getTraitBreakdownDescriptor(b.name)
                  ? ''
                  : getSelectPropertyKey(b.name),
                step: propBdStep,
              })),
            ],
          })
        : null;
    const eventsSource = propertiesSplit
      ? buildSplitEventsSource({
          plan: propertiesSplit,
          projectId,
          startDate,
          endDate,
          funnelWindowSeconds,
          identifiedOnly: groupBy === 'profile_id',
        })
      : TABLE_NAMES.events;
    const eventsTable = propertiesSplit
      ? `${eventsSource} AS events`
      : TABLE_NAMES.events;

    // Step 1 CTE — stays anchored to the report window.
    ctes.push(`step_1 AS (
      SELECT ${entityKey},
        min(created_at) as step_1_ts
      FROM ${eventsTable}
      WHERE project_id = ${sqlstring.escape(projectId)}
        AND created_at BETWEEN toDateTime(${sqlstring.escape(startDate)}) AND toDateTime(${sqlstring.escape(endDate)})
        AND name IN (${nameList})
        ${identifiedFilter}
        ${eligibilityFilter}
        AND (${stepConditions[0]})
      GROUP BY ${entityKey}
    )`);

    // Steps 2..N — scan extended to endDate + funnelWindow so cross-day
    // conversions (viewed yesterday, converted today) are captured.
    for (let i = 1; i < stepConditions.length; i++) {
      const prevCte = `step_${i}`;
      const currCte = `step_${i + 1}`;
      ctes.push(`${currCte} AS (
        SELECT prev.${entityKey} as ${entityKey},
          min(e.created_at) as ${currCte}_ts
        FROM ${prevCte} prev
        JOIN ${eventsSource} e ON e.${entityKey} = prev.${entityKey}
        JOIN step_1 s1 ON s1.${entityKey} = prev.${entityKey}
        WHERE e.project_id = ${sqlstring.escape(projectId)}
          AND e.created_at BETWEEN toDateTime(${sqlstring.escape(startDate)}) AND ${escapedExtendedEnd}
          AND e.name IN (${nameList})
          ${groupBy === 'profile_id' ? 'AND e.profile_id != e.device_id' : ''}
          AND (${stepConditions[i]})
          AND e.created_at > prev.${prevCte}_ts
          AND dateDiff('second', s1.step_1_ts, e.created_at) <= ${funnelWindowSeconds}
        GROUP BY prev.${entityKey}
      )`);
    }

    // Breakdown CTE (same pattern as timing). Uses trait CTE + LEFT ANY JOIN
    // instead of the buggy correlated subquery path (see d4f4e544).
    if (hasBreakdowns) {
      const bdStepIdx = breakdownStep ?? 0;
      const rawBdStepCondition =
        stepConditions[bdStepIdx] ?? stepConditions[0]!;

      // Build trait CTE descriptors for profile trait breakdowns
      const traitDescriptors = new Map<string, TraitBreakdown>();
      for (const b of breakdowns) {
        const desc = getTraitBreakdownDescriptor(b.name);
        if (desc && !traitDescriptors.has(desc.key)) {
          traitDescriptors.set(desc.key, desc);
        }
      }
      // Register trait CTEs BEFORE prop_bd (CTEs must precede their refs)
      for (const desc of traitDescriptors.values()) {
        ctes.push(
          `${desc.cteName} AS (SELECT profile_id, argMax(value, updated_at) AS value FROM ${TABLE_NAMES.profile_traits} WHERE project_id = ${sqlstring.escape(projectId)} AND key = ${sqlstring.escape(desc.key)} GROUP BY profile_id)`
        );
      }
      const traitJoins = Array.from(traitDescriptors.values())
        .map(
          (desc) =>
            `LEFT ANY JOIN ${desc.cteName} ON ${desc.cteName}.profile_id = e.profile_id`
        )
        .join('\n          ');

      // Qualify bdStepCondition when trait CTEs are joined — bare profile_id
      // / device_id / name / properties references become ambiguous otherwise.
      const needsQualify = traitDescriptors.size > 0;
      const bdStepCondition = needsQualify
        ? qualifyFunnelCondition(rawBdStepCondition, 'e')
        : rawBdStepCondition;

      const breakdownExpr = (name: string): string => {
        const desc = getTraitBreakdownDescriptor(name);
        if (desc && traitDescriptors.has(desc.key)) {
          return desc.column;
        }
        return getSelectPropertyKey(name);
      };

      let bdExprs: string[];
      let bdGroup: string[];
      if (breakdownStep !== undefined) {
        bdExprs = breakdowns.map(
          (b, i) =>
            `argMaxIf(${breakdownExpr(b.name)}, e.created_at, ${bdStepCondition}) as b_${i}`
        );
        bdGroup = [];
      } else {
        bdExprs = breakdowns.map(
          (b, i) => `${breakdownExpr(b.name)} as b_${i}`
        );
        bdGroup = breakdowns.map((_, i) => `b_${i}`);
      }

      const propIdentifiedFilter =
        groupBy === 'profile_id' ? 'AND e.profile_id != e.device_id' : '';

      // prop_bd must scan the same extended window as step_2..N. When
      // breakdownStep > 0 the breakdown value comes from a later-step
      // event via argMaxIf; if that event is cross-day and falls outside
      // this scan, argMaxIf returns NULL and the user is silently
      // re-bucketed as "Not set" — losing the attribution that step_2..N
      // just captured.
      ctes.push(`prop_bd AS (
        SELECT e.${entityKey} AS ${entityKey}
          ${bdExprs.length > 0 ? `, ${bdExprs.join(', ')}` : ''}
        FROM ${eventsSource} AS e
          ${traitJoins}
        WHERE e.project_id = ${sqlstring.escape(projectId)}
          AND e.created_at BETWEEN toDateTime(${sqlstring.escape(startDate)}) AND ${escapedExtendedEnd}
          AND e.name IN (${nameList})
          ${propIdentifiedFilter}
        GROUP BY e.${entityKey}${bdGroup.length > 0 ? `, ${bdGroup.join(', ')}` : ''}
      )`);
    }

    // Property extraction CTE: get the property value at the last step timestamp
    const lastStepCte = `step_${lastStepIdx}`;
    const lastStepCondition = stepConditions[stepConditions.length - 1]!;
    const propExpr = getSelectPropertyKey(propertyKey);

    ctes.push(`prop_vals AS (
      SELECT ls.${entityKey} as ${entityKey},
        anyIf(
          toFloat64OrNull(toString(e.${propExpr})),
          e.created_at = ls.${lastStepCte}_ts AND (${lastStepCondition})
        ) as prop_value
      FROM ${lastStepCte} ls
      JOIN ${eventsSource} e ON e.${entityKey} = ls.${entityKey}
      WHERE e.project_id = ${sqlstring.escape(projectId)}
        AND e.created_at BETWEEN toDateTime(${sqlstring.escape(startDate)}) AND ${escapedExtendedEnd}
        AND e.name IN (${nameList})
        ${groupBy === 'profile_id' ? 'AND e.profile_id != e.device_id' : ''}
      GROUP BY ls.${entityKey}
    )`);

    // Final aggregation
    const joins: string[] = [];
    let bdSelectsInFinal = '';
    let bdGroupByInFinal = '';

    if (hasBreakdowns) {
      joins.push(`LEFT JOIN prop_bd bd ON pv.${entityKey} = bd.${entityKey}`);
      bdSelectsInFinal = breakdowns.map((_, i) => `bd.b_${i}`).join(', ') + ',';
      bdGroupByInFinal = `GROUP BY ${breakdowns.map((_, i) => `bd.b_${i}`).join(', ')}`;
    }

    const sql = `
      WITH ${ctes.join(',\n')}
      SELECT
        ${bdSelectsInFinal}
        sum(pv.prop_value) as total_sum,
        avg(pv.prop_value) as property_average,
        count(pv.prop_value) as property_count
      FROM prop_vals pv
      ${joins.join('\n')}
      ${bdGroupByInFinal}
    `;

    const rows = await chQuery<Record<string, any>>(sql, {
      session_timezone: timezone,
      log_comment: funnelLogComment('funnel-props', propertiesSplit !== null),
    });

    if (breakdowns.length === 0) {
      const row = rows[0];
      result.set('none', {
        sum: typeof row?.total_sum === 'number' ? row.total_sum : 0,
        average:
          typeof row?.property_average === 'number' ? row.property_average : 0,
        count: typeof row?.property_count === 'number' ? row.property_count : 0,
      });
    } else {
      for (const row of rows) {
        const key = breakdowns
          .map((_, i) => normalizeBreakdownValue(row[`b_${i}`]))
          .join('|');
        result.set(key, {
          sum: typeof row.total_sum === 'number' ? row.total_sum : 0,
          average:
            typeof row.property_average === 'number' ? row.property_average : 0,
          count:
            typeof row.property_count === 'number' ? row.property_count : 0,
        });
      }
    }

    return result;
  }

  async getFunnelPropertySums(
    input: Parameters<FunnelService['getFunnelPropertyStats']>[0]
  ): Promise<Map<string, number>> {
    const stats = await this.getFunnelPropertyStats(input);
    return new Map(
      Array.from(stats.entries()).map(([key, value]) => [key, value.sum])
    );
  }
}

export const funnelService = new FunnelService(ch);
