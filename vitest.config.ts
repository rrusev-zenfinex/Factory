import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Only the factory's own tests: never the agent-written tests that live in per-run workspaces under .work/.
  test: { include: ['src/**/*.test.ts'], exclude: ['**/node_modules/**', '.work/**', 'dashboard/**'] },
});
