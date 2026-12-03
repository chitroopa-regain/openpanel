import { round } from '@openpanel/common';
import { extractRetentionSelection } from '@openpanel/validation';
import {
  AggregateChartEngine,
  ChartEngine,
  ch,
  chQuery,
  clix,
  conversionService,
  createSqlBuilder,
  db,
  formatClickhouseDate,
  funnelService,
  getChartPrevStartEndDate,
  getChartStartEndDate,
  getCustomEventWhereClause,
  getEventFiltersWhereClause,
  getEventMetasCached,
  getProfilesCached,
  getProfilesForUserListCached,
  getProfileTraitsKeysCached,
  getReportById,
  getSelectPropertyKey,
  getSettingsForProject,
  getTraitBreakdownDescriptor,
  type IClickhouseProfile,
  type IServiceProfile,
  cohortBucketLabel,
  cohortBucketPredicate,
  onlyReportEvents,
  qualifyFunnelCondition,
  funnelLogComment,
  resolveCohortFilters,
  resolveCohortsForBreakdown,
  resolveSeriesForFunnel,
  sankeyService,
  TABLE_NAMES,
  type TraitBreakdown,
  validateShareAccess,
} from '@openpanel/db';
import {
  type IChartBreakdown,
  type IReportInput,
  type IChartEventFilter,
  type ICustomEventComponent,
  zChartBreakdowns,
  zChartEventFilter,
  zChartSeries,
  zCriteria,
  zCohortBreakdown,
  type ICohortFilters,
  zCohortFilters,
  zDateConfig,
  zRange,
  zReportInput,
  zRetentionBreakdownSort,
  zRetentionMeasure,
  zRetentionTimeUnit,
  zRetentionTopN,
  MAX_RETENTION_TOP_N,
  zTimeInterval,
} from '@openpanel/validation';
import {
  differenceInDays,
  differenceInMonths,
  differenceInWeeks,
  formatISO,
} from 'date-fns';
import { flatten, map, pipe, prop, range, sort, uniq } from 'ramda';
import sqlstring from 'sqlstring';
import { z } from 'zod';
import { getProjectAccess } from '../access';
import { getReportFreshness } from '../cache-freshness';
import { QuerySemaphore } from '@openpanel/db';
import { TRPCAccessError } from '../errors';
import {
  cacheMiddleware,
  createTRPCRouter,
  middleware,
  protectedProcedure,
  publicProcedure,
} from '../trpc';
import {
  ATTRIBUTION_COVERAGE_FROM,
  type AcquisitionCostSummary,
  attachAcquisitionCost,
  buildBookedRevenueQuery,
  buildCampaignNameMapQuery,
  buildCohortOsQuery,
  buildExternalInstallsQuery,
  buildStoreRevenueQuery,
  buildSpendFilter,
  buildSpendQuery,
  buildTrackingDailyQuery,
  cohortSizesByInterval,
  findAttributionBreakdown,
  findTrackingStart,
  type SpendRow,
  spendForCohortOs,
  spendPendingToday,
  spendWindowStart,
  totalPaidSpend,
} from './chart-acquisition-cost';
import { buildEventNamesQuery } from './chart-event-names.utils';
import type { EventScreenshot } from './chart-events.utils';
import {
  fetchEventScreenshots,
  getMissingScreenshotContextEventNames,
  getScreenshotLookupEventNames,
  screenshotMatchContextSchema,
} from './chart-events.utils';
import { getChartPropertiesQueryScopes } from './chart-properties.utils';
import {
  aggregateRetentionRowsByDisplayInterval,
  buildRetentionBreakdownSelects,
  buildRetentionFirstTimeCteSql,
  getRetentionRawEventsTable,
  buildRetentionMeasureIntervalSelect,
  buildRoasRevenueSelects,
  getConcreteEventNameWhereClause,
  getFirstEventDayInRange,
  getRetentionDateBounds,
  getRetentionQuerySettings,
  getRetentionElapsedIntervalExpression,
  getRetentionIntervalMaturityExpression,
  getRetentionMaturedIntervalsExpression,
  getRetentionMeasurePropertyExpression,
  getRetentionReturnEventWhereClause,
  getRetentionTimeUnitConfig,
  groupRetentionRowsByBreakdowns,
  isRetentionPropertyMeasure,
  type RawRetentionCohortRow,
  type RoasRevenue,
  type RetentionCoverage,
  type RevenueCohort,
  readRoasRevenue,
} from './chart-retention.utils';

function utc(date: string | Date) {
  if (typeof date === 'string') {
    return date.replace('T', ' ').slice(0, 19);
  }
  return formatISO(date).replace('T', ' ').slice(0, 19);
}

/**
 * These query paths do not apply a cohort breakdown. Accepting the field and
 * ignoring it would return an unsplit series while the caller believes it asked
 * for one — wrong, and invisible. Persistence already rejects the combination;
 * this closes the same hole at the query boundary, where an ad-hoc API request
 * (or a stale client) can arrive with the field set.
 */
/**
 * Middleware form, so the check runs BEFORE `cacher`. As a resolver statement it
 * was skipped entirely on a cache hit, meaning a previously cached unsplit
 * result — most plausibly a legacy saved report keyed only by id — would still
 * be served silently. Ordering matters more than the check itself here.
 */
const guardNoCohortBreakdown =
  (
    path: string,
    {
      allowFilter = false,
      allowBreakdown = false,
    }: { allowFilter?: boolean; allowBreakdown?: boolean } = {},
  ) =>
  async ({ ctx, next, getRawInput }: any) => {
    const rawInput = (await getRawInput()) as CohortBearing | undefined;
    assertNoCohortBreakdown(
      [rawInput, ctx?.report],
      path,
      allowFilter,
      allowBreakdown,
    );
    return next();
  };

type CohortBearing = {
  cohortBreakdown?: { cohortIds?: string[] } | null;
  cohortFilters?: Array<{ cohortIds?: string[] }> | null;
  breakdowns?: readonly unknown[] | null;
};

function assertNoCohortBreakdown(
  sources: Array<CohortBearing | null | undefined>,
  path: string,
  // Funnel and retention DO apply a cohort filter — funnel as a mode-dependent
  // eligibility restriction, retention on the day-0 population. Conversion and
  // sankey apply neither.
  allowFilter = false,
  // Whether this path runs the per-bucket loop that a breakdown requires.
  allowBreakdown = false,
) {
  // Check the EFFECTIVE report, not just the raw input. These handlers can load
  // a saved report from ctx.report, so a caller passing only `{ id }` for a
  // report that already carries a cohortBreakdown (one created before the write
  // path started rejecting the combination) would otherwise get an unsplit
  // series with no error.
  //
  // This runs BEFORE the cache middleware on purpose: a warm entry would
  // otherwise serve a response for input that should have been refused.
  for (const source of sources) {
    // Property breakdown and cohort breakdown are mutually exclusive on every
    // chart type. Each cohort bucket is its own query, so a property breakdown
    // beside it is still truncated to that bucket's own top-N values — the
    // report would mean something nobody asked for. Enforced at the QUERY
    // boundary as well as on write: a saved or API-built report reaches here
    // without passing the write path.
    if (
      (source?.cohortBreakdown?.cohortIds?.length ?? 0) > 0 &&
      (source?.breakdowns?.length ?? 0) > 0
    ) {
      throw new Error(
        'A cohort breakdown cannot be combined with a property breakdown. Remove one of them.',
      );
    }
    if (!allowBreakdown && (source?.cohortBreakdown?.cohortIds?.length ?? 0) > 0) {
      throw new Error(`A cohort breakdown is not supported on ${path} reports.`);
    }
    // The filter, only where the path genuinely ignores it. Accepting one there
    // would compute an unfiltered result while the caller believes a filter is
    // in force — the same silent-wrong-number shape.
    if (
      !allowFilter &&
      (source?.cohortFilters ?? []).some(
        (row) => (row?.cohortIds?.length ?? 0) > 0,
      )
    ) {
      throw new Error(`A cohort filter is not supported on ${path} reports.`);
    }
  }
}

const cacher = cacheMiddleware(getReportFreshness);

/**
 * Bounded concurrency for the HEAVY report procedures only (funnel,
 * conversion, sankey, chart, aggregate, cohort). Placed AFTER the cache
 * middleware so a cache hit never takes a slot; only recomputes queue.
 * Cheap procedures (event list, pickers, profiles) are deliberately not
 * gated — queueing them behind funnels made a 150 ms list take 17.9 s.
 * OP_CH_MAX_CONCURRENT_QUERIES=0 disables (prod runs 6 on an 8-core node).
 */
const heavyQueryLimiter = new QuerySemaphore(
  Number(process.env.OP_CH_MAX_CONCURRENT_QUERIES) || 0,
);
const limitHeavy = middleware(({ next }) =>
  heavyQueryLimiter.run(() => next()),
);

type FunnelPropertyStats = { sum: number; average: number; count: number };
type FunnelSeriesLike = {
  id: string;
  steps?: Array<{ count?: number }>;
  lastStep: Record<string, unknown> & {
    propertySum?: number;
    propertyAverage?: number;
    propertyCount?: number;
  };
};

export function getFunnelPropertyAveragePerStarter(
  sum: number,
  firstStepCount?: number
) {
  if (!firstStepCount || firstStepCount <= 0) {
    return 0;
  }
  return sum / firstStepCount;
}

export function attachFunnelPropertyStatsToSeries(
  series: FunnelSeriesLike[],
  statsByBreakdown: Map<string, FunnelPropertyStats> | null | undefined
) {
  for (const item of series) {
    const key = item.id === 'none' ? 'none' : item.id;
    const stats = statsByBreakdown?.get(key) ?? {
      sum: 0,
      average: 0,
      count: 0,
    };
    const firstStepCount = item.steps?.[0]?.count;
    item.lastStep.propertySum = stats.sum;
    // Funnel property average is intentionally ARPU-style: total property
    // value divided by the users entering this breakdown's funnel, not by
    // converted users only. This makes purchase value experiments comparable.
    item.lastStep.propertyAverage = getFunnelPropertyAveragePerStarter(
      stats.sum,
      firstStepCount
    );
    item.lastStep.propertyCount = stats.count;
  }
}

/**
 * Run a generic chart engine and, when the report splits its series by a
 * property or cohort breakdown, run it once more with no breakdown so the
 * response also carries the whole-population series as `overall`.
 *
 * A separate field on purpose: `series` order drives colours, the default
 * visible top-5 and the `limit` slice on the client, and a JS-side sum of the
 * buckets is wrong for unique_users / averages. `null` when there is no
 * breakdown (the single series already is the overall) or the report has
 * several series definitions (an "overall" per definition is a different
 * feature; the table's totals row covers it).
 */
async function withOverallSeries<T extends { series: unknown[] }>(
  chartInput: IReportInput,
  execute: (input: IReportInput) => Promise<T>,
): Promise<T & { overall: T['series'][number] | null }> {
  const hasBreakdown =
    (chartInput.breakdowns?.length ?? 0) > 0 ||
    (chartInput.cohortBreakdown?.cohortIds?.length ?? 0) > 0;
  const wantOverall = hasBreakdown && chartInput.series.length === 1;
  const [main, overallRun] = await Promise.all([
    execute(chartInput),
    wantOverall
      ? execute({
          ...chartInput,
          breakdowns: [],
          cohortBreakdown: undefined,
          previous: false,
        })
      : Promise.resolve(null),
  ]);
  return {
    ...main,
    overall: (overallRun?.series[0] as T['series'][number] | undefined) ?? null,
  };
}

const chartProcedure = publicProcedure.use(
  async ({ ctx, next, getRawInput }) => {
    const rawInput = (await getRawInput()) as {
      projectId: string;
      shareId?: string;
      id?: string;
    };

    if (rawInput.shareId) {
      // Require reportId when shareId provided
      if (!rawInput.id) {
        throw new Error('reportId required with shareId');
      }

      // Validate share access
      const shareValidation = await validateShareAccess(
        rawInput.shareId,
        rawInput.id,
        {
          cookies: ctx.cookies,
          session: ctx.session?.userId
            ? { userId: ctx.session.userId }
            : undefined,
        }
      );
      if (!shareValidation.isValid) {
        throw TRPCAccessError('You do not have access to this share');
      }

      // Fetch report
      const report = await getReportById(rawInput.id);
      if (!report) {
        throw TRPCAccessError('Report not found');
      }

      return next({
        ctx: {
          report,
        },
      });
    }

    // Regular member access check
    if (!ctx.session?.userId) {
      throw TRPCAccessError('Authentication required');
    }
    const access = await getProjectAccess({
      projectId: rawInput.projectId,
      userId: ctx.session.userId,
    });
    if (!access) {
      throw TRPCAccessError('You do not have access to this project');
    }

    return next({
      ctx: {
        report: null,
      },
    });
  }
);

export const chartRouter = createTRPCRouter({
  projectCard: protectedProcedure
    .use(cacheMiddleware(60 * 5))
    .input(
      z.object({
        projectId: z.string(),
      })
    )
    .query(async ({ input: { projectId } }) => {
      const { timezone } = await getSettingsForProject(projectId);
      const chartPromise = chQuery<{
        value: number;
        date: Date;
        revenue: number;
      }>(
        `SELECT
            uniqHLL12(profile_id) as value,
            toStartOfDay(created_at) as date,
            sum(revenue * sign) as revenue
        FROM ${TABLE_NAMES.sessions}
        WHERE 
            project_id = ${sqlstring.escape(projectId)} AND 
            created_at >= now() - interval '3 month'
        GROUP BY date
        ORDER BY date ASC
        WITH FILL FROM toStartOfDay(now() - interval '1 month') 
        TO toStartOfDay(now()) 
        STEP INTERVAL 1 day
        SETTINGS session_timezone = '${timezone}'
      `
      );

      const metricsPromise = clix(ch, timezone)
        .select<{
          months_3: number;
          months_3_prev: number;
          month: number;
          day: number;
          day_prev: number;
          revenue: number;
        }>([
          'uniqHLL12(if(created_at >= (now() - toIntervalMonth(3)), profile_id, null)) AS months_3',
          'uniqHLL12(if(created_at >= (now() - toIntervalMonth(6)) AND created_at < (now() - toIntervalMonth(3)), profile_id, null)) AS months_3_prev',
          'uniqHLL12(if(created_at >= (now() - toIntervalMonth(1)), profile_id, null)) AS month',
          'uniqHLL12(if(created_at >= (now() - toIntervalDay(1)), profile_id, null)) AS day',
          'uniqHLL12(if(created_at >= (now() - toIntervalDay(2)) AND created_at < (now() - toIntervalDay(1)), profile_id, null)) AS day_prev',
          'sum(revenue * sign) as revenue',
        ])
        .from(TABLE_NAMES.sessions)
        .where('project_id', '=', projectId)
        .where('created_at', '>=', clix.exp('now() - toIntervalMonth(6)'))
        .execute();

      const [chart, [metrics]] = await Promise.all([
        chartPromise,
        metricsPromise,
      ]);

      const change =
        metrics && metrics.months_3_prev > 0 && metrics.months_3 > 0
          ? Math.round(
              ((metrics.months_3 - metrics.months_3_prev) /
                metrics.months_3_prev) *
                100
            )
          : null;

      const trend =
        change === null
          ? { direction: 'neutral' as const, percentage: null as number | null }
          : change > 0
            ? { direction: 'up' as const, percentage: change }
            : change < 0
              ? { direction: 'down' as const, percentage: Math.abs(change) }
              : { direction: 'neutral' as const, percentage: 0 };

      return {
        chart: chart.map((d) => ({ ...d, date: new Date(d.date) })),
        metrics,
        trend,
      };
    }),

  // Screenshot URLs are short-lived capabilities. Do not put this array in the
  // server SWR cache: top-level arrays cannot carry cache-staleness metadata and
  // would continue returning expired image URLs from the hard cache.
  events: chartProcedure
    .input(
      z.object({
        projectId: z.string(),
        includeDropped: z.boolean().default(false),
        screenshotContexts: z
          .array(screenshotMatchContextSchema)
          .max(50)
          .default([]),
        /**
         * Return only the events named in screenshotContexts (with their
         * screenshots), not the whole catalog. Report widgets only need the
         * screenshots; the full catalog was ~590 KB per widget per refresh.
         */
        screenshotsOnly: z.boolean().default(false),
      })
    )
    .query(
      async ({
        input: { projectId, includeDropped, screenshotContexts, screenshotsOnly },
      }) => {
        const PROTECTED_EVENTS = [
          'session_start',
          'session_end',
          'screen_view',
        ];

        if (screenshotsOnly) {
          const names = getScreenshotLookupEventNames(screenshotContexts);
          const [meta, screenshots] = await Promise.all([
            getEventMetasCached(projectId),
            process.env.EVENT_SCREENSHOT_PROJECT_ID === projectId &&
            names.length > 0
              ? fetchEventScreenshots(names, screenshotContexts)
              : Promise.resolve(new Map<string, EventScreenshot[]>()),
          ]);
          return names.map((name) => {
            const eventMeta = meta.find((m) => m.name === name);
            return {
              name,
              count: 0,
              meta: eventMeta,
              isCustomEvent: false as const,
              customEventId: undefined as string | undefined,
              isProtected: PROTECTED_EVENTS.includes(name),
              droppedAt: eventMeta?.droppedAt ?? null,
              clearedAt: eventMeta?.clearedAt ?? null,
              screenshots: screenshots.get(name),
              screenshotContextRequested: true,
            };
          });
        }

        const [events, meta, customEvents] = await Promise.all([
          chQuery<{ name: string; count: number }>(
            buildEventNamesQuery(projectId, TABLE_NAMES.event_names_mv)
          ),
          getEventMetasCached(projectId),
          db.customEvent.findMany({ where: { projectId } }).catch((error) => {
            console.warn(
              'chart.events: failed to load custom events, falling back to event_names_mv only',
              error
            );
            return [];
          }),
        ]);
        // Event selectors only need the catalog. Screenshot-bearing surfaces
        // issue focused context queries for visible events separately. Looking
        // up every catalog event here adds a two-second metadata timeout to
        // every selector search in large projects.
        const screenshotEventNames =
          getScreenshotLookupEventNames(screenshotContexts);
        const screenshots =
          process.env.EVENT_SCREENSHOT_PROJECT_ID === projectId
            ? await fetchEventScreenshots(
                screenshotEventNames,
                screenshotContexts
              )
            : new Map<string, EventScreenshot[]>();

        // Build ClickHouse-present events with metadata
        const activeEvents = events.map((event) => {
          const eventMeta = meta.find((m) => m.name === event.name);
          return {
            name: event.name,
            count: event.count,
            meta: eventMeta,
            isCustomEvent: false as const,
            customEventId: undefined as string | undefined,
            isProtected: PROTECTED_EVENTS.includes(event.name),
            droppedAt: eventMeta?.droppedAt ?? null,
            clearedAt: eventMeta?.clearedAt ?? null,
            screenshots: screenshots.get(event.name),
            screenshotContextRequested: screenshotContexts.some(
              (context) => context.eventName === event.name
            ),
          };
        });
        const contextOnlyEvents = (representedEventNames: Iterable<string>) =>
          getMissingScreenshotContextEventNames(
            screenshotContexts,
            representedEventNames
          ).map((name) => {
            const eventMeta = meta.find((item) => item.name === name);
            return {
              name,
              count: 0,
              meta: eventMeta,
              isCustomEvent: false as const,
              customEventId: undefined as string | undefined,
              isProtected: PROTECTED_EVENTS.includes(name),
              droppedAt: eventMeta?.droppedAt ?? null,
              clearedAt: eventMeta?.clearedAt ?? null,
              screenshots: screenshots.get(name),
              screenshotContextRequested: true,
            };
          });

        if (!includeDropped) {
          // Default: return only active (non-dropped) events for normal consumers
          const activeOnly = activeEvents.filter((e) => !e.droppedAt);
          return [
            {
              name: '*',
              count: events.reduce((acc, event) => acc + event.count, 0),
              meta: undefined,
              isCustomEvent: false as const,
              customEventId: undefined as string | undefined,
              isProtected: false,
              droppedAt: null as Date | null,
              clearedAt: null as Date | null,
              screenshots: undefined,
            },
            ...customEvents.map((ce) => ({
              name: ce.name,
              count: 0,
              meta: {
                name: ce.name,
                color: ce.color,
                icon: ce.icon,
                conversion: false,
              },
              isCustomEvent: true as const,
              customEventId: ce.id,
              isProtected: false,
              droppedAt: null as Date | null,
              clearedAt: null as Date | null,
              screenshots: screenshots.get(ce.name),
            })),
            ...activeOnly,
            ...contextOnlyEvents([
              ...customEvents.map((event) => event.name),
              // Known dropped events remain represented here so the fallback
              // cannot reintroduce them into includeDropped=false results,
              // whether or not the ClickHouse event-name MV still has a row.
              ...activeEvents.map((event) => event.name),
              ...meta
                .filter((eventMeta) => eventMeta.droppedAt)
                .map((eventMeta) => eventMeta.name),
            ]),
          ];
        }

        // includeDropped=true: for EventDropManager settings UI
        const chEventNames = new Set(events.map((e) => e.name));
        const droppedNotInCh = meta
          .filter((m) => m.droppedAt && !chEventNames.has(m.name))
          .map((m) => ({
            name: m.name,
            count: 0,
            meta: m,
            isCustomEvent: false as const,
            customEventId: undefined as string | undefined,
            isProtected: PROTECTED_EVENTS.includes(m.name),
            droppedAt: m.droppedAt,
            clearedAt: m.clearedAt,
            screenshots: screenshots.get(m.name),
          }));

        const notDropped = activeEvents.filter((e) => !e.droppedAt);
        const dropped = activeEvents.filter((e) => e.droppedAt);
        notDropped.sort((a, b) => b.count - a.count);
        dropped.sort((a, b) => b.count - a.count);

        return [
          {
            name: '*',
            count: events.reduce((acc, event) => acc + event.count, 0),
            meta: undefined,
            isCustomEvent: false as const,
            customEventId: undefined as string | undefined,
            isProtected: false,
            droppedAt: null as Date | null,
            clearedAt: null as Date | null,
            screenshots: undefined,
          },
          ...customEvents.map((ce) => ({
            name: ce.name,
            count: 0,
            meta: {
              name: ce.name,
              color: ce.color,
              icon: ce.icon,
              conversion: false,
            },
            isCustomEvent: true as const,
            customEventId: ce.id,
            isProtected: false,
            droppedAt: null as Date | null,
            clearedAt: null as Date | null,
            screenshots: screenshots.get(ce.name),
          })),
          ...notDropped,
          ...dropped,
          ...droppedNotInCh,
          ...contextOnlyEvents([
            ...customEvents.map((event) => event.name),
            ...notDropped.map((event) => event.name),
            ...dropped.map((event) => event.name),
            ...droppedNotInCh.map((event) => event.name),
          ]),
        ];
      }
    ),

  properties: protectedProcedure
    .use(cacheMiddleware(60 * 5))
    .input(
      z.object({
        event: z.string().optional(),
        projectId: z.string(),
        customEventId: z.string().optional(),
        mode: z.enum(['events', 'profile']).optional(),
      })
    )
    .query(async ({ input: { projectId, event, customEventId, mode } }) => {
      const scopes = getChartPropertiesQueryScopes(mode);
      const profileProperties: string[] = [];
      // The picker "keys" views (packages/db/scripts/mv/picker_keys.sql) hold
      // only distinct keys, so a picker open is a primary-key-prefix read of a
      // few thousand rows. Before them, listing event keys grouped the
      // 4.9B-row values view (77-129 s unfiltered, 8-18 s per event) and
      // listing profile keys scanned 10K profile JSON blobs plus a DISTINCT
      // over 522M trait rows hidden behind a 1 h cache — which is also why a
      // new trait took up to an hour to appear.
      const usePickerViews = process.env.OP_PICKER_VIEWS_DISABLED !== '1';

      if (scopes.profileProperties) {
        if (usePickerViews) {
          const traitKeys = await chQuery<{ key: string }>(
            `SELECT key FROM ${TABLE_NAMES.profile_trait_keys} WHERE project_id = ${sqlstring.escape(projectId)} GROUP BY key ORDER BY length(key), key LIMIT 5000`,
          );
          profileProperties.push(
            ...traitKeys.map((t) => `profile.properties.${t.key}`),
          );
        } else {
          const profiles = await clix(ch, 'UTC')
            .select<Pick<IServiceProfile, 'properties'>>(['properties'])
            .from(TABLE_NAMES.profiles)
            .where('project_id', '=', projectId)
            .where('is_external', '=', true)
            .limit(10_000)
            .execute();

          profileProperties.push(
            ...new Set(
              profiles.flatMap((p) =>
                Object.keys(p.properties).map((k) => `profile.properties.${k}`)
              )
            )
          );

          // Also fetch trait keys from profile_traits table (cached)
          const traitKeys = await getProfileTraitsKeysCached(projectId);
          profileProperties.push(
            ...traitKeys.map((key) => `profile.properties.${key}`)
          );
        }
      }

      // Resolve custom event to component event names for property filtering
      let propEventNames: string[] = [];
      if (customEventId) {
        const ce = await db.customEvent.findUnique({
          where: { id: customEventId },
        });
        if (ce && Array.isArray(ce.components)) {
          propEventNames = (ce.components as { eventName: string }[]).map(
            (c) => c.eventName
          );
        }
      }
      if (propEventNames.length === 0 && event && event !== '*') {
        propEventNames = [event];
      }

      const eventProperties: string[] = [];
      if (scopes.eventProperties) {
        const query = clix(ch)
          .select<{ property_key: string; created_at: string }>([
            'distinct property_key',
            usePickerViews
              ? 'max(last_seen) as created_at'
              : 'max(created_at) as created_at',
          ])
          .from(
            usePickerViews
              ? TABLE_NAMES.event_property_keys
              : TABLE_NAMES.event_property_values_mv,
          )
          .where('project_id', '=', projectId)
          .groupBy(['property_key'])
          .orderBy('length(property_key)', 'ASC')
          .orderBy('created_at', 'DESC')
          .limit(10_000);

        if (propEventNames.length === 1) {
          query.where('name', '=', propEventNames[0]!);
        } else if (propEventNames.length > 1) {
          query.where('name', 'IN', propEventNames);
        }

        const res = await query.execute();
        eventProperties.push(
          ...res.map((item) => {
            const key = item.property_key
              .replace(/\.([0-9]+)\./g, '.*.')
              .replace(/\.([0-9]+)/g, '[*]');
            return `properties.${key}`;
          })
        );
      }

      const fixedProperties = [
        'duration',
        'revenue',
        'has_profile',
        'path',
        'origin',
        'referrer',
        'referrer_name',
        'created_at',
        'country',
        'city',
        'region',
        'os',
        'os_version',
        'browser',
        'browser_version',
        'device',
        'brand',
        'model',
        'app_name',
        'app_version',
        'app_namespace',
        'app_build',
        'profile.id',
        'profile.first_name',
        'profile.last_name',
        'profile.email',
      ];

      const properties = [
        ...eventProperties,
        ...(event === '*' || !event ? ['name'] : []),
        ...fixedProperties,
        ...profileProperties,
      ];

      return pipe(
        sort<string>((a, b) => a.length - b.length),
        uniq
      )(properties);
    }),

  values: protectedProcedure
    .input(
      z.object({
        event: z.string(),
        property: z.string(),
        projectId: z.string(),
        customEventId: z.string().optional(),
      })
    )
    .query(
      async ({
        input: { event, property, projectId, customEventId, ...input },
      }) => {
        if (property === 'has_profile') {
          return {
            values: ['true', 'false'],
          };
        }

        // Resolve custom event to its component event names
        let eventNames: string[] = [];
        if (customEventId) {
          const ce = await db.customEvent.findUnique({
            where: { id: customEventId },
          });
          if (ce && Array.isArray(ce.components)) {
            eventNames = (ce.components as { eventName: string }[]).map(
              (c) => c.eventName
            );
          }
        }
        if (eventNames.length === 0 && event && event !== '*') {
          eventNames = [event];
        }

        const values: string[] = [];

        // profile.properties.* — query profile_traits for distinct latest values.
        // Both user traits and device/geo keys (country, os, brand, ...) are dual-written
        // to profile_traits by profile_manager.go, so a single fast path serves both.
        // The inner subquery picks each profile's latest value first, then deduplicates
        // at the SQL level — flat SELECT DISTINCT with LIMIT can cut off before reaching
        // all distinct values.
        if (property.startsWith('profile.properties.')) {
          const traitKey = property
            .replace('profile.properties.', '')
            .split('.')[0];
          if (traitKey) {
            // Distinct values ever written for the key, from the picker view
            // (primary-key read) instead of argMax per profile over every row
            // of the key. Includes values a profile has since moved away
            // from; the filter itself still evaluates each profile's latest
            // value, so offering a historical value is harmless.
            const traitValues =
              process.env.OP_PICKER_VIEWS_DISABLED === '1'
                ? await chQuery<{ value: string }>(
                    `SELECT DISTINCT val as value FROM (SELECT argMax(value, updated_at) as val FROM ${TABLE_NAMES.profile_traits} WHERE project_id = ${sqlstring.escape(projectId)} AND key = ${sqlstring.escape(traitKey)} GROUP BY profile_id HAVING val != '') ORDER BY length(value), value LIMIT 1000`
                  )
                : await chQuery<{ value: string }>(
                    `SELECT value FROM ${TABLE_NAMES.profile_trait_values} WHERE project_id = ${sqlstring.escape(projectId)} AND key = ${sqlstring.escape(traitKey)} GROUP BY value ORDER BY length(value), value LIMIT 1000`
                  );
            return {
              values: traitValues.map((t) => t.value),
            };
          }
        }

        if (property.startsWith('properties.')) {
          const query = clix(ch)
            .select<{
              property_value: string;
              created_at: string;
            }>(['distinct property_value', 'max(created_at) as created_at'])
            .from(TABLE_NAMES.event_property_values_mv)
            .where('project_id', '=', projectId)
            .where('property_key', '=', property.replace(/^properties\./, ''))
            .groupBy(['property_value'])
            .orderBy('created_at', 'DESC');

          if (eventNames.length === 1) {
            query.where('name', '=', eventNames[0]!);
          } else if (eventNames.length > 1) {
            query.where('name', 'IN', eventNames);
          }

          const res = await query.execute();

          values.push(...res.map((e) => e.property_value));
        } else {
          const query = clix(ch)
            // DISTINCT already collapses the value set before the safety limit.
            // Sorting by created_at is undefined for a distinct-only result and
            // forces ClickHouse to add an unnecessary sort stage.
            .select<{ values: string[] }>([
              `distinct ${getSelectPropertyKey(property)} as values`,
            ])
            .from(TABLE_NAMES.events)
            .where('project_id', '=', projectId)
            .where('created_at', '>', clix.exp('now() - INTERVAL 30 DAY'))
            .limit(100_000);

          if (eventNames.length === 1) {
            query.where('name', '=', eventNames[0]!);
          } else if (eventNames.length > 1) {
            query.where('name', 'IN', eventNames);
          }

          if (property.startsWith('profile.')) {
            query.leftAnyJoin(
              clix(ch)
                .select<IClickhouseProfile>([])
                .from(TABLE_NAMES.profiles)
                .where('project_id', '=', projectId),
              'profile.id = profile_id',
              'profile'
            );
          }

          const events = await query.execute();

          values.push(
            ...pipe(
              (data: typeof events) => map(prop('values'), data),
              flatten,
              uniq,
              sort((a, b) => a.length - b.length)
            )(events)
          );
        }

        return {
          values,
        };
      }
    ),

  funnel: chartProcedure
    .use(guardNoCohortBreakdown('funnel', { allowFilter: true, allowBreakdown: true }))
    .use(cacher)
    .use(limitHeavy)
    .input(
      zReportInput.and(
        z.object({
          shareId: z.string().optional(),
          id: z.string().optional(),
        })
      )
    )
    .query(async ({ input, ctx }) => {
      const chartInput = ctx.report
        ? {
            ...ctx.report,
            range: input.range ?? ctx.report.range,
            startDate: input.startDate ?? ctx.report.startDate,
            endDate: input.endDate ?? ctx.report.endDate,
            interval: input.interval ?? ctx.report.interval,
          }
        : input;

      const { timezone } = await getSettingsForProject(chartInput.projectId);
      const currentPeriod = getChartStartEndDate(chartInput, timezone);
      const previousPeriod = getChartPrevStartEndDate({
        ...currentPeriod,
        range: chartInput.range,
      });

      // The canonical membership instant for this request: the CURRENT period's
      // end. Passed explicitly into both calls — letting the previous-period
      // call resolve from its own endDate would compare two different
      // populations and read the difference as behaviour change.
      const membershipAsOf =
        currentPeriod.endDate ?? formatClickhouseDate(new Date());

      const funnelBreakdownCohorts = await resolveCohortsForBreakdown(
        (chartInput as { cohortBreakdown?: { cohortIds?: string[] } })
          ?.cohortBreakdown?.cohortIds,
        chartInput.projectId,
        membershipAsOf,
      );
      const funnelCohortBuckets = funnelBreakdownCohorts.flatMap((cohort) =>
        (['in', 'not_in'] as const).map((membership) => ({
          cohort,
          membership,
          label: cohortBucketLabel(cohort.name, membership),
          // Rendered against the bare column: funnel.service decides where it
          // attaches (session semi-join vs profile predicate) by mode.
          predicate: cohortBucketPredicate(cohort, membership, null),
        })),
      );

      // One complete funnel run — both periods and, for funnel_metric, the
      // property aggregates that belong to them. Wrapped so a cohort breakdown
      // can repeat the WHOLE thing per bucket: running the funnel per bucket
      // but the property stats once would attach one population's sums to
      // another's steps.
      const runFunnelOnce = async (
        extraCohortPredicate: string | null,
        runOptions: {
          /**
           * Override the report's breakdowns. The "overall" companion run
           * passes `[]` so the same steps, filters and window are evaluated
           * once for the whole population.
           */
          breakdowns?: typeof chartInput.breakdowns;
          /** Skip the previous-period run even when the report asks for it. */
          skipPrevious?: boolean;
          skipTimingOnRawPath?: boolean;
        } = {},
      ) => {
      const breakdowns = runOptions.breakdowns ?? chartInput.breakdowns;
      const wantPrevious = chartInput.previous && !runOptions.skipPrevious;
      const [current, previous] = await Promise.all([
        funnelService.getFunnel({
          ...chartInput,
          ...currentPeriod,
          breakdowns,
          timezone,
          membershipAsOf,
          extraCohortPredicate,
          skipTimingOnRawPath: runOptions.skipTimingOnRawPath,
        }),
        wantPrevious
          ? funnelService.getFunnel({
              ...chartInput,
              ...previousPeriod,
              breakdowns,
              timezone,
              membershipAsOf,
              extraCohortPredicate,
              skipTimingOnRawPath: runOptions.skipTimingOnRawPath,
            })
          : Promise.resolve(null),
      ]);

      // Funnel Metric: compute property sums for the last step
      const funnelOptions =
        chartInput.options?.type === 'funnel' ? chartInput.options : undefined;
      const funnelMeasure = funnelOptions?.funnelMeasure ?? 'conversion_rate';
      const funnelProperty = funnelOptions?.funnelProperty;
      const needsPropertyStats =
        !!funnelProperty &&
        (chartInput.chartType === 'funnel_metric' ||
          funnelMeasure === 'property_sum' ||
          funnelMeasure === 'property_average');
      if (needsPropertyStats && funnelProperty) {
        const eventSeries = await resolveSeriesForFunnel(
          chartInput.series,
          chartInput.projectId
        );
        const allEventNames = uniq(
          eventSeries.flatMap((e: any) =>
            e.customEventComponents
              ? e.customEventComponents.map((c: any) => c.eventName)
              : [e.name]
          )
        );
        // Per period: a "First time ever" step is anchored to that period's
        // own range, the same way the funnel above restricts its entrants.
        const stepConditionsFor = (period: {
          startDate?: string | null;
          endDate?: string | null;
        }) =>
          funnelService.getFunnelConditionsWithFirstTime(
            eventSeries,
            chartInput.projectId,
            period.startDate!,
            period.endDate!
          );

        const funnelWindowUnit = funnelOptions.funnelWindowUnit ?? 'hour';
        const unitMultipliers: Record<string, number> = {
          second: 1,
          minute: 60,
          hour: 3600,
          day: 86_400,
          week: 604_800,
          month: 2_592_000,
        };
        const defaultWindowByUnit: Record<string, number> = {
          second: 86_400,
          minute: 1440,
          hour: 24,
          day: 1,
          week: 1,
          month: 1,
        };
        const funnelWindow =
          funnelOptions.funnelWindow ??
          defaultWindowByUnit[funnelWindowUnit] ??
          24;
        const funnelWindowSeconds =
          funnelWindow * (unitMultipliers[funnelWindowUnit] ?? 3600);
        const group = funnelService.getFunnelGroup(funnelOptions.funnelGroup);

        const [currentStats, previousStats] = await Promise.all([
          funnelService.getFunnelPropertyStats({
            projectId: chartInput.projectId,
            startDate: currentPeriod.startDate!,
            endDate: currentPeriod.endDate!,
            stepConditions: stepConditionsFor(currentPeriod),
            funnelWindowSeconds,
            groupBy: group,
            allEventNames,
            propertyKey: funnelProperty,
            breakdowns,
            breakdownStep: funnelOptions.breakdownStep,
            timezone,
            // The SAME predicate the funnel above ran with, not a re-resolved
            // one: a funnel_metric whose property sums covered the whole
            // population while its funnel was filtered would contradict itself.
            cohortPredicate: current.cohortPredicate,
            // Same steps ⇒ same MV eligibility decision as the funnel itself.
            eventSeries,
          }),
          previous
            ? funnelService.getFunnelPropertyStats({
                projectId: chartInput.projectId,
                startDate: previousPeriod.startDate!,
                endDate: previousPeriod.endDate!,
                stepConditions: stepConditionsFor(previousPeriod),
                funnelWindowSeconds,
                groupBy: group,
                allEventNames,
                propertyKey: funnelProperty,
                breakdowns,
                breakdownStep: funnelOptions.breakdownStep,
                timezone,
                // Previous period, same membership instant, same predicate.
                cohortPredicate: previous.cohortPredicate,
                eventSeries,
              })
            : Promise.resolve(null),
        ]);

        // Attach property aggregates to the last step of each series.
        // Property Average is ARPU-style: sum divided by step-1 users.
        attachFunnelPropertyStatsToSeries(current.data, currentStats);
        if (previous) {
          attachFunnelPropertyStatsToSeries(previous.data, previousStats);
        }
      }

        return { current, previous };
      };

      // Overall companion series. A breakdown funnel only shows one row per
      // bucket, and when the breakdown is extracted from a later step every
      // entity that dropped off before that step lands in "Not set" — so the
      // funnel's own step-to-step conversion is nowhere on screen. Run the same
      // funnel once more with no breakdown (and no cohort bucket) so the UI
      // can pin an "Overall" row above the buckets. Only when there IS a
      // breakdown; a plain funnel already is the overall.
      //
      // Computed in JS from the bucket rows this would be wrong: an entity
      // may sit in several buckets when the breakdown is taken from all
      // steps, and medians cannot be summed. One extra windowFunnel query
      // (timing skipped on the raw path) is the honest price.
      const hasPropertyBreakdown = (chartInput.breakdowns?.length ?? 0) > 0;
      const runOverall = async () => {
        if (!hasPropertyBreakdown && funnelCohortBuckets.length === 0) {
          return null;
        }
        const run = await runFunnelOnce(null, {
          breakdowns: [],
          skipPrevious: true,
          skipTimingOnRawPath: true,
        });
        return run.current.data[0] ?? null;
      };

      // Breakdown by cohort: one full funnel per bucket, `In 'X'` and
      // `Not In 'X'` per cohort. One query per bucket rather than a GROUP BY,
      // because cohorts overlap and a grouping would put each profile in
      // exactly one bucket.
      if (funnelCohortBuckets.length > 0) {
        const runs: Array<{
          bucket: (typeof funnelCohortBuckets)[number];
          result: Awaited<ReturnType<typeof runFunnelOnce>>;
        }> = new Array(funnelCohortBuckets.length);
        let cursor = 0;
        const [overall] = await Promise.all([
          runOverall(),
          ...Array.from(
            { length: Math.min(2, funnelCohortBuckets.length) },
            async () => {
              while (cursor < funnelCohortBuckets.length) {
                const index = cursor++;
                const bucket = funnelCohortBuckets[index]!;
                runs[index] = {
                  bucket,
                  result: await runFunnelOnce(bucket.predicate),
                };
              }
            },
          ),
        ]);

        // Label each bucket's series through the SAME `breakdowns` field the
        // property breakdown uses, so every funnel surface (chart, list,
        // drill-down) renders it without a special case. The series id stays
        // structural — (cohortId, membership) — so two cohorts sharing a name
        // never collapse into one series.
        const stamp = (
          series: (typeof runs)[number]['result']['current']['data'],
          bucket: (typeof funnelCohortBuckets)[number],
        ) =>
          series.map((serie) => ({
            ...serie,
            id: `${bucket.cohort.cohortId}:${bucket.membership}`,
            breakdowns: [bucket.label],
          }));

        return {
          current: runs.flatMap((run) => stamp(run.result.current.data, run.bucket)),
          previous: chartInput.previous
            ? runs.flatMap((run) =>
                run.result.previous
                  ? stamp(run.result.previous.data, run.bucket)
                  : [],
              )
            : null,
          queries: runs.flatMap((run) => [
            ...run.result.current.queries,
            ...(run.result.previous?.queries ?? []),
          ]),
          overall,
          timezone,
          membershipAsOf,
        };
      }

      const [{ current, previous }, overall] = await Promise.all([
        runFunnelOnce(null),
        runOverall(),
      ]);

      return {
        current: current.data,
        previous: previous?.data ?? null,
        queries: [...current.queries, ...(previous?.queries ?? [])],
        /**
         * The whole-population funnel for the current period, present only
         * when the report has a property or cohort breakdown. `null` otherwise
         * (the single series in `current` already is the overall).
         */
        overall,
        timezone,
        // Returned so a drill-down evaluates membership at exactly the instant
        // this response was computed at, instead of guessing from a bucket date.
        membershipAsOf,
      };
    }),

  conversion: chartProcedure
    .use(guardNoCohortBreakdown('conversion'))
    .use(cacher)
    .use(limitHeavy)
    .input(
      zReportInput.and(
        z.object({
          shareId: z.string().optional(),
          id: z.string().optional(),
        })
      )
    )
    .query(async ({ input, ctx }) => {
      const chartInput = ctx.report
        ? {
            ...ctx.report,
            range: input.range ?? ctx.report.range,
            startDate: input.startDate ?? ctx.report.startDate,
            endDate: input.endDate ?? ctx.report.endDate,
            interval: input.interval ?? ctx.report.interval,
          }
        : input;

      const { timezone } = await getSettingsForProject(chartInput.projectId);
      const currentPeriod = getChartStartEndDate(chartInput, timezone);
      const previousPeriod = getChartPrevStartEndDate({
        ...currentPeriod,
        range: chartInput.range,
      });

      const interval = chartInput.interval;

      const [current, previous] = await Promise.all([
        conversionService.getConversion({
          ...chartInput,
          ...currentPeriod,
          interval,
          timezone,
        }),
        chartInput.previous
          ? conversionService.getConversion({
              ...chartInput,
              ...previousPeriod,
              interval,
              timezone,
            })
          : Promise.resolve(null),
      ]);

      return {
        current: current.data.map((serie, sIndex) => ({
          ...serie,
          data: serie.data.map((d, dIndex) => ({
            ...d,
            previousRate: previous?.data?.[sIndex]?.data?.[dIndex]?.rate,
          })),
        })),
        previous: previous?.data ?? null,
        queries: [...current.queries, ...(previous?.queries ?? [])],
        timezone,
      };
    }),

  sankey: protectedProcedure
    .use(guardNoCohortBreakdown('sankey'))
    .use(cacher)
    .use(limitHeavy)
    .input(zReportInput)
    .query(async ({ input }) => {
      const { timezone } = await getSettingsForProject(input.projectId);
      const currentPeriod = getChartStartEndDate(input, timezone);

      // Extract sankey options
      const options = input.options;

      if (!options || options.type !== 'sankey') {
        throw new Error('Sankey options are required');
      }

      // Extract start/end events from series based on mode
      const eventSeries = onlyReportEvents(input.series);

      if (!eventSeries[0]) {
        throw new Error('Start and end events are required');
      }

      const data = await sankeyService.getSankey({
        projectId: input.projectId,
        startDate: currentPeriod.startDate,
        endDate: currentPeriod.endDate,
        steps: options.steps,
        mode: options.mode,
        startEvent: eventSeries[0],
        endEvent: eventSeries[1],
        exclude: options.exclude || [],
        include: options.include,
        timezone,
      });

      return {
        ...data,
        timezone,
      };
    }),

  chart: chartProcedure
    .use(cacher)
    .use(limitHeavy)
    .input(
      zReportInput.and(
        z.object({
          shareId: z.string().optional(),
          id: z.string().optional(),
        })
      )
    )
    .query(async ({ input, ctx }) => {
      console.log('input', input);

      const chartInput = ctx.report
        ? {
            ...ctx.report,
            range: input.range ?? ctx.report.range,
            startDate: input.startDate ?? ctx.report.startDate,
            endDate: input.endDate ?? ctx.report.endDate,
            interval: input.interval ?? ctx.report.interval,
          }
        : input;

      return withOverallSeries(chartInput, ChartEngine.execute);
    }),

  aggregate: chartProcedure
    .use(cacher)
    .use(limitHeavy)
    .input(
      zReportInput.and(
        z.object({
          shareId: z.string().optional(),
          id: z.string().optional(),
        })
      )
    )
    .query(async ({ input, ctx }) => {
      const chartInput = ctx.report
        ? {
            ...ctx.report,
            range: input.range ?? ctx.report.range,
            startDate: input.startDate ?? ctx.report.startDate,
            endDate: input.endDate ?? ctx.report.endDate,
            interval: input.interval ?? ctx.report.interval,
          }
        : input;

      return withOverallSeries(chartInput, AggregateChartEngine.execute);
    }),

  cohort: chartProcedure
    .use(guardNoCohortBreakdown('retention', { allowFilter: true, allowBreakdown: true }))
    .use(cacher)
    .use(limitHeavy)
    .input(
      z.object({
        projectId: z.string(),
        firstEvent: z.array(z.string()).default([]),
        secondEvent: z.array(z.string()).default([]),
        firstCustomEventId: z.string().optional(),
        secondCustomEventId: z.string().optional(),
        firstEventFilters: z.array(zChartEventFilter).default([]),
        secondEventFilters: z.array(zChartEventFilter).default([]),
        firstEventFirstTimeFilter: z.boolean().optional(),
        secondEventFirstTimeFilter: z.boolean().optional(),
        criteria: zCriteria.default('on_or_after'),
        metric: zRetentionMeasure.optional(),
        property: z.string().optional(),
        propertyAverageDenominatorStep: z
          .number()
          .int()
          .nonnegative()
          .optional(),
        retentionUnit: zRetentionTimeUnit.default('day'),
        topN: zRetentionTopN.default(20),
        breakdownSort: zRetentionBreakdownSort.default('profile_count_desc'),
        breakdowns: zChartBreakdowns.default([]),
        acquisitionCost: z.boolean().optional(),
        startDate: z.string().nullish(),
        endDate: z.string().nullish(),
        interval: zTimeInterval.default('day'),
        range: zRange,
        dateConfig: zDateConfig.nullish(),
        shareId: z.string().optional(),
        id: z.string().optional(),
        bypassCache: z.boolean().optional(),
        // Retention builds its own input schema, so an undeclared key is
        // silently stripped by zod and the request would succeed while the
        // caller's filter or breakdown vanished. Declared here so both are
        // seen — applied for the filter, rejected for the breakdown.
        cohortBreakdown: zCohortBreakdown.optional(),
        cohortFilters: zCohortFilters.optional(),
      })
    )
    .query(async ({ input, ctx }) => {
      const projectId = ctx.report?.projectId ?? input.projectId;

      let firstEvent = input.firstEvent;
      let secondEvent = input.secondEvent;
      let firstEventFilters: IChartEventFilter[] = input.firstEventFilters;
      let secondEventFilters: IChartEventFilter[] = input.secondEventFilters;
      let firstEventFirstTimeFilter = !!input.firstEventFirstTimeFilter;
      let secondEventFirstTimeFilter = !!input.secondEventFirstTimeFilter;
      let criteria = input.criteria;
      let retentionMetric = input.metric ?? 'unique_users';
      let retentionProperty = input.property;
      let propertyAverageDenominatorStep =
        input.propertyAverageDenominatorStep ?? 0;
      let retentionUnit = input.retentionUnit;
      let topN = input.topN;
      let breakdownSort = input.breakdownSort;
      let breakdowns: IChartBreakdown[] = input.breakdowns;
      let acquisitionCostEnabled = !!input.acquisitionCost;
      const dateRange = ctx.report
        ? (input.range ?? ctx.report.range)
        : input.range;
      const startDate = ctx.report
        ? (input.startDate ?? ctx.report.startDate)
        : input.startDate;
      const endDate = ctx.report
        ? (input.endDate ?? ctx.report.endDate)
        : input.endDate;

      // Report-level cohort filter for retention. Applied to the INITIAL (day-0)
      // population only: a cohort is a STATIC set of profile ids, so applying it
      // to the return leg as well is identical to applying it to the first leg,
      // while applying it ONLY to the return leg would filter the numerator
      // against an unfiltered denominator — a ratio whose halves describe
      // different populations.
      //
      // Resolved AFTER the effective dates above, and from `endDate` rather
      // than `input.endDate`: a saved-report request carries only {id}, so
      // reading input.endDate (or falling back to wall-clock now) would
      // evaluate membership as of a different instant than the report's data
      // and silently shift the counts. This is the canonical membership instant
      // for the whole request and is returned to the client below, so a
      // drill-down reproduces exactly this population.
      const membershipAsOf = endDate ?? formatClickhouseDate(new Date());
      const retentionFilters = await resolveCohortFilters(
        (ctx.report as { cohortFilters?: ICohortFilters } | undefined)
          ?.cohortFilters ?? input.cohortFilters,
        projectId,
        membershipAsOf,
      );
      const retentionAudiencePredicate = retentionFilters.predicate('e');

      // Breakdown by cohort: one grid per bucket, `In 'X'` and `Not In 'X'`
      // per cohort. Resolved at the same instant as the filter so a report's
      // filter and its buckets describe one population, and in the REQUESTED
      // order so the pairs stay adjacent.
      const retentionBreakdownCohorts = await resolveCohortsForBreakdown(
        (ctx.report as { cohortBreakdown?: { cohortIds?: string[] } } | undefined)
          ?.cohortBreakdown?.cohortIds ?? input.cohortBreakdown?.cohortIds,
        projectId,
        membershipAsOf,
      );
      const retentionCohortBuckets = retentionBreakdownCohorts.flatMap(
        (cohort) =>
          (['in', 'not_in'] as const).map((membership) => ({
            cohort,
            membership,
            predicate: cohortBucketPredicate(cohort, membership, 'e'),
          })),
      );
      const retentionAudienceClause = retentionAudiencePredicate
        ? `AND ${retentionAudiencePredicate}`
        : '';
      const interval = ctx.report
        ? (input.interval ?? ctx.report.interval)
        : input.interval;
      const dateConfig = ctx.report
        ? (input.dateConfig ?? (ctx.report as any).dateConfig)
        : input.dateConfig;

      // Resolved custom event WHERE clauses (include per-component filters).
      // When set, these override whereEventNameIs() in the SQL template.
      let firstEventCustomWhere: string | undefined;
      let secondEventCustomWhere: string | undefined;
      // Collect all component-level filters for profile JOIN building
      let firstComponentFilters: IChartEventFilter[] = [];
      let secondComponentFilters: IChartEventFilter[] = [];

      // Extract events from report series if shared
      if (ctx.report) {
        const retentionOptions =
          ctx.report.options?.type === 'retention'
            ? ctx.report.options
            : undefined;
        criteria = retentionOptions?.criteria ?? criteria;
        retentionMetric = retentionOptions?.metric ?? retentionMetric;
        retentionProperty = retentionOptions?.property ?? retentionProperty;
        propertyAverageDenominatorStep =
          retentionOptions?.propertyAverageDenominatorStep ??
          propertyAverageDenominatorStep;
        retentionUnit = retentionOptions?.retentionUnit ?? retentionUnit;
        topN = Math.min(
          retentionOptions?.topN ?? topN,
          MAX_RETENTION_TOP_N
        );
        breakdownSort = retentionOptions?.breakdownSort ?? breakdownSort;
        acquisitionCostEnabled =
          retentionOptions?.acquisitionCost ?? acquisitionCostEnabled;
        breakdowns = ctx.report.breakdowns;

        const firstItem = ctx.report.series[0];
        const secondItem = ctx.report.series[1];

        if (firstItem?.type === 'event') {
          // By predicate, not by position. filters[0] is not necessarily the
          // reserved event-name filter, and slicing it off dropped a real one.
          const sel = extractRetentionSelection(firstItem);
          if (sel.error) throw new Error(sel.error);
          firstEvent = sel.names;
          firstEventFilters = sel.otherFilters;
          firstEventFirstTimeFilter = !!firstItem.firstTimeFilter;
        } else if (firstItem?.type === 'custom_event') {
          const ce = await db.customEvent.findUnique({
            where: { id: firstItem.customEventId },
          });
          if (ce?.components && ce.projectId === projectId) {
            const components = ce.components as ICustomEventComponent[];
            firstEvent = components.map((c) => c.eventName);
            firstEventCustomWhere = getCustomEventWhereClause(
              components,
              projectId
            );
            firstComponentFilters = components.flatMap((c) => c.filters);
          }
          // Preserve outer series-level filters on the custom event
          firstEventFilters = firstItem.filters ?? [];
          firstEventFirstTimeFilter = !!firstItem.firstTimeFilter;
        }

        if (secondItem?.type === 'event') {
          const sel = extractRetentionSelection(secondItem);
          if (sel.error) throw new Error(sel.error);
          secondEvent = sel.names;
          secondEventFilters = sel.otherFilters;
          secondEventFirstTimeFilter = !!secondItem.firstTimeFilter;
        } else if (secondItem?.type === 'custom_event') {
          const ce = await db.customEvent.findUnique({
            where: { id: secondItem.customEventId },
          });
          if (ce?.components && ce.projectId === projectId) {
            const components = ce.components as ICustomEventComponent[];
            secondEvent = components.map((c) => c.eventName);
            secondEventCustomWhere = getCustomEventWhereClause(
              components,
              projectId
            );
            secondComponentFilters = components.flatMap((c) => c.filters);
          }
          // Preserve outer series-level filters on the custom event
          secondEventFilters = secondItem.filters ?? [];
          secondEventFirstTimeFilter = !!secondItem.firstTimeFilter;
        }
      }

      // Resolve custom events from direct input (unsaved/edit flow)
      if (firstEvent.length === 0 && input.firstCustomEventId) {
        const ce = await db.customEvent.findUnique({
          where: { id: input.firstCustomEventId },
        });
        if (ce?.components && ce.projectId === projectId) {
          const components = ce.components as ICustomEventComponent[];
          firstEvent = components.map((c) => c.eventName);
          firstEventCustomWhere = getCustomEventWhereClause(
            components,
            projectId
          );
          firstComponentFilters = components.flatMap((c) => c.filters);
        }
      }
      if (secondEvent.length === 0 && input.secondCustomEventId) {
        const ce = await db.customEvent.findUnique({
          where: { id: input.secondCustomEventId },
        });
        if (ce?.components && ce.projectId === projectId) {
          const components = ce.components as ICustomEventComponent[];
          secondEvent = components.map((c) => c.eventName);
          secondEventCustomWhere = getCustomEventWhereClause(
            components,
            projectId
          );
          secondComponentFilters = components.flatMap((c) => c.filters);
        }
      }

      if (firstEvent.length === 0 || secondEvent.length === 0) {
        throw new Error('Start and end events are required');
      }

      const { timezone } = await getSettingsForProject(projectId);
      const dates = getChartStartEndDate(
        {
          range: dateRange,
          startDate,
          endDate,
          dateConfig: dateConfig ?? undefined,
        },
        timezone
      );
      const retentionTimeUnitConfig = getRetentionTimeUnitConfig(retentionUnit);
      // One select per return interval: a range reaching back before the
      // cohort event ever fired (e.g. 'since 2023' on an event first seen in
      // 2026) built ~1,100 day columns that can only ever be empty — a 600 KB
      // response and ~44k table cells. No cohort can start before the first
      // event in range, so the return window is measured from there (plus one
      // unit of margin for week/month cohorts). Lossless: every cohort still
      // sees through the range end.
      const firstDataDay = await getFirstEventDayInRange({
        projectId,
        eventNames: firstEvent,
        startDate: utc(dates.startDate),
        endDate: utc(dates.endDate),
        timezone,
      });
      const diffStart =
        firstDataDay && firstDataDay > dates.startDate.slice(0, 10)
          ? `${firstDataDay} 00:00:00`
          : dates.startDate;
      const diffMargin = retentionUnit === 'day' && interval === 'day' ? 0 : 1;
      const diffInterval =
        {
          day: () => differenceInDays(dates.endDate, diffStart),
          week: () => differenceInWeeks(dates.endDate, diffStart),
          month: () => differenceInMonths(dates.endDate, diffStart),
        }[retentionTimeUnitConfig.diffUnit]() +
        (diffStart === dates.startDate ? 0 : diffMargin);
      const sqlInterval = retentionTimeUnitConfig.sqlInterval;
      const retentionWindowEndInterval = diffInterval + 1;

      // toStartOfWeek/toStartOfMonth need DateTime input for timezone arg.
      // When col is already a Date (e.g. event_date), cast to DateTime first.
      const toStartOfInterval = (col: string) => {
        switch (interval) {
          case 'week':
            return `toStartOfWeek(toDateTime(${col}), 0, '${timezone}')`;
          case 'month':
            return `toStartOfMonth(toDateTime(${col}), '${timezone}')`;
          default:
            return `toDate(${col}, '${timezone}')`;
        }
      };
      const cohortUnit =
        interval === 'day' || retentionUnit === 'day'
          ? 'day'
          : interval === 'week' || retentionUnit === 'week'
            ? 'week'
            : 'month';
      const toStartOfCohortInterval = (col: string) => {
        switch (cohortUnit) {
          case 'week':
            return `toStartOfWeek(toDateTime(${col}), 0, '${timezone}')`;
          case 'month':
            return `toStartOfMonth(toDateTime(${col}), '${timezone}')`;
          default:
            return `toDate(${col}, '${timezone}')`;
        }
      };

      const countCriteria =
        criteria === 'on_or_after'
          ? '>='
          : criteria === 'on_or_before'
            ? '<='
            : '=';
      const retentionPropertyExpr = getRetentionMeasurePropertyExpression(
        retentionMetric,
        retentionProperty
      );

      const countsSelect = range(0, diffInterval + 1)
        .map((index) =>
          buildRetentionMeasureIntervalSelect({
            index,
            criteria: countCriteria,
            measure: retentionMetric,
            propertyExpression: retentionPropertyExpr,
            propertyAverageDenominatorStep,
            // Roll out the empty-return correction to Brainpal only.
            excludeEmptyProfiles: projectId === 'brainrot-app',
            maturityExpression: getRetentionIntervalMaturityExpression({
              index,
              unit: retentionUnit,
              cohortExpression: 'cs.cohort_interval',
              asOfExpression: `toDate(now('${timezone}'))`,
            }),
          })
        )
        .join(',\n');
      // Same clock and same unit as the per-interval maturity flags above, so
      // a group's horizon and its cells can never disagree.
      const maturedIntervalsSelect = getRetentionMaturedIntervalsExpression({
        unit: retentionUnit,
        cohortExpression: 'cs.cohort_interval',
        asOfExpression: `toDate(now('${timezone}'))`,
      });
      // Spend is booked per whole local day, so a report showing it needs
      // cohorts on whole local days too. The legacy bounds compare timestamps
      // with Dates (= UTC midnight), shifting every window by the UTC offset;
      // reports without acquisition cost keep them unchanged.
      const exactDayBounds = acquisitionCostEnabled;
      // Exact cumulative revenue per cohort row for ROAS, from the same
      // population as the grid (breakdown, top-N, filters). Only when the
      // report measures a revenue property; ARPU cells are rounded averages.
      const roasRevenueSelect =
        acquisitionCostEnabled && retentionPropertyExpr
          ? `,\n${buildRoasRevenueSelects({
              unit: retentionUnit,
              diffInterval,
              cohortExpression: 'cs.cohort_interval',
              asOfExpression: `toDate(now('${timezone}'))`,
            })}`
          : '';
      const propertyAverageDenominatorSelect =
        retentionMetric === 'property_average' &&
        retentionPropertyExpr &&
        propertyAverageDenominatorStep > 0
          ? `,\n${range(0, diffInterval + 1)
              .map((index) => {
                const predicate = `r.x_after_cohort ${countCriteria} ${index}`;
                return `uniqExactIf(r.profile_id, ${predicate}) AS interval_${index}_denominator_count`;
              })
              .join(',\n')}`
          : '';

      // Determine which table to use: events table when any non-profile
      // filter is present (cohort_events_mv only has project_id, name,
      // created_at, profile_id, event_count — no properties/path/country/etc).
      // Profile-only filters are handled via a JOIN, so the MV suffices.
      // Custom events with component filters also need the events table.
      const needsEventsTable = (filters: IChartEventFilter[]) =>
        filters.some(
          (f) =>
            !f.name.startsWith('profile.') &&
            f.name !== 'has_profile' &&
            f.name !== 'name'
        );

      const hasEventBreakdown = breakdowns.some(
        (breakdown) => !breakdown.name.startsWith('profile.')
      );
      // An audience forces BOTH legs onto `events`.
      //
      // Retention is retained_users / active_users: the denominator comes from
      // the first leg and the NUMERATOR from the second. cohort_events_mv's
      // coverage can lag `events` badly (measured: zero MV rows for a month
      // where events held 2.8M), so drawing the denominator from complete
      // `events` while the numerator came from the MV would understate
      // retention silently, by whatever the coverage gap happens to be.
      // Both legs must come from the same table.
      // A bucket predicate is a cohort restriction like any other: it reads
      // `e.profile_id` / `e.device_id`, which cohort_events_mv does not carry,
      // and the MV's coverage lags anyway. Forgetting the buckets here would
      // send an un-filterable query to the MV.
      const hasCohortRestriction =
        Boolean(retentionAudiencePredicate) || retentionCohortBuckets.length > 0;
      const useEventsFirst =
        hasCohortRestriction ||
        hasEventBreakdown ||
        firstEventFirstTimeFilter ||
        needsEventsTable(firstEventFilters) ||
        needsEventsTable(firstComponentFilters);
      const useEventsSecond =
        hasCohortRestriction ||
        secondEventFirstTimeFilter ||
        isRetentionPropertyMeasure(retentionMetric) ||
        needsEventsTable(secondEventFilters) ||
        needsEventsTable(secondComponentFilters);
      const rawEventsTable = getRetentionRawEventsTable(acquisitionCostEnabled);
      const firstEventTable = useEventsFirst
        ? rawEventsTable
        : TABLE_NAMES.cohort_events_mv;
      const secondEventTable = useEventsSecond
        ? rawEventsTable
        : TABLE_NAMES.cohort_events_mv;

      // Build profile JOIN clause (only needed for profile.* filters)
      const buildProfileJoin = (
        filters: IChartEventFilter[],
        extraProfileFields: string[] = [],
        eventAlias?: string
      ) => {
        // profile.properties.* filters compile to a profile_traits
        // IN-subquery (getEventFiltersWhereClause) and never read the joined
        // profile, so they must not trigger `profiles FINAL`: on regain-app
        // that merge alone read ~3.5 GB and took 6-38 s per retention card
        // on the launch boards, for a join nothing referenced.
        const profileFilters = [
          ...filters
            .filter(
              (f) =>
                f.name.startsWith('profile.') &&
                getTraitBreakdownDescriptor(f.name) === null
            )
            .map((f) => f.name.replace('profile.', '')),
          ...extraProfileFields,
        ];
        if (profileFilters.length === 0) {
          return '';
        }
        const columns = uniq(profileFilters.map((f) => f.split('.')[0])).join(
          ', '
        );
        const profileId = eventAlias
          ? `${eventAlias}.profile_id`
          : 'profile_id';
        return `LEFT ANY JOIN (SELECT id, ${columns} FROM ${TABLE_NAMES.profiles} FINAL WHERE project_id = ${sqlstring.escape(projectId)}) AS profile ON profile.id = ${profileId}`;
      };

      const buildFilterWhere = (
        filters: IChartEventFilter[],
        qualifyAlias?: string
      ) => {
        if (filters.length === 0) {
          return '';
        }
        const where = getEventFiltersWhereClause(filters, projectId);
        let clauses = Object.values(where);
        if (clauses.length === 0) {
          return '';
        }
        // When trait CTEs are joined in the same scope, a bare profile_id is
        // AMBIGUOUS_IDENTIFIER — qualify the outer reference only (not the
        // profile_id inside the trait IN-subquery).
        if (qualifyAlias) {
          clauses = clauses.map((clause) =>
            clause
              .replace(
                /^profile_id (IN|NOT IN) /i,
                `${qualifyAlias}.profile_id $1 `
              )
              .replace(/^profile_id (!= |= )/i, `${qualifyAlias}.profile_id $1`)
          );
        }
        return `AND ${clauses.join(' AND ')}`;
      };

      // Every breakdown-dependent piece of the SQL template lives inside this
      // function so the same report can be compiled twice: once with the
      // report's breakdowns and once with none, for the whole-population
      // "Overall" companion (see runOverallRetention below). Table choice,
      // filters, window and metric are shared; only the b_* selects, the
      // top-N CTE and the join/group/order columns differ.
      const buildCohortQueryFor = (breakdowns: IChartBreakdown[]) => {
        // Include both outer series filters AND component-level filters for profile JOINs
        const traitBreakdownDescriptors = Array.from(
          new Map(
            breakdowns
              .map((breakdown) => getTraitBreakdownDescriptor(breakdown.name))
              .filter(Boolean)
              .map((descriptor) => [descriptor!.key, descriptor!])
          ).values()
        );
        const scalarProfileBreakdownFields = breakdowns
          .filter(
            (breakdown) =>
              breakdown.name.startsWith('profile.') &&
              getTraitBreakdownDescriptor(breakdown.name) === null
          )
          .map((breakdown) => breakdown.name.replace('profile.', ''));
        const traitBreakdownCtes = traitBreakdownDescriptors
          .map(
            (descriptor) =>
              `${descriptor.cteName} AS (SELECT profile_id, argMax(value, updated_at) AS value FROM ${TABLE_NAMES.profile_traits} WHERE project_id = ${sqlstring.escape(projectId)} AND key = ${sqlstring.escape(descriptor.key)} GROUP BY profile_id),`
          )
          .join('\n');
        const traitBreakdownJoins = traitBreakdownDescriptors
          .map(
            (descriptor) =>
              `LEFT ANY JOIN ${descriptor.cteName} ON ${descriptor.cteName}.profile_id = e.profile_id`
          )
          .join('\n');
        const getRetentionBreakdownExpression = (name: string) => {
          const descriptor = getTraitBreakdownDescriptor(name);
          return descriptor ? descriptor.column : getSelectPropertyKey(name);
        };
        const breakdownAliases = breakdowns.map((_, index) => `b_${index}`);
        const normalizedBreakdownExpressions = breakdowns.map(
          (breakdown) =>
            `coalesce(nullIf(toString(${getRetentionBreakdownExpression(breakdown.name)}), ''), '(not set)')`
        );
        const breakdownSelects = buildRetentionBreakdownSelects(
          normalizedBreakdownExpressions
        );

        const firstEventJoin = [
          buildProfileJoin(
            [...firstEventFilters, ...firstComponentFilters],
            scalarProfileBreakdownFields,
            'e'
          ),
          traitBreakdownJoins,
        ]
          .filter(Boolean)
          .join('\n');
        const firstEventWhere = buildFilterWhere(
          firstEventFilters,
          traitBreakdownDescriptors.length > 0 ? 'e' : undefined
        );
        const secondEventJoin = buildProfileJoin([
          ...secondEventFilters,
          ...secondComponentFilters,
        ]);
        const secondEventWhere = buildFilterWhere(secondEventFilters);

        // cohort_events_mv pre-filters to identified users (profile_id != device_id).
        // When falling back to the raw events table, replicate that condition.
        const firstIdentifiedFilter = useEventsFirst
          ? 'AND e.profile_id != e.device_id'
          : '';
        const secondIdentifiedFilter = useEventsSecond
          ? 'AND profile_id != device_id'
          : '';

        // For custom events, use the pre-built WHERE clause (includes component filters).
        // For regular events, use whereEventNameIs() + separate filter clause.
        // Outer series-level filters (firstEventWhere) are always applied on top.
        const firstWhereClause = firstEventCustomWhere
          ? `${firstEventCustomWhere}`
          : `${getConcreteEventNameWhereClause(firstEvent)}`;
        const firstFilterClause = firstEventWhere;

        const secondWhereClause = secondEventCustomWhere
          ? `${secondEventCustomWhere}`
          : `${getRetentionReturnEventWhereClause(secondEvent)}`;
        const secondFilterClause = secondEventWhere;

        const bounds = getRetentionDateBounds({
          startDate: utc(dates.startDate),
          endDate: utc(dates.endDate),
          timezone,
          exactDays: exactDayBounds,
          windowInterval: `INTERVAL ${retentionWindowEndInterval} ${sqlInterval}`,
        });
        const firstTimeStartExpression = bounds.firstTimeStart;
        const firstTimeEndExpression = bounds.firstTimeEnd;
        const secondTimeEndExpression = bounds.secondTimeEnd;
        const firstEventFirstTimeCte = firstEventFirstTimeFilter
          ? `first_event_first_time AS (${buildRetentionFirstTimeCteSql({
              projectId,
              eventPredicate: firstWhereClause,
              startExpression: firstTimeStartExpression,
              endExpression: firstTimeEndExpression,
              table: rawEventsTable,
            })}),`
          : '';
        const secondEventFirstTimeCte = secondEventFirstTimeFilter
          ? `second_event_first_time AS (${buildRetentionFirstTimeCteSql({
              projectId,
              eventPredicate: secondWhereClause,
              startExpression: firstTimeStartExpression,
              endExpression: secondTimeEndExpression,
              table: rawEventsTable,
            })}),`
          : '';
        const firstEventFirstTimeJoin = firstEventFirstTimeFilter
          ? 'INNER JOIN first_event_first_time AS first_ft ON first_ft.ft_profile_id = e.profile_id AND first_ft.first_created_at = e.created_at'
          : '';
        const secondEventFirstTimeJoin = secondEventFirstTimeFilter
          ? 'INNER JOIN second_event_first_time AS second_ft ON second_ft.ft_profile_id = profile_id AND second_ft.first_created_at = created_at'
          : '';

        const breakdownSelectClause = breakdownSelects.length
          ? `,\n            ${breakdownSelects.join(',\n            ')}`
          : '';
        // One row per (user, cohort interval), with or without breakdowns.
        // Without this GROUP BY a user with N start events in the same
        // interval (e.g. 3 "Install: Attributed" in September) joins every
        // return event N times, so property_sum / property_average counted
        // their revenue N times while the distinct-user counts stayed right.
        const cohortUsersGroupBy = 'GROUP BY userID, project_id, cohort_interval';
        const cohortIntervalSelect = toStartOfCohortInterval('e.created_at');
        const displayIntervalSelect = breakdownSelects.length
          ? `any(${toStartOfInterval(cohortIntervalSelect)})`
          : `any(${toStartOfInterval('e.created_at')})`;
        const topBreakdownsCtes = breakdownAliases.length
          ? `top_breakdowns AS (
            SELECT ${breakdownAliases.join(', ')}, count() AS breakdown_users
            FROM cohort_users
            GROUP BY ${breakdownAliases.join(', ')}
            ORDER BY breakdown_users DESC
            LIMIT ${topN}
          ),
          limited_cohort_users AS (
            SELECT cu.*
            FROM cohort_users AS cu
            INNER JOIN top_breakdowns AS tb ON ${breakdownAliases
              .map((alias) => `cu.${alias} = tb.${alias}`)
              .join(' AND ')}
          ),`
          : '';
        const cohortUsersSource = breakdownAliases.length
          ? 'limited_cohort_users'
          : 'cohort_users';
        const breakdownColumns = breakdownAliases.length
          ? `, ${breakdownAliases.join(', ')}`
          : '';
        const breakdownColumnsFromFirst = breakdownAliases.length
          ? `, ${breakdownAliases.map((alias) => `f.${alias}`).join(', ')}`
          : '';
        const breakdownColumnsFromCohortSizes = breakdownAliases.length
          ? `, ${breakdownAliases.map((alias) => `cs.${alias}`).join(', ')}`
          : '';
        const breakdownJoin = breakdownAliases.length
          ? ` AND ${breakdownAliases
              .map((alias) => `cs.${alias} = r.${alias}`)
              .join(' AND ')}`
          : '';
        const breakdownOrder = breakdownAliases.length
          ? `, ${breakdownAliases.map((alias) => `cs.${alias}`).join(', ')}`
          : '';

        // The day-0 cohort restriction is the ONLY thing that varies between
        // bucket runs, so the template becomes a function of it. With no
        // breakdown this is called exactly once with the report filter's own
        // clause, producing the same SQL as before.
        const buildCohortQuery = (dayZeroClause: string) => `
          WITH
          ${traitBreakdownCtes}
          ${firstEventFirstTimeCte}
          ${secondEventFirstTimeCte}
          cohort_users AS (
            SELECT
              e.profile_id AS userID,
              e.project_id,
              ${displayIntervalSelect} AS display_interval,
              ${cohortIntervalSelect} AS cohort_interval
              ${breakdownSelectClause}
            FROM ${firstEventTable} AS e
            ${firstEventJoin}
            ${firstEventFirstTimeJoin}
            WHERE ${firstWhereClause}
              AND e.project_id = ${sqlstring.escape(projectId)}
              AND ${bounds.cohortWindow('e.created_at')}
              ${firstIdentifiedFilter}
              ${firstFilterClause}
              ${dayZeroClause}
            ${cohortUsersGroupBy}
          ),
          ${topBreakdownsCtes}
          last_event AS
          (
              SELECT
                  profile_id,
                  project_id,
                  toDate(created_at, '${timezone}') AS event_date
                  ${retentionPropertyExpr ? `, ${retentionPropertyExpr} AS retention_property_value` : ''}
              FROM ${secondEventTable}
              ${secondEventJoin}
              ${secondEventFirstTimeJoin}
              WHERE ${secondWhereClause}
              AND project_id = ${sqlstring.escape(projectId)}
              AND ${bounds.returnWindow('created_at')}
              ${secondIdentifiedFilter}
              ${secondFilterClause}
          ),
          retention_matrix AS
          (
            SELECT
                f.cohort_interval,
                l.profile_id,
                ${breakdownColumnsFromFirst.replace(/^, /, '')}${breakdownColumnsFromFirst ? ',' : ''}
                ${retentionPropertyExpr ? 'l.retention_property_value,' : ''}
                ${getRetentionElapsedIntervalExpression(
                  retentionUnit,
                  'f.cohort_interval',
                  'l.event_date'
                )} AS x_after_cohort
            FROM ${cohortUsersSource} AS f
            INNER JOIN last_event AS l ON f.userID = l.profile_id
            WHERE (l.event_date >= f.cohort_interval)
            AND (l.event_date < (f.cohort_interval + INTERVAL ${retentionWindowEndInterval} ${sqlInterval}))
          ),
          cohort_sizes AS (
            SELECT
              cohort_interval,
              any(display_interval) AS display_interval,
              COUNT(DISTINCT userID) AS total_first_event_count
              ${breakdownColumns}
            FROM ${cohortUsersSource}
            GROUP BY cohort_interval${breakdownColumns}
          )
          SELECT
            cs.display_interval,
            cs.cohort_interval,
            cs.total_first_event_count,
            ${maturedIntervalsSelect} AS matured_intervals,
            ${breakdownColumnsFromCohortSizes.replace(/^, /, '')}${breakdownColumnsFromCohortSizes ? ',' : ''}
            ${countsSelect}
            ${propertyAverageDenominatorSelect}
            ${roasRevenueSelect}
          FROM cohort_sizes cs
          LEFT JOIN retention_matrix r ON cs.cohort_interval = r.cohort_interval${breakdownJoin}
          GROUP BY cs.display_interval, cs.cohort_interval, cs.total_first_event_count${breakdownColumnsFromCohortSizes}
          ORDER BY cs.cohort_interval ASC${breakdownOrder}
        `;
        return buildCohortQuery;
      };
      const buildCohortQuery = buildCohortQueryFor(breakdowns);

      const runRetention = async (
        dayZeroClause: string,
        build: (dayZeroClause: string) => string = buildCohortQuery,
      ) => {
        const query = build(dayZeroClause);
        const rows = await chQuery<{
          display_interval?: string;
          cohort_interval: string;
          total_first_event_count: number;
          [key: string]: any;
        }>(query, getRetentionQuerySettings(query));
        return {
          query,
          data: processCohortData(
            rows,
            diffInterval,
            dates.startDate,
            dates.endDate,
            interval,
            retentionUnit,
            retentionMetric,
            breakdownSort
          ),
        };
      };

      // Breakdown by cohort: one full retention run per bucket. Each bucket is
      // its OWN query rather than a GROUP BY, because cohorts overlap — a
      // grouping would assign each profile to one bucket and silently drop
      // overlapping members from the rest.
      //
      // Bounded concurrency: retention is an expensive query and a 2-cohort
      // breakdown is already 4 of them.
      // Whole-population companion. With a breakdown every row on screen is
      // one bucket (or the top-N of them), so the report's own retention curve
      // — the number the buckets are read against — is nowhere. Re-run with no
      // breakdown and no cohort bucket, keeping the report filter. Returned as
      // a separate `overall` field, never mixed into `data`/`buckets`: colours
      // and grouping there are positional.
      const runOverallRetention = async () => {
        if (breakdowns.length === 0 && retentionCohortBuckets.length === 0) {
          return null;
        }
        const run = await runRetention(
          retentionAudienceClause,
          buildCohortQueryFor([]),
        );
        return { data: run.data, query: run.query };
      };

      // Spend / CPI beside each cohort (see chart-acquisition-cost.ts). Loaded
      // once per request; a missing or unreachable spend table degrades to no
      // columns rather than failing the report.
      const loadAcquisitionSpend = async () => {
        if (!acquisitionCostEnabled) return null;
        const startDay = spendWindowStart(dates.startDate, interval);
        const end = new Date(`${dates.endDate.slice(0, 10)}T00:00:00Z`);
        if (dates.endDate.slice(11, 19) === '00:00:00') {
          end.setUTCDate(end.getUTCDate() - 1);
        }
        const endDay = end.toISOString().slice(0, 10);
        const attribution = findAttributionBreakdown(
          breakdowns.map((b) => b.name)
        );
        // Campaign names (from the breakdown or a cohort filter) resolve to
        // ids, so renamed campaigns still match their spend.
        const nameKeys = uniq(
          [
            attribution?.kind === 'campaign_name' ? attribution.key : null,
            ...firstEventFilters.map((f) => {
              const a = findAttributionBreakdown([f.name]);
              return a?.kind === 'campaign_name' ? a.key : null;
            }),
          ].filter((k): k is string => Boolean(k))
        );
        try {
          const [spend, osCounts, nameRows, trackingDaily, externalInstalls, storeRevenue] = await Promise.all([
            chQuery<SpendRow>(buildSpendQuery({ projectId, startDay, endDay })),
            chQuery<{ os: string; events: number }>(
              buildCohortOsQuery({
                projectId,
                eventNames: firstEvent,
                startDay,
                endDay,
                timezone,
                table: rawEventsTable,
              })
            ),
            Promise.all(
              nameKeys.map((key) =>
                chQuery<{ name: string; ids: string[] }>(
                  buildCampaignNameMapQuery({ projectId, key })
                )
              )
            ).then((lists) => lists.flat()),
            chQuery<{ day: string; events: number }>(
              buildTrackingDailyQuery({ projectId, eventNames: firstEvent })
            ),
            // Play Console installs exist only where they were imported.
            chQuery<{ day: string; installs: number }>(
              buildExternalInstallsQuery({ projectId, startDay, endDay })
            ).catch(() => []),
            // Store-reported revenue exists only for projects that sync it.
            chQuery<{ day: string; revenue: number; estimated: number }>(
              buildStoreRevenueQuery({ projectId, startDay, endDay })
            ).catch(() => []),
          ]);
          const today = new Intl.DateTimeFormat('en-CA', {
            timeZone: timezone,
          }).format(new Date());
          const campaignNameToIds = new Map(
            nameRows.map((r) => [r.name, r.ids])
          );
          // A cohort filtered to e.g. Google installs is charged Google spend.
          const spendFilter = buildSpendFilter(
            firstEventFilters,
            campaignNameToIds
          );
          const osSpend = spendForCohortOs(spend, osCounts).filter(
            spendFilter.allows
          );
          const trackingStart = findTrackingStart(trackingDaily, projectId);
          // Before tracking there is no cohort revenue; show what was booked
          // in each period instead (revenue property measures only, and only
          // unfiltered — booked revenue cannot be split by cohort filters).
          const propertyKey = retentionProperty?.startsWith('properties.')
            ? retentionProperty.slice('properties.'.length)
            : null;
          const bookedRevenue =
            trackingStart &&
            propertyKey &&
            startDay < trackingStart &&
            spendFilter.applied.length === 0
              ? await chQuery<{ day: string; revenue: number }>(
                  buildBookedRevenueQuery({
                    projectId,
                    eventNames: secondEvent,
                    propertyKey,
                    startDay,
                    endDayExclusive: trackingStart,
                    timezone,
                    table: rawEventsTable,
                  })
                )
              : [];
          return {
            spend: osSpend,
            spendFilter,
            pendingToday:
              endDay >= today ? spendPendingToday(osSpend, today) : [],
            trackingStart,
            bookedRevenue,
            // Play installs cannot be narrowed by a spend filter: unfiltered only.
            externalInstalls:
              spendFilter.applied.length > 0 ? [] : externalInstalls,
            // Store revenue is period-booked, not cohort-filterable: unfiltered only.
            storeRevenue: spendFilter.applied.length > 0 ? [] : storeRevenue,
            attribution,
            campaignNameToIds,
          };
        } catch (error) {
          console.error('[retention] acquisition cost spend load failed', error);
          return null;
        }
      };
      type CohortRows = Awaited<ReturnType<typeof runRetention>>['data'];
      const withAcquisitionCost = (
        loaded: Awaited<ReturnType<typeof loadAcquisitionSpend>>,
        rows: CohortRows,
        options: { blended: boolean; overallRows?: CohortRows | null }
      ) => {
        if (!loaded) return { rows, attributedSpend: 0 };
        // Filtered to unpaid traffic only (e.g. utm_source is google-play):
        // there is no acquisition cost to show.
        if (loaded.spendFilter.unpaidOnly) {
          return {
            rows: rows.map((row) => ({
              ...row,
              spend: null,
              cpi: null,
              roas: null,
            })),
            attributedSpend: 0,
          };
        }
        return attachAcquisitionCost(rows, loaded.spend, {
          interval,
          attribution: options.blended ? null : loaded.attribution,
          campaignNameToIds: loaded.campaignNameToIds,
          overallSums: options.overallRows
            ? cohortSizesByInterval(options.overallRows)
            : undefined,
          overallDailySums: options.overallRows
            ? cohortSizesByInterval(
                options.overallRows.flatMap((row) => row.revenueCohorts ?? [])
              )
            : undefined,
          coverageFrom: ATTRIBUTION_COVERAGE_FROM[projectId] ?? {},
          trackingStart: loaded.trackingStart,
          externalInstalls: loaded.externalInstalls,
          storeRevenue: loaded.storeRevenue,
          bookedRevenue: loaded.bookedRevenue,
        });
      };
      const acquisitionSummary = (
        loaded: Awaited<ReturnType<typeof loadAcquisitionSpend>>,
        attributedSpend: number,
        blended: boolean
      ): AcquisitionCostSummary | null =>
        loaded
          ? {
              mode:
                blended || !loaded.attribution
                  ? 'blended'
                  : loaded.attribution.kind,
              breakdown:
                blended || !loaded.attribution
                  ? null
                  : (breakdowns[loaded.attribution.index]?.name ?? null),
              totalSpend: totalPaidSpend(loaded.spend),
              attributedSpend,
              currency: 'INR',
              roasAvailable: Boolean(retentionPropertyExpr),
              storeRevenueAvailable:
                loaded.storeRevenue.length > 0 &&
                (blended || !loaded.attribution),
              roasMaxDay: retentionUnit === 'day' ? diffInterval : 0,
              coverageFrom:
                blended || !loaded.attribution
                  ? {}
                  : (ATTRIBUTION_COVERAGE_FROM[projectId] ?? {}),
              spendPendingToday: loaded.pendingToday,
              trackingStart: loaded.trackingStart,
              spendFilters: {
                applied: loaded.spendFilter.applied,
                ignored: loaded.spendFilter.ignored,
              },
            }
          : null;

      if (retentionCohortBuckets.length > 0) {
        const results: Array<{
          cohortId: string;
          membership: 'in' | 'not_in';
          label: string;
          data: Awaited<ReturnType<typeof runRetention>>['data'];
          query: string;
        }> = new Array(retentionCohortBuckets.length);
        let cursor = 0;
        const [overall, acquisition] = await Promise.all([
          runOverallRetention(),
          loadAcquisitionSpend(),
          ...Array.from(
            { length: Math.min(2, retentionCohortBuckets.length) },
            async () => {
              while (cursor < retentionCohortBuckets.length) {
                const index = cursor++;
                const bucket = retentionCohortBuckets[index]!;
                // The bucket ANDs onto the report filter — a filtered report
                // splits the population it already narrowed, it does not
                // escape it.
                const clause = [retentionAudiencePredicate, bucket.predicate]
                  .filter(Boolean)
                  .join(' AND ');
                const run = await runRetention(`AND ${clause}`);
                results[index] = {
                  // Identity is (cohortId, membership) — assigned here in JS,
                  // never read back out of the result, so two cohorts sharing a
                  // name stay distinct and the two polarities never collapse.
                  cohortId: bucket.cohort.cohortId,
                  membership: bucket.membership,
                  label: cohortBucketLabel(bucket.cohort.name, bucket.membership),
                  data: run.data,
                  query: run.query,
                };
              }
            },
          ),
        ]);

        // Cohort buckets are audiences, not acquisition channels: every bucket
        // reads the blended CPI, shared against the whole population.
        let bucketSpend = 0;
        const costedResults = results.map((result) => {
          const costed = withAcquisitionCost(acquisition, result.data, {
            blended: true,
            overallRows: overall?.data,
          });
          bucketSpend += costed.attributedSpend;
          return { ...result, data: costed.rows };
        });
        const costedOverall = overall
          ? withAcquisitionCost(acquisition, overall.data, { blended: true })
          : null;

        return {
          // Deliberately EMPTY when buckets are present. Mirroring the first
          // bucket here made an empty `In 'X'` look like an empty report and
          // hid a populated `Not In 'X'`; worse, any consumer that forgot to
          // read `buckets` would render one bucket's numbers as if they were
          // the whole report. With no legacy consumers left, the honest shape
          // is to make `buckets` the only answer.
          data: [] as (typeof costedResults)[number]['data'],
          buckets: costedResults,
          queries: [
            ...results.map((r) => r.query),
            ...(overall ? [overall.query] : []),
          ],
          overall: costedOverall?.rows ?? null,
          acquisitionCost: acquisitionSummary(
            acquisition,
            costedOverall?.attributedSpend ?? bucketSpend,
            true
          ),
          timezone,
          membershipAsOf,
        };
      }

      const [single, overall, acquisition] = await Promise.all([
        runRetention(retentionAudienceClause),
        runOverallRetention(),
        loadAcquisitionSpend(),
      ]);
      const costedSingle = withAcquisitionCost(acquisition, single.data, {
        blended: false,
        overallRows: overall?.data,
      });
      const costedOverall = overall
        ? withAcquisitionCost(acquisition, overall.data, { blended: true })
        : null;

      return {
        data: costedSingle.rows,
        queries: [single.query, ...(overall ? [overall.query] : [])],
        /**
         * Whole-population retention for the same report, present only when a
         * property or cohort breakdown is set; `null` otherwise (then `data`
         * already is the overall).
         */
        overall: costedOverall?.rows ?? null,
        /**
         * Spend matched to the rows, present when the report enables
         * acquisition cost. Rows then carry `spend` / `cpi` (INR).
         */
        acquisitionCost: acquisitionSummary(
          acquisition,
          costedSingle.attributedSpend,
          false
        ),
        timezone,
        // The instant membership was evaluated at, returned for the same reason
        // the chart path returns it: a drill-down must reproduce this exact
        // population rather than re-deriving an instant of its own.
        membershipAsOf,
      };
    }),

  getProfiles: protectedProcedure
    .input(
      z.object({
        projectId: z.string(),
        date: z.string().describe('The date for the data point (ISO string)'),
        interval: zTimeInterval.default('day'),
        series: zChartSeries,
        breakdowns: z.record(z.string(), z.string()).optional(),
        // Cohort restrictions must travel with the drill-down. Without them a
        // cohort-filtered chart's "View Users" returns the UNFILTERED
        // population — the numbers on screen and the people behind them would
        // disagree, silently.
        cohortFilters: zCohortFilters.optional(),
        cohortId: z.string().optional(),
        cohortMembership: z.enum(['in', 'not_in']).optional(),
        // The instant cohort membership is evaluated at: the canonical instant
        // the chart itself reported, echoed back here. REQUIRED whenever a
        // cohort restriction travels with the drill-down — deriving it from the
        // clicked bucket's date would evaluate membership as of some historical
        // day, so for any cohort whose membership changed since then the
        // displayed count and the listed profiles are different populations.
        // A relative-range report makes this routine, not exotic: its endDate
        // is not even present on the client.
        membershipAsOf: z.string().optional(),
      })
    )
    .query(async ({ input }) => {
      const { timezone } = await getSettingsForProject(input.projectId);
      const { projectId, date, series } = input;
      const limit = 100;
      const serie = series[0];

      if (!serie) {
        throw new Error('Series not found');
      }

      if (serie.type !== 'event') {
        throw new Error('Series must be an event');
      }

      // Build the date range for the specific interval bucket
      const dateObj = new Date(date);
      // Build query to get unique profile_ids for this time bucket
      const { sb, getSql } = createSqlBuilder();

      sb.select.profile_id = 'DISTINCT profile_id';
      sb.where = getEventFiltersWhereClause(serie.filters, projectId);
      sb.where.projectId = `project_id = ${sqlstring.escape(projectId)}`;
      sb.where.dateRange = `${clix.toStartOf('created_at', input.interval)} = ${clix.toDate(sqlstring.escape(formatClickhouseDate(dateObj)), input.interval)}`;
      if (serie.name !== '*') {
        sb.where.eventName = `name = ${sqlstring.escape(serie.name)}`;
      }

      // Collect profile fields from filters and breakdowns
      const profileFields = [
        ...serie.filters
          .filter((f) => f.name.startsWith('profile.'))
          .map((f) => f.name.replace('profile.', '')),
        ...(input.breakdowns
          ? Object.keys(input.breakdowns)
              .filter((key) => key.startsWith('profile.'))
              .map((key) => key.replace('profile.', ''))
          : []),
      ];

      if (profileFields.length > 0) {
        // Extract top-level field names and select only what's needed
        const fieldsToSelect = uniq(
          profileFields.map((f) => f.split('.')[0])
        ).join(', ');
        sb.joins.profiles = `LEFT ANY JOIN (SELECT id, ${fieldsToSelect} FROM ${TABLE_NAMES.profiles} FINAL WHERE project_id = ${sqlstring.escape(projectId)}) as profile on profile.id = profile_id`;
      }

      if (input.breakdowns) {
        Object.entries(input.breakdowns).forEach(([key, value]) => {
          // Transform property keys (e.g., properties.method -> properties['method'])
          const propertyKey = getSelectPropertyKey(key);
          sb.where[`breakdown_${key}`] =
            `${propertyKey} = ${sqlstring.escape(value)}`;
        });
      }

      // Re-apply the report's cohort restriction, at the SAME instant the chart
      // used, so the drill-down lists exactly the people behind the number that
      // was clicked: the report's filter rows AND the breakdown bucket's
      // polarity.
      //
      // No bucket-date fallback. If a cohort restriction is present, the caller
      // must say which instant it was evaluated at; guessing produces a
      // different population than the chart showed and nothing on screen says
      // so. Absent any restriction the value is unused.
      const hasCohortRestriction =
        (input.cohortFilters ?? []).some(
          (row) => (row?.cohortIds?.length ?? 0) > 0,
        ) || Boolean(input.cohortId);
      if (hasCohortRestriction && !input.membershipAsOf) {
        throw new Error(
          'membershipAsOf is required when a cohort restriction is applied — it must be the instant the chart resolved membership at.',
        );
      }
      const cohortAsOf =
        input.membershipAsOf ?? formatClickhouseDate(dateObj).slice(0, 10);
      const drillReportFilter = await resolveCohortFilters(
        input.cohortFilters,
        projectId,
        cohortAsOf,
      );
      const cohortPredicates = [drillReportFilter.predicate(null)].filter(
        Boolean,
      ) as string[];

      if (input.cohortId) {
        const bucket = await resolveCohortsForBreakdown(
          [input.cohortId],
          projectId,
          cohortAsOf,
        );
        if (bucket[0]) {
          cohortPredicates.push(
            cohortBucketPredicate(
              bucket[0],
              input.cohortMembership ?? 'in',
              null,
            ),
          );
        }
      }

      cohortPredicates.forEach((predicate, index) => {
        sb.where[`cohort_${index}`] = predicate;
      });

      // Get unique profile IDs
      const profileIds = await chQuery<{ profile_id: string }>(getSql());
      if (profileIds.length === 0) {
        return [];
      }

      // Fetch profile details in batches to avoid exceeding ClickHouse max_query_size
      const ids = profileIds.map((p) => p.profile_id).filter(Boolean);
      const BATCH_SIZE = 200;
      const profiles = [];
      for (let i = 0; i < ids.length; i += BATCH_SIZE) {
        const batch = ids.slice(i, i + BATCH_SIZE);
        const batchProfiles = await getProfilesCached(batch, projectId);
        profiles.push(...batchProfiles);
      }

      return profiles;
    }),

  getFunnelProfiles: protectedProcedure
    .input(
      z.object({
        projectId: z.string(),
        startDate: z.string().nullish(),
        endDate: z.string().nullish(),
        series: zChartSeries,
        stepIndex: z.number().describe('0-based index of the funnel step'),
        showDropoffs: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            'If true, show users who dropped off at this step. If false, show users who completed at least this step.'
          ),
        funnelWindow: z.number().optional(),
        funnelWindowUnit: z
          .enum(['second', 'minute', 'hour', 'day', 'week', 'month'])
          .optional(),
        funnelGroup: z.string().optional(),
        breakdowns: z.array(z.object({ name: z.string() })).optional(),
        breakdownValues: z.array(z.string()).optional(),
        breakdownStep: z.number().optional(),
        range: zRange,
        dateConfig: zDateConfig.nullish(),
        // The funnel's cohort restriction must travel with the drill-down.
        // Without it, clicking a step on a cohort-filtered funnel — or on one
        // of its In / Not In buckets — lists the UNFILTERED population while
        // the number that was clicked came from the filtered one.
        cohortFilters: zCohortFilters.optional(),
        cohortId: z.string().optional(),
        cohortMembership: z.enum(['in', 'not_in']).optional(),
        // The instant the funnel resolved membership at, echoed back. Required
        // whenever a cohort restriction is present: deriving one here would
        // evaluate a different population than the funnel displayed.
        membershipAsOf: z.string().optional(),
      })
    )
    .query(async ({ input }) => {
      const { timezone } = await getSettingsForProject(input.projectId);
      const {
        projectId,
        series,
        stepIndex,
        showDropoffs = false,
        funnelWindow,
        funnelGroup,
      } = input;

      const { startDate, endDate } = getChartStartEndDate(input, timezone);

      // stepIndex is 0-based, but level is 1-based, so we need level >= stepIndex + 1
      const targetLevel = stepIndex + 1;

      const eventSeries = await resolveSeriesForFunnel(series, projectId);

      if (eventSeries.length === 0) {
        throw new Error('At least one event series is required');
      }

      const funnelWindowUnit = input.funnelWindowUnit ?? 'hour';
      const unitMultipliers: Record<string, number> = {
        second: 1,
        minute: 60,
        hour: 3600,
        day: 86_400,
        week: 604_800,
        month: 2_592_000,
      };
      const funnelWindowSeconds =
        (funnelWindow || 24) * (unitMultipliers[funnelWindowUnit] ?? 3600);
      const funnelWindowMilliseconds = funnelWindowSeconds * 1000;

      // Get the grouping strategy (profile_id or session_id)
      const group = funnelService.getFunnelGroup(funnelGroup);

      // Build breakdown selects if filtering by breakdown values.
      // Use the same expression builder as the funnel chart to handle
      // both event properties and profile.* breakdowns correctly.
      // When breakdownStep is set, use argMaxIf to extract from that step
      // (matching how the chart derives breakdown labels).
      const breakdownDims = input.breakdowns ?? [];
      const breakdownVals = input.breakdownValues;
      const breakdownStepIdx = input.breakdownStep;
      const stepConditions = funnelService.getFunnelConditions(
        eventSeries,
        projectId
      );

      // Collect profile-trait breakdown descriptors so buildFunnelCte can
      // register the per-trait CTEs + LEFT ANY JOIN. This mirrors the
      // service's own getFunnel path and replaces the old correlated
      // subquery helper (`getTraitBreakdownExpression`), which resolved
      // `t.profile_id = profile_id` as `t.profile_id = t.profile_id`
      // (unqualified inner-scope reference) and returned a global scalar
      // instead of a per-profile value — so the View Users drawer would
      // bucket every user into the same trait value for trait breakdowns.
      const traitDescriptors = new Map<string, TraitBreakdown>();
      for (const b of breakdownDims) {
        const desc = getTraitBreakdownDescriptor(b.name);
        if (desc && !traitDescriptors.has(desc.key)) {
          traitDescriptors.set(desc.key, desc);
        }
      }

      // Helper: return the SQL expression for a breakdown column. Trait
      // breakdowns use the fully-qualified CTE column (`trait_<key>.value`),
      // matching what buildFunnelCte injects via traitDescriptors. Non-trait
      // breakdowns fall through to the event-property expression builder.
      const breakdownExpr = (name: string): string => {
        const desc = getTraitBreakdownDescriptor(name);
        if (desc && traitDescriptors.has(desc.key)) {
          return desc.column;
        }
        return getSelectPropertyKey(name);
      };

      // Pre-compute profile-join signals before building breakdownSelects,
      // so the argMaxIf qualification trigger can account for the
      // `profiles FINAL` join that may be attached a few lines below.
      // Trait-backed profile.properties.* filters and breakdowns BOTH
      // resolve through profile_traits (filters via `profile_id IN
      // (SELECT ...)` subqueries, breakdowns via the trait CTE +
      // LEFT ANY JOIN), so neither should trigger the profiles FINAL
      // join. Mirrors FunnelService.getFunnel.
      const profileFiltersRaw = funnelService.getProfileFilters(eventSeries);
      const profileFilters = profileFiltersRaw.filter(
        (f) => getTraitBreakdownDescriptor(`profile.${f}`) === null
      );
      const breakdownProfileFields = breakdownDims
        .filter(
          (b) =>
            b.name.startsWith('profile.') &&
            getTraitBreakdownDescriptor(b.name) === null
        )
        .map((b) => b.name.replace('profile.', ''));
      const allProfileFields = [...profileFilters, ...breakdownProfileFields];
      const anyFilterOnProfile = profileFilters.length > 0;
      const anyBreakdownOnProfile = breakdownProfileFields.length > 0;

      // Any extra join attached to session_funnel (trait CTEs or
      // profiles FINAL) can expose overlapping column names, making a
      // bare event-column reference inside argMaxIf ambiguous. Mirrors
      // FunnelService.getFunnel's broader trigger.
      const needsQualify =
        traitDescriptors.size > 0 ||
        anyFilterOnProfile ||
        anyBreakdownOnProfile;
      const qualifiedCreatedAt = needsQualify
        ? 'events.created_at'
        : 'created_at';
      const qualifyStepCondition = (expr: string) =>
        needsQualify ? qualifyFunnelCondition(expr, 'events') : expr;

      const breakdownSelects =
        breakdownVals && breakdownDims.length > 0
          ? breakdownDims.map((b, i) => {
              const expr = breakdownExpr(b.name);
              if (
                breakdownStepIdx !== undefined &&
                breakdownStepIdx >= 0 &&
                breakdownStepIdx < stepConditions.length
              ) {
                const cond = qualifyStepCondition(
                  stepConditions[breakdownStepIdx]!
                );
                return `argMaxIf(${expr}, ${qualifiedCreatedAt}, ${cond}) as b_${i}`;
              }
              return `${expr} as b_${i}`;
            })
          : [];

      const breakdownGroupBy =
        breakdownVals &&
        breakdownDims.length > 0 &&
        breakdownStepIdx === undefined
          ? breakdownDims.map((_, i) => `b_${i}`)
          : [];

      // Create funnel CTE using funnel service.
      // Tell buildFunnelCte up-front whether we'll attach profiles FINAL
      // below, so it can pre-qualify its internal windowFunnel step
      // conditions before the downstream join makes them ambiguous.
      // Same restriction the funnel itself ran with, at the same instant, so
      // the people listed are the people behind the number that was clicked.
      const drillHasCohort =
        (input.cohortFilters ?? []).some(
          (row) => (row?.cohortIds?.length ?? 0) > 0,
        ) || Boolean(input.cohortId);
      if (drillHasCohort && !input.membershipAsOf) {
        throw new Error(
          'membershipAsOf is required when a cohort restriction is applied — it must be the instant the funnel resolved membership at.',
        );
      }
      const drillCohortAsOf = input.membershipAsOf ?? endDate;
      const drillFunnelFilters = await resolveCohortFilters(
        input.cohortFilters,
        projectId,
        drillCohortAsOf,
      );
      const drillBucket = input.cohortId
        ? await resolveCohortsForBreakdown(
            [input.cohortId],
            projectId,
            drillCohortAsOf,
          )
        : [];
      const drillCohortPredicate =
        [
          drillFunnelFilters.predicate(null),
          drillBucket[0]
            ? cohortBucketPredicate(
                drillBucket[0],
                input.cohortMembership ?? 'in',
                null,
              )
            : null,
        ]
          .filter(Boolean)
          .join(' AND ') || null;

      const {
        query: funnelCte,
        firstTimeCtes,
        traitCtes,
        propertiesSplit,
      } = funnelService.buildFunnelCte({
        projectId,
        startDate,
        endDate,
        eventSeries,
        funnelWindowMilliseconds,
        timezone,
        groupBy: group,
        additionalSelects: breakdownVals ? breakdownSelects : [],
        additionalGroupBy: breakdownVals ? breakdownGroupBy : [],
        traitDescriptors,
        expectProfilesFinalJoin: anyFilterOnProfile || anyBreakdownOnProfile,
        // buildFunnelCte attaches this mode-dependently (session semi-join vs
        // profile predicate), exactly as the funnel query does.
        audiencePredicate: drillCohortPredicate,
        // The argMaxIf breakdown selects above read only this step's rows.
        additionalSelectsStep:
          breakdownStepIdx !== undefined &&
          breakdownStepIdx >= 0 &&
          breakdownStepIdx < stepConditions.length
            ? breakdownStepIdx
            : undefined,
      });

      if (allProfileFields.length > 0) {
        const profileColumns = new Set<string>(['id']);
        for (const f of allProfileFields) {
          const col = f.split('.')[0]!;
          if (col === 'properties') {
            profileColumns.add('properties');
          } else if (['email', 'first_name', 'last_name'].includes(col)) {
            profileColumns.add(col);
          }
        }
        const fieldsToSelect = Array.from(profileColumns).join(', ');
        funnelCte.leftJoin(
          `(SELECT ${fieldsToSelect} FROM ${TABLE_NAMES.profiles} FINAL WHERE project_id = ${sqlstring.escape(projectId)}) as profile`,
          'profile.id = events.profile_id'
        );
      }

      // Build main query — first-time CTEs and trait CTEs must be at the
      // top level before session_funnel. buildFunnelCte returns both so
      // the registration loop stays identical across callers.
      const query = clix(ch, timezone);
      for (const cte of firstTimeCtes) {
        query.with(cte.name, cte.sql);
      }
      for (const cte of traitCtes) {
        query.with(cte.name, cte.sql);
      }
      query.with('session_funnel', funnelCte);

      if (group === 'profile_id') {
        // For profile grouping: re-aggregate by profile_id, taking MAX level.
        // Preserve breakdown columns through regrouping when filtering by breakdown.
        const breakdownAggregates =
          breakdownVals && breakdownDims.length > 0
            ? `, ${breakdownDims.map((_, i) => `any(b_${i}) AS b_${i}`).join(', ')}`
            : '';
        query.with(
          'funnel',
          `SELECT profile_id, max(level) AS level${breakdownAggregates} FROM (SELECT * FROM session_funnel WHERE level != 0) GROUP BY profile_id`
        );
      } else {
        // For session grouping: filter out level = 0 inside the CTE
        query.with('funnel', 'SELECT * FROM session_funnel WHERE level != 0');
      }

      // Get distinct profile IDs
      // NOTE: level != 0 is already filtered inside the funnel CTE above
      query.select(['DISTINCT profile_id']).from('funnel');

      if (showDropoffs) {
        // Show users who dropped off at this step (completed this step but not the next)
        query.where('level', '=', targetLevel);
      } else {
        // Show users who completed at least this step
        query.where('level', '>=', targetLevel);
      }

      // Filter by specific breakdown values if provided
      if (breakdownVals && breakdownDims.length > 0) {
        for (
          let i = 0;
          i < breakdownVals.length && i < breakdownDims.length;
          i++
        ) {
          const val = breakdownVals[i]!;
          if (val === 'Not set') {
            query.rawWhere(`(b_${i} = '' OR b_${i} IS NULL)`);
          } else {
            query.where(`b_${i}`, '=', val);
          }
        }
      }

      // Cap the number of profiles to avoid exceeding ClickHouse max_query_size
      // when passing IDs to the next query
      query.limit(1000);

      const profileIdsResult = (await query
        .logComment(funnelLogComment('funnel-drill', propertiesSplit))
        .execute()) as {
        profile_id: string;
      }[];

      if (profileIdsResult.length === 0) {
        return [];
      }

      // The user drawer only renders identity fields plus country/city/OS/
      // browser. Avoid getProfilesCached's full profile_traits scan and fetch
      // only those display traits. Run the bounded batches concurrently too.
      // Stable ordering makes the five-minute batch cache reusable even when
      // ClickHouse returns the DISTINCT audience in a different order.
      const ids = profileIdsResult
        .map((p) => p.profile_id)
        .filter(Boolean)
        .sort();
      const BATCH_SIZE = 500;
      const profileBatches: Promise<IServiceProfile[]>[] = [];
      for (let i = 0; i < ids.length; i += BATCH_SIZE) {
        const batch = ids.slice(i, i + BATCH_SIZE);
        profileBatches.push(getProfilesForUserListCached(batch, projectId));
      }

      return (await Promise.all(profileBatches)).flat();
    }),
});

export function processCohortData(
  data: RawRetentionCohortRow[],
  diffInterval: number,
  startDate?: string,
  endDate?: string,
  interval?: string,
  retentionUnit?: string,
  retentionMetric?: string,
  breakdownSort:
    | 'profile_count_desc'
    | 'profile_count_asc' = 'profile_count_desc'
) {
  const direction = breakdownSort === 'profile_count_asc' ? 1 : -1;
  const groups = groupRetentionRowsByBreakdowns(data).sort((a, b) => {
    const aProfiles = a.rows.reduce(
      (sum, row) => sum + Number(row.total_first_event_count),
      0
    );
    const bProfiles = b.rows.reduce(
      (sum, row) => sum + Number(row.total_first_event_count),
      0
    );
    return (
      (aProfiles - bProfiles) * direction ||
      JSON.stringify(a.breakdowns).localeCompare(JSON.stringify(b.breakdowns))
    );
  });

  return groups.flatMap((group) =>
    processCohortGroupData(
      group.rows,
      diffInterval,
      startDate,
      endDate,
      interval,
      retentionUnit,
      retentionMetric
    ).map((row) => ({ ...row, breakdowns: group.breakdowns }))
  );
}

function processCohortGroupData(
  data: RawRetentionCohortRow[],
  diffInterval: number,
  startDate?: string,
  endDate?: string,
  interval?: string,
  retentionUnit?: string,
  retentionMetric?: string
) {
  let processed: Array<{
    cohort_interval: string;
    display_interval?: string;
    sum: number;
    values: Array<number | null>;
    valueWeights?: number[];
    coverage?: RetentionCoverage[];
    revenueCohorts?: RevenueCohort[];
    percentages: Array<number | null>;
    maturedIntervals?: number;
    revenue?: RoasRevenue;
  }> = data.map((row) => {
    const sum = row.total_first_event_count;
    const values = range(0, diffInterval + 1).map((index) => {
      const value = row[`interval_${index}_user_count`];
      return value === null || value === undefined ? null : Number(value);
    });
    const valueWeights = range(0, diffInterval + 1).map(
      (index) =>
        (row[`interval_${index}_denominator_count`] ??
          row.total_first_event_count) as number
    );

    return {
      cohort_interval: row.cohort_interval,
      display_interval: row.display_interval,
      sum,
      values,
      valueWeights,
      coverage: values.map((value, index) => ({
        eligible: row.matured_intervals != null
          ? Number(index <= Number(row.matured_intervals))
          : Number(value !== null),
        total: 1,
      })),
      maturedIntervals:
        row.matured_intervals === null || row.matured_intervals === undefined
          ? undefined
          : Number(row.matured_intervals),
      percentages: values.map((value) =>
        value === null ? null : sum > 0 ? round(value / sum, 4) : 0
      ),
      revenue: readRoasRevenue(row),
    };
  });

  if (interval && retentionUnit && interval !== retentionUnit) {
    processed = aggregateRetentionRowsByDisplayInterval(
      processed,
      retentionMetric === 'property_average' ? 'weighted_average' : 'sum'
    );
  }

  // Fill in missing dates with zero rows
  if (startDate && endDate) {
    const existingDates = new Set(processed.map((r) => r.cohort_interval));
    const start = new Date(startDate.slice(0, 10));
    // Handle endDate that spills into next day due to +1ms rounding
    // e.g. "2026-04-09 00:00:00" should be treated as Apr 8, not Apr 9
    const end = new Date(endDate.slice(0, 10));
    const timeStr = endDate.length > 10 ? endDate.slice(11, 19) : '';
    if (timeStr === '00:00:00') {
      end.setUTCDate(end.getUTCDate() - 1);
    }

    // Snap start to interval boundary (week = Sunday, month = 1st)
    if (interval === 'week') {
      const day = start.getUTCDay(); // 0=Sun, 6=Sat
      start.setUTCDate(start.getUTCDate() - day); // snap to Sunday
    } else if (interval === 'month') {
      start.setUTCDate(1);
    }
    const zeroValues = Array(diffInterval + 1).fill(0) as number[];

    for (let d = new Date(start); d <= end; ) {
      const dateStr = d.toISOString().slice(0, 10);
      if (!existingDates.has(dateStr)) {
        processed.push({
          cohort_interval: dateStr,
          sum: 0,
          values: [...zeroValues],
          valueWeights: [...zeroValues],
          percentages: [...zeroValues],
        });
      }
      // Increment by interval (use UTC setters consistently)
      if (interval === 'week') {
        d.setUTCDate(d.getUTCDate() + 7);
      } else if (interval === 'month') {
        d.setUTCMonth(d.getUTCMonth() + 1);
      } else {
        d.setUTCDate(d.getUTCDate() + 1);
      }
    }
    processed.sort((a, b) =>
      a.cohort_interval.localeCompare(b.cohort_interval)
    );
  }

  if (processed.length === 0) {
    return [];
  }

  const averageData: {
    totalSum: number;
    values: Array<{ sum: number; weightedSum: number }>;
    percentages: Array<{ sum: number; weightedSum: number }>;
  } = {
    totalSum: 0,
    values: range(0, diffInterval + 1).map(() => ({ sum: 0, weightedSum: 0 })),
    percentages: range(0, diffInterval + 1).map(() => ({
      sum: 0,
      weightedSum: 0,
    })),
  };

  // Aggregate data for weighted averages, excluding zero-sum rows (synthetic gap-fill rows)
  processed.forEach((row) => {
    if (row.sum === 0) {
      return; // skip synthetic zero rows
    }
    averageData.totalSum += row.sum;
    row.values.forEach((value, index) => {
      if (value === null) {
        return;
      }
      const weight = row.valueWeights?.[index] ?? row.sum;
      averageData.values[index]!.sum += weight;
      averageData.values[index]!.weightedSum += value * weight;
    });
    row.percentages.forEach((percentage, index) => {
      if (percentage === null) {
        return;
      }
      const weight = row.valueWeights?.[index] ?? row.sum;
      averageData.percentages[index]!.sum += weight;
      averageData.percentages[index]!.weightedSum += percentage * weight;
    });
  });

  // Calculate weighted averages across every real cohort. Zero-retention cohorts
  // remain in the denominator; only synthetic gap-fill rows are excluded above.
  const valuePrecision =
    retentionMetric === 'property_sum' || retentionMetric === 'property_average'
      ? 2
      : 0;
  const averageRow = {
    cohort_interval: 'Weighted Average',
    revenueCohorts: undefined as RevenueCohort[] | undefined,
    // The table renders this under a "Total profiles" header and every cohort
    // row beneath it is a real total, so a mean here made one column mean two
    // different things depending on which row you read. Cohort sizes add up.
    // The day cells below stay weighted averages: a rate or an ARPU cannot be
    // summed across cohorts, but the number of profiles in them can.
    sum: averageData.totalSum,
    valueWeights: averageData.values.map(({ sum }) => sum),
    coverage: range(0, diffInterval + 1).map((index) =>
      processed.reduce(
        (coverage, row) => ({
          eligible: coverage.eligible + (row.coverage?.[index]?.eligible ?? 0),
          total: coverage.total + (row.coverage?.[index]?.total ?? 0),
        }),
        { eligible: 0, total: 0 }
      )
    ),
    percentages: averageData.percentages.map(({ sum, weightedSum }) =>
      sum > 0 ? round(weightedSum / sum, 4) : null
    ),
    values: averageData.values.map(({ sum, weightedSum }) =>
      sum > 0 ? round(weightedSum / sum, valuePrecision) : null
    ),
  };

  return [averageRow, ...processed];
}
