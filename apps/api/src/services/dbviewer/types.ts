// Wire (frontend contract) + internal metadata types for the live Database tab.
//
// The Database tab shows a project's OWN isolated Neon-branch data — never the
// platform DB. Everything here is schema/data read out of that per-project
// branch via introspection; nothing is persisted platform-side.

export interface ColumnMeta {
  name: string;
  /**
   * Postgres type label for display. Sourced from information_schema.data_type,
   * falling back to udt_name for enums (USER-DEFINED) and array element types.
   */
  type: string;
  nullable: boolean;
  isPk: boolean;
}

export interface TableMeta {
  name: string;
  columns: ColumnMeta[];
  /** Ordered primary-key column names. Empty ⇒ the table has no PK (not editable). */
  primaryKey: string[];
  /** Estimate from pg_class.reltuples (cheap; never a full COUNT(*)). */
  approxRowCount: number;
}

/** A single DB row as column-name → value. Values are whatever pg returns. */
export type RowRecord = Record<string, unknown>;

export interface HasDatabaseResponse {
  hasDatabase: boolean;
}

export interface TablesResponse {
  hasDatabase: boolean;
  tables: TableMeta[];
}

export interface RowsResponse {
  hasDatabase: boolean;
  table: string;
  columns: ColumnMeta[];
  primaryKey: string[];
  rows: RowRecord[];
  limit: number;
  offset: number;
  approxRowCount: number;
}

export interface InsertResponse {
  row: RowRecord;
}

export interface UpdateResponse {
  row: RowRecord;
}

export interface DeleteResponse {
  deleted: number;
}
