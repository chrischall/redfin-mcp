import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { FetchproxyTimeoutError } from '@chrischall/mcp-utils/fetchproxy';
import type { RedfinClient } from '../../src/client.js';
import {
  extractClimateBlock,
  formatClimate,
  registerClimateTools,
} from '../../src/tools/climate.js';
import { createTestHarness, parseToolResult } from '@chrischall/mcp-utils/test';
import { createFetchGate, settle } from '../helpers.js';

const mockFetchHtml = vi.fn();
const mockClient = { fetchHtml: mockFetchHtml } as unknown as RedfinClient;

let harness: Awaited<ReturnType<typeof createTestHarness>>;
beforeEach(() => vi.clearAllMocks());
afterAll(async () => {
  if (harness) await harness.close();
});

describe('extractClimateBlock', () => {
  it('extracts a plain (unescaped) embedded JSON block', () => {
    const html = 'before "floodData":{"fsid":42,"floodFactor":3} after';
    expect(extractClimateBlock(html, 'floodData')).toEqual({
      fsid: 42,
      floodFactor: 3,
    });
  });

  it('extracts a backslash-escaped block as Redfin serializes it', () => {
    // Simulates the RSC stream encoding: `\"fireData\":{\"fsid\":7,\"fireFactor\":5}`
    const html =
      'noise \\"fireData\\":{\\"fsid\\":7,\\"fireFactor\\":5,\\"riskDirection\\":\\"stationary\\"} more';
    const out = extractClimateBlock(html, 'fireData');
    expect(out).toEqual({
      fsid: 7,
      fireFactor: 5,
      riskDirection: 'stationary',
    });
  });

  it('returns null when the key is not in the HTML', () => {
    expect(extractClimateBlock('<html></html>', 'floodData')).toBeNull();
  });

  it('handles nested objects + arrays in the climate blob', () => {
    const html =
      'before "heatData":{"fsid":1,"heatFactor":7,"history":[{"y":2020,"v":5},{"y":2024,"v":7}]} end';
    const out = extractClimateBlock(html, 'heatData') as Record<string, unknown>;
    expect(out.heatFactor).toBe(7);
    expect(out.history).toEqual([
      { y: 2020, v: 5 },
      { y: 2024, v: 7 },
    ]);
  });
});

describe('formatClimate', () => {
  it('flattens the three factors with safe fallbacks', () => {
    const out = formatClimate(
      {
        fsid: 100,
        floodFactor: 2,
        femaZones: ['X (unshaded)'],
        riskDirection: 1,
        chance: [
          { year: 2024, threshold: '0', mid: 0.01 },
          { year: 2034, threshold: '0', mid: 0.02 },
        ],
      },
      {
        fsid: 100,
        fireFactor: 5,
        riskDirection: 'increasing',
        relativeRisk: 0.42,
        lowInsurancePrice: 800,
        highInsurancePrice: 1500,
        numberOfProviders: 6,
      },
      {
        fsid: 100,
        heatFactor: 7,
        riskDirection: 'increasing',
        cumulativeRiskYear0: 7,
        cumulativeRiskYear20: 12,
      }
    );
    expect(out.fsid).toBe(100);
    expect(out.flood?.flood_factor).toBe(2);
    expect(out.flood?.annual_chance_30yr?.[0]).toEqual({
      year: 2024,
      threshold: '0',
      chance_pct: 0.01,
    });
    expect(out.fire?.fire_factor).toBe(5);
    expect(out.heat?.heat_factor).toBe(7);
    expect(out.heat?.cumulative_risk_year20).toBe(12);
  });

  it('drops flood-chance entries with no numeric chance instead of reporting 0% (fleet-audit #667)', () => {
    const out = formatClimate(
      {
        fsid: 1,
        floodFactor: 4,
        chance: [
          { year: 2024, threshold: '0', mid: 0.2 },
          { year: 2034, threshold: '0' },
          { year: 2044, threshold: '0', chance: 0.3 },
        ],
      },
      null,
      null
    );
    expect(out.flood?.annual_chance_30yr).toEqual([
      { year: 2024, threshold: '0', chance_pct: 0.2 },
      { year: 2044, threshold: '0', chance_pct: 0.3 },
    ]);
  });

  it('omits factor objects when their primary score is missing', () => {
    const out = formatClimate(null, null, null);
    expect(out.flood).toBeUndefined();
    expect(out.fire).toBeUndefined();
    expect(out.heat).toBeUndefined();
  });

  it('returns available: false when blocks parse but contain no score field', () => {
    // Regression: a page embedding `"floodData":{"fsid":123}` (no
    // floodFactor) used to produce { available: true, not_covered: [...] }
    // with zero risk blocks. Tighten `hasAny` to require at least one
    // score field.
    const out = formatClimate(
      { fsid: 123 } as never,
      { fsid: 123 } as never,
      { fsid: 123 } as never
    );
    expect(out.available).toBe(false);
    expect(out.reason).toBe('no_first_street_data');
    expect(out.flood).toBeUndefined();
    expect(out.fire).toBeUndefined();
    expect(out.heat).toBeUndefined();
  });
});

describe('redfin_get_climate_risk tool', () => {
  it('setup', async () => {
    harness = await createTestHarness((server) =>
      registerClimateTools(server, mockClient)
    );
  });

  it('fetches HTML and returns the three risk factors', async () => {
    mockFetchHtml.mockResolvedValueOnce(
      'a "floodData":{"fsid":1,"floodFactor":2} b "fireData":{"fsid":1,"fireFactor":3} c "heatData":{"fsid":1,"heatFactor":4}'
    );
    const r = await harness.callTool('redfin_get_climate_risk', {
      url: '/NY/Brooklyn/foo/home/42',
    });
    const parsed = parseToolResult<{
      fsid: number;
      flood: { flood_factor: number };
      fire: { fire_factor: number };
      heat: { heat_factor: number };
    }>(r);
    expect(parsed.fsid).toBe(1);
    expect(parsed.flood.flood_factor).toBe(2);
    expect(parsed.fire.fire_factor).toBe(3);
    expect(parsed.heat.heat_factor).toBe(4);
  });

  it('returns {available: false, reason} when the page has no climate data (#51)', async () => {
    mockFetchHtml.mockResolvedValueOnce('<html>no climate data here</html>');
    const r = await harness.callTool('redfin_get_climate_risk', {
      url: '/x/home/9',
    });
    const parsed = parseToolResult<{
      available: boolean;
      reason: string;
      not_covered: string[];
      flood?: unknown;
      fire?: unknown;
      heat?: unknown;
      url: string;
    }>(r);
    expect(parsed.available).toBe(false);
    expect(parsed.reason).toBe('no_first_street_data');
    expect(parsed.flood).toBeUndefined();
    expect(parsed.fire).toBeUndefined();
    expect(parsed.heat).toBeUndefined();
    expect(parsed.url).toContain('redfin.com');
    // #54 — landslide gap surfaced on every response.
    expect(parsed.not_covered).toEqual(['landslide']);
  });

  it('returns {available: true, ...} alongside the risk blocks when data IS present (#51)', async () => {
    mockFetchHtml.mockResolvedValueOnce(
      'a "floodData":{"fsid":1,"floodFactor":2} b "fireData":{"fsid":1,"fireFactor":3}'
    );
    const r = await harness.callTool('redfin_get_climate_risk', { url: '/x/home/9' });
    const parsed = parseToolResult<{ available: boolean; not_covered: string[] }>(
      r
    );
    expect(parsed.available).toBe(true);
    expect(parsed.not_covered).toEqual(['landslide']);
  });

  it('surfaces cluster_id when the page embeds a census tract (#53)', async () => {
    mockFetchHtml.mockResolvedValueOnce(
      'a "censusTract":"371110304002" b "fireData":{"fsid":1,"fireFactor":3}'
    );
    const r = await harness.callTool('redfin_get_climate_risk', { url: '/x/home/9' });
    const parsed = parseToolResult<{ cluster_id?: string }>(r);
    expect(parsed.cluster_id).toBe('371110304002');
  });
});

describe('climate tools only fetch homedetails pages (fleet-audit #676)', () => {
  let guardHarness: Awaited<ReturnType<typeof createTestHarness>>;
  afterAll(async () => {
    if (guardHarness) await guardHarness.close();
  });

  it('setup', async () => {
    guardHarness = await createTestHarness((server) =>
      registerClimateTools(server, mockClient)
    );
  });

  it.each([
    '/myredfin/favorites',
    'https://www.redfin.com/myredfin/settings',
    '/myredfin/favorites?next=/home/123',
    '/stingray/do/api/v3/favorites/homecards#/home/1',
  ])('rejects %s without fetching it through the session', async (url) => {
    const r = await guardHarness.callTool('redfin_get_climate_risk', { url });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toMatch(/\/home\/<propertyId>/);
    expect(mockFetchHtml).not.toHaveBeenCalled();
  });

  it('bulk: a non-homedetails URL is a per-row error and is never fetched', async () => {
    mockFetchHtml.mockResolvedValue('"fireData":{"fsid":1,"fireFactor":5}');
    const r = await guardHarness.callTool('redfin_get_climate_risk_bulk', {
      urls: ['/NY/X/foo/home/1', '/myredfin/favorites'],
    });
    const parsed = parseToolResult<{
      errored: number;
      results: Array<{ url: string; error?: string }>;
    }>(r);
    expect(parsed.errored).toBe(1);
    expect(parsed.results[1].error).toMatch(/\/home\/<propertyId>/);
    expect(mockFetchHtml).toHaveBeenCalledTimes(1);
    expect(mockFetchHtml.mock.calls[0][0]).toBe('/NY/X/foo/home/1');
  });

  it('baseline: a non-homedetails sample is never fetched', async () => {
    mockFetchHtml.mockResolvedValue('"fireData":{"fsid":1,"fireFactor":5}');
    await guardHarness.callTool('redfin_get_area_climate_baseline', {
      sample_urls: ['/NY/X/foo/home/1', '/myredfin/favorites'],
    });
    expect(mockFetchHtml).toHaveBeenCalledTimes(1);
  });
});

describe('redfin_get_climate_risk_bulk tool (#52)', () => {
  let bulkHarness: Awaited<ReturnType<typeof createTestHarness>>;
  beforeEach(() => vi.clearAllMocks());
  afterAll(async () => {
    if (bulkHarness) await bulkHarness.close();
  });

  it('setup', async () => {
    bulkHarness = await createTestHarness((server) =>
      registerClimateTools(server, mockClient)
    );
  });

  it('fetches all URLs concurrently, preserving order, with per-row error capture', async () => {
    mockFetchHtml.mockImplementation(async (path: string) => {
      if (path.includes('home/2')) throw new Error('boom');
      if (path.includes('home/3')) {
        return 'no data here';
      }
      return '"fireData":{"fsid":1,"fireFactor":5} "censusTract":"371110304002"';
    });
    const r = await bulkHarness.callTool('redfin_get_climate_risk_bulk', {
      urls: [
        '/NY/X/foo/home/1',
        '/NY/X/foo/home/2',
        '/NY/X/foo/home/3',
      ],
    });
    expect(r.isError).toBeFalsy();
    const parsed = parseToolResult<{
      count: number;
      ok: number;
      unavailable: number;
      errored: number;
      cluster_summary?: Array<{ cluster_id: string; urls: string[] }>;
      results: Array<{
        url: string;
        result?: { available: boolean; cluster_id?: string };
        error?: string;
      }>;
    }>(r);
    expect(parsed.count).toBe(3);
    expect(parsed.ok).toBe(1);
    expect(parsed.errored).toBe(1);
    expect(parsed.unavailable).toBe(1);
    expect(parsed.results[0].result?.cluster_id).toBe('371110304002');
    expect(parsed.results[1].error).toMatch(/boom/);
    expect(parsed.results[2].result?.available).toBe(false);
  });

  it('normalizes URLs to absolute form on the error path (matches success path)', async () => {
    mockFetchHtml.mockRejectedValueOnce(new Error('boom'));
    const r = await bulkHarness.callTool('redfin_get_climate_risk_bulk', {
      urls: ['/NY/Brooklyn/foo/home/42'],
    });
    const parsed = parseToolResult<{
      results: Array<{ url: string; error?: string }>;
    }>(r);
    expect(parsed.results[0].error).toMatch(/boom/);
    // Should be normalized to full https URL, matching success rows.
    expect(parsed.results[0].url).toBe(
      'https://www.redfin.com/NY/Brooklyn/foo/home/42'
    );
  });

  it('emits cluster_summary when 2+ properties share a cluster_id', async () => {
    mockFetchHtml.mockResolvedValue(
      '"fireData":{"fsid":1,"fireFactor":3} "censusTract":"371110304002"'
    );
    const r = await bulkHarness.callTool('redfin_get_climate_risk_bulk', {
      urls: ['/x/home/1', '/x/home/2', '/x/home/3'],
    });
    const parsed = parseToolResult<{
      cluster_summary?: Array<{ cluster_id: string; urls: string[] }>;
    }>(r);
    expect(parsed.cluster_summary).toHaveLength(1);
    expect(parsed.cluster_summary?.[0].cluster_id).toBe('371110304002');
    expect(parsed.cluster_summary?.[0].urls).toHaveLength(3);
  });

  it('rejects empty urls array', async () => {
    const r = await bulkHarness.callTool('redfin_get_climate_risk_bulk', {
      urls: [],
    });
    expect(r.isError).toBeTruthy();
  });

  it('caps at 100 urls', async () => {
    const r = await bulkHarness.callTool('redfin_get_climate_risk_bulk', {
      urls: Array.from({ length: 101 }, (_, i) => `/x/home/${i}`),
    });
    expect(r.isError).toBeTruthy();
  });

  // fleet-audit #221: 100 HTML fetches at concurrency 5 with a 30s
  // per-request bridge timeout could run ~600s — far past the MCP request
  // timeout — and lose every completed row. The batch is now bounded by an
  // overall deadline with retryable pending rows, like bulk_get.
  it('returns partial results with a pending row when one URL hangs past the deadline (fleet-audit #221)', async () => {
    const deadlineHarness = await createTestHarness((server) =>
      registerClimateTools(server, mockClient, { overallDeadlineMs: 200 })
    );
    mockFetchHtml.mockImplementation(async (path: string) => {
      if (path.includes('home/2')) return new Promise(() => {});
      return '"fireData":{"fsid":1,"fireFactor":5}';
    });
    const start = Date.now();
    const r = await deadlineHarness.callTool('redfin_get_climate_risk_bulk', {
      urls: ['/x/home/1', '/x/home/2', '/x/home/3'],
    });
    expect(Date.now() - start).toBeLessThan(3000);
    expect(r.isError).toBeFalsy();
    const parsed = parseToolResult<{
      count: number;
      ok: number;
      pending?: number;
      results: Array<{
        url: string;
        status?: string;
        retryable?: boolean;
        result?: { available: boolean };
        error?: string;
      }>;
    }>(r);
    expect(parsed.count).toBe(3);
    expect(parsed.ok).toBe(2);
    expect(parsed.pending).toBe(1);
    expect(parsed.results[1]).toMatchObject({
      url: 'https://www.redfin.com/x/home/2',
      status: 'pending',
      retryable: true,
    });
    expect(parsed.results[1].result).toBeUndefined();
    expect(parsed.results[0].result?.available).toBe(true);
    expect(parsed.results[2].result?.available).toBe(true);
    await deadlineHarness.close();
  }, 5000);

  it('retries a transient bridge timeout once per URL (fleet-audit #221)', async () => {
    let calls = 0;
    mockFetchHtml.mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        throw new FetchproxyTimeoutError({
          url: 'https://www.redfin.com/x/home/1',
          timeoutMs: 30_000,
        });
      }
      return '"fireData":{"fsid":1,"fireFactor":5}';
    });
    const r = await bulkHarness.callTool('redfin_get_climate_risk_bulk', {
      urls: ['/x/home/1'],
    });
    const parsed = parseToolResult<{ ok: number; pending?: number }>(r);
    expect(parsed.ok).toBe(1);
    expect(parsed.pending).toBeUndefined();
    expect(calls).toBe(2);
  });
});

describe('redfin_get_area_climate_baseline tool (#53)', () => {
  let areaHarness: Awaited<ReturnType<typeof createTestHarness>>;
  beforeEach(() => vi.clearAllMocks());
  afterAll(async () => {
    if (areaHarness) await areaHarness.close();
  });

  it('setup', async () => {
    areaHarness = await createTestHarness((server) =>
      registerClimateTools(server, mockClient)
    );
  });

  it('averages fire/flood/heat factors across the sample and surfaces shared cluster_id', async () => {
    let n = 0;
    mockFetchHtml.mockImplementation(async () => {
      n++;
      // Each sample has the same cluster_id and similar factors.
      return `"fireData":{"fsid":${n},"fireFactor":${4 + n}} "censusTract":"371110304002"`;
    });
    const r = await areaHarness.callTool('redfin_get_area_climate_baseline', {
      sample_urls: ['/x/home/1', '/x/home/2', '/x/home/3'],
    });
    const parsed = parseToolResult<{
      available: boolean;
      sample_count: number;
      cluster_id?: string;
      baseline_fire_factor?: number;
      not_covered: string[];
      samples: unknown[];
    }>(r);
    expect(parsed.available).toBe(true);
    expect(parsed.sample_count).toBe(3);
    expect(parsed.cluster_id).toBe('371110304002');
    // (5 + 6 + 7) / 3 = 6.0
    expect(parsed.baseline_fire_factor).toBe(6.0);
    expect(parsed.not_covered).toEqual(['landslide']);
    expect(parsed.samples).toHaveLength(3);
  });

  it('returns available: false when none of the samples have data', async () => {
    mockFetchHtml.mockResolvedValue('no data');
    const r = await areaHarness.callTool('redfin_get_area_climate_baseline', {
      sample_urls: ['/x/home/1', '/x/home/2'],
    });
    const parsed = parseToolResult<{ available: boolean; reason: string }>(r);
    expect(parsed.available).toBe(false);
    expect(parsed.reason).toBe('no_first_street_data');
  });

  it('rejects sample sizes outside 2–10', async () => {
    const rOne = await areaHarness.callTool('redfin_get_area_climate_baseline', {
      sample_urls: ['/x/home/1'],
    });
    expect(rOne.isError).toBeTruthy();
    const rEleven = await areaHarness.callTool(
      'redfin_get_area_climate_baseline',
      {
        sample_urls: Array.from({ length: 11 }, (_, i) => `/x/${i}`),
      }
    );
    expect(rEleven.isError).toBeTruthy();
  });
});

describe('redfin_get_area_climate_baseline is bounded by an overall deadline (fleet-audit #1093)', () => {
  it('returns the settled samples plus a retryable pending row when one sample hangs', async () => {
    const deadlineHarness = await createTestHarness((server) =>
      registerClimateTools(server, mockClient, { overallDeadlineMs: 200 })
    );
    mockFetchHtml.mockImplementation(async (path: string) => {
      if (path.includes('home/2')) return new Promise(() => {});
      return '"fireData":{"fsid":1,"fireFactor":4}';
    });
    const start = Date.now();
    const r = await deadlineHarness.callTool('redfin_get_area_climate_baseline', {
      sample_urls: ['/x/home/1', '/x/home/2', '/x/home/3'],
    });
    expect(Date.now() - start).toBeLessThan(3000);
    expect(r.isError).toBeFalsy();
    const parsed = parseToolResult<{
      available: boolean;
      sample_count: number;
      pending?: number;
      baseline_fire_factor?: number;
      samples: Array<{ url: string; status?: string; retryable?: boolean }>;
    }>(r);
    expect(parsed.available).toBe(true);
    expect(parsed.sample_count).toBe(2);
    expect(parsed.baseline_fire_factor).toBe(4);
    expect(parsed.pending).toBe(1);
    expect(parsed.samples[1]).toMatchObject({
      url: 'https://www.redfin.com/x/home/2',
      status: 'pending',
      retryable: true,
    });
    await deadlineHarness.close();
  }, 5000);

  it('retries a transient bridge timeout once per sample', async () => {
    const h = await createTestHarness((server) => registerClimateTools(server, mockClient));
    let calls = 0;
    mockFetchHtml.mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        throw new FetchproxyTimeoutError({
          url: 'https://www.redfin.com/x/home/1',
          timeoutMs: 30_000,
        });
      }
      return '"fireData":{"fsid":1,"fireFactor":5}';
    });
    const r = await h.callTool('redfin_get_area_climate_baseline', {
      sample_urls: ['/x/home/1', '/x/home/2'],
    });
    const parsed = parseToolResult<{ sample_count: number; pending?: number }>(r);
    expect(parsed.sample_count).toBe(2);
    expect(parsed.pending).toBeUndefined();
    expect(calls).toBe(3);
    await h.close();
  });
});

describe('redfin_get_climate_risk_bulk stops issuing fetches after the deadline (fleet-audit #956)', () => {
  it('neither dequeues queued URLs nor retries timed-out in-flight rows once the deadline answered pending', async () => {
    const gate = createFetchGate();
    const h = await createTestHarness((server) =>
      registerClimateTools(server, mockClient, { overallDeadlineMs: 100 })
    );
    mockFetchHtml.mockImplementation(() => gate.hold());
    const r = await h.callTool('redfin_get_climate_risk_bulk', {
      urls: Array.from({ length: 10 }, (_, i) => `/x/home/${i + 1}`),
    });
    const parsed = parseToolResult<{ pending?: number }>(r);
    expect(parsed.pending).toBe(10);
    const callsAtDeadline = mockFetchHtml.mock.calls.length;
    expect(callsAtDeadline).toBe(5);
    // Release several times so both the retry path and the runner's
    // dequeue-next path get a chance to issue more work.
    for (let round = 0; round < 3; round += 1) {
      gate.rejectAll(new FetchproxyTimeoutError({ url: '/slow', timeoutMs: 30_000 }));
      await settle();
    }
    expect(mockFetchHtml.mock.calls.length).toBe(callsAtDeadline);
    await h.close();
  }, 5000);
});
