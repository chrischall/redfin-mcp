import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import type { RedfinClient } from '../../src/client.js';
import {
  InvalidPropertyUrlError,
  buildCanonicalUrl,
  extractPropertyIdFromUrl,
  fetchAndFormatProperty,
  format,
  registerPropertyTools,
  resolveIds,
} from '../../src/tools/properties.js';
import { createTestHarness, parseToolResult } from '@chrischall/mcp-utils/test';

const mockFetchStingrayJson = vi.fn();
const mockResolveCanonicalUrl = vi.fn();
const mockClient = {
  fetchStingrayJson: mockFetchStingrayJson,
  resolveCanonicalUrl: mockResolveCanonicalUrl,
} as unknown as RedfinClient;

let harness: Awaited<ReturnType<typeof createTestHarness>>;
// Default to a rejecting promise so unconfigured calls (e.g. BTF in tests
// that only care about ATF) behave like production — caught and treated as null.
beforeEach(() => {
  vi.clearAllMocks();
  mockFetchStingrayJson.mockRejectedValue(new Error('no mock configured'));
});
afterAll(async () => {
  if (harness) await harness.close();
});

describe('extractPropertyIdFromUrl', () => {
  it('finds the /home/<id> segment in a canonical URL', () => {
    expect(
      extractPropertyIdFromUrl(
        'https://www.redfin.com/NY/Brooklyn/42-Monroe-St-11238/home/40732555'
      )
    ).toBe('40732555');
  });

  it('returns null for a URL missing the /home/<id> segment', () => {
    expect(
      extractPropertyIdFromUrl('/NC/Lake-Lure/268-Mallard-Rd-28746')
    ).toBeNull();
  });

  it('handles trailing slash + query string', () => {
    expect(
      extractPropertyIdFromUrl('/NY/Brooklyn/foo/home/12345/?ref=share')
    ).toBe('12345');
  });
});

describe('resolveIds URL validation', () => {
  it('throws InvalidPropertyUrlError when url lacks /home/<id> segment', async () => {
    await expect(
      resolveIds(mockClient, {
        url: '/NC/Lake-Lure/268-Mallard-Rd-28746',
      })
    ).rejects.toBeInstanceOf(InvalidPropertyUrlError);
    // We bailed early — no initialInfo call.
    expect(mockFetchStingrayJson).not.toHaveBeenCalled();
  });

  it('proceeds past validation when the URL has a /home/<id> segment', async () => {
    mockFetchStingrayJson.mockResolvedValueOnce({
      resultCode: 0,
      payload: { propertyId: 42, listingId: 100 },
    });
    const ids = await resolveIds(mockClient, {
      url: '/NY/Brooklyn/foo/home/42',
    });
    expect(ids.propertyId).toBe(42);
    expect(ids.listingId).toBe(100);
  });

  it('throws a hint-laden error when initialInfo returns no IDs for a well-formed URL', async () => {
    mockFetchStingrayJson.mockResolvedValueOnce({
      resultCode: 0,
      payload: {},
    });
    await expect(
      resolveIds(mockClient, { url: '/NY/Brooklyn/foo/home/42' })
    ).rejects.toThrow(/may have been delisted/);
  });

  it('skips initialInfo when property_id + listing_id are provided', async () => {
    const ids = await resolveIds(mockClient, {
      property_id: 42,
      listing_id: 100,
    });
    expect(ids.propertyId).toBe(42);
    expect(mockFetchStingrayJson).not.toHaveBeenCalled();
  });

  it('resolves from property_id alone via the /home/<id> redirect then initialInfo (#89)', async () => {
    // /home/12345 redirects to the canonical slug; we then run initialInfo
    // on that slug to recover propertyId + listingId.
    mockResolveCanonicalUrl.mockResolvedValueOnce(
      'https://www.redfin.com/NC/Lake-Lure/268-Mallard-Rd-28746/home/12345'
    );
    mockFetchStingrayJson.mockResolvedValueOnce({
      resultCode: 0,
      payload: { propertyId: 12345, listingId: 999 },
    });
    const ids = await resolveIds(mockClient, { property_id: 12345 });
    expect(mockResolveCanonicalUrl).toHaveBeenCalledWith(12345);
    expect(ids.propertyId).toBe(12345);
    expect(ids.listingId).toBe(999);
    expect(ids.canonicalUrl).toBe(
      'https://www.redfin.com/NC/Lake-Lure/268-Mallard-Rd-28746/home/12345'
    );
    // initialInfo was called with the recovered canonical path.
    const initPath = mockFetchStingrayJson.mock.calls[0][0] as string;
    expect(initPath).toMatch(/initialInfo\?path=/);
    expect(initPath).toContain(encodeURIComponent('/NC/Lake-Lure/268-Mallard-Rd-28746/home/12345'));
  });

  it('propagates the redirect-resolve error when property_id alone cannot be resolved (#89)', async () => {
    mockResolveCanonicalUrl.mockRejectedValueOnce(
      new Error('Redfin property_id 12345 could not be resolved from its id alone')
    );
    await expect(
      resolveIds(mockClient, { property_id: 12345 })
    ).rejects.toThrow(/could not be resolved/);
    // We never reached initialInfo.
    expect(mockFetchStingrayJson).not.toHaveBeenCalled();
  });
});

describe('buildCanonicalUrl', () => {
  it('builds /<STATE>/<City>/<Street>-<ZIP>/home/<id> with dashes for spaces', () => {
    const url = buildCanonicalUrl(
      {
        streetAddress: { assembledAddress: '268 Mallard Rd' },
        city: 'Lake Lure',
        state: 'NC',
        zip: '28746',
      },
      12345
    );
    expect(url).toBe(
      'https://www.redfin.com/NC/Lake-Lure/268-Mallard-Rd-28746/home/12345'
    );
  });

  it('accepts streetAddress as a plain string', () => {
    const url = buildCanonicalUrl(
      { streetAddress: '42 Monroe St', city: 'Brooklyn', state: 'NY', zip: '11238' },
      40732555
    );
    expect(url).toBe(
      'https://www.redfin.com/NY/Brooklyn/42-Monroe-St-11238/home/40732555'
    );
  });

  it('returns null when any address part is missing', () => {
    expect(
      buildCanonicalUrl({ streetAddress: 'x', city: 'X', state: 'NY' }, 1)
    ).toBeNull();
    expect(
      buildCanonicalUrl({ streetAddress: 'x', state: 'NY', zip: '1' }, 1)
    ).toBeNull();
    expect(buildCanonicalUrl(undefined, 1)).toBeNull();
    expect(
      buildCanonicalUrl(
        { streetAddress: 'x', city: 'X', state: 'NY', zip: '1' },
        undefined
      )
    ).toBeNull();
  });

  it('collapses multiple consecutive whitespace into a single dash', () => {
    const url = buildCanonicalUrl(
      {
        streetAddress: '155  Quail   Cove Blvd',
        city: 'Lake  Lure',
        state: 'NC',
        zip: '28746',
      },
      77
    );
    expect(url).toBe(
      'https://www.redfin.com/NC/Lake-Lure/155-Quail-Cove-Blvd-28746/home/77'
    );
  });
});

describe('format', () => {
  it('flattens initialInfo + aboveTheFold into one object', () => {
    const out = format(
      {
        propertyId: 42,
        listingId: 100,
        marketId: 4,
        marketName: 'NYC',
        mlsId: { value: 'MLS-1' },
        latLong: { value: { latitude: 40.6, longitude: -74.0 } },
      },
      {
        addressSectionInfo: {
          streetAddress: { assembledAddress: '1 Main St' },
          city: 'Brooklyn',
          state: 'NY',
          zip: '11238',
          beds: 3,
          baths: 2,
          sqFt: { value: 1500 },
          pricePerSqFt: { value: 600 },
          yearBuilt: { value: 1925 },
          latestPriceInfo: { amount: 900_000, label: 'List Price' },
          status: { displayValue: 'Active' },
          cumulativeDaysOnMarket: 14,
          daysOnMarketLabel: '14 days',
        },
        mediaBrowserInfo: {
          photos: [
            { photoUrls: { fullScreenPhotoUrl: 'https://x/photo.jpg' } },
          ],
        },
      },
      'https://www.redfin.com/NY/Brooklyn/42'
    );

    expect(out).toMatchObject({
      property_id: 42,
      listing_id: 100,
      market_id: 4,
      market_name: 'NYC',
      mls_id: 'MLS-1',
      url: 'https://www.redfin.com/NY/Brooklyn/42',
      address: '1 Main St, Brooklyn, NY, 11238',
      beds: 3,
      baths: 2,
      sqft: 1500,
      price_per_sqft: 600,
      year_built: 1925,
      price: 900_000,
      price_label: 'List Price',
      status: 'Active',
      cumulative_days_on_market: 14,
      latitude: 40.6,
      longitude: -74.0,
      primary_photo_url: 'https://x/photo.jpg',
    });
  });

  it('falls back from latestPriceInfo to priceInfo for price', () => {
    const out = format(
      { propertyId: 1, listingId: 2 },
      {
        addressSectionInfo: {
          streetAddress: '1 X',
          city: 'X',
          state: 'NY',
          zip: '11111',
          priceInfo: { amount: 500_000, label: 'Listed' },
        },
      },
      'https://www.redfin.com/x'
    );
    expect(out.price).toBe(500_000);
    expect(out.price_label).toBe('Listed');
  });

  it('handles streetAddress as a plain string', () => {
    const out = format(
      { propertyId: 1 },
      {
        addressSectionInfo: {
          streetAddress: '5 Plain St',
          city: 'Y',
          state: 'NY',
          zip: '11111',
        },
      },
      'https://www.redfin.com/y'
    );
    expect(out.address).toBe('5 Plain St, Y, NY, 11111');
  });

  it('omits address when nothing populated', () => {
    const out = format(null, null, 'https://www.redfin.com/h');
    expect(out.address).toBeUndefined();
    expect(out.url).toBe('https://www.redfin.com/h');
  });

  it('emits lot_size + lot_size_acres from the lotSqFt option (#81, #82)', () => {
    const out = format(
      { propertyId: 1, listingId: 2 },
      { addressSectionInfo: { streetAddress: '158 Raven Blvd' } },
      'https://www.redfin.com/x',
      { lotSqFt: 45_738 }
    );
    expect(out.lot_size).toBe(45_738);
    expect(out.lot_size_acres).toBe(1.05);
  });

  it('lot_size + lot_size_acres are null (not 0) when lotSqFt is absent (#81, #82)', () => {
    const out = format(
      { propertyId: 1, listingId: 2 },
      { addressSectionInfo: { streetAddress: '155 Quail Cove Blvd' } },
      'https://www.redfin.com/x'
    );
    expect(out.lot_size).toBeNull();
    expect(out.lot_size_acres).toBeNull();
  });
});

describe('fetchAndFormatProperty (shared pipeline)', () => {
  it('with IDs: fetches ATF + BTF in parallel and formats, folding BTF-derived fields', async () => {
    // ATF then BTF (parallel, but mock resolves in registration order).
    mockFetchStingrayJson
      .mockResolvedValueOnce({
        resultCode: 0,
        payload: {
          addressSectionInfo: {
            streetAddress: '1 Main St',
            city: 'Lake Lure',
            state: 'NC',
            zip: '28746',
            beds: 3,
          },
        },
      })
      .mockResolvedValueOnce({
        resultCode: 0,
        payload: {
          propertyHistoryInfo: {
            events: [
              { eventDescription: 'Sold (MLS)', eventDate: 1_700_000_000_000, price: 450_000 },
            ],
          },
          publicRecordsInfo: {
            basicInfo: { lotSqFt: 43_560 }, // exactly 1 acre
            taxInfo: { taxesDue: 5_200 },
          },
        },
      });

    const out = await fetchAndFormatProperty(mockClient, {
      property_id: 7,
      listing_id: 77,
    });

    // Both endpoints were hit.
    expect(mockFetchStingrayJson).toHaveBeenCalledTimes(2);
    expect(mockFetchStingrayJson.mock.calls[0][0]).toMatch(/aboveTheFold\?propertyId=7/);
    expect(mockFetchStingrayJson.mock.calls[1][0]).toMatch(/belowTheFold\?propertyId=7/);

    expect(out.btf).not.toBeNull();
    expect(out.property).toBeDefined();
    expect(out.property?.beds).toBe(3);
    // BTF-derived fields folded into the formatted record.
    expect(out.property?.last_sold_price).toBe(450_000);
    expect(out.property?.lot_size).toBe(43_560);
    expect(out.property?.lot_size_acres).toBe(1);
    expect(out.property?.tax_annual).toBe(5_200);
  });

  it('withBelowTheFold: false skips BTF + format (photos path)', async () => {
    mockFetchStingrayJson.mockResolvedValueOnce({
      resultCode: 0,
      payload: {
        addressSectionInfo: { streetAddress: '2 Oak Ave', beds: 2 },
      },
    });

    const out = await fetchAndFormatProperty(
      mockClient,
      { property_id: 9, listing_id: 99 },
      { withBelowTheFold: false }
    );

    // ONLY aboveTheFold — no belowTheFold call.
    expect(mockFetchStingrayJson).toHaveBeenCalledTimes(1);
    expect(mockFetchStingrayJson.mock.calls[0][0]).toMatch(/aboveTheFold/);
    expect(out.btf).toBeNull();
    expect(out.property).toBeUndefined();
    expect(out.atf?.addressSectionInfo?.beds).toBe(2);
  });

  it('a BTF fetch failure degrades to btf: null without failing the row', async () => {
    mockFetchStingrayJson
      .mockResolvedValueOnce({
        resultCode: 0,
        payload: { addressSectionInfo: { streetAddress: '3 Pine', beds: 1 } },
      })
      .mockRejectedValueOnce(new Error('BTF 500'));

    const out = await fetchAndFormatProperty(mockClient, {
      property_id: 5,
      listing_id: 55,
    });
    expect(out.btf).toBeNull();
    expect(out.btfError).toBe('BTF 500');
    expect(out.property?.beds).toBe(1);
    // BTF-derived fields fall back to null cleanly.
    expect(out.property?.last_sold_price).toBeNull();
  });
});

describe('redfin_get_property tool', () => {
  it('setup', async () => {
    harness = await createTestHarness((server) =>
      registerPropertyTools(server, mockClient)
    );
  });

  it('with url: calls initialInfo then aboveTheFold', async () => {
    mockFetchStingrayJson
      .mockResolvedValueOnce({
        resultCode: 0,
        payload: { propertyId: 42, listingId: 100, marketId: 4 },
      })
      .mockResolvedValueOnce({
        resultCode: 0,
        payload: {
          addressSectionInfo: {
            streetAddress: '1 Main',
            city: 'X',
            state: 'NY',
            zip: '11111',
            beds: 2,
            baths: 1,
          },
        },
      });

    const result = await harness.callTool('redfin_get_property', {
      url: '/NY/X/1-Main/home/42',
    });
    expect(result.isError).toBeFalsy();

    const initPath = mockFetchStingrayJson.mock.calls[0][0] as string;
    expect(initPath).toMatch(/initialInfo\?path=%2FNY%2FX%2F1-Main%2Fhome%2F42/);
    const atfPath = mockFetchStingrayJson.mock.calls[1][0] as string;
    expect(atfPath).toMatch(/aboveTheFold\?/);
    expect(atfPath).toMatch(/propertyId=42/);
    expect(atfPath).toMatch(/listingId=100/);

    const parsed = parseToolResult<{ property_id: number; beds: number }>(
      result
    );
    expect(parsed.property_id).toBe(42);
    expect(parsed.beds).toBe(2);
  });

  it('with property_id + listing_id: skips initialInfo', async () => {
    mockFetchStingrayJson.mockResolvedValueOnce({
      resultCode: 0,
      payload: { addressSectionInfo: { streetAddress: 'x', beds: 4 } },
    });

    const result = await harness.callTool('redfin_get_property', {
      property_id: 99,
      listing_id: 999,
    });
    expect(result.isError).toBeFalsy();
    // Now hits both ATF and BTF in parallel — was 1 call, now 2.
    expect(mockFetchStingrayJson).toHaveBeenCalledTimes(2);
    expect(mockFetchStingrayJson.mock.calls[0][0]).toMatch(
      /aboveTheFold\?propertyId=99/
    );
  });

  it('with property_id + listing_id: returns canonical full URL (not /home/<id> short form)', async () => {
    mockFetchStingrayJson.mockResolvedValueOnce({
      resultCode: 0,
      payload: {
        addressSectionInfo: {
          streetAddress: { assembledAddress: '268 Mallard Rd' },
          city: 'Lake Lure',
          state: 'NC',
          zip: '28746',
        },
      },
    });

    const result = await harness.callTool('redfin_get_property', {
      property_id: 12345,
      listing_id: 99,
    });
    const parsed = parseToolResult<{ url: string }>(result);
    expect(parsed.url).toBe(
      'https://www.redfin.com/NC/Lake-Lure/268-Mallard-Rd-28746/home/12345'
    );
  });

  it('falls back to /home/<id> when ATF address data is incomplete', async () => {
    mockFetchStingrayJson.mockResolvedValueOnce({
      resultCode: 0,
      payload: { addressSectionInfo: { streetAddress: '5 X St' } }, // no city/state/zip
    });

    const result = await harness.callTool('redfin_get_property', {
      property_id: 12345,
      listing_id: 99,
    });
    const parsed = parseToolResult<{ url: string }>(result);
    expect(parsed.url).toBe('https://www.redfin.com/home/12345');
  });

  it('errors when neither url nor property_id+listing_id provided', async () => {
    const result = await harness.callTool('redfin_get_property', {});
    expect(result.isError).toBeTruthy();
  });

  it('with property_id alone: follows the /home/<id> redirect, runs initialInfo, then ATF (#89)', async () => {
    mockResolveCanonicalUrl.mockResolvedValueOnce(
      'https://www.redfin.com/NC/Lake-Lure/268-Mallard-Rd-28746/home/12345'
    );
    mockFetchStingrayJson
      .mockResolvedValueOnce({
        // initialInfo on the recovered slug
        resultCode: 0,
        payload: { propertyId: 12345, listingId: 888, marketId: 7 },
      })
      .mockResolvedValueOnce({
        // ATF
        resultCode: 0,
        payload: {
          addressSectionInfo: {
            streetAddress: '268 Mallard Rd',
            city: 'Lake Lure',
            state: 'NC',
            zip: '28746',
            beds: 3,
          },
        },
      });
    const result = await harness.callTool('redfin_get_property', {
      property_id: 12345,
    });
    expect(result.isError).toBeFalsy();
    expect(mockResolveCanonicalUrl).toHaveBeenCalledWith(12345);
    const initPath = mockFetchStingrayJson.mock.calls[0][0] as string;
    expect(initPath).toMatch(/initialInfo\?path=/);
    const parsed = parseToolResult<{
      property_id: number;
      listing_id: number;
      beds: number;
      url: string;
    }>(result);
    expect(parsed.property_id).toBe(12345);
    expect(parsed.listing_id).toBe(888);
    expect(parsed.beds).toBe(3);
    expect(parsed.url).toBe(
      'https://www.redfin.com/NC/Lake-Lure/268-Mallard-Rd-28746/home/12345'
    );
  });

  it('errors with InvalidPropertyUrlError when URL has no /home/<id> segment', async () => {
    const result = await harness.callTool('redfin_get_property', {
      url: '/NC/Lake-Lure/268-Mallard-Rd-28746',
    });
    expect(result.isError).toBeTruthy();
    const text = (result.content[0] as { text: string }).text;
    expect(text).toMatch(/doesn't contain the required `\/home\/<propertyId>`/);
    // Bailed before initialInfo — no network call.
    expect(mockFetchStingrayJson).not.toHaveBeenCalled();
  });

  it('errors with the delisted/slug-change hint when initialInfo returns no IDs for a well-formed URL', async () => {
    mockFetchStingrayJson.mockResolvedValueOnce({
      resultCode: 0,
      payload: {},
    });
    const result = await harness.callTool('redfin_get_property', {
      url: '/NY/Brooklyn/foo/home/42',
    });
    expect(result.isError).toBeTruthy();
    const text = (result.content[0] as { text: string }).text;
    expect(text).toMatch(/may have been delisted/);
  });

  it('omits `description` by default and surfaces `extracted_features` when prose is present', async () => {
    mockFetchStingrayJson.mockResolvedValueOnce({
      resultCode: 0,
      payload: {
        addressSectionInfo: { streetAddress: '268 Mallard Rd', city: 'Lake Lure', state: 'NC', zip: '28746' },
        mainHouseInfo: {
          publicRemarksParagraph:
            'Stunning waterfront retreat with hot tub and unfinished basement. Located in Rumbling Bald.',
        },
      },
    });
    const result = await harness.callTool('redfin_get_property', {
      property_id: 12345,
      listing_id: 99,
    });
    const parsed = parseToolResult<{
      description?: string;
      extracted_features?: {
        lake_front: boolean;
        hot_tub: boolean;
        basement: string | null;
        community: string | null;
      };
    }>(result);
    expect(parsed.description).toBeUndefined();
    expect(parsed.extracted_features).toBeDefined();
    expect(parsed.extracted_features?.lake_front).toBe(true);
    expect(parsed.extracted_features?.hot_tub).toBe(true);
    expect(parsed.extracted_features?.basement).toBe('unfinished');
    expect(parsed.extracted_features?.community).toBe('Rumbling Bald');
  });

  it('emits `description` when include_description=true is set', async () => {
    mockFetchStingrayJson.mockResolvedValueOnce({
      resultCode: 0,
      payload: {
        addressSectionInfo: { streetAddress: '268 Mallard Rd' },
        mainHouseInfo: { publicRemarksParagraph: 'Beautiful home.' },
      },
    });
    const result = await harness.callTool('redfin_get_property', {
      property_id: 12345,
      listing_id: 99,
      include_description: true,
    });
    const parsed = parseToolResult<{ description?: string }>(result);
    expect(parsed.description).toBe('Beautiful home.');
  });

  it('omits `extracted_features` when no prose is present', async () => {
    mockFetchStingrayJson.mockResolvedValueOnce({
      resultCode: 0,
      payload: {
        addressSectionInfo: { streetAddress: '268 Mallard Rd' },
      },
    });
    const result = await harness.callTool('redfin_get_property', {
      property_id: 12345,
      listing_id: 99,
    });
    const parsed = parseToolResult<{ extracted_features?: unknown }>(result);
    expect(parsed.extracted_features).toBeUndefined();
  });

  it('emits `portal_url_hyperlink`, `hoa_monthly_usd` and `price_drop_*` derived fields', async () => {
    mockFetchStingrayJson.mockResolvedValueOnce({
      resultCode: 0,
      payload: {
        addressSectionInfo: {
          streetAddress: { assembledAddress: '268 Mallard Rd' },
          city: 'Lake Lure',
          state: 'NC',
          zip: '28746',
          latestPriceInfo: { amount: 480_000 },
          previousPriceInfo: { amount: 500_000 },
        },
        mainHouseInfo: {
          hoaDues: { amount: 4967, frequency: 'Annually' },
        },
      },
    });
    const result = await harness.callTool('redfin_get_property', {
      property_id: 12345,
      listing_id: 99,
    });
    const parsed = parseToolResult<{
      portal_url_hyperlink: string;
      previous_list_price: number;
      price_drop_amount: number;
      price_drop_percent: number;
      hoa_monthly_usd: number;
    }>(result);
    expect(parsed.portal_url_hyperlink).toBe(
      '=HYPERLINK("https://www.redfin.com/NC/Lake-Lure/268-Mallard-Rd-28746/home/12345","Redfin")'
    );
    expect(parsed.previous_list_price).toBe(500_000);
    expect(parsed.price_drop_amount).toBe(20_000);
    expect(parsed.price_drop_percent).toBe(4.0);
    expect(parsed.hoa_monthly_usd).toBe(414); // 4967/12 rounded
  });

  it('surfaces last_sold_* from belowTheFold price history (#50)', async () => {
    mockFetchStingrayJson
      .mockResolvedValueOnce({
        // ATF
        resultCode: 0,
        payload: { addressSectionInfo: { streetAddress: 'x' } },
      })
      .mockResolvedValueOnce({
        // BTF
        resultCode: 0,
        payload: {
          propertyHistoryInfo: {
            events: [
              {
                eventDescription: 'Sold (Public Records)',
                eventDate: 1_700_000_000_000,
                price: 550_000,
              },
              { eventDescription: 'Listed', eventDate: 1_600_000_000_000 },
            ],
          },
          publicRecordsInfo: { taxInfo: { taxesDue: 5400 } },
        },
      });
    const result = await harness.callTool('redfin_get_property', {
      property_id: 12345,
      listing_id: 99,
    });
    const parsed = parseToolResult<{
      last_sold_date: string;
      last_sold_price: number;
      tax_annual: number;
      tax_status: string | null;
    }>(result);
    expect(parsed.last_sold_price).toBe(550_000);
    expect(parsed.last_sold_date).toBe('2023-11-14');
    expect(parsed.tax_annual).toBe(5400);
    expect(parsed.tax_status).toBeNull();
  });

  it('nulls out tax_annual when raw is 0/1 placeholder (#36)', async () => {
    mockFetchStingrayJson
      .mockResolvedValueOnce({
        resultCode: 0,
        payload: { addressSectionInfo: { streetAddress: 'x' } },
      })
      .mockResolvedValueOnce({
        resultCode: 0,
        payload: { publicRecordsInfo: { taxInfo: { taxesDue: 1 } } },
      });
    const result = await harness.callTool('redfin_get_property', {
      property_id: 12345,
      listing_id: 99,
    });
    const parsed = parseToolResult<{
      tax_annual: number | null;
      tax_status: string | null;
    }>(result);
    expect(parsed.tax_annual).toBeNull();
    expect(parsed.tax_status).toBe('not_yet_assessed');
  });

  it('bundles price_history + events_normalized when include_price_history=true (#49)', async () => {
    mockFetchStingrayJson
      .mockResolvedValueOnce({
        resultCode: 0,
        payload: { addressSectionInfo: { streetAddress: 'x' } },
      })
      .mockResolvedValueOnce({
        resultCode: 0,
        payload: {
          propertyHistoryInfo: {
            events: [
              {
                eventDescription: 'Listed',
                eventDate: Date.parse('2024-01-01'),
                price: 500_000,
              },
              {
                eventDescription: 'Sold (MLS)',
                eventDate: Date.parse('2024-02-01'),
                price: 480_000,
              },
            ],
          },
        },
      });
    const r = await harness.callTool('redfin_get_property', {
      property_id: 12345,
      listing_id: 99,
      include_price_history: true,
    });
    const parsed = parseToolResult<{
      price_history?: Array<{ event: string }>;
      events_normalized?: Array<{ type: string }>;
      tax_history?: unknown;
    }>(r);
    expect(parsed.price_history).toHaveLength(2);
    expect(parsed.events_normalized).toHaveLength(2);
    // Newest-first to tandem-index with `price_history`.
    expect(parsed.events_normalized?.[0].type).toBe('Sold');
    expect(parsed.events_normalized?.[1].type).toBe('Listed');
    // Tax history NOT requested → omitted.
    expect(parsed.tax_history).toBeUndefined();
  });

  it('bundles tax_history when include_tax_history=true (#49)', async () => {
    mockFetchStingrayJson
      .mockResolvedValueOnce({
        resultCode: 0,
        payload: { addressSectionInfo: { streetAddress: 'x' } },
      })
      .mockResolvedValueOnce({
        resultCode: 0,
        payload: {
          publicRecordsInfo: {
            allTaxInfo: [
              { rollYear: 2024, taxesDue: 5400 },
              { rollYear: 2023, taxesDue: 5200 },
            ],
          },
        },
      });
    const r = await harness.callTool('redfin_get_property', {
      property_id: 12345,
      listing_id: 99,
      include_tax_history: true,
    });
    const parsed = parseToolResult<{
      tax_history?: Array<{ year: number; taxes_paid: number }>;
      price_history?: unknown;
    }>(r);
    expect(parsed.tax_history).toHaveLength(2);
    expect(parsed.tax_history?.[0].year).toBe(2024);
    expect(parsed.price_history).toBeUndefined();
  });

  it('surfaces lot_size + lot_size_acres for a SFH (158 Raven Blvd, #81/#82)', async () => {
    mockFetchStingrayJson
      .mockResolvedValueOnce({
        // ATF
        resultCode: 0,
        payload: {
          addressSectionInfo: {
            streetAddress: '158 Raven Blvd',
            city: 'Lake Lure',
            state: 'NC',
            zip: '28746',
          },
        },
      })
      .mockResolvedValueOnce({
        // BTF — real basicInfo shape captured live for home_id 112653221
        resultCode: 0,
        payload: {
          publicRecordsInfo: {
            basicInfo: {
              propertyTypeName: 'Single Family Residential',
              lotSqFt: 45_738,
            },
          },
        },
      });
    const result = await harness.callTool('redfin_get_property', {
      property_id: 112653221,
      listing_id: 211233165,
    });
    const parsed = parseToolResult<{
      lot_size: number | null;
      lot_size_acres: number | null;
    }>(result);
    expect(parsed.lot_size).toBe(45_738);
    expect(parsed.lot_size_acres).toBe(1.05);
  });

  it('nulls lot_size + lot_size_acres for a condo with no lot (155 Quail Cove, #81/#82)', async () => {
    mockFetchStingrayJson
      .mockResolvedValueOnce({
        // ATF
        resultCode: 0,
        payload: {
          addressSectionInfo: {
            streetAddress: '155 Quail Cove Blvd',
            city: 'Lake Lure',
            state: 'NC',
            zip: '28746',
          },
        },
      })
      .mockResolvedValueOnce({
        // BTF — real condo basicInfo: lotSqFt is absent entirely
        resultCode: 0,
        payload: {
          publicRecordsInfo: {
            basicInfo: {
              propertyTypeName: 'Condo/Co-op',
            },
          },
        },
      });
    const result = await harness.callTool('redfin_get_property', {
      property_id: 112652095,
      listing_id: 212820258,
    });
    const parsed = parseToolResult<{
      lot_size: number | null;
      lot_size_acres: number | null;
    }>(result);
    expect(parsed.lot_size).toBeNull();
    expect(parsed.lot_size_acres).toBeNull();
    // Must be null, never the 0 placeholder.
    expect(parsed.lot_size).not.toBe(0);
    expect(parsed.lot_size_acres).not.toBe(0);
  });

  it('emits address_alternates when MLS-feed addresses differ from primary (#42)', async () => {
    mockFetchStingrayJson.mockResolvedValueOnce({
      resultCode: 0,
      payload: {
        addressSectionInfo: {
          streetAddress: '109 Overlook Point Ln',
          city: 'X',
          state: 'NC',
          zip: '28746',
        },
        mainHouseInfo: {
          unparsedAddress: '169 Overlook Point Ln, X, NC 28746',
        },
      },
    });
    const result = await harness.callTool('redfin_get_property', {
      property_id: 12345,
      listing_id: 99,
    });
    const parsed = parseToolResult<{ address_alternates?: string[] }>(result);
    expect(parsed.address_alternates).toEqual([
      '169 Overlook Point Ln, X, NC 28746',
    ]);
  });
  /**
   * `redfin_get_property` did not take a `view` at all until this change,
   * while `format()` unconditionally emits `primary_photo_url` — a raw Redfin
   * CDN URL lifted verbatim off `mediaBrowserInfo.photos[0].photoUrls`. That is
   * the exact field shape the compact rung exists to remove, and it was the one
   * pass-through field on the fattest read tool in the server.
   *
   * Note which way this cuts versus saved.ts: `image_url` there is CONSTRUCTED
   * by this repo from mlsId + dataSourceId, so it is KEPT. This one is not
   * derived from anything — nothing here knows what it is — so it goes.
   */
  describe('view', () => {
    const withPhoto = {
      resultCode: 0,
      payload: {
        addressSectionInfo: {
          streetAddress: '1 Main',
          city: 'X',
          state: 'NC',
          zip: '28746',
          beds: 3,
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

    it('drops primary_photo_url on the DEFAULT (compact) rung, keeping the rest', async () => {
      mockFetchStingrayJson.mockResolvedValueOnce(withPhoto);
      const result = await harness.callTool('redfin_get_property', {
        property_id: 1,
        listing_id: 2,
      });
      const parsed = parseToolResult<{
        primary_photo_url?: string;
        beds?: number;
        url?: string;
      }>(result);
      expect(parsed.primary_photo_url).toBeUndefined();
      // Subtractive only: the strip must not take the record with it. `url` is
      // a redfin.com page, not a picture, and it is how a caller gets back to
      // the listing.
      expect(parsed.beds).toBe(3);
      expect(parsed.url).toContain('/home/1');
    });

    it('full returns primary_photo_url untouched', async () => {
      mockFetchStingrayJson.mockResolvedValueOnce(withPhoto);
      const result = await harness.callTool('redfin_get_property', {
        property_id: 1,
        listing_id: 2,
        view: 'full',
      });
      const parsed = parseToolResult<{ primary_photo_url?: string }>(result);
      expect(parsed.primary_photo_url).toBe(
        'https://ssl.cdn-redfin.com/photo/641/bigphoto/849/x_0.jpg'
      );
    });

    it('drops it even when the CDN URL carries no image extension', async () => {
      // The reason `primary_photo_url` is named in view.ts's `drop` list rather
      // than left to the built-in value rule: that rule fires on the trailing
      // `.jpg`. A signed or extension-less URL would otherwise start surviving
      // compact with no change here to explain it.
      mockFetchStingrayJson.mockResolvedValueOnce({
        resultCode: 0,
        payload: {
          addressSectionInfo: { streetAddress: '1 Main', beds: 3 },
          mediaBrowserInfo: {
            photos: [
              {
                photoUrls: {
                  fullScreenPhotoUrl: 'https://ssl.cdn-redfin.com/photo/641/sig?k=abc',
                },
              },
            ],
          },
        },
      });
      const result = await harness.callTool('redfin_get_property', {
        property_id: 1,
        listing_id: 2,
      });
      const parsed = parseToolResult<{ primary_photo_url?: string; beds?: number }>(
        result
      );
      expect(parsed.primary_photo_url).toBeUndefined();
      expect(parsed.beds).toBe(3);
    });
  });
});
