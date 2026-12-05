import type { McpServer } from '@modelcontextprotocol/server';
import {
  registerSessionTools as registerSharedSessionTools,
  type SessionRegistry,
} from '@chrischall/mcp-utils/session';
import { homeMeta } from './hints.js';

/**
 * MCP tool surface for the Redfin session registry.
 *
 * - `redfin_register_session` — adds (or refreshes) an authenticated
 *   session keyed by `account_identity`.
 * - `redfin_set_active_session` — explicitly switch which session
 *   subsequent calls route through.
 * - `redfin_get_session_context` — returns the full registry plus
 *   `active_session_id`.
 *
 * The trio is the fleet-shared `registerSessionTools` from
 * `@chrischall/mcp-utils/session`, bound to the `redfin` prefix. It's
 * wrapped here (rather than called directly in index.ts) so the
 * `redfin`-specific prefix lives in one place and the existing
 * `(server, registry)` call site stays unchanged. mcp-utils >= 3.13 takes
 * the `_meta` hint and the annotation overrides as options, replacing the
 * two Proxies over `server.registerTool` that used to patch them in.
 *
 * The auth model is the user's signed-in Chrome session, dispatched
 * through fetchproxy. A "registered session" is a caller-visible label
 * only; switching the active session does NOT switch the signed-in
 * account in the browser. See issue #39 / #40.
 */
export function registerSessionTools(
  server: McpServer,
  registry: SessionRegistry
): void {
  registerSharedSessionTools(server, registry, {
    prefix: 'redfin',
    serviceLabel: 'Redfin',
    // Nothing in redfin-mcp reads the registry to route a request — every
    // call rides the one bound browser tab — so the descriptions must not
    // promise routing (fleet-audit#1092, redfin #889).
    routing: 'label-only',
    labelOnlyNote:
      'Every redfin tool call goes through whichever browser tab the ContextMint Bridge ' +
      'extension is signed into; to read a different account, sign that tab into it.',
    // One hint for the trio (the shared option takes one `_meta`): all three
    // read or write only process-local, label-only bookkeeping — nothing at
    // redfin.com — so `other`, as in homes and compass.
    _meta: homeMeta('other'),
    // The two writes, classified by the inverse test. The shared registrar
    // sets `readOnlyHint: false` but no `destructiveHint`, which the spec
    // defaults to TRUE. Neither is destructive: they touch only the
    // process-local, label-only registry (nothing routes on it, nothing
    // reaches another person, a restart clears it), and the one piece of
    // prior state either replaces — which session is active — is restored
    // by `redfin_set_active_session`.
    annotations: {
      register: { destructiveHint: false },
      setActive: { destructiveHint: false },
    },
  });
}
