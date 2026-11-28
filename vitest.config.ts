import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['src/test/setup.ts'],
    restoreMocks: true,
    // Whole-shell UI tests take 2-6 s in jsdom; the 5 s default fails them on a busy runner.
    testTimeout: 15_000,
    // Each worker loads a whole jsdom app. One per core on a 16-core machine starved them and
    // timed out about 25 whole-shell tests in every full run; four finish sooner and all pass.
    maxWorkers: Math.max(1, Math.min(4, availableParallelism() - 1)),
  },
});
