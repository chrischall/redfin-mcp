// Context-group hints (`_meta.mint`, the mcp-host context-groups contract),
// read off tools/list (see tests/_tools.ts). The contract rules come from the
// mcp-utils /test kit; the intent table below is this server's decision.
//
// Redfin answers no bare "what's new / due / on?": the saved homes are a
// snapshot (status and price now, no change dates), the saved searches are
// search definitions rather than their new matches, and every other read
// needs a place or home the person names. So no tool is canonical, and none
// declares `subject` or `when`.
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { expectMintHintContract, listRegisteredTools, mintHintReport } from '@chrischall/mcp-utils/test';
import { homeMeta, withHint } from '../src/tools/hints.js';
import { servedTools } from './_tools.js';

/**
 * The intent every tool declares — this table is the assertion, so a new tool
 * cannot skip the decision. The local calculators and the label-only session
 * trio are `other`.
 */
const EXPECTED_BY_INTENT: Record<string, string[]> = {
  lookup: [
    'redfin_search_properties',
    'redfin_sweep_area',
    'redfin_get_by_address',
    'redfin_get_property',
    'redfin_get_property_photos',
    'redfin_get_market_report',
    'redfin_get_price_history',
    'redfin_compare_properties',
    'redfin_bulk_get',
    'redfin_resolve_addresses',
    'redfin_get_climate_risk',
    'redfin_get_climate_risk_bulk',
    'redfin_get_area_climate_baseline',
    'redfin_get_comparable_rentals',
    'redfin_get_saved_homes',
    'redfin_get_saved_searches',
  ],
  other: [
    'redfin_calculate_mortgage',
    'redfin_calculate_affordability',
    'redfin_get_session_context',
    'redfin_register_session',
    'redfin_set_active_session',
  ],
};

const sorted = (r: Record<string, string[]>) =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k, [...v].sort()]));

describe('_meta.mint on tools/list', () => {
  it('meets the host contract, all in the home domain', async () => {
    expectMintHintContract(await servedTools(), { prefix: 'redfin', domain: 'home' });
  });

  it('declares the intent table, with no canonical read, subject or range', async () => {
    const tools = await servedTools();
    const report = mintHintReport(tools, { prefix: 'redfin' });
    expect(sorted(report.byIntent)).toEqual(sorted(EXPECTED_BY_INTENT));
    expect(report.canonical).toEqual([]);
    const declares = (key: string) =>
      tools.filter((t) => t._meta?.mint && key in (t._meta.mint as object)).map((t) => t.name);
    expect(declares('subject')).toEqual([]);
    expect(declares('when')).toEqual([]);
  });

  it('the healthcheck joins no group', async () => {
    const hc = (await servedTools()).find((t) => t.name === 'redfin_healthcheck');
    expect(hc?._meta?.mint).toBeUndefined();
  });

  it('carries the words a person says for the everyday asks', async () => {
    const tools = await servedTools();
    const aliases = (name: string) =>
      (tools.find((t) => t.name === name)?._meta?.mint as { aliases?: string[] } | undefined)?.aliases ?? [];
    expect(aliases('redfin_search_properties')).toContain('for sale');
    expect(aliases('redfin_get_saved_homes')).toContain('saved homes');
    expect(aliases('redfin_get_climate_risk')).toContain('flood risk');
    expect(aliases('redfin_calculate_mortgage')).toContain('mortgage');
  });

  it('leaves the annotations the shared registrars set untouched', async () => {
    const tools = await servedTools();
    expect(tools.find((t) => t.name === 'redfin_register_session')?.annotations?.destructiveHint).toBe(false);
    expect(tools.find((t) => t.name === 'redfin_calculate_mortgage')?.annotations?.readOnlyHint).toBe(true);
  });
});

describe('withHint', () => {
  it('merges the hint into the _meta of the tool a realty-core registrar registers, keeping its other _meta', async () => {
    const [tool] = await listRegisteredTools((server) => {
      withHint(server, homeMeta('lookup')).registerTool(
        'named',
        { description: 'x', inputSchema: z.object({}), _meta: { other: 1 } } as never,
        async () => ({ content: [] })
      );
    });
    expect(tool?._meta).toEqual({ other: 1, mint: { domain: 'home', intent: 'lookup' } });
  });
});
