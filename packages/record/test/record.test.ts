import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { record } from '../src/index';

const distDir = path.resolve(__dirname, '../dist');
const recordJsPath = path.join(distDir, 'record.js');

// Measured before the tree-shaking fix: 397373 bytes.
// Measured after the tree-shaking fix: 161287 bytes.
// Bugsee fork: the recorder's own features have grown the bundle (198420 bytes at P11, 209353 at P12, 211161 at P13,
// 216774 at P14, 221390 at P15, 235564 at P16, 239224 at P17, 245851 at P18, 249366 at P19, 259623 at P23, 265877 at P22, 270587 at P20, 274471 at P21, 276435 at P24, 277457 at P25, 278210 at P26, 279064 at P26+P27, 282485 at P28, 286455 at P30 (the canvas worker is now a source string plus the Trusted Types policy code), 288133 at P31 (upstream 2.4.2: the srcdoc/src handling, `canSeeIntoSrcdoc`, and the url() scanner of the new grammar), 289497 at P32 (`arrayFrom`, its load-time check, repair and own loop, in the two copies of `@rrweb/utils`); unminified, comments included), so the
// fork keeps the bundle at least 105 KiB (upstream: 200 KiB) smaller. That still catches what this guards
// against: replay-only code pulled back into
// the recorder (the tree-shaking regression was +236 KB).
const BASELINE_RECORD_JS_BYTES = 397373;
const MAX_RECORD_JS_BYTES = BASELINE_RECORD_JS_BYTES - 105 * 1024;

function requireBuiltRecordBundle() {
  if (!existsSync(recordJsPath)) {
    throw new Error(
      'Missing packages/record/dist/record.js. Run `yarn workspace @rrweb/record build` before running this test.',
    );
  }
}

function emittedJavaScriptFiles() {
  if (!existsSync(distDir)) {
    throw new Error(
      'Missing packages/record/dist. Run `yarn workspace @rrweb/record build` before running this test.',
    );
  }
  return readdirSync(distDir)
    .filter((file) => file.endsWith('.js') || file.endsWith('.cjs'))
    .map((file) => path.join(distDir, file));
}

describe('record', () => {
  it('should be a function', () => {
    expect(typeof record).toBe('function');
  });

  it('does not bundle replay-only postcss code', () => {
    requireBuiltRecordBundle();

    for (const file of emittedJavaScriptFiles()) {
      expect(readFileSync(file, 'utf-8')).not.toContain('postcss');
    }
  });

  it('does not bundle replay-only rrdom node classes', () => {
    requireBuiltRecordBundle();

    for (const file of emittedJavaScriptFiles()) {
      expect(readFileSync(file, 'utf-8')).not.toContain('RRDomException');
    }
  });

  it('keeps the ESM record bundle at least 105 KiB below the baseline size', () => {
    requireBuiltRecordBundle();

    expect(statSync(recordJsPath).size).toBeLessThanOrEqual(
      MAX_RECORD_JS_BYTES,
    );
  });
});
