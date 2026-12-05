import { defineFleetConfig } from '@chrischall/mcp-utils/test/vitest';

// defineFleetConfig keeps Claude Code's agent worktrees (.claude/**) out of the run.
export default defineFleetConfig({
  test: {
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
    },
  },
});
