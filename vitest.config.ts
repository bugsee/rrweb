export default {
  test: {
    /**
     * Keeps old (pre-jest 29) snapshot format
     * its a bit ugly and harder to read than the new format,
     * so we might want to remove this in its own PR
     */
    snapshotFormat: {
      escapeString: true,
      printBasicPrototype: true,
    },
    /**
     * Use forks instead of threads for Vite 6 compatibility
     * Vite 6 has issues with worker threads not cleaning up properly
     * causing tests to hang indefinitely
     */
    pool: 'forks',
    /**
     * The fuzz and property tests take 1-5 s locally; CI runners are several times slower, and vitest 5 runs more
     * files at once, so some of them crossed the 5 s default (sliced-mutations, mask-cache). A test that hangs still
     * fails, just later.
     */
    testTimeout: 30_000,
  },
};
