// Only the most recent top-frame snapshot is eligible. A missed base sends full rows.
// Store serialized rows so downstream mutation cannot change the base. No persistence.
type Base = { id: string; key: string; rows: string[]; until: number };
const keyOf = (s: any) => JSON.stringify([s.documentTime, s.url]);
function cache(id: string, s: any): Base | undefined {
  if (!id || !s?.documentTime || !Array.isArray(s.elements) || s.elements.length > 100) return;
  const rows = s.elements.map((row: any) => JSON.stringify(row));
  if (rows.join('').length > 200000) return;
  return { id, key: keyOf(s), rows, until: Date.now() + 10000 };
}

function temporaryBase() {
  let last: Base | undefined;
  let timer: ReturnType<typeof setTimeout>;
  return {
    get: () => last,
    set(value?: Base) {
      clearTimeout(timer);
      last = value;
      if (value) {
        timer = setTimeout(() => { last = undefined; }, 10000);
        (timer as any).unref?.();
      }
    },
  };
}

export function makeSnapshotEncoder() {
  const slot = temporaryBase();
  return (s: any, id: string, base?: string) => {
    const prev = slot.get();
    const last = cache(id, s);
    slot.set(last);
    if (!prev || !last || prev.id !== base || prev.until < Date.now() || prev.key !== last.key) return s;
    const elements = last.rows.map((row, i) => prev.rows[i] === row ? null : s.elements[i]);
    return { ...s, elements, reuseBase: base };
  };
}

export function makeSnapshotReader() {
  const slot = temporaryBase();
  let tab = 0;
  return async (tabId: number, send: (id?: string, base?: string) => Promise<any>) => {
    const last = slot.get();
    const prev = tab === tabId && last && last.until >= Date.now() ? last : undefined;
    const id = crypto.randomUUID();
    let s = await send(id, prev?.id);
    if (s?.reuseBase) {
      if (!prev || prev.id !== s.reuseBase || prev.key !== keyOf(s) || !Array.isArray(s.elements) ||
          s.elements.some((row: any, i: number) => row === null && !prev.rows[i])) {
        return send();
      }
      const { reuseBase, ...full } = s;
      full.elements = s.elements.map((row: any, i: number) => row === null ? JSON.parse(prev.rows[i]) : row);
      s = full;
    }
    tab = tabId;
    slot.set(cache(id, s));
    return s;
  };
}
