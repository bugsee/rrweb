/// <reference types="vitest" />
import { defineProject, mergeConfig } from 'vitest/config';
import { workerSourcePlugin } from '../../vite-plugin-worker-source';
import configShared from '../../vitest.config.ts';

export default mergeConfig(
  configShared,
  defineProject({
    plugins: [workerSourcePlugin()],
    test: {
      globals: true,
      include: [
        'test/record/monkey-patched.test.ts',
        'test/replay/jump-scroll.test.ts',
      ],
    },
  }),
);
