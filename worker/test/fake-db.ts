// test/fake-db.ts — records the SQL a handler would run, without a database.
// tx`...` returns a thenable "fragment"; nested fragments are flattened into
// the enclosing statement, and a statement is recorded when it is awaited.
export interface Recorded {
  text: string;
  values: unknown[];
}

interface Fragment {
  strings: readonly string[];
  values: unknown[];
  then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise<unknown>;
}

function isFragment(v: unknown): v is Fragment {
  return typeof v === "object" && v !== null && "strings" in v && "values" in v;
}

function flatten(f: Fragment, values: unknown[] = []): Recorded {
  // Placeholders are numbered across the whole statement, nested fragments included.
  let text = "";
  f.strings.forEach((s, i) => {
    text += s;
    if (i < f.values.length) {
      const v = f.values[i];
      if (isFragment(v)) {
        text += flatten(v, values).text;
      } else {
        values.push(v);
        text += `$${values.length}`;
      }
    }
  });
  return { text: text.replace(/\s+/g, " ").trim(), values };
}

/** Rows to return for every statement, or a function choosing them per statement. */
export type FakeRows = unknown[] | ((call: Recorded) => unknown[]);

export function createFakeDb(rows: FakeRows = []) {
  const calls: Recorded[] = [];
  const scopes: unknown[] = [];
  const tx = (strings: TemplateStringsArray, ...values: unknown[]): Fragment => {
    const frag: Fragment = {
      strings,
      values,
      then(res, rej) {
        const call = flatten(frag);
        calls.push(call);
        const out = typeof rows === "function" ? rows(call) : rows;
        return Promise.resolve(out).then(res, rej);
      },
    };
    return frag;
  };
  const withScope = async (scope: unknown, fn: (t: typeof tx) => Promise<unknown>) => {
    scopes.push(scope);
    return await fn(tx);
  };
  // sql.begin(fn) as used by a few admin helpers: runs fn with the same recorder.
  // tx.json(v) binds v as a JSON parameter; the recorder keeps the value itself.
  const sql = Object.assign(tx, {
    begin: async (fn: (t: typeof tx) => Promise<unknown>) => await fn(tx),
    json: (v: unknown) => v,
  });
  return { calls, scopes, tx, sql, withScope };
}
