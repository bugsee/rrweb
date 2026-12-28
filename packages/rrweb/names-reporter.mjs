// CI diagnostics: lists tests whose result did not reach the summary
export default class {
  open = new Set();
  events = new Map();
  onTestModuleCollected(m) {
    this.open.add(m.id);
  }
  onTestCaseResult(t) {
    const list = this.events.get(t.id) ?? [];
    list.push({ state: t.result()?.state, fileOpen: this.open.has(t.module.id) });
    this.events.set(t.id, list);
  }
  onTestModuleEnd(m) {
    this.open.delete(m.id);
  }
  onTestRunEnd(modules) {
    const states = {};
    let total = 0;
    for (const m of modules) {
      for (const t of m.children.allTests()) {
        total++;
        const state = t.result()?.state;
        states[state] = (states[state] ?? 0) + 1;
        const events = this.events.get(t.id) ?? [];
        const [first] = events;
        if (events.length !== 1 || !first.fileOpen || first.state !== state)
          console.log(
            'DIAG ' +
              JSON.stringify({ file: m.relativeModuleId, test: t.fullName, final: state, ms: t.diagnostic()?.duration, events }),
          );
      }
    }
    console.log('DIAG total ' + JSON.stringify({ total, states }));
  }
}
