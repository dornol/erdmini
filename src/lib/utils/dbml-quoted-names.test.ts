import { describe, it, expect } from 'vitest';
import type { ERDSchema, Table } from '#lib/types/erd.ts';
import { importDBML } from './dbml-import';
import { exportDBML } from './dbml-export';
import { synthetic } from './ddl-verify-sources';

const byName = (tables: Table[], name: string) => tables.find((t) => t.name === name)!;
const colNames = (t: Table, ids: string[]) => ids.map((id) => t.columns.find((c) => c.id === id)?.name);

describe('DBML import — quoted names, strings and notes', () => {
  const dbml = `
// a comment
Enum "order status" {
  "it's"
  "a b" [note: 'two words']
  done
}

Table "sales"."order lines" as OL [headercolor: #3498db] {
  "line id" int [pk]
  "Order No" int [not null, note: 'see "orders" ] here']
  status "order status"
  url varchar(200) [default: 'http://example.com/a//b']
  Indexes {
    ("Order No", "line id") [unique, name: 'uq "lines"']
    "Order No" [name: 'ix_order']
  }
  Note: 'Lines of an order, it\\'s // not a comment'
}

Table orders {
  "Order No" int [pk]
  Note: '''
  Multi-line
  note'''
}

Ref "lines to order": "sales"."order lines"."Order No" > orders."Order No" [delete: cascade]
Ref: OL.("line id") - orders.("Order No")
Ref: orders."Order No" <> "sales"."order lines"."line id"
`;
  const r = importDBML(dbml);
  const lines = byName(r.tables, 'order lines');
  const orders = byName(r.tables, 'orders');

  it('reads quoted table, schema and column names', () => {
    expect(r.errors).toEqual([]);
    expect(lines.schema).toBe('sales');
    expect(lines.columns.map((c) => c.name)).toEqual(['line id', 'Order No', 'status', 'url']);
  });

  it('reads quoted enum names and values', () => {
    expect(lines.columns[2]).toMatchObject({ type: 'ENUM', enumValues: ["it's", 'a b', 'done'] });
  });

  it('keeps // and ] inside strings', () => {
    expect(lines.columns[1].comment).toBe('see "orders" ] here');
    expect(lines.columns[3].defaultValue).toBe("'http://example.com/a//b'");
    expect(lines.comment).toBe("Lines of an order, it's // not a comment");
    expect(orders.comment).toBe('  Multi-line\n  note');
  });

  it('reads index columns and names with quotes', () => {
    expect(lines.uniqueKeys!.map((k) => [colNames(lines, k.columnIds), k.name])).toEqual([[['Order No', 'line id'], 'uq "lines"']]);
    expect(lines.indexes!.map((k) => [colNames(lines, k.columnIds), k.name])).toEqual([[['Order No'], 'ix_order']]);
  });

  it('reads Refs between quoted names, by alias and with a name; <> makes no FK', () => {
    expect(lines.foreignKeys.map((fk) => [colNames(lines, fk.columnIds), fk.name, fk.onDelete])).toEqual([
      [['Order No'], 'lines to order', 'CASCADE'],
      [['line id'], undefined, 'NO ACTION'],
    ]);
    expect(orders.foreignKeys).toEqual([]);
  });
});

describe('DBML export → import keeps every name', () => {
  it('the synthetic schema: tables, columns, FKs, comments', () => {
    const s: ERDSchema = synthetic();
    const back = importDBML(exportDBML(s));
    expect(back.errors).toEqual([]);
    for (const t of s.tables) {
      const b = byName(back.tables, t.name);
      expect(b.columns.map((c) => c.name), t.name).toEqual(t.columns.map((c) => c.name));
      expect(b.foreignKeys.length, t.name).toBe(t.foreignKeys.length);
      expect(b.comment, t.name).toBe(t.comment);
      for (const c of t.columns) {
        const bc = b.columns.find((x) => x.name === c.name)!;
        expect(bc.comment, `${t.name}.${c.name}`).toBe(c.comment);
        if (c.enumValues) expect(bc.enumValues, `${t.name}.${c.name}`).toEqual(c.enumValues);
      }
    }
  });
});
