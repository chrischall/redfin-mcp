import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The fpx skill's setup text is fetchproxy's shared reference, copied verbatim
// from the @fetchproxy/cli version this repo depends on (the reference itself
// says: don't edit the copy, take a fresh one). After bumping @fetchproxy/cli:
//   cp node_modules/@fetchproxy/cli/skill-reference/SETUP.md skills/redfin-fpx/references/fpx-setup.md
const ROOT = join(import.meta.dirname, '..');

describe('redfin-fpx shared setup reference', () => {
  it('is an unedited copy of @fetchproxy/cli skill-reference/SETUP.md', () => {
    const upstream = readFileSync(join(ROOT, 'node_modules/@fetchproxy/cli/skill-reference/SETUP.md'), 'utf8');
    const copy = readFileSync(join(ROOT, 'skills/redfin-fpx/references/fpx-setup.md'), 'utf8');
    expect(copy).toBe(upstream);
  });

  it('is what SKILL.md points at for setup', () => {
    const skill = readFileSync(join(ROOT, 'skills/redfin-fpx/SKILL.md'), 'utf8');
    expect(skill).toContain('references/fpx-setup.md');
    // Stale facts the shared reference corrects (8-digit pair codes since
    // fetchproxy 3.0.0; `fpx health` never connects to the bridge; Safari).
    expect(skill).not.toMatch(/6-digit/);
    expect(skill).not.toMatch(/fpx health -p redfin` shows/);
    expect(skill).not.toMatch(/npm install -g @fetchproxy\/cli/);
    expect(skill).not.toMatch(/isn't available yet|not available yet/);
  });
});
