/**
 * @vitest-environment jsdom
 */
// Bugsee P22: the measurement. The REAL zone.js, a forked "angular" zone, `record()` started inside it (the way an
// Angular service would), and every task that runs in that zone counted while a sliced snapshot and a sliced 400-row
// mutation batch are recorded (NgZone runs change detection after each such task). With `scheduler.yield` present
// (Chrome 129+: a native promise, whose `then` zone.js patches) and absent (a MessageChannel).
import 'zone.js';
import { afterEach, describe, expect, it } from 'vitest';
import { EventType, IncrementalSource, type eventWithTime } from '@rrweb/types';
import { runInRootZone, inNonRootZone } from '@rrweb/utils';
import { record } from '../../src';
import { on } from '../../src/utils';
import { yieldToPage } from '../../src/record/yield';

declare const Zone: any;
const g = globalThis as unknown as Record<string, any>;
const realSetTimeout: typeof setTimeout = g['__zone_symbol__setTimeout'];
const sleep = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
  delete g.scheduler;
  document.body.innerHTML = '';
});

const rows = (n: number, tag: string) =>
  Array.from({ length: n }, (_, i) => `<p><span>${tag}${i}</span></p>`).join(
    '',
  );

async function measure(opts: {
  withSchedulerYield: boolean;
  startInZone: boolean;
}) {
  if (opts.withSchedulerYield) {
    // a native promise, as the browser's (an async function returns one)
    g.scheduler = { yield: async () => undefined };
  }
  const tasks: string[] = [];
  const angular = Zone.current.fork({
    name: 'angular',
    onInvokeTask: (d: any, c: any, t: any, task: any, ...r: any[]) => {
      tasks.push(`${task.type}:${task.source}`);
      return d.invokeTask(t, task, ...r);
    },
  });
  const events: eventWithTime[] = [];
  // the page's DOM is built outside the zone: only what the recorder does is counted
  document.body.innerHTML = rows(400, 'snap');
  await sleep(20);
  const start = () => {
    stop = record({
      emit: (e) => events.push(e),
      sliceSnapshot: { budgetMs: 0 },
      sliceMutations: { budgetMs: 0 },
    });
  };
  if (opts.startInZone) angular.run(start);
  else start();
  const waitFor = async (cond: () => boolean) => {
    for (let i = 0; i < 600 && !cond(); i++) await sleep(5);
    expect(cond()).toBe(true);
  };
  await waitFor(() => events.some((e) => e.type === EventType.FullSnapshot));
  // events of the recorded page, as the page's code in the zone would see (listeners the recorder added)
  // dispatched from outside the zone, as the browser does: a zone-registered listener is invoked in its zone
  {
    document.body.dispatchEvent(new Event('scroll'));
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 5 }));
  }
  document.body.insertAdjacentHTML('beforeend', rows(400, 'mut'));
  await waitFor(() => JSON.stringify(events).includes('mut399'));
  await sleep(30);
  const hasMutations = events.some(
    (e) =>
      e.type === EventType.IncrementalSnapshot &&
      e.data.source === IncrementalSource.Mutation,
  );
  expect(hasMutations).toBe(true);
  return tasks;
}

describe('P22: tasks that run in the Angular zone while recording (real zone.js)', () => {
  for (const withSchedulerYield of [true, false]) {
    it(`record() started in the zone, scheduler.yield ${
      withSchedulerYield ? 'present' : 'absent'
    }: no recorder task runs in it`, async () => {
      const tasks = await measure({ withSchedulerYield, startInZone: true });
      expect(tasks).toEqual([]);
    });
  }
});

describe('P22: the pieces, called from inside the Angular zone', () => {
  const zoneTasks = () => {
    const tasks: string[] = [];
    const angular = Zone.current.fork({
      name: 'angular',
      onInvokeTask: (d: any, c: any, t: any, task: any, ...r: any[]) => {
        tasks.push(`${task.type}:${task.source}`);
        return d.invokeTask(t, task, ...r);
      },
    });
    return { tasks, angular };
  };

  it('on(): a listener added in the zone does not run its events in it, and is removed again', async () => {
    const { tasks, angular } = zoneTasks();
    let calls = 0;
    const off = angular.run(() =>
      on('mousemove', () => calls++, document),
    ) as () => void;
    document.dispatchEvent(new MouseEvent('mousemove'));
    expect(calls).toBe(1);
    expect(tasks).toEqual([]);
    off();
    document.dispatchEvent(new MouseEvent('mousemove'));
    expect(calls).toBe(1);
    // the capture option is honoured: a capture listener on an ancestor sees an event stopped below
    let captured = 0;
    const offCapture = on('click', () => captured++, document);
    const el = document.createElement('div');
    el.addEventListener('click', (e) => e.stopPropagation());
    document.body.appendChild(el);
    el.click();
    expect(captured).toBe(1);
    offCapture();
  });

  for (const present of [true, false]) {
    it(`yieldToPage(): a slice scheduled in the zone does not run in it (scheduler.yield ${
      present ? 'present' : 'absent'
    })`, async () => {
      if (present) g.scheduler = { yield: async () => undefined };
      const { tasks, angular } = zoneTasks();
      let ran = 0;
      angular.run(() => yieldToPage(() => ran++));
      for (let i = 0; i < 100 && !ran; i++) await sleep(5);
      expect(ran).toBe(1);
      expect(tasks).toEqual([]);
    });
  }

  it('runInRootZone(): runs the function once, in the root zone, and lets its error through', () => {
    const { angular } = zoneTasks();
    let runs = 0;
    const zones: string[] = [];
    angular.run(() =>
      runInRootZone(() => {
        runs++;
        zones.push(Zone.current.name);
      }),
    );
    expect(runs).toBe(1);
    expect(zones).toEqual(['<root>']);
    let throwing = 0;
    expect(() =>
      angular.run(() =>
        runInRootZone(() => {
          throwing++;
          throw new Error('boom');
        }),
      ),
    ).toThrow('boom');
    expect(throwing).toBe(1);
    // outside any zone: the function just runs
    expect(runInRootZone(() => 7)).toBe(7);
  });

  it('a Zone that cannot enter the root zone does not make record() recurse', () => {
    const real = g.Zone;
    const events: eventWithTime[] = [];
    try {
      g.Zone = { current: {}, root: {} }; // no `root.run`
      expect(inNonRootZone()).toBe(false);
      stop = record({ emit: (e) => events.push(e) });
      expect(typeof stop).toBe('function');
      expect(events.some((e) => e.type === EventType.Meta)).toBe(true);
    } finally {
      g.Zone = real;
    }
  });
});
