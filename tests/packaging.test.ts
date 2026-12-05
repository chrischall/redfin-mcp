// Publish-time invariants (package.json / plugin.json / .mcp.json /
// server.json / the mcpb manifest schema) and the manifest/README tool roster,
// from the mcp-utils /test kit. plugin.json must declare its MCP config under
// `mcpServers` — an `mcp` key is silently ignored by Claude Code.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkManifestRoster, checkPackaging } from '@chrischall/mcp-utils/test';
import { servedTools } from './_tools.js';

const ROOT = join(import.meta.dirname, '..');

describe('packaging', () => {
  it('passes the fleet packaging checks', () => {
    expect(checkPackaging({ root: ROOT })).toEqual([]);
  });

  // The roster drifted to 7 of 22 once (fleet-audit #673).
  it('manifest.json and the README name exactly the served tools', async () => {
    expect(
      checkManifestRoster({ root: ROOT, registered: await servedTools(), readme: true, prefix: 'redfin' })
    ).toEqual([]);
  });

  // fleet-audit#1394: the skill is how a model discovers the cheap bulk
  // tools; every served tool must be named in it.
  it('skills/redfin/SKILL.md names every served tool', async () => {
    const skill = readFileSync(join(ROOT, 'skills', 'redfin', 'SKILL.md'), 'utf8');
    const missing = (await servedTools()).map((t) => t.name).filter((n) => !skill.includes(`\`${n}`));
    expect(missing).toEqual([]);
  });
});
