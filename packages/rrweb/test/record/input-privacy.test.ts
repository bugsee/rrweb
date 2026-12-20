/**
 * @vitest-environment jsdom
 */
// Bugsee P18: input values that reached the recording unmasked. Every test searches the WHOLE emitted event list
// (JSON) for a secret: the full snapshot, input events (a radio's siblings too), attribute mutations, added subtrees,
// checkouts, and the sliced paths of P10/P11 (a value serialized or held before a mask rule applied).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventType, IncrementalSource, type eventWithTime } from '@rrweb/types';
import { shouldMaskInput } from 'rrweb-snapshot';
import { record } from '../../src';

const g = globalThis as unknown as { scheduler?: unknown };
let resolvers: Array<() => void> = [];
let events: eventWithTime[] = [];
let stop: (() => void) | undefined;
const errors: unknown[] = [];

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
// one slice of a sliced pass per call (a controllable scheduler, as in sliced-snapshot.test.ts)
const slice = async () => {
  resolvers.shift()?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => {
  resolvers = [];
  errors.length = 0;
  g.scheduler = {
    yield: () => new Promise<void>((resolve) => resolvers.push(resolve)),
  };
});
afterEach(() => {
  stop?.();
  stop = undefined;
  delete g.scheduler;
  document.body.innerHTML = '';
});

const start = (opts: Record<string, unknown> = {}) => {
  events = [];
  stop = record({
    emit: (e) => events.push(e),
    errorHandler: (e) => {
      errors.push(e);
      return true;
    },
    ...opts,
  } as Parameters<typeof record>[0]);
};

const everything = () => JSON.stringify(events);
const expectNoSecret = (...secrets: string[]) => {
  const all = everything();
  for (const s of secrets) expect(all).not.toContain(s);
};
const inputEvents = () =>
  events
    .filter(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.Input,
    )
    .map(
      (e) =>
        e.data as unknown as { id: number; text: string; isChecked: boolean },
    );
const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
};
const click = (el: HTMLInputElement) => {
  el.checked = true;
  el.dispatchEvent(new Event('change', { bubbles: true }));
};

describe('P18: file inputs', () => {
  const withFile = () => {
    document.body.innerHTML = '<input id="f" type="file">';
    // jsdom cannot select a file: the browser's value is a fake path that ends in the name
    Object.defineProperty($('f'), 'value', {
      get: () => 'C:\\fakepath\\SECRETFILE.pdf',
      configurable: true,
    });
  };

  it('records no file name with maskAllInputs: snapshot, change event and checkout', async () => {
    withFile();
    start({ maskAllInputs: true });
    $('f').dispatchEvent(new Event('change', { bubbles: true }));
    record.takeFullSnapshot(true);
    await tick();
    expect(inputEvents().length).toBeGreaterThan(0);
    expectNoSecret('SECRETFILE');
  });

  it('is a MaskInputOptions key', () => {
    withFile();
    expect(
      shouldMaskInput({
        maskInputOptions: { file: true },
        tagName: 'INPUT',
        type: 'file',
      }),
    ).toBe(true);
    expect(
      shouldMaskInput({
        maskInputOptions: {},
        tagName: 'INPUT',
        type: 'file',
      }),
    ).toBe(false);
  });
});

describe('P18: radio and checkbox values in input events', () => {
  const page = `
    <input id="r1" type="radio" name="g" value="SECRETRADIO1">
    <input id="r2" type="radio" name="g" value="SECRETRADIO2" checked>
    <input id="c1" type="checkbox" value="SECRETCHECK">`;
  const redactValue = (k: string, v: string) => (k === 'value' ? '#' : v);

  it('masks them with the attribute rule, like the snapshot: the clicked radio and its siblings', async () => {
    document.body.innerHTML = page;
    start({ maskAttributeFn: redactValue });
    click($<HTMLInputElement>('r1'));
    click($<HTMLInputElement>('c1'));
    await tick();
    expect(inputEvents().map((e) => e.text)).toEqual(['#', '#', '#']);
    expectNoSecret('SECRETRADIO', 'SECRETCHECK');
    expect(errors).toEqual([]);
  });

  it('masks them with the input options (a radio / checkbox key)', async () => {
    document.body.innerHTML = page;
    start({
      maskInputOptions: { radio: true, checkbox: true } as Record<
        string,
        boolean
      >,
    });
    click($<HTMLInputElement>('r1'));
    click($<HTMLInputElement>('c1'));
    await tick();
    expect(inputEvents()).toHaveLength(3);
    expectNoSecret('SECRETRADIO', 'SECRETCHECK');
  });

  it('masks them inside a text-mask region, and only there', async () => {
    document.body.innerHTML = `
      <div class="rr-mask">
        <input id="r1" type="radio" name="g" value="SECRETRADIO1">
        <input id="r2" type="radio" name="g" value="SECRETRADIO2" checked>
      </div>
      <input id="o" type="checkbox" value="VISIBLE">`;
    start({ maskInputOptions: {} });
    click($<HTMLInputElement>('r1'));
    click($<HTMLInputElement>('o'));
    await tick();
    expectNoSecret('SECRETRADIO');
    expect(everything()).toContain('VISIBLE');
  });

  it('sends no event for a blocked or ignored sibling radio', async () => {
    document.body.innerHTML = `
      <input id="r1" type="radio" name="g" value="a">
      <input id="r2" type="radio" name="g" value="SECRETBLOCKED" class="rr-block">
      <input id="r3" type="radio" name="g" value="SECRETIGNORED" class="rr-ignore" checked>`;
    start({ maskInputOptions: {} });
    click($<HTMLInputElement>('r1'));
    await tick();
    // (an ignored radio is still in the snapshot, as ever: only its input events are ignored)
    expect(inputEvents()).toHaveLength(1);
    expect(JSON.stringify(inputEvents())).not.toContain('SECRET');
    expectNoSecret('SECRETBLOCKED');
  });

  it('does not throw on a radio name with a quote, and still unchecks the group', async () => {
    document.body.innerHTML = `
      <input id="r1" type="radio" name='a"b' value="1">
      <input id="r2" type="radio" name='a"b' value="2" checked>`;
    start({ maskInputOptions: {} });
    click($<HTMLInputElement>('r1'));
    await tick();
    expect(errors).toEqual([]);
    expect(inputEvents().map((e) => [e.text, e.isChecked])).toEqual([
      ['1', true],
      ['2', false],
    ]);
  });

  it('finds the group of a radio inside a shadow root', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <input id="r1" type="radio" name="g" value="1">
      <input id="r2" type="radio" name="g" value="2" checked>`;
    start({ maskInputOptions: {} });
    click(root.getElementById('r1') as HTMLInputElement);
    await tick();
    expect(inputEvents().map((e) => [e.text, e.isChecked])).toEqual([
      ['1', true],
      ['2', false],
    ]);
  });
});

describe('P18: autocomplete tokens', () => {
  it.each([
    'section-login current-password',
    'billing cc-number',
    '  CC-CSC  ',
    'shipping new-password webauthn',
    'one-time-code',
  ])('masks a field with autocomplete="%s" with masking off', async (ac) => {
    document.body.innerHTML = `<input id="f" type="text" autocomplete="${ac}" value="SECRETTOKEN0">`;
    start({ maskInputOptions: {} });
    type($<HTMLInputElement>('f'), 'SECRETTOKEN1');
    record.takeFullSnapshot(true);
    await tick();
    expect(inputEvents()).toHaveLength(1);
    expectNoSecret('SECRETTOKEN');
  });

  it('leaves other autocomplete values alone', async () => {
    document.body.innerHTML = `<input id="f" type="text" autocomplete="section-a given-name" value="VISIBLE0">`;
    start({ maskInputOptions: {} });
    await tick();
    expect(everything()).toContain('VISIBLE0');
  });
});

describe('P18: the choice of a masked select', () => {
  const select = (cls = '') => `
    <div class="${cls}">
      <select id="s"><option id="a" value="x">A</option>
      <option id="b" value="SECRETCHOICE">B</option></select>
    </div>`;
  const attributeMutations = () =>
    events
      .filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot &&
          e.data.source === IncrementalSource.Mutation,
      )
      .flatMap(
        (e) => (e.data as unknown as { attributes: object[] }).attributes,
      );

  it('records no `selected` attribute mutation when selects are masked', async () => {
    document.body.innerHTML = select();
    start({ maskAllInputs: true });
    await tick();
    $('b').setAttribute('selected', '');
    await tick();
    expect(JSON.stringify(attributeMutations())).not.toContain('selected');
  });

  it('records no `selected` attribute mutation inside a text-mask region', async () => {
    document.body.innerHTML = select('rr-mask');
    start({ maskInputOptions: {} });
    await tick();
    $('b').setAttribute('selected', '');
    await tick();
    expect(JSON.stringify(attributeMutations())).not.toContain('selected');
  });

  it('still records it for an unmasked select (control)', async () => {
    document.body.innerHTML = select();
    start({ maskInputOptions: {} });
    await tick();
    $('b').setAttribute('selected', '');
    await tick();
    expect(JSON.stringify(attributeMutations())).toContain('selected');
  });

  it('keeps it out of the snapshot of a select in a region', async () => {
    document.body.innerHTML = select('rr-mask');
    $<HTMLOptionElement>('b').selected = true;
    start({ maskInputOptions: {} });
    record.takeFullSnapshot(true);
    await tick();
    expect(everything()).not.toContain('"selected"');
  });
});

describe('P18: an input inside a text-mask region, with maskAllInputs off', () => {
  const base = { maskInputOptions: {}, unmaskTextClass: 'um' };

  it('masks the snapshot, input events, attribute and textarea mutations, and added subtrees', async () => {
    document.body.innerHTML = `
      <div class="rr-mask">
        <input id="i" type="text" value="SECRETREGION0">
        <textarea id="t">x</textarea>
        <div class="um"><input id="u" type="text" value="OPENREGION"></div>
      </div>
      <input id="o" type="text" value="OUTSIDE">`;
    start(base);
    type($<HTMLInputElement>('i'), 'SECRETREGION1');
    type($<HTMLInputElement>('u'), 'OPENTYPED');
    type($<HTMLInputElement>('o'), 'OUTSIDETYPED');
    await tick();
    $('i').setAttribute('value', 'SECRETREGION2');
    $('t').textContent = 'SECRETREGION3';
    const added = document.createElement('div');
    added.className = 'rr-mask';
    added.innerHTML = '<input type="text" value="SECRETREGION4">';
    document.body.appendChild(added);
    await tick();
    record.takeFullSnapshot(true);
    await tick();
    expectNoSecret('SECRETREGION');
    const all = everything();
    for (const visible of [
      'OPENREGION',
      'OPENTYPED',
      'OUTSIDE',
      'OUTSIDETYPED',
    ])
      expect(all).toContain(visible); // a nearer unmask mark, and the outside, are not masked
  });

  it('does not take maskAllText for a region', async () => {
    document.body.innerHTML = '<input id="i" type="text" value="PLAIN">';
    start({ maskInputOptions: {}, maskAllText: true });
    await tick();
    expect(everything()).toContain('PLAIN');
  });
});

describe('P18: the attribute rule on live input values', () => {
  it('redacts the value of a text input in the snapshot and in input events', async () => {
    document.body.innerHTML = '<input id="i" type="text" value="SECRETATTR0">';
    start({
      maskInputOptions: {},
      maskAttributeFn: (k: string, v: string) => (k === 'value' ? '#' : v),
    });
    type($<HTMLInputElement>('i'), 'SECRETATTR1');
    await tick();
    expectNoSecret('SECRETATTR');
  });
});

describe('P18: sliced paths (P10 / P11)', () => {
  const sliced = { sliceSnapshot: { budgetMs: 0 } };
  const filler = () => {
    const f = document.createElement('div');
    f.id = 'filler';
    f.innerHTML = '<p>x</p>'.repeat(200);
    return f;
  };
  const untilSerialized = async (n: Node) => {
    for (let i = 0; i < 2000 && !record.mirror.hasNode(n); i++) await slice();
    expect(record.mirror.hasNode(n)).toBe(true);
    expect(
      events.filter((e) => e.type === EventType.FullSnapshot),
    ).toHaveLength(0);
  };
  const untilSnapshot = async () => {
    for (
      let i = 0;
      i < 2000 &&
      events.filter((e) => e.type === EventType.FullSnapshot).length === 0;
      i++
    )
      await slice();
    await slice();
    await tick();
  };

  it('masks an input value and a selection serialized before a mask region appeared', async () => {
    document.body.innerHTML = `
      <section id="sec">
        <input id="i" type="text" value="SECRETSLICE0">
        <select id="s"><option id="a">A</option><option id="b" value="SECRETSLICE1">B</option></select>
        <input id="r" type="radio" value="SECRETSLICE2">
      </section>`;
    $<HTMLOptionElement>('b').selected = true;
    document.body.appendChild(filler());
    start({ maskInputOptions: {}, ...sliced });
    await untilSerialized($('b'));
    $('sec').classList.add('rr-mask'); // after the input and the select were serialized
    await untilSnapshot();
    expect(
      events.filter((e) => e.type === EventType.FullSnapshot),
    ).toHaveLength(1);
    expectNoSecret('SECRETSLICE0');
    expect(everything()).not.toContain('"selected"');
  });

  it('masks a held `selected` mutation and held input events once the region applies', async () => {
    document.body.innerHTML = `
      <section id="sec">
        <input id="i" type="text">
        <select id="s"><option id="a">A</option><option id="b">B</option></select>
      </section>`;
    document.body.appendChild(filler());
    start({ maskInputOptions: {}, ...sliced });
    await untilSerialized($('b'));
    // changes made while the pass holds events, then a mask region that applies to them
    $('b').setAttribute('selected', '');
    $('i').setAttribute('value', 'SECRETHELD0');
    type($<HTMLInputElement>('i'), 'SECRETHELD1');
    // the observer takes these records (held, as captured: not in a region yet) before the region appears
    await new Promise((resolve) => setTimeout(resolve, 0));
    $('sec').classList.add('rr-mask');
    await untilSnapshot();
    expectNoSecret('SECRETHELD');
    const attrs = events
      .filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot &&
          e.data.source === IncrementalSource.Mutation,
      )
      .flatMap(
        (e) => (e.data as unknown as { attributes: object[] }).attributes,
      );
    expect(JSON.stringify(attrs)).not.toContain('selected');
  });
});
