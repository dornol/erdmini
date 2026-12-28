/**
 * For scripts/verify-ddl.sh: in DDL_RT_DIR, `<source>.<dialect>.sql` is an
 * export that ran on the real database and `<source>.<dialect>.dump` is that
 * database scripted by its own tool (pg_dump, mysqldump, DBMS_METADATA …).
 * Importing the dump must give the model importing the export gives: the
 * difference is what the importer misses in real dump output. Writes
 * report.txt — `ok <name>` or `diff <name>` and the differing facts.
 * Skipped unless DDL_RT_DIR is set.
 */
import { describe, it } from 'vitest';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Dialect, Table } from '#lib/types/erd.ts';
import { importDDL } from './ddl-import';

const DIR = process.env.DDL_RT_DIR;

const norm = (s: string | undefined) => (s ?? '')
  // PostgreSQL stores x BETWEEN a AND b as x >= a AND x <= b
  .replace(/("?\w+"?)\s+between\s+(\S+)\s+and\s+(\S+)/gi, '$1 >= $2 AND $1 <= $3').replace(/["`[\]]/g, '').replace(/::[\w ]+(\(\d+(,\d+)?\))?/g, '').replace(/[\s()]/g, '').toLowerCase();

/** The model as comparable facts, one line each. */
/**
 * What the database itself keeps in another form, so no dump can tell apart:
 * InnoDB and H2 store ON … RESTRICT as NO ACTION, H2 has no BIT or MEDIUMINT,
 * PostgreSQL's FLOAT is DOUBLE PRECISION, and a unique index and a unique key
 * are the same thing.
 */
function sameInDatabase(fact: string, dialect: Dialect): string {
  fact = fact.replace(/^ix (\S+) \(([^)]*)\) UNIQUE$/, (_, t: string, cols: string) => `uk ${t} (${cols.split(',').sort().join(',')})`);
  if ((dialect === 'mysql' || dialect === 'mariadb' || dialect === 'h2') && fact.startsWith('fk ')) fact = fact.replace(/\bRESTRICT\b/g, 'NO ACTION');
  if (dialect === 'postgresql') fact = fact.replace(/^(col \S+) FLOAT\b/, '$1 DOUBLE');
  if (dialect === 'h2') fact = fact.replace(/^(col \S+) BIT\b/, '$1 BOOLEAN').replace(/^(col \S+) MEDIUMINT\b/, '$1 INT');
  return fact;
}

function facts(tables: Table[]): string[] {
  const out: string[] = [];
  const byId = new Map(tables.map((t) => [t.id, t]));
  // a dump names the default schema the export leaves out — public, dbo, or `v`, the
  // database / Oracle user verify-ddl.sh connects to: the same place
  const schemaOf = (t: Table) => (t.schema && !/^(?:public|dbo|v)$/i.test(t.schema) ? `${t.schema}.` : '');
  const tn = (t: Table) => `${schemaOf(t)}${t.name}`.toLowerCase();
  for (const t of tables) {
    const cn = (id: string) => t.columns.find((c) => c.id === id)?.name.toLowerCase() ?? '?';
    if (t.comment) out.push(`comment ${tn(t)} ${t.comment}`);
    for (const c of t.columns) {
      // the same type written two ways: DECIMAL(10,0) is DECIMAL(10); 6 is the default fractional-second precision
      const temporal = /^(?:TIMESTAMP|DATETIME|DATETIMEOFFSET|TIME)$/.test(c.type);
      const length = temporal && c.length === 6 ? undefined : c.length;
      const scale = c.scale ? c.scale : undefined;
      out.push(`col ${tn(t)}.${c.name.toLowerCase()} ${c.type}${length != null ? `(${length}${scale != null ? `,${scale}` : ''})` : ''}`
        + `${c.unsigned ? ' UNSIGNED' : ''}${c.nullable ? '' : ' NOT NULL'}${c.primaryKey ? ' PK' : ''}${c.unique ? ' UNIQUE' : ''}${c.autoIncrement ? ' AUTO' : ''}`
        + `${c.defaultValue ? ` DEFAULT ${norm(c.defaultValue)}` : ''}${c.onUpdate ? ` ONUPDATE ${norm(c.onUpdate)}` : ''}`
        + `${c.check ? ` CHECK ${norm(c.check)}` : ''}${c.enumValues?.length ? ` ENUM ${c.enumValues.join('|')}` : ''}${c.comment ? ` COMMENT ${c.comment}` : ''}`);
    }
    for (const fk of t.foreignKeys) {
      const ref = byId.get(fk.referencedTableId);
      const rn = (id: string) => ref?.columns.find((c) => c.id === id)?.name.toLowerCase() ?? '?';
      out.push(`fk ${tn(t)} (${fk.columnIds.map(cn).join(',')}) -> ${ref ? tn(ref) : '?'} (${fk.referencedColumnIds.map(rn).join(',')}) ${fk.onDelete} ${fk.onUpdate}${fk.name ? ` NAME ${fk.name.toLowerCase()}` : ''}`);
    }
    for (const uk of t.uniqueKeys ?? []) out.push(`uk ${tn(t)} (${uk.columnIds.map(cn).sort().join(',')})`);
    for (const ix of t.indexes ?? []) out.push(`ix ${tn(t)} (${ix.columnIds.map(cn).join(',')})${ix.unique ? ' UNIQUE' : ''}`);
  }
  return out.sort();
}

describe.skipIf(!DIR)('importing real dumps', () => it('gives the model importing the export gives', async () => {
  const report: string[] = [];
  for (const file of readdirSync(DIR!).filter((f) => f.endsWith('.dump')).sort()) {
    const name = file.replace(/\.dump$/, '');
    const dialect = name.split('.').pop() as Dialect;
    const fromExport = await importDDL(readFileSync(`${DIR}/${name}.sql`, 'utf8'), dialect);
    const fromDump = await importDDL(readFileSync(`${DIR}/${file}`, 'utf8'), dialect);
    const exportSql = readFileSync(`${DIR}/${name}.sql`, 'utf8');
    // a table in a database referencing one without: MySQL refuses the FK (the export says so in a NOTE)
    const refused = /MySQL looks those up/.test(exportSql)
      ? (f: string) => /^fk \w+\.\S+ \(.*\) -> [^.\s]+ \(/.test(f) : () => false;
    const want = [...new Set(facts(fromExport.tables).filter((f) => !refused(f)).map((f) => sameInDatabase(f, dialect)))].sort();
    const got = [...new Set(facts(fromDump.tables).map((f) => sameInDatabase(f, dialect)))].sort();
    const missing = want.filter((f) => !got.includes(f)), extra = got.filter((f) => !want.includes(f));
    if (!missing.length && !extra.length && !fromDump.errors.length) { report.push(`ok ${name}`); continue; }
    report.push(`diff ${name}`);
    for (const e of fromDump.errors.slice(0, 4)) report.push(`   error: ${e.slice(0, 200)}`);
    for (const f of missing.slice(0, 60)) report.push(`   export: ${f}`);
    for (const f of extra.slice(0, 60)) report.push(`   dump:   ${f}`);
    if (missing.length + extra.length > 120) report.push(`   … ${missing.length + extra.length - 120} more`);
  }
  writeFileSync(`${DIR}/report.txt`, report.join('\n') + '\n');
}, 120_000));
