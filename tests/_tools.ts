// The full served `tools/list` (annotations, schemas, `_meta`), built from the
// same registrar list src/index.ts hands to runMcp — so the shared registrars
// (realty-core calculators, the mcp-utils session trio, the bridge
// healthcheck) are checked exactly as a client sees them.
import { vi } from 'vitest';
import { listRegisteredTools } from '@chrischall/mcp-utils/test';
import { createSessionRegistry } from '@chrischall/mcp-utils/session';
import type { RedfinClient } from '../src/client.js';
import { registerSearchTools } from '../src/tools/search.js';
import { registerPropertyTools } from '../src/tools/properties.js';
import { registerSavedTools } from '../src/tools/saved.js';
import { registerMarketTools } from '../src/tools/market.js';
import { registerMortgageTools } from '../src/tools/mortgage.js';
import { registerHistoryTools } from '../src/tools/history.js';
import { registerCompareTools } from '../src/tools/compare.js';
import { registerClimateTools } from '../src/tools/climate.js';
import { registerRentalsTools } from '../src/tools/rentals.js';
import { registerAffordabilityTools } from '../src/tools/affordability.js';
import { registerPhotosTools } from '../src/tools/photos.js';
import { registerGetByAddressTools } from '../src/tools/get-by-address.js';
import { registerHealthcheckTools } from '../src/tools/healthcheck.js';
import { registerBulkGetTools } from '../src/tools/bulk-get.js';
import { registerResolveAddressesTools } from '../src/tools/resolve-addresses.js';
import { registerSessionTools } from '../src/tools/sessions.js';

export const mockClient = {
  fetchHtml: vi.fn(),
  fetchStingrayJson: vi.fn(),
} as unknown as RedfinClient;

export function servedTools() {
  return listRegisteredTools([
    (s) => registerSearchTools(s, mockClient),
    (s) => registerPropertyTools(s, mockClient),
    (s) => registerSavedTools(s, mockClient),
    (s) => registerMarketTools(s, mockClient),
    (s) => registerMortgageTools(s),
    (s) => registerHistoryTools(s, mockClient),
    (s) => registerCompareTools(s, mockClient),
    (s) => registerClimateTools(s, mockClient),
    (s) => registerRentalsTools(s, mockClient),
    (s) => registerAffordabilityTools(s),
    (s) => registerPhotosTools(s, mockClient),
    (s) => registerGetByAddressTools(s, mockClient),
    (s) => registerHealthcheckTools(s, mockClient),
    (s) => registerBulkGetTools(s, mockClient),
    (s) => registerResolveAddressesTools(s, mockClient),
    (s) => registerSessionTools(s, createSessionRegistry()),
  ]);
}
