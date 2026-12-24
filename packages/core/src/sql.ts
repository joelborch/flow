/// <reference types="@cloudflare/workers-types" />

// Small readers and builders over `SqlStorage`, so the rest of the package
// says which rows it wants and not how a cursor is unwrapped.

type SqlRow = Record<string, SqlStorageValue>;

/** The first row a query matches, or undefined. */
export function firstRow<R extends SqlRow>(
  sql: SqlStorage,
  query: string,
  ...params: SqlStorageValue[]
): R | undefined {
  return sql.exec<R>(query, ...params).toArray()[0];
}

/** The first matching row through its mapper, or null. */
export function findOne<R extends SqlRow, T>(
  sql: SqlStorage,
  map: (row: R) => T,
  query: string,
  ...params: SqlStorageValue[]
): T | null {
  const row = firstRow<R>(sql, query, ...params);
  return row === undefined ? null : map(row);
}

/** Every matching row through its mapper. */
export function findAll<R extends SqlRow, T>(
  sql: SqlStorage,
  map: (row: R) => T,
  query: string,
  ...params: SqlStorageValue[]
): T[] {
  return sql.exec<R>(query, ...params).toArray().map((row) => map(row));
}

/** The first column of every matching row. */
export function column<T extends SqlStorageValue = string>(
  sql: SqlStorage,
  query: string,
  ...params: SqlStorageValue[]
): T[] {
  return findAll(sql, (row: Record<string, T>) => Object.values(row)[0]!, query, ...params);
}

/** The single value of an aggregate such as COUNT(*) or MAX(position). */
export function scalar<T extends SqlStorageValue = number>(
  sql: SqlStorage,
  query: string,
  ...params: SqlStorageValue[]
): T {
  return Object.values(sql.exec<Record<string, T>>(query, ...params).one())[0]!;
}

/** `?, ?, ?` for an IN (...) list. */
export function placeholders(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ");
}

/** An UPDATE of one row that carries only the columns that really changed. */
export class RowPatch {
  private readonly sets: string[] = [];
  private readonly params: SqlStorageValue[] = [];

  get isEmpty(): boolean {
    return this.sets.length === 0;
  }

  set(col: string, value: SqlStorageValue | boolean): void {
    this.sets.push(`${col} = ?`);
    this.params.push(typeof value === "boolean" ? Number(value) : value);
  }

  /** `undefined` means the caller left the field alone; null clears a nullable one. */
  setIf<T extends SqlStorageValue | boolean>(next: T | undefined, current: T, col: string): void {
    if (next !== undefined && next !== current) this.set(col, next);
  }

  update(sql: SqlStorage, table: string, id: string): void {
    sql.exec(`UPDATE ${table} SET ${this.sets.join(", ")} WHERE id = ?`, ...this.params, id);
  }
}

/** ANDed filters with their bound parameters, in the order they were added. */
export class Where {
  readonly params: SqlStorageValue[] = [];
  private readonly clauses: string[] = [];

  add(clause: string, ...values: SqlStorageValue[]): void {
    this.clauses.push(clause);
    this.params.push(...values);
  }

  /** Adds the filter only when the caller asked for it. */
  addIf(clause: string, value: SqlStorageValue | undefined): void {
    if (value !== undefined) this.add(clause, value);
  }

  toString(): string {
    return this.clauses.length === 0 ? "" : `WHERE ${this.clauses.join(" AND ")}`;
  }
}
