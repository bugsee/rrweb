/**
 * @vitest-environment jsdom
 */
// Bugsee P24: review of the SDK vendoring of P18-P23. (1) A URL attribute the serializer made absolute is not a
// redaction: a sliced revalidation re-checks it under the rule of now. (3) A textarea value a held batch carries is
// form state: `remaskHeld` resolves it by the input rules alone, as the immediate path does. (The blocked placeholder
// size cache (2) needs a real ResizeObserver: `recording-correctness.browser.test.ts`.)
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventType, IncrementalSource, type eventWithTime } from '@rrweb/types';
import { record } from '../../src';

const g = globalThis as unknown as { scheduler?: unknown };
let resolvers: Array<() => void> = [];
beforeEach(() => {
  resolvers = [];
  g.scheduler = {
    yield: () => new Promise<void>((resolve) => resolvers.push(resolve)),
  };
});
afterEach(() => {
  delete g.scheduler;
});
const tick = async () => {
  resolvers.shift()?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
};
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0)); // the observer callback
  for (let i = 0; i < 400 && resolvers.length; i++) await tick();
  await tick();
};

let events: eventWithTime[] = [];
let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
  document.body.innerHTML = '';
});
const all = () => JSON.stringify(events);
const full = () => events.filter((e) => e.type === EventType.FullSnapshot);

function start(opts: Record<string, unknown> = {}) {
  events = [];
  stop = record({ emit: (e) => events.push(e), ...opts });
}

const rows = (n = 200) =>
  Array.from({ length: n }, (_, i) => `<p>row ${i}</p>`).join('');

describe('P24: a URL made absolute is not a redaction (sliced revalidation)', () => {
  const privateHref = (name: string, v: string, el: HTMLElement) =>
    name === 'href' && el.classList.contains('private') && v ? 'redacted' : v;

  it('re-checks a relative href serialized in the clear when the live attribute is emptied under a new rule', async () => {
    document.body.innerHTML = `<section id="s0"><a id="l" href="/private-SECRET">l</a>${rows()}</section>`;
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskAttributeFn: privateHref,
    });
    const link = document.getElementById('l')!;
    for (let i = 0; i < 2000 && !record.mirror.hasNode(link); i++) await tick();
    expect(full()).toHaveLength(0);
    link.classList.add('private');
    link.setAttribute('href', '');
    await settle();
    expect(full()).toHaveLength(1);
    expect(all()).not.toContain('private-SECRET');
  });

  it('does the same for an iframe src kept as rr_src', async () => {
    document.body.innerHTML = `<section id="s0"><iframe id="f" src="/frame-SECRET"></iframe>${rows()}</section>`;
    const f = document.getElementById('f')!;
    Object.defineProperty(f, 'contentDocument', { get: () => null }); // cross-origin
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskAttributeFn: (name: string, v: string, el: HTMLElement) =>
        name === 'src' && el.classList.contains('private') && v
          ? 'redacted'
          : v,
    });
    for (let i = 0; i < 2000 && !record.mirror.hasNode(f); i++) await tick();
    expect(full()).toHaveLength(0);
    f.classList.add('private');
    f.setAttribute('src', '');
    await settle();
    expect(full()).toHaveLength(1);
    expect(all()).not.toContain('frame-SECRET');
  });

  it('keeps a redaction the callback made when serializing (element-aware rule asked again)', async () => {
    document.body.innerHTML = `<section id="s0"><a id="l" class="private" href="/redacted-SECRET">l</a>${rows()}</section>`;
    start({
      sliceSnapshot: { budgetMs: 0 },
      // redacts while serializing; a later (loosened) answer must not reveal it
      maskAttributeFn: (name: string, v: string, el: HTMLElement) =>
        name === 'href' && el.classList.contains('private') ? 'redacted' : v,
    });
    const link = document.getElementById('l')!;
    for (let i = 0; i < 2000 && !record.mirror.hasNode(link); i++) await tick();
    link.classList.remove('private');
    await settle();
    expect(full()).toHaveLength(1);
    expect(all()).not.toContain('redacted-SECRET');
  });
});

describe('P24: a held textarea value is form state', () => {
  const mutated = () =>
    events
      .filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot &&
          e.data.source === IncrementalSource.Mutation,
      )
      .flatMap((e) => (e.data as any).attributes as any[]);
  const valueOf = (el: Element) =>
    mutated()
      .filter((a) => a.id === record.mirror.getId(el))
      .map((a) => a.attributes.value)
      .pop();
  const maskValue = (name: string, v: string) =>
    name === 'value' ? 'ATTR-' + v.length : v;

  it('emits the unmasked value a held batch carries, as the immediate path does', async () => {
    document.body.innerHTML = `<textarea id="t">old</textarea><div id="d"></div>`;
    start({ sliceMutations: { budgetMs: 0 }, maskAttributeFn: maskValue });
    const t = document.getElementById('t')!;
    // immediate path: nothing held
    t.textContent = 'plain-one';
    await new Promise((r) => setTimeout(r, 20));
    const immediate = valueOf(t);
    expect(immediate).toBe('plain-one');
    // held: the batch is sliced (one part per 64 nodes), the textarea changes in it
    document.getElementById('d')!.innerHTML = rows(300);
    t.textContent = 'plain-two';
    await settle();
    expect(valueOf(t)).toBe('plain-two');
  });

  it('keeps a masked textarea masked when held', async () => {
    document.body.innerHTML = `<textarea id="t">old</textarea><div id="d"></div>`;
    start({
      sliceMutations: { budgetMs: 0 },
      maskAttributeFn: maskValue,
      maskInputOptions: { textarea: true },
    });
    const t = document.getElementById('t')!;
    document.getElementById('d')!.innerHTML = rows(300);
    t.textContent = 'secret-text';
    await settle();
    expect(all()).not.toContain('secret-text');
    expect(valueOf(t)).toBe('***********');
  });

  it('a masked region not covered by the input options is applied to a held textarea', async () => {
    document.body.innerHTML = `<div class="mk"><textarea id="t">old</textarea></div><div id="d"></div>`;
    start({
      sliceMutations: { budgetMs: 0 },
      maskTextClass: 'mk',
      maskAttributeFn: maskValue,
    });
    const t = document.getElementById('t')!;
    document.getElementById('d')!.innerHTML = rows(300);
    t.textContent = 'region-secret';
    await settle();
    expect(all()).not.toContain('region-secret');
  });

  it('still applies the attribute rule to an author value attribute when held', async () => {
    document.body.innerHTML = `<input id="i" value="old"><div id="d"></div>`;
    start({ sliceMutations: { budgetMs: 0 }, maskAttributeFn: maskValue });
    const i = document.getElementById('i')!;
    document.getElementById('d')!.innerHTML = rows(300);
    i.setAttribute('value', 'attr-secret');
    await settle();
    expect(all()).not.toContain('attr-secret');
    expect(valueOf(i)).toBe('ATTR-11');
  });

  const privateValue = (name: string, v: string, el: HTMLElement) =>
    name === 'value' && el.classList.contains('private') ? 'REDACTED' : v;

  it('an author value attribute set after a synthesized textarea value in one held batch keeps the attribute rule', async () => {
    document.body.innerHTML = `<textarea id="t">old</textarea><div id="d"></div>`;
    start({ sliceMutations: { budgetMs: 0 }, maskAttributeFn: privateValue });
    const t = document.getElementById('t')!;
    document.getElementById('d')!.innerHTML = rows(300);
    t.textContent = 'plain-content';
    t.setAttribute('value', 'attr-secret');
    await new Promise((resolve) => setTimeout(resolve, 0)); // the observer callback: the batch is captured, held
    t.classList.add('private'); // the rule of emission time
    await settle();
    expect(all()).not.toContain('attr-secret');
  });

  it('a typed value a move in place syncs is form state too (held = immediate)', async () => {
    const items = Array.from(
      { length: 100 },
      (_, i) => `<input id="in${i}" value="v${i}">`,
    ).join('');
    document.body.innerHTML = `<ul id="u">${items}</ul>`;
    start({
      sliceMutations: { budgetMs: 0 },
      moveInPlace: true,
      maskAttributeFn: privateValue,
    });
    await settle();
    const input = document.getElementById('in3') as HTMLInputElement;
    const u = document.getElementById('u')!;
    input.value = 'typed-plain';
    document.body.insertAdjacentHTML('beforeend', `<div>${rows(300)}</div>`); // the batch is held
    for (const li of Array.from(u.children).reverse()) u.appendChild(li);
    await new Promise((resolve) => setTimeout(resolve, 0)); // the observer callback: the batch is captured, held
    input.classList.add('private'); // the rule of emission time
    await settle();
    expect(
      JSON.stringify(
        events
          .filter((e) => e.type === 3 && (e.data as any).source === 0)
          .map((e) => (e.data as any).attributes),
      ),
    ).toContain('typed-plain');
    expect(all()).toContain('typed-plain');
    expect(all()).not.toContain('REDACTED');
  });

  it('a select value a move in place syncs is form state too (held = immediate)', async () => {
    const items = Array.from(
      { length: 100 },
      (_, i) =>
        `<select id="in${i}"><option value="a">A</option><option value="b">B</option></select>`,
    ).join('');
    document.body.innerHTML = `<ul id="u">${items}</ul>`;
    start({
      sliceMutations: { budgetMs: 0 },
      moveInPlace: true,
      maskAttributeFn: privateValue,
    });
    await settle();
    const input = document.getElementById('in3') as HTMLSelectElement;
    const u = document.getElementById('u')!;
    input.value = 'b';
    document.body.insertAdjacentHTML('beforeend', `<div>${rows(300)}</div>`); // the batch is held
    for (const li of Array.from(u.children).reverse()) u.appendChild(li);
    await new Promise((resolve) => setTimeout(resolve, 0)); // the observer callback: the batch is captured, held
    input.classList.add('private'); // the rule of emission time
    await settle();
    expect(
      JSON.stringify(
        events
          .filter((e) => e.type === 3 && (e.data as any).source === 0)
          .map((e) => (e.data as any).attributes),
      ),
    ).toContain('"value":"b"');
    expect(all()).toContain('"value":"b"');
    expect(all()).not.toContain('REDACTED');
  });
});

describe('P24: the serializer names attributes as lowercase', () => {
  it('re-checks an SVG attribute set as HREF, which the serializer makes absolute as href', async () => {
    document.body.innerHTML = `<svg id="s0"><a id="l"></a></svg><section>${rows()}</section>`;
    const link = document.getElementById('l')!;
    link.setAttribute('HREF', '/svg-SECRET');
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskAttributeFn: (name: string, v: string, el: Element) =>
        name.toLowerCase() === 'href' && el.classList.contains('private') && v
          ? 'redacted'
          : v,
    });
    for (let i = 0; i < 2000 && !record.mirror.hasNode(link); i++) await tick();
    expect(full()).toHaveLength(0);
    link.classList.add('private');
    link.setAttribute('HREF', '');
    await settle();
    expect(full()).toHaveLength(1);
    expect(all()).not.toContain('svg-SECRET');
  });
});

// Bugsee P25: gaps left in the sliced revalidation (issue #57).
describe('P25: sliced revalidation gaps', () => {
  const waitFor = async (el: Node) => {
    for (let i = 0; i < 2000 && !record.mirror.hasNode(el); i++) await tick();
    expect(record.mirror.hasNode(el)).toBe(true);
    expect(full()).toHaveLength(0);
  };

  it('drops a stale iframe rr_src when the src that made it is removed under a new rule', async () => {
    document.body.innerHTML = `<section id="s0"><iframe id="f" src="/frame-SECRET"></iframe>${rows()}</section>`;
    const f = document.getElementById('f')!;
    Object.defineProperty(f, 'contentDocument', { get: () => null }); // cross-origin
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskAttributeFn: (name: string, v: string, el: HTMLElement) =>
        name === 'src' && el.classList.contains('private') && v
          ? 'redacted'
          : v,
    });
    await waitFor(f);
    f.classList.add('private');
    f.removeAttribute('src');
    await settle();
    expect(full()).toHaveLength(1);
    expect(all()).not.toContain('frame-SECRET');
  });

  it('applies the input rule of now to a captured clear value when the live value masks to itself', async () => {
    document.body.innerHTML = `<section id="s0"><input id="i" class="open" type="text">${rows()}</section>`;
    const input = document.getElementById('i') as HTMLInputElement;
    input.value = 'SECRET';
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskInputOptions: { text: true },
      unmaskInputSelector: '.open',
    });
    await waitFor(input);
    input.classList.remove('open');
    input.value = '*'; // the default mask maps `*` to `*`
    await settle();
    expect(full()).toHaveLength(1);
    expect(all()).not.toContain('SECRET');
  });

  it('still drops a captured value when the field is emptied', async () => {
    document.body.innerHTML = `<section id="s0"><input id="i" class="open" type="text">${rows()}</section>`;
    const input = document.getElementById('i') as HTMLInputElement;
    input.value = 'SECRET';
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskInputOptions: { text: true },
      unmaskInputSelector: '.open',
    });
    await waitFor(input);
    input.classList.remove('open');
    input.value = '';
    await settle();
    expect(all()).not.toContain('SECRET');
  });

  describe('a redaction is never replaced by a weaker one', () => {
    // `full` redacts everything, `partial` keeps a prefix of the value
    const rule = (v: string, el: HTMLElement) =>
      el.classList.contains('partial')
        ? v.slice(0, 5) + '*'.repeat(v.length - 5)
        : '*'.repeat(v.length);
    const attrFn = (name: string, v: string, el: HTMLElement) =>
      name === 'title' && v ? rule(v, el) : v;

    for (const [from, to] of [
      ['full', 'partial'],
      ['partial', 'full'],
    ]) {
      it(`attribute: ${from} to ${to} while sliced is the stricter of the two`, async () => {
        document.body.innerHTML = `<section id="s0"><a id="l" class="${from}" title="secretvalue">l</a>${rows()}</section>`;
        start({ sliceSnapshot: { budgetMs: 0 }, maskAttributeFn: attrFn });
        const link = document.getElementById('l')!;
        await waitFor(link);
        link.className = to;
        await settle();
        expect(full()).toHaveLength(1);
        expect(all()).not.toContain('secretvalue');
        // full is what shows nothing of the value: neither direction may leave the partial one
        expect(all()).not.toContain('secre');
        expect(all()).toContain('***********');
      });

      it(`input value: ${from} to ${to} while sliced is the stricter of the two`, async () => {
        document.body.innerHTML = `<section id="s0"><input id="i" class="${from}" type="text">${rows()}</section>`;
        const input = document.getElementById('i') as HTMLInputElement;
        input.value = 'secretvalue';
        start({
          sliceSnapshot: { budgetMs: 0 },
          maskInputOptions: { text: true },
          maskInputFn: (text: string, el: HTMLElement) => rule(text, el),
        });
        await waitFor(input);
        input.className = to;
        await settle();
        expect(full()).toHaveLength(1);
        expect(all()).not.toContain('secretvalue');
        expect(all()).not.toContain('secre');
        expect(all()).toContain('***********');
      });
    }
  });
});
