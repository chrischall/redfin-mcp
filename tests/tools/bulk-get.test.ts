import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import {
  FetchproxyTimeoutError,
  FetchproxyBridgeDownError,
  FetchproxyProtocolError,
} from '@chrischall/mcp-utils/fetchproxy';
import type { RedfinClient } from '../../src/client.js';
import { registerBulkGetTools } from '../../src/tools/bulk-get.js';
import { createTestHarness, parseToolResult } from '@chrischall/mcp-utils/test';
import { createFetchGate, settle } from '../helpers.js';

const mockFetchStingrayJson = vi.fn();
const mockResolveCanonicalUrl = vi.fn();
const mockClient = {
  fetchStingrayJson: mockFetchStingrayJson,
  resolveCanonicalUrl: mockResolveCanonicalUrl,
} as unknown as RedfinClient;

let harness: Awaited<ReturnType<typeof createTestHarness>>;
beforeEach(() => vi.clearAllMocks());
afterAll(async () => {
  if (harness) await harness.close();
});

// `mapWithConcurrency` lives in `@chrischall/mcp-utils/fetchproxy` (which
// re-exports the fetchproxy bridge surface) and is unit-tested upstream.
// We only test redfin-side tool behaviors here.

describe('redfin_bulk_get tool', () => {
  it('setup', async () => {
    harness = await createTestHarness((server) =>
      registerBulkGetTools(server, mockClient)
    );
  });

  it('fetches every target and captures per-row errors', async () => {
    // ATF for all targets returns a payload, except target 2's ATF
    // throws so that row gets an error.
    mockFetchStingrayJson.mockImplementation(async (path: string) => {
      const m = /propertyId=(\d+)/.exec(path);
      const pid = m ? parseInt(m[1], 10) : 0;
      if (path.includes('aboveTheFold') && pid === 2) {
        throw new Error('boom');
      }
      if (path.includes('aboveTheFold')) {
        return {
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
        };
      }
      // BTF
      return {
        resultCode: 0,
        payload: {},
      };
    });
    const r = await harness.callTool('redfin_bulk_get', {
      targets: [
        { property_id: 1, listing_id: 10 },
        { property_id: 2, listing_id: 20 },
        { property_id: 3, listing_id: 30 },
      ],
    });
    expect(r.isError).toBeFalsy();
    const parsed = parseToolResult<{
      count: number;
      ok: number;
      errored: number;
      results: Array<{
        error?: string;
        status?: string;
        retryable?: boolean;
        property?: { price: number };
      }>;
    }>(r);
    expect(parsed.count).toBe(3);
    expect(parsed.ok).toBe(2);
    expect(parsed.errored).toBe(1);
    expect(parsed.results[0].property?.price).toBe(100_000);
    expect(parsed.results[1].error).toMatch(/boom/);
    // A plain Error (not a fetchproxy typed error) is a genuine-miss-style
    // outcome: classified as 'other', not retryable.
    expect(parsed.results[1].status).toBe('other');
    expect(parsed.results[1].retryable).toBe(false);
    expect(parsed.results[2].property?.price).toBe(300_000);
  });

  it('classifies a bridge timeout row as status=timeout, retryable=true (#78)', async () => {
    mockFetchStingrayJson.mockImplementation(async (path: string) => {
      if (path.includes('aboveTheFold')) {
        throw new FetchproxyTimeoutError({
          url: 'https://www.redfin.com/stingray/api/home/details/aboveTheFold',
          timeoutMs: 30_000,
        });
      }
      return { resultCode: 0, payload: {} };
    });
    const r = await harness.callTool('redfin_bulk_get', {
      targets: [{ property_id: 1, listing_id: 10 }],
    });
    const parsed = parseToolResult<{
      ok: number;
      errored: number;
      results: Array<{ error?: string; status?: string; retryable?: boolean }>;
    }>(r);
    expect(parsed.ok).toBe(0);
    expect(parsed.errored).toBe(1);
    expect(parsed.results[0].status).toBe('timeout');
    expect(parsed.results[0].retryable).toBe(true);
    // Cohort row envelope (fleet-audit#1091): zillow-style `error_kind`
    // alongside redfin's `status`.
    expect((parsed.results[0] as { error_kind?: string }).error_kind).toBe('timeout');
    // The standardized cohort wrapper string — must stay distinguishable
    // from "no listing found".
    expect(parsed.results[0].error).toMatch(/bridge timeout after retry/);
  });

  it('classifies a bridge-down row as status=bridge_down, retryable=true (#78)', async () => {
    mockFetchStingrayJson.mockImplementation(async (path: string) => {
      if (path.includes('aboveTheFold')) {
        throw new FetchproxyBridgeDownError({
          originalError: 'content_script_unreachable',
          retryAttempted: true,
        });
      }
      return { resultCode: 0, payload: {} };
    });
    const r = await harness.callTool('redfin_bulk_get', {
      targets: [{ property_id: 1, listing_id: 10 }],
    });
    const parsed = parseToolResult<{
      ok: number;
      errored: number;
      results: Array<{ error?: string; status?: string; retryable?: boolean }>;
    }>(r);
    expect(parsed.ok).toBe(0);
    expect(parsed.errored).toBe(1);
    expect(parsed.results[0].status).toBe('bridge_down');
    expect(parsed.results[0].retryable).toBe(true);
    expect(parsed.results[0].error).toMatch(/bridge unreachable/);
  });

  it('classifies a protocol-error row as status=protocol, retryable=false (#78)', async () => {
    mockFetchStingrayJson.mockImplementation(async (path: string) => {
      if (path.includes('aboveTheFold')) {
        throw new FetchproxyProtocolError('no_tab: no signed-in redfin.com tab');
      }
      return { resultCode: 0, payload: {} };
    });
    const r = await harness.callTool('redfin_bulk_get', {
      targets: [{ property_id: 1, listing_id: 10 }],
    });
    const parsed = parseToolResult<{
      ok: number;
      errored: number;
      results: Array<{ error?: string; status?: string; retryable?: boolean }>;
    }>(r);
    expect(parsed.ok).toBe(0);
    expect(parsed.errored).toBe(1);
    expect(parsed.results[0].status).toBe('protocol');
    expect(parsed.results[0].retryable).toBe(false);
    // protocol -> bare message, no wrapper prefix.
    expect(parsed.results[0].error).toBe('no_tab: no signed-in redfin.com tab');
  });

  it('tags successful rows with status=ok (#78)', async () => {
    mockFetchStingrayJson.mockImplementation(async (path: string) => {
      if (path.includes('aboveTheFold')) {
        return {
          resultCode: 0,
          payload: {
            addressSectionInfo: {
              streetAddress: '1 Main St',
              city: 'X',
              state: 'NC',
              zip: '28746',
              latestPriceInfo: { amount: 100_000 },
            },
          },
        };
      }
      return { resultCode: 0, payload: {} };
    });
    const r = await harness.callTool('redfin_bulk_get', {
      targets: [{ property_id: 1, listing_id: 10 }],
    });
    const parsed = parseToolResult<{
      ok: number;
      results: Array<{ status?: string; retryable?: boolean; error?: string }>;
    }>(r);
    expect(parsed.ok).toBe(1);
    expect(parsed.results[0].status).toBe('ok');
    expect(parsed.results[0].error).toBeUndefined();
    expect(parsed.results[0].retryable).toBeUndefined();
  });

  it('threads lotSqFt from the BTF payload into lot_size + lot_size_acres (#83 review)', async () => {
    // The bulk-get path pulls lotSqFt from belowTheFold.publicRecordsInfo
    // .basicInfo, parallel to taxesDue. Pin that wiring directly here —
    // properties.test.ts covers format() in isolation, but the bulk row
    // assembly was previously untested for these two fields.
    mockFetchStingrayJson.mockImplementation(async (path: string) => {
      const m = /propertyId=(\d+)/.exec(path);
      const pid = m ? parseInt(m[1], 10) : 0;
      if (path.includes('aboveTheFold')) {
        return {
          resultCode: 0,
          payload: {
            addressSectionInfo: {
              streetAddress: `${pid} Main St`,
              city: 'Lake Lure',
              state: 'NC',
              zip: '28746',
              latestPriceInfo: { amount: 599_000 },
            },
          },
        };
      }
      // BTF: SFH (pid 1) carries a lot; condo (pid 2) has no lotSqFt key.
      return {
        resultCode: 0,
        payload:
          pid === 1
            ? { publicRecordsInfo: { basicInfo: { lotSqFt: 45_738 } } }
            : { publicRecordsInfo: { basicInfo: {} } },
      };
    });
    const r = await harness.callTool('redfin_bulk_get', {
      targets: [
        { property_id: 1, listing_id: 10 },
        { property_id: 2, listing_id: 20 },
      ],
    });
    const parsed = parseToolResult<{
      results: Array<{
        property?: { lot_size?: number | null; lot_size_acres?: number | null };
      }>;
    }>(r);
    // SFH: 45738 sq ft -> 1.05 acres.
    expect(parsed.results[0].property?.lot_size).toBe(45_738);
    expect(parsed.results[0].property?.lot_size_acres).toBe(1.05);
    // Condo: absent lotSqFt -> both null, never 0.
    expect(parsed.results[1].property?.lot_size ?? null).toBeNull();
    expect(parsed.results[1].property?.lot_size_acres ?? null).toBeNull();
  });

  it('resolves a target from property_id alone via redirect + initialInfo (#89)', async () => {
    mockResolveCanonicalUrl.mockResolvedValue(
      'https://www.redfin.com/NC/Lake-Lure/268-Mallard-Rd-28746/home/777'
    );
    mockFetchStingrayJson.mockImplementation(async (path: string) => {
      if (path.includes('initialInfo')) {
        return { resultCode: 0, payload: { propertyId: 777, listingId: 888 } };
      }
      if (path.includes('aboveTheFold')) {
        return {
          resultCode: 0,
          payload: {
            addressSectionInfo: {
              streetAddress: '268 Mallard Rd',
              city: 'Lake Lure',
              state: 'NC',
              zip: '28746',
              latestPriceInfo: { amount: 599_000 },
            },
          },
        };
      }
      // BTF
      return { resultCode: 0, payload: {} };
    });
    const r = await harness.callTool('redfin_bulk_get', {
      targets: [{ property_id: 777 }],
    });
    expect(r.isError).toBeFalsy();
    const parsed = parseToolResult<{
      ok: number;
      errored: number;
      results: Array<{
        error?: string;
        property_id?: number;
        url: string;
        property?: { price: number; listing_id: number };
      }>;
    }>(r);
    expect(mockResolveCanonicalUrl).toHaveBeenCalledWith(777);
    expect(parsed.ok).toBe(1);
    expect(parsed.errored).toBe(0);
    expect(parsed.results[0].property?.price).toBe(599_000);
    expect(parsed.results[0].property?.listing_id).toBe(888);
    expect(parsed.results[0].url).toBe(
      'https://www.redfin.com/NC/Lake-Lure/268-Mallard-Rd-28746/home/777'
    );
  });

  it('captures a per-row error when property_id alone cannot be resolved (#89)', async () => {
    mockResolveCanonicalUrl.mockRejectedValue(
      new Error('Redfin property_id 999 could not be resolved from its id alone')
    );
    const r = await harness.callTool('redfin_bulk_get', {
      targets: [{ property_id: 999 }],
    });
    expect(r.isError).toBeFalsy();
    const parsed = parseToolResult<{
      ok: number;
      errored: number;
      results: Array<{
        error?: string;
        property_id?: number;
        status?: string;
        retryable?: boolean;
      }>;
    }>(r);
    expect(parsed.ok).toBe(0);
    expect(parsed.errored).toBe(1);
    expect(parsed.results[0].property_id).toBe(999);
    expect(parsed.results[0].error).toMatch(/could not be resolved/);
    // Genuine miss preserved: a plain resolution failure is 'other' and
    // NOT retryable — must never be confused with a transient timeout.
    expect(parsed.results[0].status).toBe('other');
    expect(parsed.results[0].retryable).toBe(false);
  });

  it('retries a transient timeout once per row before failing (#78/D3)', async () => {
    // The first ATF fetch for the row times out; the retry succeeds. With
    // retryOnceOnTimeout wrapping the fetch, the row resolves rather than
    // failing on the one-shot rotating-tab/SW-eviction timeout.
    let atfCalls = 0;
    mockFetchStingrayJson.mockImplementation(async (path: string) => {
      if (path.includes('aboveTheFold')) {
        atfCalls++;
        if (atfCalls === 1) {
          throw new FetchproxyTimeoutError({
            url: 'https://www.redfin.com/stingray/api/home/details/aboveTheFold',
            timeoutMs: 30_000,
          });
        }
        return {
          resultCode: 0,
          payload: {
            addressSectionInfo: {
              streetAddress: '1 Main St',
              city: 'X',
              state: 'NC',
              zip: '28746',
              latestPriceInfo: { amount: 100_000 },
            },
          },
        };
      }
      return { resultCode: 0, payload: {} };
    });
    const r = await harness.callTool('redfin_bulk_get', {
      targets: [{ property_id: 1, listing_id: 10 }],
    });
    const parsed = parseToolResult<{
      ok: number;
      results: Array<{ status?: string; property?: { price: number } }>;
    }>(r);
    expect(parsed.ok).toBe(1);
    expect(parsed.results[0].status).toBe('ok');
    expect(parsed.results[0].property?.price).toBe(100_000);
    expect(atfCalls).toBe(2);
  });

  describe('overall hard deadline → partial results, never wedges (D1)', () => {
    const FAST_TUNING = { overallDeadlineMs: 200 };

    it('returns partial results when a single row hangs, others still resolve', async () => {
      // property_id 2 never settles; the overall deadline must fire and the
      // call must return the other rows' real data plus a per-row pending
      // marker for the hung row — NOT hang for the full client timeout.
      const deadlineHarness = await createTestHarness((server) =>
        registerBulkGetTools(server, mockClient, FAST_TUNING)
      );
      mockFetchStingrayJson.mockImplementation(async (path: string) => {
        const m = /propertyId=(\d+)/.exec(path);
        const pid = m ? parseInt(m[1], 10) : 0;
        if (path.includes('aboveTheFold')) {
          if (pid === 2) {
            // Never resolves — simulates the wedging row.
            return new Promise(() => {});
          }
          return {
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
          };
        }
        return { resultCode: 0, payload: {} };
      });
      const r = await deadlineHarness.callTool('redfin_bulk_get', {
        targets: [
          { property_id: 1, listing_id: 10 },
          { property_id: 2, listing_id: 20 },
          { property_id: 3, listing_id: 30 },
        ],
      });
      const parsed = parseToolResult<{
        count: number;
        pending?: number;
        results: Array<{
          property_id?: number;
          property?: { price: number };
          status?: string;
          retryable?: boolean;
          error?: string;
        }>;
      }>(r);
      // Every input target still produces exactly one row, in input order.
      expect(parsed.count).toBe(3);
      expect(parsed.results.map((row) => row.property_id)).toEqual([1, 2, 3]);
      // The good rows returned real data.
      expect(parsed.results[0].property?.price).toBe(100_000);
      expect(parsed.results[2].property?.price).toBe(300_000);
      // The hung row is surfaced as pending — distinct, retryable, NOT a
      // generic miss / not-found.
      expect(parsed.results[1].property).toBeUndefined();
      expect(parsed.results[1].status).toBe('pending');
      expect(parsed.results[1].retryable).toBe(true);
      expect(parsed.results[1].error).not.toMatch(/no listing found/i);
      // The partial-result envelope advertises the pending count.
      expect(parsed.pending).toBe(1);
      await deadlineHarness.close();
    }, 5000);

    it('does not poison the connection: the handler resolves promptly even with a hung row', async () => {
      const deadlineHarness = await createTestHarness((server) =>
        registerBulkGetTools(server, mockClient, FAST_TUNING)
      );
      mockFetchStingrayJson.mockImplementation(async (path: string) => {
        const m = /propertyId=(\d+)/.exec(path);
        const pid = m ? parseInt(m[1], 10) : 0;
        if (path.includes('aboveTheFold')) {
          if (pid === 5) return new Promise(() => {});
          return {
            resultCode: 0,
            payload: {
              addressSectionInfo: {
                streetAddress: `${pid} Main St`,
                city: 'X',
                state: 'NC',
                zip: '28746',
                latestPriceInfo: { amount: 1 },
              },
            },
          };
        }
        return { resultCode: 0, payload: {} };
      });
      const start = Date.now();
      const r = await deadlineHarness.callTool('redfin_bulk_get', {
        targets: [
          { property_id: 1, listing_id: 10 },
          { property_id: 5, listing_id: 50 },
          { property_id: 9, listing_id: 90 },
        ],
      });
      const elapsed = Date.now() - start;
      expect(r.isError).toBeFalsy();
      expect(elapsed).toBeLessThan(3000);
      await deadlineHarness.close();
    }, 5000);

    it('all rows resolving before the deadline → no pending marker', async () => {
      const deadlineHarness = await createTestHarness((server) =>
        registerBulkGetTools(server, mockClient, FAST_TUNING)
      );
      mockFetchStingrayJson.mockImplementation(async (path: string) => {
        if (path.includes('aboveTheFold')) {
          return {
            resultCode: 0,
            payload: {
              addressSectionInfo: {
                streetAddress: '1 Main St',
                city: 'X',
                state: 'NC',
                zip: '28746',
                latestPriceInfo: { amount: 1 },
              },
            },
          };
        }
        return { resultCode: 0, payload: {} };
      });
      const r = await deadlineHarness.callTool('redfin_bulk_get', {
        targets: [
          { property_id: 1, listing_id: 10 },
          { property_id: 2, listing_id: 20 },
        ],
      });
      const parsed = parseToolResult<{
        pending?: number;
        results: Array<{ status?: string }>;
      }>(r);
      expect(parsed.pending ?? 0).toBe(0);
      expect(parsed.results.every((row) => row.status === 'ok')).toBe(true);
      await deadlineHarness.close();
    });
  });

  /**
   * `redfin_bulk_get` takes up to 200 targets, so it is where the un-adopted
   * `view` cost the most: 200 raw CDN photo URLs in one response, none of them
   * readable by the caller. The envelope's counters (`count`/`ok`/`errored`)
   * are scalars beside the array and must survive the recursion untouched —
   * a projection that ate one of those would misreport the batch.
   */
  describe('view', () => {
    const mockPhotoAtf = () => {
      mockFetchStingrayJson.mockImplementation(async (path: string) => {
        if (path.includes('aboveTheFold')) {
          return {
            resultCode: 0,
            payload: {
              addressSectionInfo: {
                streetAddress: '1 Main St',
                city: 'X',
                state: 'NC',
                zip: '28746',
                latestPriceInfo: { amount: 250_000 },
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
        }
        return { resultCode: 0, payload: {} };
      });
    };
    const twoTargets = [
      { property_id: 1, listing_id: 10 },
      { property_id: 2, listing_id: 20 },
    ];

    it('strips primary_photo_url from every row by default, envelope intact', async () => {
      mockPhotoAtf();
      const r = await harness.callTool('redfin_bulk_get', { targets: twoTargets });
      const parsed = parseToolResult<{
        count: number;
        ok: number;
        errored: number;
        results: Array<{
          status?: string;
          property?: { primary_photo_url?: string; price?: number };
        }>;
      }>(r);
      expect(parsed.count).toBe(2);
      expect(parsed.ok).toBe(2);
      expect(parsed.errored).toBe(0);
      for (const row of parsed.results) {
        expect(row.status).toBe('ok');
        expect(row.property?.primary_photo_url).toBeUndefined();
        expect(row.property?.price).toBe(250_000);
      }
    });

    it('full keeps it on every row', async () => {
      mockPhotoAtf();
      const r = await harness.callTool('redfin_bulk_get', {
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

  it('caps targets at 200', async () => {
    const r = await harness.callTool('redfin_bulk_get', {
      targets: Array.from({ length: 201 }, (_, i) => ({
        property_id: i + 1,
        listing_id: 999,
      })),
    });
    expect(r.isError).toBeTruthy();
  });

  it('rejects empty targets array', async () => {
    const r = await harness.callTool('redfin_bulk_get', { targets: [] });
    expect(r.isError).toBeTruthy();
  });
});

describe('redfin_bulk_get stops issuing fetches after the deadline (fleet-audit #956)', () => {
  it('neither dequeues queued targets nor retries timed-out in-flight rows once the deadline answered pending', async () => {
    const gate = createFetchGate();
    const h = await createTestHarness((server) =>
      registerBulkGetTools(server, mockClient, { overallDeadlineMs: 100 })
    );
    mockFetchStingrayJson.mockImplementation(() => gate.hold());
    const r = await h.callTool('redfin_bulk_get', {
      targets: Array.from({ length: 10 }, (_, i) => ({
        property_id: i + 1,
        listing_id: (i + 1) * 10,
      })),
    });
    const parsed = parseToolResult<{ pending?: number }>(r);
    expect(parsed.pending).toBe(10);
    const callsAtDeadline = mockFetchStingrayJson.mock.calls.length;
    // 6 in-flight rows x (ATF + BTF).
    expect(callsAtDeadline).toBe(12);
    // The hung in-flight fetches now fail with a retryable bridge timeout.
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
