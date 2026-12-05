// Every `// x-release-please-version` marker in src/ matches package.json, and
// every version-bearing manifest is registered in release-please's extra-files
// — a missing registration leaves the server's self-reported version (and the
// fetchproxy bridge identity) behind on each release.
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { checkReleaseFiles, versionSyncTest } from '@chrischall/mcp-utils/test';

const ROOT = join(import.meta.dirname, '..');

describe('version sync', () => {
  it('every `x-release-please-version` annotation matches package.json', () => {
    expect(versionSyncTest({ srcDir: join(ROOT, 'src'), pkgPath: join(ROOT, 'package.json') })).toEqual([]);
  });

  it('release-please keeps every version-bearing file in step', () => {
    expect(checkReleaseFiles({ root: ROOT, versionFiles: ['src/index.ts'] })).toEqual([]);
  });
});
