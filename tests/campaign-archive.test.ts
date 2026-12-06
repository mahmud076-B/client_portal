import { beforeEach, describe, expect, it, vi } from 'vitest';
import { splitByArchived } from '@/lib/campaigns/archive';

/** Records every call on a Supabase-style chain; awaiting it (or maybeSingle/single) yields `result`. */
function fakeQuery(result: { data: unknown; error: unknown }, log: { op: string; args: unknown[] }[]) {
  const chain: any = new Proxy(() => {}, {
    get(_t, op: string) {
      if (op === 'then') return (res: (v: unknown) => unknown) => Promise.resolve(result).then(res);
      return (...args: unknown[]) => { log.push({ op, args }); return chain; };
    },
  });
  return chain;
}

const state = vi.hoisted(() => ({ log: [] as { op: string; args: unknown[] }[], select: { data: null as unknown, error: null as unknown }, update: { data: null, error: null as unknown } }));
const revalidated = vi.hoisted(() => [] as string[]);

vi.mock('next/cache', () => ({ revalidatePath: (p: string) => { revalidated.push(p); } }));
vi.mock('@/lib/supabase/auth', () => ({ requireAdmin: async () => ({ profile: { organization_id: 'org-1' } }) }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      // First chain call decides: select(...) -> ownership lookup; update(...) -> write.
      const proxy: any = new Proxy({}, {
        get(_t, op: string) {
          return (...args: unknown[]) => {
            state.log.push({ op, args });
            return fakeQuery(op === 'update' ? state.update : state.select, state.log);
          };
        },
      });
      return proxy;
    },
  }),
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }));
vi.mock('@/lib/meta/server/client', () => ({ MetaServerClient: class {} }));
vi.mock('@/lib/meta/server/insights', () => ({ MetaInsightsClient: class {} }));
vi.mock('@/lib/meta/server/oauth', () => ({ inspectAccessToken: async () => ({}) }));
vi.mock('@/lib/meta/server/crypto', () => ({ encryptToken: () => ({}) }));
vi.mock('@/lib/meta/server/insight-rows', () => ({ toInsightRow: () => ({}), upsertInsightRows: async () => {} }));

import { removeCampaign, restoreCampaign } from '@/app/admin/meta/actions';

beforeEach(() => {
  state.log.length = 0;
  revalidated.length = 0;
  state.select = { data: { id: 'c1' }, error: null };
  state.update = { data: null, error: null };
});

describe('splitByArchived', () => {
  it('separates tracked from removed and keeps order', () => {
    const rows = [{ id: 1, archived_at: null }, { id: 2, archived_at: '2026-12-06T12:00:00Z' }, { id: 3 }];
    const { tracked, removed } = splitByArchived(rows);
    expect(tracked.map((r) => r.id)).toEqual([1, 3]);
    expect(removed.map((r) => r.id)).toEqual([2]);
  });
});

describe('removeCampaign / restoreCampaign', () => {
  it('remove: checks the org through the ad account, sets archived_at, revalidates', async () => {
    const r = await removeCampaign('c1');
    expect(r).toEqual({ success: true });
    const update = state.log.find((l) => l.op === 'update');
    expect(typeof (update!.args[0] as any).archived_at).toBe('string');
    expect(state.log.some((l) => l.op === 'eq' && l.args[0] === 'ad_accounts.organization_id' && l.args[1] === 'org-1')).toBe(true);
    expect(revalidated).toEqual(expect.arrayContaining(['/admin/meta', '/dashboard']));
  });

  it('restore: clears archived_at', async () => {
    expect(await restoreCampaign('c1')).toEqual({ success: true });
    expect(state.log.find((l) => l.op === 'update')!.args[0]).toEqual({ archived_at: null });
  });

  it('a campaign outside the admin organization is refused and nothing is written', async () => {
    state.select = { data: null, error: null };
    const r = await removeCampaign('other-org-campaign');
    expect(r.success).toBe(false);
    expect(state.log.some((l) => l.op === 'update')).toBe(false);
    expect(revalidated).toEqual([]);
  });

  it('a database error is reported, not thrown', async () => {
    state.update = { data: null, error: { message: 'boom' } };
    const r = await removeCampaign('c1');
    expect(r.success).toBe(false);
  });
});

describe('sync and backfill skip removed campaigns', () => {
  it('findInsightGap / planHistoricalSync query only campaigns with archived_at IS NULL', async () => {
    const { planHistoricalSync } = await import('@/lib/meta/server/backfill');
    const log: { op: string; args: unknown[] }[] = [];
    const supabase: any = { from: () => fakeQuery({ data: [], error: null }, log) };
    await planHistoricalSync(supabase, { adAccountId: 'a1', timeZone: 'UTC', now: new Date('2026-12-06T00:00:00Z') });
    const archivedFilters = log.filter((l) => l.op === 'is' && l.args[0] === 'archived_at' && l.args[1] === null);
    expect(archivedFilters.length).toBeGreaterThanOrEqual(2); // gap lookup + fallback id list
  });

  it('the cron route, event snapshots and the dashboard queries all filter on archived_at', async () => {
    const { readFileSync } = await import('node:fs');
    for (const f of [
      'app/api/cron/sync-insights/route.ts',
      'lib/events/campaign-events.ts',
      'app/dashboard/page.tsx',
      'app/admin/clients/page.tsx',
      'app/admin/dashboard/page.tsx',
      'lib/ai/campaign-data.ts',
    ]) {
      expect(readFileSync(f, 'utf8'), f).toMatch(/\.is\('(campaigns\.)?archived_at', null\)/);
    }
  });
});

describe('CampaignsManager (admin Meta page) renders tracked and removed campaigns', () => {
  it('shows Remove on tracked campaigns and a Removed section with Restore; removed ones are not in Tracked', async () => {
    const React = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { default: CampaignsManager } = await import('@/app/admin/meta/CampaignsManager');
    const base = { ad_account_id: 'a1', objective: 'OUTCOME_ENGAGEMENT', optimization_goal: 'CONVERSATIONS', campaign_assignments: [] };
    const html = renderToStaticMarkup(
      React.createElement(CampaignsManager, {
        localAdAccountId: 'a1',
        localClients: [],
        registeredCampaigns: [
          { ...base, id: 'c1', meta_campaign_id: 'm1', name: 'Tracked One', archived_at: null },
          { ...base, id: 'c2', meta_campaign_id: 'm2', name: 'Old Removed One', archived_at: '2026-12-06T12:00:00Z' },
        ],
      })
    );
    expect(html).toContain('Tracked One');
    expect(html).toContain('>Remove<');
    expect(html).toContain('removed campaigns (1)');
    expect(html).not.toContain('Old Removed One'); // collapsed until the admin opens the Removed section
  });
});
