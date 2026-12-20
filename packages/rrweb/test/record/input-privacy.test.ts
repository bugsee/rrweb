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

// The Bugsee SDK's real masking options (packages/replay/src/masking.ts): maskAllText, an attribute allowlist that
// stars every other attribute (`value` included), `textarea` in the mask selector (its default child text), and
// `.bugsee-unmask` marks.
const sdkOptions = (extra: Record<string, unknown> = {}) => ({
  maskAllText: true,
  maskTextSelector: '.bugsee-mask,textarea',
  unmaskTextClass: 'bugsee-unmask',
  unmaskInputSelector: '.bugsee-unmask',
  maskAttributeFn: (k: string, v: string) =>
    ['id', 'class', 'type', 'name', 'checked'].includes(k)
      ? v
      : '*'.repeat(v.length),
  ...extra,
});

describe('P18: with the SDK options, what the user types keeps the input rules alone', () => {
  it('records the typed value and the snapshot value of an unmasked input as they are', async () => {
    document.body.innerHTML = `
      <input id="u" class="bugsee-unmask" type="text" value="SEARCHTERM">
      <input id="p" type="text" value="PLAINVALUE">`;
    start(sdkOptions({ maskAllInputs: true }));
    type($<HTMLInputElement>('u'), 'TYPEDOPEN');
    type($<HTMLInputElement>('p'), 'TYPEDCLOSED');
    await tick();
    const all = everything();
    expect(all).toContain('SEARCHTERM');
    expect(all).toContain('TYPEDOPEN');
    expect(all).not.toContain('PLAINVALUE');
    expect(all).not.toContain('TYPEDCLOSED');
  });

  it('records a plain input as typed when maskAllInputs is off', async () => {
    document.body.innerHTML = '<input id="p" type="text" value="PLAINVALUE">';
    start(sdkOptions({ maskInputOptions: {} }));
    type($<HTMLInputElement>('p'), 'TYPEDOPEN');
    await tick();
    expect(everything()).toContain('PLAINVALUE');
    expect(everything()).toContain('TYPEDOPEN');
  });

  it('keeps a textarea value open when inputs are not masked, though `textarea` is a mask selector', async () => {
    document.body.innerHTML = '<textarea id="t">OLDTEXT</textarea>';
    $<HTMLTextAreaElement>('t').value = 'LIVEVALUE';
    start(sdkOptions({ maskInputOptions: {} }));
    type($<HTMLTextAreaElement>('t'), 'TYPEDOPEN');
    await tick();
    expect(everything()).toContain('LIVEVALUE');
    expect(everything()).toContain('TYPEDOPEN');
  });

  it('masks a textarea inside a `.bugsee-mask` region, and `.bugsee-unmask` on the textarea lifts it with maskAllInputs', async () => {
    document.body.innerHTML = `
      <div class="bugsee-mask"><textarea id="t">x</textarea></div>
      <textarea id="o" class="bugsee-unmask">x</textarea>`;
    start(sdkOptions({ maskInputOptions: {} }));
    type($<HTMLTextAreaElement>('t'), 'TYPEDREGION');
    type($<HTMLTextAreaElement>('o'), 'TYPEDOPEN');
    await tick();
    expect(everything()).not.toContain('TYPEDREGION');
    expect(everything()).toContain('TYPEDOPEN');
  });

  it('still redacts the value ATTRIBUTE of a radio or checkbox with the attribute rule', async () => {
    document.body.innerHTML = `
      <input id="r1" type="radio" name="g" value="SECRETRADIO1">
      <input id="r2" type="radio" name="g" value="SECRETRADIO2" checked>`;
    start(sdkOptions({ maskInputOptions: {} }));
    click($<HTMLInputElement>('r1'));
    await tick();
    expectNoSecret('SECRETRADIO');
  });
});

describe('P18: a masked select does not say its choice by length', () => {
  const html = `
    <select id="s"><option value="yes">Y</option><option value="no" selected>N</option></select>`;
  it('records a fixed token for its value, its options and its events', async () => {
    document.body.innerHTML = html;
    start({ maskAllInputs: true });
    $<HTMLSelectElement>('s').value = 'yes';
    $('s').dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    const all = everything();
    expect(all).not.toContain('"yes"');
    expect(all).not.toContain('"no"');
    expect(all).not.toContain('"**"');
    expect(inputEvents().map((e) => e.text)).toEqual(['***']);
  });

  it('masks the option values of a select inside a mask region, in the snapshot and on change', async () => {
    document.body.innerHTML = `<div class="rr-mask">${html}</div>`;
    start({ maskInputOptions: {} });
    $('s').setAttribute('data-x', '1');
    $<HTMLOptionElement>('s')
      .querySelector('option')!
      .setAttribute('value', 'SECRETOPT');
    await tick();
    expect(everything()).not.toContain('"yes"');
    expect(everything()).not.toContain('SECRETOPT');
  });

  it('leaves an unmasked select alone (control)', async () => {
    document.body.innerHTML = html;
    start({ maskInputOptions: {} });
    await tick();
    expect(everything()).toContain('"yes"');
  });
});

describe('P18: options outside the masked-select rule', () => {
  it('keeps datalist suggestions open under maskAllInputs, and masks them in a region', async () => {
    document.body.innerHTML = `
      <input list="l"><datalist id="l"><option value="Paris"></option></datalist>
      <div class="rr-mask"><datalist id="m"><option value="SECRETCITY"></option></datalist></div>`;
    start({ maskAllInputs: true });
    await tick();
    expect(everything()).toContain('Paris');
    expectNoSecret('SECRETCITY');
  });

  it('keeps the options of a select that unmaskInputSelector opens, consistently with its value', async () => {
    document.body.innerHTML = `
      <select id="s" class="pub"><option value="a">A</option><option value="b" selected>B</option></select>`;
    start({ maskAllInputs: true, unmaskInputSelector: '.pub' });
    $('s').dispatchEvent(new Event('change', { bubbles: true }));
    $('s').querySelector('option')!.setAttribute('selected', '');
    await tick();
    const all = everything();
    expect(all).toContain('"value":"b"');
    expect(all).not.toContain('"***"');
    expect(inputEvents().map((e) => e.text)).toEqual(['b']);
    expect(all).toContain('"selected"');
  });

  it('masks a changed option value like the snapshot does: by its select', async () => {
    document.body.innerHTML = `
      <select id="s" class="pub"><option id="a" value="a">A</option></select>
      <select id="t"><option id="b" value="b">B</option></select>`;
    start({ maskAllInputs: true, unmaskInputSelector: '.pub' });
    await tick();
    $('a').setAttribute('value', 'OPENCHANGED');
    $('b').setAttribute('value', 'SECRETCHANGED');
    await tick();
    expect(everything()).toContain('OPENCHANGED');
    expectNoSecret('SECRETCHANGED');
  });

  it('does not count the select itself as its region (a mask selector meant for option text)', async () => {
    document.body.innerHTML =
      '<select id="s"><option value="a">A</option><option value="b" selected>B</option></select>';
    start({ maskInputOptions: {}, maskTextSelector: 'select' });
    await tick();
    expect(everything()).toContain('"value":"a"'); // an option's
  });

  it('records a changed `value` of a non-field in a mask region as it is', async () => {
    document.body.innerHTML =
      '<div class="rr-mask"><progress id="p" value="40" max="100"></progress></div>';
    start({ maskInputOptions: {} });
    await tick();
    $('p').setAttribute('value', '70');
    await tick();
    expect(everything()).toContain('"value":"70"');
  });
});

describe('P18: radio groups are per form, and cheap', () => {
  it('sends no event for a same-named radio of another form', async () => {
    document.body.innerHTML = `
      <form><input id="a" type="radio" name="g" value="1"><input id="b" type="radio" name="g" value="2" checked></form>
      <form><input id="c" type="radio" name="g" value="3" checked></form>`;
    start({ maskInputOptions: {} });
    click($<HTMLInputElement>('a'));
    await tick();
    expect(inputEvents().map((e) => [e.text, e.isChecked])).toEqual([
      ['1', true],
      ['2', false],
    ]);
  });

  it('shares the mask decisions of a click between the radios of the group', async () => {
    const n = 40;
    document.body.innerHTML =
      '<div class="w"><div><div>' +
      Array.from(
        { length: n },
        (_, i) => `<input type="radio" name="g" id="r${i}" value="${i}">`,
      ).join('') +
      '</div></div></div>';
    start({ maskInputOptions: {} });
    await tick();
    const matches = Element.prototype.matches;
    let calls = 0;
    Element.prototype.matches = function (this: Element, sel: string) {
      calls++;
      return matches.call(this, sel);
    };
    try {
      click($<HTMLInputElement>('r0'));
    } finally {
      Element.prototype.matches = matches;
    }
    // uncached, every radio walks its ancestors with a selector check each: well over 4 per radio
    expect(calls).toBeLessThan(n * 4);
  });
});

describe('P18: the region check fails closed', () => {
  it('masks an input value when a mask selector throws', async () => {
    document.body.innerHTML = '<div><input id="i" type="text" value="x"></div>';
    start({ maskInputOptions: {}, maskTextSelector: ':::nonsense' });
    type($<HTMLInputElement>('i'), 'SECRETFAILOPEN');
    await tick();
    expectNoSecret('SECRETFAILOPEN');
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
