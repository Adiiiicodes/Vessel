// Wire (admin-runtime contract) + internal introspection types for
// `/projects/:id/admin/db/*` — full database management from the hosted admin panel.
//
// Deliberately its OWN types module, separate from `dbviewer/types.ts`: the wire
// shape here (dataType/isNullable/isPrimaryKey/hasDefault/references, sort/dir/q,
// {ok,row}) is a different, fixed contract the admin-runtime is built against —
// see admin-db.service.ts's header for why the two surfaces don't share a builder.

/** A single DB row as column-name → value. Values are whatever `pg` returns/accepts. */
export type RowRecord = Record<string, unknown>;

// ── internal introspection (richer than the wire shape) ──────────────────────

export interface ColumnIntrospection {
  name: string;
  /** information_schema.data_type, falling back to udt_name for enums/arrays. */
  dataType: string;
  isNullable: boolean;
  isPrimaryKey: boolean;
  /** A column default expression OR an identity column. */
  hasDefault: boolean;
  /** false for GENERATED ALWAYS AS (...) STORED and GENERATED ALWAYS AS IDENTITY columns. */
  isWritable: boolean;
  references: { table: string; column: string } | null;
}

export interface TableIntrospection {
  name: string;
  /** Exact `COUNT(*)` — these are small, admin-managed tables, not analytics scale. */
  rowCount: number;
  columns: ColumnIntrospection[];
  /** Ordered primary-key column names. Empty ⇒ the table has no PK (read-only). */
  primaryKey: string[];
}

// ── wire (GET .../admin/db/schema) ────────────────────────────────────────────

export interface ColumnDto {
  name: string;
  dataType: string;
  isNullable: boolean;
  isPrimaryKey: boolean;
  hasDefault: boolean;
  references: { table: string; column: string } | null;
}

export interface TableDto {
  name: string;
  rowCount: number;
  columns: ColumnDto[];
}

export interface SchemaResponseDto {
  tables: TableDto[];
}

// ── wire (rows) ────────────────────────────────────────────────────────────────

export interface RowsQuery {
  limit?: string | undefined;
  offset?: string | undefined;
  sort?: string | undefined;
  dir?: string | undefined;
  q?: string | undefined;
}

export interface RowsResponseDto {
  rows: RowRecord[];
  total: number;
  limit: number;
  offset: number;
}

export interface WriteRowResult {
  row: RowRecord;
}
