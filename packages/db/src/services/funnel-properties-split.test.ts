import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ chQueries: [] as string[] }));

vi.mock('../prisma-client', () => ({ db: {} }));
vi.mock('../clickhouse/client', async (importOriginal) => {
  const original = await importOriginal<typeof import('../clickhouse/client')>();
  return {
    ...original,
    chQuery: async (q: string) => {
      state.chQueries.push(q);
      return [];
    },
  };
});

import {
  buildSplitEventsSource,
  FunnelService,
  funnelLogComment,
  planFunnelPropertiesSplit,
} from './funnel.service';

const svc = new FunnelService({} as any);
const START = '2026-10-01 00:00:00';
const END = '2026-10-31 23:59:59';
const NARROW = "REPLACE (CAST(map(), 'Map(String, String)') AS properties)";

const steps = [
  { id: 'A', name: 'Install: Attributed', filters: [], segment: 'event' },
  { id: 'B', name: 'Subscription: Paywall Viewed', filters: [], segment: 'event' },
  {
    id: 'C',
    name: 'Server: Purchase',
    filters: [
      { name: 'properties.currency', operator: 'is', value: ['INR'] },
    ],
    segment: 'event',
  },
] as any;
const names = steps.map((s: any) => s.name);

function cte(extra: Record<string, unknown> = {}) {
  return svc.buildFunnelCte({
    projectId: 'regain-app',
    startDate: START,
    endDate: END,
    eventSeries: steps,
    funnelWindowMilliseconds: 86_400_000,
    groupBy: 'profile_id',
    timezone: 'Asia/Kolkata',
    ...extra,
  });
}

describe('FUNNEL_PROPERTIES_SPLIT', () => {
  beforeEach(() => {
    state.chQueries.length = 0;
  });
  afterEach(() => {
    delete process.env.FUNNEL_PROPERTIES_SPLIT;
  });

  it('off: no plan, no split, v1 tag', () => {
    const built = cte();
    expect(built.propertiesSplit).toBe(false);
    expect(built.query.toSQL()).not.toContain('UNION ALL');
    expect(funnelLogComment('funnel', false)).toBe('funnel:v1');
  });

  it('on: only the step that filters on properties keeps them', () => {
    process.env.FUNNEL_PROPERTIES_SPLIT = '1';
    const conditions = svc.getFunnelConditions(steps, 'regain-app');
    const plan = planFunnelPropertiesSplit({
      eventSeries: steps,
      stepConditions: conditions,
      allEventNames: names,
    });
    expect(plan).toEqual({
      fullNames: ['Server: Purchase'],
      narrowNames: ['Install: Attributed', 'Subscription: Paywall Viewed'],
    });
    const built = cte();
    const sql = built.query.toSQL();
    expect(built.propertiesSplit).toBe(true);
    expect(sql).toContain(
      "SELECT * FROM events WHERE project_id = 'regain-app'"
    );
    expect(sql).toContain(NARROW);
    expect(sql).toContain(') AS events');
    expect(sql).toContain("name IN ('Server: Purchase') AND profile_id != device_id");
    // Step conditions are untouched.
    for (const c of conditions.slice(1)) expect(sql).toContain(c);
    expect(funnelLogComment('funnel', true)).toBe('funnel:v2');
    expect(funnelLogComment('funnel', false)).toBe('funnel:v2-nosplit');
  });

  it('on: session mode arms skip the identified filter', () => {
    process.env.FUNNEL_PROPERTIES_SPLIT = '1';
    const sql = cte({ groupBy: 'session_id' }).query.toSQL();
    expect(sql).toContain(NARROW);
    expect(sql).not.toContain('profile_id != device_id');
  });

  it('on: a GROUP BY breakdown on a property disables the split', () => {
    process.env.FUNNEL_PROPERTIES_SPLIT = '1';
    const built = cte({ additionalSelects: ["properties['plan'] as b_0"] });
    expect(built.propertiesSplit).toBe(false);
    expect(built.query.toSQL()).not.toContain('UNION ALL');
  });

  it('on: a breakdown on step k keeps step k whole', () => {
    process.env.FUNNEL_PROPERTIES_SPLIT = '1';
    const built = cte({
      additionalSelects: [
        "argMaxIf(properties['plan'], created_at, name = 'Subscription: Paywall Viewed') as b_0",
      ],
      additionalSelectsStep: 1,
    });
    const sql = built.query.toSQL();
    expect(sql).toContain(
      "name IN ('Subscription: Paywall Viewed', 'Server: Purchase')"
    );
    expect(sql).toContain(`${NARROW} FROM events WHERE project_id = 'regain-app' AND created_at >= toDateTime('${START}') AND created_at <= addSeconds(toDateTime('${END}'), 86400) AND name IN ('Install: Attributed')`);
  });

  it('on: a column breakdown (no properties) keeps the split in GROUP BY mode', () => {
    process.env.FUNNEL_PROPERTIES_SPLIT = '1';
    expect(cte({ additionalSelects: ['country as b_0'] }).propertiesSplit).toBe(
      true
    );
  });

  it('on: every name reading properties means no split', () => {
    process.env.FUNNEL_PROPERTIES_SPLIT = '1';
    const all = steps.map((s: any) => ({
      ...s,
      filters: [{ name: 'properties.x', operator: 'is', value: ['1'] }],
    }));
    expect(
      planFunnelPropertiesSplit({
        eventSeries: all,
        stepConditions: svc.getFunnelConditions(all, 'regain-app'),
        allEventNames: names,
      })
    ).toBeNull();
  });

  it('on: custom event components on a property step all stay whole', () => {
    process.env.FUNNEL_PROPERTIES_SPLIT = '1';
    const custom = [
      steps[0],
      {
        id: 'CE',
        name: 'Paid',
        filters: [],
        segment: 'event',
        customEventComponents: [
          {
            eventName: 'Server: Purchase',
            filters: [
              { name: 'properties.currency', operator: 'is', value: ['INR'] },
            ],
          },
          { eventName: 'Server: Renewal', filters: [] },
        ],
      },
    ] as any;
    expect(
      planFunnelPropertiesSplit({
        eventSeries: custom,
        stepConditions: svc.getFunnelConditions(custom, 'regain-app'),
        allEventNames: ['Install: Attributed', 'Server: Purchase', 'Server: Renewal'],
      })
    ).toEqual({
      fullNames: ['Server: Purchase', 'Server: Renewal'],
      narrowNames: ['Install: Attributed'],
    });
  });

  it('buildSplitEventsSource drops the full arm when nothing needs properties', () => {
    const sql = buildSplitEventsSource({
      plan: { fullNames: [], narrowNames: ['A'] },
      projectId: 'p',
      startDate: START,
      endDate: END,
      funnelWindowSeconds: 60,
      identifiedOnly: false,
    });
    expect(sql).not.toContain('UNION ALL');
    expect(sql.startsWith(`(SELECT * ${NARROW}`)).toBe(true);
  });

  it('on: property stats stay unsplit', async () => {
    process.env.FUNNEL_PROPERTIES_SPLIT = '1';
    const plain = steps.map((s: any) => ({ ...s, filters: [] }));
    await svc.getFunnelPropertyStats({
      projectId: 'regain-app',
      startDate: START,
      endDate: END,
      stepConditions: svc.getFunnelConditions(plain, 'regain-app'),
      funnelWindowSeconds: 86_400,
      groupBy: 'profile_id',
      allEventNames: names,
      propertyKey: 'properties.valueinr',
      timezone: 'Asia/Kolkata',
    });
    // No eventSeries given: cannot map steps to names, so no split.
    expect(state.chQueries.at(-1)).not.toContain('UNION ALL');

    process.env.OP_FUNNEL_MV_DISABLED = '1';
    await svc.getFunnelPropertyStats({
      projectId: 'regain-app',
      startDate: START,
      endDate: END,
      stepConditions: svc.getFunnelConditions(plain, 'regain-app'),
      funnelWindowSeconds: 86_400,
      groupBy: 'profile_id',
      allEventNames: names,
      propertyKey: 'properties.valueinr',
      timezone: 'Asia/Kolkata',
      eventSeries: plain,
    });
    delete process.env.OP_FUNNEL_MV_DISABLED;
    // Property stats never split (slower on prod, 3 Dec).
    expect(state.chQueries.at(-1)).not.toContain('UNION ALL');
  });

  it('on: the union carries the filters once, in its arms', () => {
    process.env.FUNNEL_PROPERTIES_SPLIT = '1';
    const sql = cte().query.toSQL();
    const outer = sql.slice(sql.indexOf(') AS events'));
    expect(outer).not.toContain("project_id = 'regain-app'");
    expect(outer).not.toContain('profile_id != device_id');
    expect(outer).not.toContain('name IN');
  });
});
