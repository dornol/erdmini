import type { Column, ColumnLength, ColumnType } from '#lib/types/erd.ts';

/** Types that take a MAX length (SQL Server VARCHAR(MAX), NVARCHAR(MAX), VARBINARY(MAX)). */
export const MAX_LENGTH_TYPES: readonly ColumnType[] = ['VARCHAR', 'NVARCHAR', 'VARBINARY'];

export function supportsMaxLength(type: ColumnType): boolean {
  return MAX_LENGTH_TYPES.includes(type);
}

export function isMaxLength(col: { length?: ColumnLength }): boolean {
  return col.length === 'MAX';
}

/**
 * The column as a target without MAX lengths should store it: an unbounded
 * type of the same kind (VARCHAR → TEXT, NVARCHAR → NTEXT, VARBINARY → BLOB).
 */
export function withoutMaxLength<T extends Pick<Column, 'type' | 'length'>>(col: T): T {
  if (!isMaxLength(col)) return col;
  const type: ColumnType = col.type === 'NVARCHAR' ? 'NTEXT' : col.type === 'VARBINARY' || col.type === 'BINARY' ? 'BLOB' : supportsMaxLength(col.type) ? 'TEXT' : col.type;
  return { ...col, type, length: undefined };
}
