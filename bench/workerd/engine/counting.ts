// Counts what workerd reports per SQL cursor. `rowsWritten` and `rowsRead` are the
// numbers Cloudflare bills.

import type {
  DurableObjectStorageLike,
  SQLCursorLike,
  SQLStorageLike,
} from "../../../packages/do/src/index.js";

export interface StatementTotals {
  sql: string;
  executions: number;
  rowsRead: number;
  rowsWritten: number;
}

export interface Totals {
  statements: number;
  rowsRead: number;
  rowsWritten: number;
  /** The statements that read or wrote the most rows. */
  top: StatementTotals[];
}

const TOP_STATEMENTS = 6;

function cursorCount(cursor: object, key: "rowsRead" | "rowsWritten"): number {
  const value: unknown = Reflect.get(cursor, key);
  if (typeof value !== "number") throw new Error(`cursor has no ${key}`);
  return value;
}

/** Adds the cursor's counts when it is made and again when its reader is done with it. */
class CountingCursor<Row extends object> implements SQLCursorLike<Row> {
  #read = 0;
  #written = 0;

  constructor(
    private readonly inner: SQLCursorLike<Row>,
    private readonly entry: StatementTotals,
  ) {
    this.#settle();
  }

  #settle(): void {
    const read = cursorCount(this.inner, "rowsRead");
    const written = cursorCount(this.inner, "rowsWritten");
    this.entry.rowsRead += read - this.#read;
    this.entry.rowsWritten += written - this.#written;
    this.#read = read;
    this.#written = written;
  }

  *[Symbol.iterator](): Iterator<Row> {
    try {
      yield* this.inner;
    } finally {
      this.#settle();
    }
  }

  toArray(): Row[] {
    try {
      return this.inner.toArray();
    } finally {
      this.#settle();
    }
  }
}

class CountingSql implements SQLStorageLike {
  #entries = new Map<string, StatementTotals>();

  constructor(private readonly inner: SQLStorageLike) {}

  exec(query: string, ...bindings: unknown[]): SQLCursorLike {
    const cursor = this.inner.exec(query, ...bindings);
    let entry = this.#entries.get(query);
    if (entry === undefined) {
      entry = { sql: query, executions: 0, rowsRead: 0, rowsWritten: 0 };
      this.#entries.set(query, entry);
    }
    entry.executions++;
    return new CountingCursor(cursor, entry);
  }

  reset(): void {
    this.#entries = new Map();
  }

  totals(): Totals {
    const all = [...this.#entries.values()];
    const sum = (key: "executions" | "rowsRead" | "rowsWritten"): number =>
      all.reduce((total, entry) => total + entry[key], 0);
    const weight = (entry: StatementTotals): number => entry.rowsRead + entry.rowsWritten;
    return {
      statements: sum("executions"),
      rowsRead: sum("rowsRead"),
      rowsWritten: sum("rowsWritten"),
      top: all
        .sort((left, right) => weight(right) - weight(left))
        .slice(0, TOP_STATEMENTS)
        .map((entry) => ({ ...entry, sql: entry.sql.replace(/\s+/g, " ").trim() })),
    };
  }
}

export class CountingStorage implements DurableObjectStorageLike {
  readonly sql: CountingSql;

  constructor(private readonly inner: DurableObjectStorageLike) {
    this.sql = new CountingSql(inner.sql);
  }

  transactionSync<T>(closure: () => T): T {
    if (this.inner.transactionSync === undefined) throw new Error("no transactionSync");
    return this.inner.transactionSync(closure);
  }
}
