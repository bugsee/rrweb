/**
 * @vitest-environment jsdom
 */
// Bugsee P19: (1) text directly under a shadow root, and adds into a shadow tree whose host sits under a block mark,
// obey the block rules the light DOM obeys; (2) the URL attributes (`href`, `src`, `srcset`, `style`...) and the
// compact style diff go through `maskAttributeFn` like every other attribute, on every recording path.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventType, type eventWithTime } from '@rrweb/types';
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
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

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

function hostWithShadow(html: string, parent: ParentNode = document.body) {
  const host = document.createElement('div');
  parent.appendChild(host);
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = html;
  return { host, root };
}

describe('P19: shadow roots and the block rules', () => {
  it('drops a text change directly under the shadow root of a host blocked after the snapshot', async () => {
    const { host, root } = hostWithShadow('text-before');
    start({ blockClass: 'blk' });
    host.classList.add('blk');
    await flush();
    root.firstChild!.textContent = 'text-secret';
    await flush();
    expect(all()).not.toContain('text-secret');
  });

  it('drops a node added directly to the shadow root of a host blocked after the snapshot', async () => {
    const { host, root } = hostWithShadow('<p>x</p>');
    start({ blockClass: 'blk' });
    host.classList.add('blk');
    await flush();
    root.appendChild(document.createTextNode('add-secret'));
    await flush();
    expect(all()).not.toContain('add-secret');
  });

  it('applies a block mark on an ancestor of the host to later adds inside the shadow tree', async () => {
    document.body.innerHTML = '<div id="outer"><div id="anchor"></div></div>';
    const { root } = hostWithShadow(
      '<p id="in">x</p>',
      document.getElementById('anchor')!,
    );
    start({ blockClass: 'blk' });
    document.getElementById('outer')!.classList.add('blk');
    await flush();
    const p = document.createElement('p');
    p.textContent = 'ancestor-secret';
    root.getElementById('in')!.appendChild(p);
    await flush();
    expect(all()).not.toContain('ancestor-secret');
  });

  it('applies a block selector and a regex block class through the host ancestors', async () => {
    document.body.innerHTML = '<div id="outer"><div id="anchor"></div></div>';
    const { root } = hostWithShadow(
      '<p id="in">x</p>',
      document.getElementById('anchor')!,
    );
    start({ blockClass: /^blkre/, blockSelector: '.sel' });
    document.getElementById('outer')!.classList.add('sel');
    await flush();
    const a = document.createElement('p');
    a.textContent = 'selector-secret';
    root.getElementById('in')!.appendChild(a);
    await flush();
    expect(all()).not.toContain('selector-secret');
    document.getElementById('outer')!.classList.remove('sel');
    document.getElementById('outer')!.classList.add('blkre-x');
    await flush();
    const b = document.createElement('p');
    b.textContent = 'regex-secret';
    root.getElementById('in')!.appendChild(b);
    await flush();
    expect(all()).not.toContain('regex-secret');
  });

  it('still records an unblocked shadow tree', async () => {
    const { root } = hostWithShadow('<p id="in">x</p>');
    start({ blockClass: 'blk' });
    const p = document.createElement('p');
    p.textContent = 'visible-text';
    root.getElementById('in')!.appendChild(p);
    await flush();
    expect(all()).toContain('visible-text');
  });

  it('passes the shadow host to maskTextFn for text directly under a shadow root', async () => {
    const seen: Array<string | null> = [];
    const { root } = hostWithShadow('first');
    start({
      maskAllText: true,
      maskTextFn: (t: string, el: HTMLElement | null) => {
        seen.push(el ? el.tagName : null);
        return '*'.repeat(t.length);
      },
    });
    root.firstChild!.textContent = 'second';
    await flush();
    expect(seen.length).toBeGreaterThanOrEqual(2); // snapshot and mutation
    expect(seen.every((t) => t === 'DIV')).toBe(true);
    expect(all()).not.toContain('second');
  });

  it('drops held text under a shadow root of a host blocked during a sliced snapshot (remaskHeld)', async () => {
    const parts: string[] = [];
    for (let i = 0; i < 200; i++) parts.push(`<p id="p${i}">row ${i}</p>`);
    document.body.innerHTML = `<div id="s0">${parts.join('')}</div>`;
    const { host, root } = hostWithShadow(
      'before',
      document.getElementById('p0')!,
    );
    start({ blockClass: 'blk', sliceSnapshot: { budgetMs: 0 } });
    for (let i = 0; i < 2000 && !record.mirror.hasNode(root.firstChild!); i++)
      await tick();
    expect(full()).toHaveLength(0);
    root.firstChild!.textContent = 'held-secret';
    await tick();
    host.classList.add('blk');
    for (let i = 0; i < 2000 && full().length === 0; i++) await tick();
    expect(full()).toHaveLength(1);
    await tick();
    expect(all()).not.toContain('held-secret');
  });
});

const SECRETS = [
  'mailto-secret',
  'tel-secret',
  'signed-secret',
  'style-secret',
  'srcset-secret',
];
// redacts every URL-ish attribute whose value carries a secret; what it receives is the recorded (absolute) value
const redact = (name: string, value: string) =>
  /secret/.test(value) ? 'redacted-' + name : value;

describe('P19: URL attributes reach maskAttributeFn', () => {
  it('redacts href, src, srcset and style in the snapshot', () => {
    document.body.innerHTML = `
      <a id="m" href="mailto:mailto-secret@x.com">m</a>
      <a id="t" href="tel:tel-secret">t</a>
      <img id="i" src="https://h.test/a.png?sig=signed-secret">
      <img id="s" srcset="https://h.test/a.png?x=srcset-secret 2x">
      <div id="d" style="background: url(https://h.test/style-secret.png)"></div>`;
    start({ maskAttributeFn: redact });
    for (const s of SECRETS) expect(all()).not.toContain(s);
    expect(all()).toContain('redacted-href');
    expect(all()).toContain('redacted-style');
  });

  it('hands the function the absolute URL, and a function that keeps it records the absolute URL', () => {
    document.body.innerHTML = '<img id="i" src="/rel/a.png"><a href="b">b</a>';
    const seen: string[] = [];
    start({
      maskAttributeFn: (name: string, v: string) => {
        if (name === 'src' || name === 'href') seen.push(v);
        return v;
      },
    });
    const abs = `${location.origin}/rel/a.png`;
    expect(seen).toContain(abs);
    expect(seen).toContain(`${location.origin}/b`);
    expect(all()).toContain(`"src":"${abs}"`);
  });

  it('masks an iframe src changed after the snapshot as src with the absolute URL, recorded as rr_src', async () => {
    document.body.innerHTML = '<iframe id="f"></iframe>';
    // a cross-origin frame: its document cannot be read
    Object.defineProperty(document.getElementById('f'), 'contentDocument', {
      get: () => null,
    });
    const seen: Array<[string, string]> = [];
    const kept: string[] = [];
    start({
      keepIframeSrcFn: (src: string) => {
        kept.push(src);
        return false;
      },
      maskAttributeFn: (name: string, v: string) => {
        seen.push([name, v]);
        return /secret/.test(v) ? 'redacted-' + name : v;
      },
    });
    document
      .getElementById('f')!
      .setAttribute('src', '/frame?token=iframe-secret');
    await flush();
    expect(seen).toContainEqual([
      'src',
      `${location.origin}/frame?token=iframe-secret`,
    ]);
    expect(seen.some(([n]) => n === 'rr_src')).toBe(false);
    expect(all()).not.toContain('iframe-secret');
    expect(all()).toContain('"rr_src":"redacted-src"');
    // keepIframeSrcFn sees the absolute, unmasked URL
    expect(kept).toContain(`${location.origin}/frame?token=iframe-secret`);
  });

  it('keepIframeSrcFn sees the same absolute URL in the snapshot', () => {
    document.body.innerHTML =
      '<iframe src="/frame?token=iframe-secret"></iframe>';
    const kept: string[] = [];
    start({
      keepIframeSrcFn: (src: string) => (kept.push(src), false),
      maskAttributeFn: (_n: string, v: string) =>
        /secret/.test(v) ? 'redacted' : v,
    });
    expect(kept).toEqual([`${location.origin}/frame?token=iframe-secret`]);
    expect(all()).not.toContain('iframe-secret');
  });

  it('redacts a URL attribute changed after the snapshot (mutation path)', async () => {
    document.body.innerHTML =
      '<a id="m" href="/ok">m</a><img id="i" src="/ok">';
    start({ maskAttributeFn: redact });
    document
      .getElementById('m')!
      .setAttribute('href', 'mailto:mailto-secret@x.com');
    document
      .getElementById('i')!
      .setAttribute('src', 'https://h.test/?sig=signed-secret');
    await flush();
    expect(all()).not.toContain('mailto-secret');
    expect(all()).not.toContain('signed-secret');
    expect(all()).toContain('redacted-href');
  });

  it('redacts a style change in the compact style diff as well', async () => {
    document.body.innerHTML = '<div id="d" style="color: red"></div>';
    // a long redaction: the compact diff is only used when it is shorter than the style string
    start({
      maskAttributeFn: (name: string, v: string) =>
        name === 'style' && /style-secret/.test(v) ? 'x'.repeat(300) : v,
    });
    const d = document.getElementById('d')!;
    d.style.backgroundImage = 'url(https://h.test/style-secret.png)';
    await flush();
    expect(all()).not.toContain('style-secret');
  });

  it('still sends the compact style diff when the function leaves the style alone', async () => {
    document.body.innerHTML =
      '<div id="d" style="color: red; margin: 0; padding: 0; border: 1px solid red; background: blue"></div>';
    start({ maskAttributeFn: (_n: string, v: string) => v });
    document.getElementById('d')!.style.color = 'green';
    await flush();
    expect(all()).toContain('"style":{"color":"green"}');
  });

  it('re-masks a held URL attribute whose rule applies only at emission (sliced snapshot, P11)', async () => {
    const parts: string[] = [];
    for (let i = 0; i < 200; i++) parts.push(`<p id="p${i}">row ${i}</p>`);
    document.body.innerHTML = `<section id="s0">${parts.join('')}</section>`;
    document
      .getElementById('p0')!
      .insertAdjacentHTML('beforeend', '<a id="l">l</a>');
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskAttributeFn: (name: string, v: string, el: HTMLElement) =>
        name === 'href' && el.closest('.private') ? 'redacted' : v,
    });
    const link = document.getElementById('l')!;
    for (let i = 0; i < 2000 && !record.mirror.hasNode(link); i++) await tick();
    expect(full()).toHaveLength(0);
    link.setAttribute('href', 'mailto:late-secret@x.com'); // captured clear: not private yet
    await tick();
    document.getElementById('s0')!.classList.add('private');
    for (let i = 0; i < 2000 && full().length === 0; i++) await tick();
    await tick();
    expect(full()).toHaveLength(1);
    expect(all()).not.toContain('late-secret');
  });

  it('re-masks a held style attribute and does not send it as a compact diff (sliced snapshot, P11)', async () => {
    const parts: string[] = [];
    for (let i = 0; i < 200; i++) parts.push(`<p id="p${i}">row ${i}</p>`);
    document.body.innerHTML = `<section id="s0">${parts.join('')}</section>`;
    document
      .getElementById('p0')!
      .insertAdjacentHTML('beforeend', '<i id="l" style="color: red">l</i>');
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskAttributeFn: (name: string, v: string, el: HTMLElement) =>
        name === 'style' && el.closest('.private') ? 'x'.repeat(300) : v,
    });
    const el = document.getElementById('l')!;
    for (let i = 0; i < 2000 && !record.mirror.hasNode(el); i++) await tick();
    expect(full()).toHaveLength(0);
    el.style.backgroundImage = 'url(https://h.test/held-style-secret.png)';
    await tick();
    document.getElementById('s0')!.classList.add('private');
    for (let i = 0; i < 2000 && full().length === 0; i++) await tick();
    await tick();
    expect(full()).toHaveLength(1);
    expect(all()).not.toContain('held-style-secret');
  });
});

describe('P19: held iframe src', () => {
  it('re-masks a held iframe src (recorded as rr_src) as src with the absolute URL (remaskHeld)', async () => {
    const parts: string[] = [];
    for (let i = 0; i < 200; i++) parts.push(`<p id="p${i}">row ${i}</p>`);
    document.body.innerHTML = `<section id="s0">${parts.join('')}</section>`;
    document
      .getElementById('p0')!
      .insertAdjacentHTML('beforeend', '<iframe id="f"></iframe>');
    const f = document.getElementById('f')!;
    Object.defineProperty(f, 'contentDocument', { get: () => null }); // cross-origin
    start({
      sliceSnapshot: { budgetMs: 0 },
      // a rule keyed on `src` with the absolute URL, tightened by emission (a mask mark)
      maskAttributeFn: (name: string, v: string, el: HTMLElement) =>
        name === 'src' && /^https?:\/\//.test(v) && el.closest('.private')
          ? 'redacted'
          : v,
    });
    for (let i = 0; i < 2000 && !record.mirror.hasNode(f); i++) await tick();
    expect(full()).toHaveLength(0);
    f.setAttribute('src', '/frame?token=held-iframe-secret'); // captured clear
    await tick();
    document.getElementById('s0')!.classList.add('private');
    for (let i = 0; i < 2000 && full().length === 0; i++) await tick();
    await tick();
    expect(full()).toHaveLength(1);
    expect(all()).not.toContain('held-iframe-secret');
  });
});

describe('P19: serialized iframe rr_src revalidation', () => {
  it('re-masks an iframe src serialized as rr_src when a rule applies at emission (P11 revalidation)', async () => {
    const parts: string[] = [];
    for (let i = 0; i < 200; i++) parts.push(`<p id="p${i}">row ${i}</p>`);
    document.body.innerHTML = `<section id="s0">${parts.join('')}</section>`;
    document
      .getElementById('p0')!
      .insertAdjacentHTML(
        'beforeend',
        '<iframe id="f" src="/frame?token=reval-iframe-secret"></iframe>',
      );
    const f = document.getElementById('f')!;
    Object.defineProperty(f, 'contentDocument', { get: () => null }); // cross-origin
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskAttributeFn: (name: string, v: string, el: HTMLElement) =>
        name === 'src' && el.closest('.private') ? 'redacted' : v,
    });
    for (let i = 0; i < 2000 && !record.mirror.hasNode(f); i++) await tick();
    expect(full()).toHaveLength(0);
    document.getElementById('s0')!.classList.add('private');
    for (let i = 0; i < 2000 && full().length === 0; i++) await tick();
    await tick();
    expect(full()).toHaveLength(1);
    expect(all()).not.toContain('reval-iframe-secret');
    expect(all()).toContain('"rr_src":"redacted"');
  });
});
