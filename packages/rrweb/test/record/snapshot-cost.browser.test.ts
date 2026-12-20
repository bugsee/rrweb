import * as fs from 'fs';
import * as path from 'path';
import type * as puppeteer from 'puppeteer';
import { vi } from 'vitest';
import { launchPuppeteer } from '../utils';

// Bugsee P26 in a real browser (the jsdom suite is snapshot-cost.test.ts): the cost of a sliced snapshot with a real
// gap between its slices is far below the wall-clock span of the pass, and is readable when the FullSnapshot is emitted.

interface IWindow extends Window {
  rrweb: {
    record: ((options: Record<string, unknown>) => () => void) & {
      takeFullSnapshot: (isCheckout?: boolean) => void;
      lastSnapshotCost: () => number | undefined;
    };
  };
  __seen: Array<{ cost: number | undefined; at: number }>;
}

const GAP_MS = 40;

describe('record.lastSnapshotCost (real browser)', function () {
  vi.setConfig({ testTimeout: 100_000 });

  let browser: puppeteer.Browser;
  let code: string;
  beforeAll(async () => {
    browser = await launchPuppeteer();
    code = fs.readFileSync(
      path.resolve(__dirname, '../../dist/rrweb.umd.cjs'),
      'utf8',
    );
  });
  afterAll(async () => {
    await browser.close();
  });

  async function run(sliceSnapshot: object | undefined) {
    const page = await browser.newPage();
    await page.goto('about:blank');
    await page.setContent(
      `<!DOCTYPE html><html><body>${Array.from(
        { length: 600 },
        (_, i) => `<p>row ${i} <b>${i}</b></p>`,
      ).join('')}</body></html>`,
    );
    await page.evaluate(code);
    return page.evaluate(
      async (slice, gap) => {
        const w = window as unknown as IWindow;
        w.__seen = [];
        // every yield costs a real gap, as a busy page's own tasks would
        Object.defineProperty(window, 'scheduler', {
          configurable: true,
          value: {
            yield: () => new Promise<void>((r) => setTimeout(r, gap)),
          },
        });
        const t0 = performance.now();
        const stop = w.rrweb.record({
          emit: (e: { type: number }) => {
            if (e.type === 2)
              w.__seen.push({
                cost: w.rrweb.record.lastSnapshotCost(),
                at: performance.now() - t0,
              });
          },
          ...(slice ? { sliceSnapshot: slice } : {}),
        });
        const deadline = performance.now() + 20_000;
        while (!w.__seen.length && performance.now() < deadline)
          await new Promise((r) => setTimeout(r, 10));
        const out = {
          seen: w.__seen,
          after: w.rrweb.record.lastSnapshotCost(),
        };
        stop();
        return out;
      },
      sliceSnapshot,
      GAP_MS,
    );
  }

  it('a sliced pass reports far less than its wall time, set at emit', async () => {
    const r = await run({ budgetMs: 0, maxDurationMs: 600_000 });
    expect(r.seen).toHaveLength(1);
    const { cost, at } = r.seen[0];
    expect(cost).toBeGreaterThan(0);
    expect(at).toBeGreaterThan(GAP_MS * 5); // several gaps
    expect(cost as number).toBeLessThan(at / 3);
    expect(r.after).toBe(cost);
  });

  it('an unsliced pass reports a positive time, set at emit', async () => {
    const r = await run(undefined);
    expect(r.seen).toHaveLength(1);
    expect(r.seen[0].cost).toBeGreaterThan(0);
    expect(r.seen[0].cost as number).toBeLessThan(r.seen[0].at + 1);
  });
});
