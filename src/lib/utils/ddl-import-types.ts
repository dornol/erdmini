import type { ReferentialAction } from '#lib/types/erd.ts';

export interface DDLImportMessages {
  noCreateTable: () => string;
  tableParseError: (params: { error: string }) => string;
  fkResolveFailed: (params: { detail: string }) => string;
}

export const DEFAULT_MESSAGES: DDLImportMessages = {
  noCreateTable: () => 'No CREATE TABLE statements found.',
  tableParseError: ({ error }) => `Table parse error: ${error}`,
  fkResolveFailed: ({ detail }) => `FK resolve failed: ${detail}`,
};

export interface ParsedFK {
  columnNames: string[];
  refTableName: string;
  refColumnNames: string[];
  onDelete: ReferentialAction;
  onUpdate: ReferentialAction;
}

export interface ImportResult {
  tables: import('#lib/types/erd.ts').Table[];
  errors: string[];
  warnings: string[];
}

export interface ParsedIndex {
  tableName: string;
  columnNames: string[];
  name?: string;
  unique: boolean;
  /** WHERE clause of a partial (filtered) index */
  where?: string;
  /** key parts that are expressions, not columns, e.g. lower(email) */
  expressions?: string[];
}

export function parseRefAction(raw: string | undefined): ReferentialAction {
  // an unspecified action is NO ACTION in the SQL standard and every supported database
  if (!raw) return 'NO ACTION';
  const u = raw.trim().toUpperCase();
  if (u === 'CASCADE') return 'CASCADE';
  if (u === 'SET NULL') return 'SET NULL';
  if (u === 'RESTRICT') return 'RESTRICT';
  return 'NO ACTION';
}
