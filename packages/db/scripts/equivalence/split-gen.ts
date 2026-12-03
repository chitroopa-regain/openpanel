// FUNNEL_PROPERTIES_SPLIT equivalence — SQL generator. Runs INSIDE the api
// container (jiti, like the board verify script), so the real FunnelService,
// Postgres reports, custom events and cohort definitions are used. ClickHouse
// is never queried: `ch.query` is replaced in THIS process by a recorder that
// returns no rows, and nothing goes through tRPC, so no Redis cache is written.
//
// Env: OUT=/tmp/x.json  MODES=off,on (off only on an image without the split)
//      DASHBOARDS=a,b  IDS=prefix,prefix  SAMPLE=40
//      WINDOW_START / WINDOW_END (closed window applied to every report)
//      OWN_RANGE_DASHBOARDS=a (these also run on their saved range)
import { readFileSync, writeFileSync } from 'node:fs';

for (const kv of readFileSync('/proc/1/environ', 'utf8').split('\0')) {
  const i = kv.indexOf('=');
  if (i > 0 && !process.env[kv.slice(0, i)]) {
    process.env[kv.slice(0, i)] = kv.slice(i + 1);
  }
}
delete process.env.FUNNEL_PROPERTIES_SPLIT;
process.env.OP_FUNNEL_MV_DISABLED = '1';

// Copied into apps/api and run there, so it resolves the workspace package.
const DB_MODULE = '@openpanel/db';
const dbm: any = await import(DB_MODULE);
const {
  ch,
  db,
  funnelService,
  getChartStartEndDate,
  getReportById,
  getSettingsForProject,
  resolveSeriesForFunnel,
} = dbm;

const recorded: string[] = [];
(ch as any).query = async ({ query }: { query: string }) => {
  recorded.push(query);
  return { json: async () => ({ data: [], meta: [] }) };
};

const list = (v?: string) => (v ?? '').split(',').filter(Boolean);
const MODES = list(process.env.MODES || 'off,on');
const DASHBOARDS = list(process.env.DASHBOARDS);
const IDS = list(process.env.IDS);
const SAMPLE = Number(process.env.SAMPLE ?? 40);
const OWN = new Set(list(process.env.OWN_RANGE_DASHBOARDS));
const WINDOW =
  process.env.WINDOW_START && process.env.WINDOW_END
    ? { startDate: process.env.WINDOW_START, endDate: process.env.WINDOW_END }
    : null;

function features(r: any): string[] {
  const series = r.series ?? [];
  const o = r.options?.type === 'funnel' ? r.options : {};
  const json = JSON.stringify(series);
  const tags: string[] = [];
  if ((series[0]?.filters ?? []).some((f: any) => f.name?.startsWith('properties.'))) tags.push('prop0');
  if (series.some((s: any) => s.type === 'custom_event')) tags.push('custom');
  if (o.funnelGroup === 'session_id') tags.push('session');
  if ((r.cohortFilters ?? []).some((c: any) => c?.cohortIds?.length)) tags.push('cohort');
  if (series.some((s: any) => s.firstTimeFilter)) tags.push('firsttime');
  const names = series.filter((s: any) => s.type === 'event').map((s: any) => s.name);
  if (new Set(names).size < names.length) tags.push('overlap');
  if (json.includes('"profile.')) tags.push('profilefilter');
  if (r.projectId === 'brainrot-app') tags.push('brainrot');
  if (r.projectId === 'regain-ios') tags.push('regain-ios');
  if ((r.breakdowns ?? []).length) tags.push(o.breakdownStep === undefined ? 'bd-groupby' : 'bd-step');
  if (r.chartType === 'funnel_metric' || o.funnelProperty) tags.push('propstats');
  return tags;
}

const all = await db.report.findMany({
  where: { chartType: { in: ['funnel', 'funnel_metric'] } },
  select: { id: true, dashboardId: true, projectId: true, updatedAt: true },
  orderBy: { updatedAt: 'desc' },
});
const chosen = new Map<string, any>();
const loaded = new Map<string, any>();
async function load(id: string) {
  if (!loaded.has(id)) loaded.set(id, await getReportById(id));
  return loaded.get(id);
}
for (const row of all) {
  if (DASHBOARDS.includes(row.dashboardId) || IDS.some((p) => row.id.startsWith(p))) {
    chosen.set(row.id, await load(row.id));
  }
}
// Sample: cover every feature tag (up to 4 each), then fill with recent reports.
const want = ['prop0', 'custom', 'session', 'cohort', 'firsttime', 'overlap', 'profilefilter', 'brainrot', 'regain-ios', 'bd-step', 'bd-groupby', 'propstats'];
const tagCount = new Map<string, number>();
const sampled: string[] = [];
for (const row of all.slice(0, 600)) {
  if (sampled.length >= SAMPLE) break;
  if (chosen.has(row.id)) continue;
  const r = await load(row.id);
  const tags = features(r);
  if (tags.some((t) => want.includes(t) && (tagCount.get(t) ?? 0) < 4)) {
    for (const t of tags) tagCount.set(t, (tagCount.get(t) ?? 0) + 1);
    sampled.push(row.id);
  }
}
for (const row of all) {
  if (sampled.length >= SAMPLE) break;
  if (!chosen.has(row.id) && !sampled.includes(row.id)) sampled.push(row.id);
}
for (const id of sampled) chosen.set(id, await load(id));

const unit: Record<string, number> = { second: 1, minute: 60, hour: 3600, day: 86_400, week: 604_800, month: 2_592_000 };
const defaultWindow: Record<string, number> = { second: 86_400, minute: 1440, hour: 24, day: 1, week: 1, month: 1 };

async function capture(r: any, period: { startDate: string; endDate: string }, timezone: string) {
  const out: Record<string, string | undefined> = {};
  const o = r.options?.type === 'funnel' ? r.options : undefined;
  const input = { ...r, ...period, timezone, membershipAsOf: period.endDate, extraCohortPredicate: null };

  recorded.length = 0;
  const res = await funnelService.getFunnel(input);
  out.funnel = recorded.find((q) => q.includes('windowFunnel'));
  out.timing = recorded.find((q) => q.includes('step_1_ts') && !q.includes('prop_vals'));

  if ((r.breakdowns ?? []).length) {
    recorded.length = 0;
    await funnelService.getFunnel({ ...input, breakdowns: [], skipTimingOnRawPath: true });
    out.funnel_overall = recorded.find((q) => q.includes('windowFunnel'));
  }

  const measure = o?.funnelMeasure ?? 'conversion_rate';
  const prop = o?.funnelProperty;
  if (prop && (r.chartType === 'funnel_metric' || measure === 'property_sum' || measure === 'property_average')) {
    const eventSeries = await resolveSeriesForFunnel(r.series, r.projectId);
    const names = [...new Set(eventSeries.flatMap((e: any) => (e.customEventComponents ? e.customEventComponents.map((c: any) => c.eventName) : [e.name])))];
    const u = o?.funnelWindowUnit ?? 'hour';
    recorded.length = 0;
    await funnelService.getFunnelPropertyStats({
      projectId: r.projectId,
      ...period,
      stepConditions: funnelService.getFunnelConditionsWithFirstTime(eventSeries, r.projectId, period.startDate, period.endDate),
      funnelWindowSeconds: (o?.funnelWindow ?? defaultWindow[u] ?? 24) * (unit[u] ?? 3600),
      groupBy: funnelService.getFunnelGroup(o?.funnelGroup),
      allEventNames: names,
      propertyKey: prop,
      breakdowns: r.breakdowns,
      breakdownStep: o?.breakdownStep,
      timezone,
      cohortPredicate: res.cohortPredicate,
      eventSeries,
    });
    out.props = recorded.find((q) => q.includes('prop_vals'));
  }

  // Drill-down ("View users" on the last step, no breakdown value): the
  // router's own buildFunnelCte call, reduced to a deterministic profile-set
  // fingerprint instead of its unordered LIMIT 1000.
  const eventSeries = await resolveSeriesForFunnel(r.series, r.projectId);
  const u = o?.funnelWindowUnit ?? 'hour';
  const group = funnelService.getFunnelGroup(o?.funnelGroup);
  const built = funnelService.buildFunnelCte({
    projectId: r.projectId,
    ...period,
    eventSeries,
    funnelWindowMilliseconds: (o?.funnelWindow ?? defaultWindow[u] ?? 24) * (unit[u] ?? 3600) * 1000,
    timezone,
    groupBy: group,
    additionalSelects: [],
    additionalGroupBy: [],
    traitDescriptors: new Map(),
    expectProfilesFinalJoin: false,
    audiencePredicate: res.cohortPredicate,
  });
  const withs = [...built.firstTimeCtes, ...built.traitCtes].map((c: any) => `${c.name} AS (${c.sql})`);
  withs.push(`session_funnel AS (${built.query.toSQL()})`);
  out.drill = `WITH ${withs.join(', ')} SELECT count() AS n, groupBitXor(cityHash64(profile_id)) AS h FROM (SELECT profile_id, max(level) AS max_level FROM session_funnel WHERE level != 0 GROUP BY profile_id) WHERE max_level >= ${eventSeries.length}`;
  return out;
}

const pairs: any[] = [];
const failures: string[] = [];
for (const r of chosen.values()) {
  const { timezone } = await getSettingsForProject(r.projectId);
  const windows: { label: string; startDate: string; endDate: string }[] = [];
  if (WINDOW) windows.push({ label: 'fixed', ...WINDOW });
  if (OWN.has(r.dashboardId)) {
    const p = getChartStartEndDate(r, timezone);
    windows.push({ label: 'own', startDate: p.startDate, endDate: p.endDate });
  }
  for (const w of windows) {
    const entry: any = { id: r.id, name: r.name, chartType: r.chartType, projectId: r.projectId, dashboardId: r.dashboardId, timezone, window: w, tags: features(r) };
    try {
      for (const mode of MODES) {
        if (mode === 'on') process.env.FUNNEL_PROPERTIES_SPLIT = '1';
        else delete process.env.FUNNEL_PROPERTIES_SPLIT;
        entry[mode] = await capture(r, w, timezone);
      }
      delete process.env.FUNNEL_PROPERTIES_SPLIT;
      pairs.push(entry);
    } catch (e) {
      failures.push(`${r.id} ${r.name}: ${(e as Error).message}`);
    }
  }
}
writeFileSync(process.env.OUT ?? '/tmp/split_pairs.json', JSON.stringify(pairs));
console.log(`GEN ${pairs.length} entries from ${chosen.size} reports; failures ${failures.length}`);
for (const f of failures) console.log('  fail:', f);
process.exit(0);
