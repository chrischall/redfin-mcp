import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import {
  BRIDGE_CONCURRENCY,
  FetchproxyTimeoutError,
} from '@chrischall/mcp-utils/fetchproxy';
import type { RedfinClient } from '../../src/client.js';
import { buildSummary, registerCompareTools } from '../../src/tools/compare.js';
import { createTestHarness, parseToolResult } from '@chrischall/mcp-utils/test';
import { createFetchGate, settle } from '../helpers.js';

const mockFetchStingrayJson = vi.fn();
const mockClient = {
  fetchStingrayJson: mockFetchStingrayJson,
} as unknown as RedfinClient;

let harness: Awaited<ReturnType<typeof createTestHarness>>;
beforeEach(() => vi.clearAllMocks());
afterAll(async () => {
  if (harness) await harness.close();
});

describe('buildSummary', () => {
  it('aligns per-field values across rows + null-fills errors', () => {
    const rows = [
      {
        property_id: 1,
        url: 'u',
        property: { property_id: 1, url: 'u', price: 100, beds: 2, baths: 1 },
      },
      { property_id: 2, url: 'u', error: 'fetch failed' },
      {
        property_id: 3,
        url: 'u',
        property: { property_id: 3, url: 'u', price: 300, beds: 4, baths: 3 },
      },
    ];
    const summary = buildSummary(rows as never);
    const price = summary.find((r) => r.field === 'price')!;
    expect(price.values).toEqual([100, null, 300]);
    const beds = summary.find((r) => r.field === 'beds')!;
    expect(beds.values).toEqual([2, null, 4]);
  });

  it('includes derived fields (hoa_monthly_usd, price_drop_*, last_sold_*, tax_annual)', () => {
    const rows = [
      {
        property_id: 1,
        url: 'u',
        property: {
          property_id: 1,
          url: 'u',
          hoa_monthly_usd: 250,
          price_drop_amount: 20_000,
          price_drop_percent: 4.0,
          last_sold_price: 400_000,
          last_sold_date: '2024-01-15',
          tax_annual: 5400,
        },
      },
    ];
    const summary = buildSummary(rows as never);
    expect(summary.find((r) => r.field === 'hoa_monthly_usd')?.values).toEqual([250]);
    expect(summary.find((r) => r.field === 'price_drop_amount')?.values).toEqual([20_000]);
    expect(summary.find((r) => r.field === 'price_drop_percent')?.values).toEqual([4.0]);
    expect(summary.find((r) => r.field === 'last_sold_price')?.values).toEqual([400_000]);
    expect(summary.find((r) => r.field === 'last_sold_date')?.values).toEqual(['2024-01-15']);
    expect(summary.find((r) => r.field === 'tax_annual')?.values).toEqual([5400]);
  });

  it('includes lot_size + lot_size_acres in the summary (#81/#82)', () => {
    const rows = [
      {
        property_id: 1,
        url: 'u',
        property: { property_id: 1, url: 'u', lot_size: 45_738, lot_size_acres: 1.05 },
      },
      {
        property_id: 2,
        url: 'v',
        property: { property_id: 2, url: 'v', lot_size: null, lot_size_acres: null },
      },
    ];
    const summary = buildSummary(rows as never);
    expect(summary.find((r) => r.field === 'lot_size')?.values).toEqual([45_738, null]);
    expect(summary.find((r) => r.field === 'lot_size_acres')?.values).toEqual([1.05, null]);
  });
});

describe('redfin_compare_properties tool', () => {
  it('setup', async () => {
    harness = await createTestHarness((server) =>
      registerCompareTools(server, mockClient)
    );
  });

  it('runs concurrent fetches per target and aligns the summary', async () => {
    // Each target with property_id+listing_id skips initialInfo and just calls aboveTheFold once.
    mockFetchStingrayJson.mockImplementation(async (path: string) => {
      const m = /propertyId=(\d+)/.exec(path);
      const pid = m ? parseInt(m[1], 10) : 0;
      return {
        resultCode: 0,
        payload: {
          addressSectionInfo: {
            streetAddress: `${pid} Main`,
            city: 'X',
            state: 'NY',
            zip: '11111',
            beds: pid,
            baths: pid,
            latestPriceInfo: { amount: pid * 100_000 },
          },
        },
      };
    });

    const r = await harness.callTool('redfin_compare_properties', {
      targets: [
        { property_id: 1, listing_id: 100 },
        { property_id: 2, listing_id: 200 },
        { property_id: 3, listing_id: 300 },
      ],
    });
    expect(r.isError).toBeFalsy();
    const parsed = parseToolResult<{
      count: number;
      summary: Array<{ field: string; values: unknown[] }>;
      results: Array<{ property?: { price: number } }>;
    }>(r);
    expect(parsed.count).toBe(3);
    expect(parsed.results.map((res) => res.property?.price)).toEqual([
      100_000, 200_000, 300_000,
    ]);
  });

  it('returns canonical URLs when targets are IDs-only and ATF gives address', async () => {
    mockFetchStingrayJson.mockImplementation(async (path: string) => {
      const m = /propertyId=(\d+)/.exec(path);
      const pid = m ? parseInt(m[1], 10) : 0;
      return {
        resultCode: 0,
        payload: {
          addressSectionInfo: {
            streetAddress: `${pid} Main St`,
            city: 'Lake Lure',
            state: 'NC',
            zip: '28746',
          },
        },
      };
    });
    const r = await harness.callTool('redfin_compare_properties', {
      targets: [
        { property_id: 1, listing_id: 10 },
        { property_id: 2, listing_id: 20 },
      ],
    });
    const parsed = parseToolResult<{ results: Array<{ url: string }> }>(r);
    expect(parsed.results.map((x) => x.url)).toEqual([
      'https://www.redfin.com/NC/Lake-Lure/1-Main-St-28746/home/1',
      'https://www.redfin.com/NC/Lake-Lure/2-Main-St-28746/home/2',
    ]);
  });

  it('captures per-target errors without failing the whole call', async () => {
    // compare now fetches ATF + BTF per target in parallel. Fail the
    // ATF for target 2 (path contains `aboveTheFold` and propertyId=2),
    // let the rest succeed.
    mockFetchStingrayJson.mockImplementation(async (path: string) => {
      if (path.includes('aboveTheFold') && path.includes('propertyId=2')) {
        throw new Error('boom');
      }
      return {
        resultCode: 0,
        payload: {
          addressSectionInfo: {
            streetAddress: 'x',
            city: 'X',
            state: 'NY',
            zip: '11111',
            latestPriceInfo: { amount: 500 },
          },
        },
      };
    });
    const r = await harness.callTool('redfin_compare_properties', {
      targets: [
        { property_id: 1, listing_id: 10 },
        { property_id: 2, listing_id: 20 },
        { property_id: 3, listing_id: 30 },
      ],
    });
    const parsed = parseToolResult<{
      results: Array<{ error?: string; property?: { price: number } }>;
    }>(r);
    expect(parsed.results[0].property?.price).toBe(500);
    expect(parsed.results[1].error).toMatch(/boom/);
    expect(parsed.results[2].property?.price).toBe(500);
    // Cohort row envelope (fleet-audit#1091).
    expect(parseToolResult<{ ok: number; errored: number }>(r)).toMatchObject({ ok: 2, errored: 1 });
    expect(parsed.results[1]).toMatchObject({ status: 'other', error_kind: 'other', retryable: false });
  });

  it('omits description by default and surfaces extracted_features per record', async () => {
    mockFetchStingrayJson.mockResolvedValue({
      resultCode: 0,
      payload: {
        addressSectionInfo: { streetAddress: 'x', city: 'X', state: 'NY', zip: '11111' },
        mainHouseInfo: {
          publicRemarksParagraph: 'Lakefront with private dock.',
        },
      },
    });
    const r = await harness.callTool('redfin_compare_properties', {
      targets: [
        { property_id: 1, listing_id: 10 },
        { property_id: 2, listing_id: 20 },
      ],
    });
    const parsed = parseToolResult<{
      results: Array<{
        property?: {
          description?: string;
          extracted_features?: { lake_front: boolean; dock: string | null };
        };
      }>;
    }>(r);
    expect(parsed.results[0].property?.description).toBeUndefined();
    expect(parsed.results[0].property?.extracted_features?.lake_front).toBe(true);
    expect(parsed.results[0].property?.extracted_features?.dock).toBe('private');
  });

  it('accepts up to 25 targets (#57 raised cap from 8 → 25)', async () => {
    mockFetchStingrayJson.mockResolvedValue({
      resultCode: 0,
      payload: {
        addressSectionInfo: { streetAddress: 'x', city: 'X', state: 'NY', zip: '11111' },
      },
    });
    const r = await harness.callTool('redfin_compare_properties', {
      targets: Array.from({ length: 25 }, (_, i) => ({
        property_id: i + 1,
        listing_id: 10,
      })),
    });
    expect(r.isError).toBeFalsy();
    const parsed = parseToolResult<{ count: number }>(r);
    expect(parsed.count).toBe(25);
  });

  it('rejects 26 targets (cap is 25)', async () => {
    const r = await harness.callTool('redfin_compare_properties', {
      targets: Array.from({ length: 26 }, (_, i) => ({
        property_id: i + 1,
        listing_id: 10,
      })),
    });
    expect(r.isError).toBeTruthy();
  });

  it('omits the `summary` field by default (#37) — opt in with include_summary=true', async () => {
    mockFetchStingrayJson.mockResolvedValue({
      resultCode: 0,
      payload: {
        addressSectionInfo: {
          streetAddress: 'x', city: 'X', state: 'NY', zip: '11111',
          latestPriceInfo: { amount: 500 },
        },
      },
    });
    const rNoSummary = await harness.callTool('redfin_compare_properties', {
      targets: [
        { property_id: 1, listing_id: 10 },
        { property_id: 2, listing_id: 20 },
      ],
    });
    const parsedNo = parseToolResult<{ summary?: unknown; results: unknown[] }>(
      rNoSummary
    );
    expect(parsedNo.summary).toBeUndefined();
    expect(parsedNo.results).toHaveLength(2);

    const rWithSummary = await harness.callTool('redfin_compare_properties', {
      targets: [
        { property_id: 1, listing_id: 10 },
        { property_id: 2, listing_id: 20 },
      ],
      include_summary: true,
    });
    const parsedYes = parseToolResult<{
      summary?: Array<{ field: string; values: unknown[] }>;
    }>(rWithSummary);
    expect(parsedYes.summary).toBeDefined();
    // Aligned-by-field with 2 rows.
    expect(parsedYes.summary?.find((r) => r.field === 'price')?.values).toEqual([500, 500]);
  });

  it('emits description on every row when include_description=true', async () => {
    mockFetchStingrayJson.mockResolvedValue({
      resultCode: 0,
      payload: {
        addressSectionInfo: { streetAddress: 'x', city: 'X', state: 'NY', zip: '11111' },
        mainHouseInfo: { publicRemarksParagraph: 'Cozy cabin.' },
      },
    });
    const r = await harness.callTool('redfin_compare_properties', {
      targets: [
        { property_id: 1, listing_id: 10 },
        { property_id: 2, listing_id: 20 },
      ],
      include_description: true,
    });
    const parsed = parseToolResult<{
      results: Array<{ property?: { description?: string } }>;
    }>(r);
    expect(parsed.results[0].property?.description).toBe('Cozy cabin.');
    expect(parsed.results[1].property?.description).toBe('Cozy cabin.');
  });
  /**
   * `redfin_compare_properties` returns N of exactly the record
   * `redfin_get_property` returns, so the raw `primary_photo_url` was N times
   * the waste here — and this tool is capped at 25 rows. The `view` arg has to
   * reach the NESTED per-row records, not just the envelope, which is the part
   * a helper-level test of `viewResponse()` cannot observe.
   */
  describe('view', () => {
    const withPhoto = {
      resultCode: 0,
      payload: {
        addressSectionInfo: {
          streetAddress: 'x',
          city: 'X',
          state: 'NY',
          zip: '11111',
          latestPriceInfo: { amount: 500 },
        },
        mediaBrowserInfo: {
          photos: [
            {
              photoUrls: {
                fullScreenPhotoUrl:
                  'https://ssl.cdn-redfin.com/photo/641/bigphoto/849/x_0.jpg',
              },
            },
          ],
        },
      },
    };
    const twoTargets = [
      { property_id: 1, listing_id: 10 },
      { property_id: 2, listing_id: 20 },
    ];

    it('strips primary_photo_url from every row on the default rung', async () => {
      mockFetchStingrayJson.mockResolvedValue(withPhoto);
      const r = await harness.callTool('redfin_compare_properties', {
        targets: twoTargets,
      });
      const parsed = parseToolResult<{
        count: number;
        results: Array<{ property?: { primary_photo_url?: string; price?: number } }>;
      }>(r);
      // The envelope survives the recursion intact...
      expect(parsed.count).toBe(2);
      for (const row of parsed.results) {
        expect(row.property?.primary_photo_url).toBeUndefined();
        // ...and so does the data every row exists for.
        expect(row.property?.price).toBe(500);
      }
    });

    it('full keeps it on every row', async () => {
      mockFetchStingrayJson.mockResolvedValue(withPhoto);
      const r = await harness.callTool('redfin_compare_properties', {
        targets: twoTargets,
        view: 'full',
      });
      const parsed = parseToolResult<{
        results: Array<{ property?: { primary_photo_url?: string } }>;
      }>(r);
      expect(
        parsed.results.every(
          (row) =>
            row.property?.primary_photo_url ===
            'https://ssl.cdn-redfin.com/photo/641/bigphoto/849/x_0.jpg'
        )
      ).toBe(true);
    });
  });

  // fleet-audit #220: compare used an unbounded Promise.all (25 targets ×
  // ATF+BTF through the user's tab) with no retry and no overall deadline.
  // It now shares bulk_get's bounded pipeline.
  describe('bounded fan-out (fleet-audit #220)', () => {
    const atfOk = (pid: number) => ({
      resultCode: 0,
      payload: {
        addressSectionInfo: {
          streetAddress: `${pid} Main St`,
          city: 'X',
          state: 'NC',
          zip: '28746',
          latestPriceInfo: { amount: pid * 100_000 },
        },
      },
    });

    it(`keeps at most BRIDGE_CONCURRENCY (${BRIDGE_CONCURRENCY}) targets in flight`, async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      mockFetchStingrayJson.mockImplementation(async (path: string) => {
        const pid = parseInt(/propertyId=(\d+)/.exec(path)?.[1] ?? '0', 10);
        if (!path.includes('aboveTheFold')) return { resultCode: 0, payload: {} };
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return atfOk(pid);
      });
      const r = await harness.callTool('redfin_compare_properties', {
        targets: Array.from({ length: 25 }, (_, i) => ({
          property_id: i + 1,
          listing_id: 10,
        })),
      });
      const parsed = parseToolResult<{ count: number; results: Array<{ status?: string }> }>(r);
      expect(parsed.count).toBe(25);
      expect(parsed.results.every((row) => row.status === 'ok')).toBe(true);
      expect(maxInFlight).toBeLessThanOrEqual(BRIDGE_CONCURRENCY);
    });

    it('retries a transient timeout once per row before failing', async () => {
      let atfCalls = 0;
      mockFetchStingrayJson.mockImplementation(async (path: string) => {
        if (!path.includes('aboveTheFold')) return { resultCode: 0, payload: {} };
        atfCalls++;
        if (atfCalls === 1) {
          throw new FetchproxyTimeoutError({
            url: 'https://www.redfin.com/stingray/api/home/details/aboveTheFold',
            timeoutMs: 30_000,
          });
        }
        return atfOk(1);
      });
      const r = await harness.callTool('redfin_compare_properties', {
        targets: [
          { property_id: 1, listing_id: 10 },
          { property_id: 1, listing_id: 10 },
        ],
      });
      const parsed = parseToolResult<{ results: Array<{ status?: string; property?: { price: number } }> }>(r);
      expect(parsed.results.map((row) => row.status)).toEqual(['ok', 'ok']);
      expect(atfCalls).toBe(3);
    });

    it('returns partial results with a pending row when one target hangs past the deadline', async () => {
      const deadlineHarness = await createTestHarness((server) =>
        registerCompareTools(server, mockClient, { overallDeadlineMs: 200 })
      );
      mockFetchStingrayJson.mockImplementation(async (path: string) => {
        const pid = parseInt(/propertyId=(\d+)/.exec(path)?.[1] ?? '0', 10);
        if (!path.includes('aboveTheFold')) return { resultCode: 0, payload: {} };
        if (pid === 2) return new Promise(() => {});
        return atfOk(pid);
      });
      const start = Date.now();
      const r = await deadlineHarness.callTool('redfin_compare_properties', {
        targets: [
          { property_id: 1, listing_id: 10 },
          { property_id: 2, listing_id: 20 },
          { property_id: 3, listing_id: 30 },
        ],
        include_summary: true,
      });
      expect(Date.now() - start).toBeLessThan(3000);
      const parsed = parseToolResult<{
        count: number;
        pending?: number;
        summary: Array<{ field: string; values: unknown[] }>;
        results: Array<{
          property_id?: number;
          status?: string;
          retryable?: boolean;
          property?: { price: number };
        }>;
      }>(r);
      expect(parsed.count).toBe(3);
      expect(parsed.results.map((row) => row.property_id)).toEqual([1, 2, 3]);
      expect(parsed.results[0].property?.price).toBe(100_000);
      expect(parsed.results[1].status).toBe('pending');
      expect(parsed.results[1].retryable).toBe(true);
      expect(parsed.results[2].property?.price).toBe(300_000);
      expect(parsed.pending).toBe(1);
      expect(parsed.summary.find((row) => row.field === 'price')?.values).toEqual([
        100_000,
        null,
        300_000,
      ]);
      await deadlineHarness.close();
    }, 5000);
  });

});

describe('redfin_compare_properties stops issuing fetches after the deadline (fleet-audit #956)', () => {
  it('neither dequeues queued targets nor retries timed-out in-flight rows once the deadline answered pending', async () => {
    const gate = createFetchGate();
    const h = await createTestHarness((server) =>
      registerCompareTools(server, mockClient, { overallDeadlineMs: 100 })
    );
    mockFetchStingrayJson.mockImplementation(() => gate.hold());
    const r = await h.callTool('redfin_compare_properties', {
      targets: Array.from({ length: 10 }, (_, i) => ({
        property_id: i + 1,
        listing_id: (i + 1) * 10,
      })),
    });
    const parsed = parseToolResult<{ pending?: number }>(r);
    expect(parsed.pending).toBe(10);
    const callsAtDeadline = mockFetchStingrayJson.mock.calls.length;
    expect(callsAtDeadline).toBe(BRIDGE_CONCURRENCY * 2);
    // Release several times so both the retry path and the runner's
    // dequeue-next path get a chance to issue more work.
    for (let round = 0; round < 3; round += 1) {
      gate.rejectAll(new FetchproxyTimeoutError({ url: '/slow', timeoutMs: 30_000 }));
      await settle();
    }
    expect(mockFetchStingrayJson.mock.calls.length).toBe(callsAtDeadline);
    await h.close();
  }, 5000);
});
