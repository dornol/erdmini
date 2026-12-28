import type { Column, Dialect, ERDSchema, ForeignKey, Table } from '#lib/types/erd.ts';
import { defaultConstraintName, IDENTIFIER_LIMIT, writtenColumn, writtenReferentialActions } from './ddl-export';
import { defaultValueSql } from './ddl-export-expr';

/** The Prisma datasource providers a schema can be written for. */
export type PrismaProvider = 'postgresql' | 'mysql' | 'sqlserver' | 'sqlite';

export interface PrismaExportOptions {
  includeComments: boolean;
  includeForeignKeys: boolean;
  includeIndexes: boolean;
  /** Decides the native types (@db.*) and what the database supports (enums, Json, schemas). */
  provider: PrismaProvider;
  /** Write the `datasource db` block (Prisma 7: the connection URL lives in prisma.config.ts). */
  includeDatasource: boolean;
}

const DEFAULT_OPTIONS: PrismaExportOptions = {
  includeComments: true,
  includeForeignKeys: true,
  includeIndexes: true,
  provider: 'postgresql',
  includeDatasource: true,
};

/** The provider for a DDL dialect; Oracle and H2, which Prisma has no connector for, get PostgreSQL. */
export function prismaProviderFor(dialect: Dialect): PrismaProvider {
  if (dialect === 'mysql' || dialect === 'mariadb') return 'mysql';
  if (dialect === 'mssql') return 'sqlserver';
  if (dialect === 'sqlite') return 'sqlite';
  return 'postgresql';
}

interface PrismaTypeInfo {
  prismaType: string;
  nativeHint?: string;
}

const len = (col: Column) => (typeof col.length === 'number' ? col.length : undefined);
/** Fractional-second precision: at most 6 (PostgreSQL, MySQL); SQL Server's 7 is its default. */
const prec = (col: Column) => (len(col) !== undefined ? `(${Math.min(len(col)!, 6)})` : '');

/** The DDL dialect whose export the provider's schema matches. */
const DIALECT: Record<PrismaProvider, Dialect> = { postgresql: 'postgresql', mysql: 'mysql', sqlserver: 'mssql', sqlite: 'sqlite' };

/**
 * The FK name to write as map: the model's, or, when Prisma's own <table>_<columns>_fkey
 * would pass the database's limit (Prisma cuts it, and two cut names collide), the
 * shortened name the DDL export gives.
 */
function fkMapFor(provider: PrismaProvider) {
  const dialect = DIALECT[provider];
  return (table: Table, fk: ForeignKey, srcCols: Column[]): string | undefined => {
    if (fk.name) return fk.name;
    const cols = srcCols.map((c) => c.name);
    const prismaDefault = `${table.name}_${cols.join('_')}_fkey`;
    return new TextEncoder().encode(prismaDefault).length > IDENTIFIER_LIMIT[dialect] ? defaultConstraintName('fk', table.name, cols, dialect) : undefined;
  };
}

function mapColumnType(col: Column, p: PrismaProvider): PrismaTypeInfo {
  const pg = p === 'postgresql', my = p === 'mysql', ms = p === 'sqlserver';
  const native = (hint: string | false | undefined) => (p !== 'sqlite' && hint ? hint : undefined);
  const n = len(col);
  // MySQL's unsigned integers have their own native types
  if (my && col.unsigned) {
    const unsigned: Partial<Record<string, string>> = { INT: 'UnsignedInt', BIGINT: 'UnsignedBigInt', SMALLINT: 'UnsignedSmallInt', TINYINT: 'UnsignedTinyInt', MEDIUMINT: 'UnsignedMediumInt' };
    const t = unsigned[col.type];
    if (t) return { prismaType: col.type === 'BIGINT' ? 'BigInt' : 'Int', nativeHint: `@db.${t}` };
  }
  switch (col.type) {
    case 'INT': return { prismaType: 'Int' };
    case 'BIGINT': return { prismaType: 'BigInt' };
    case 'SMALLINT': return { prismaType: 'Int', nativeHint: native('@db.SmallInt') };
    case 'TINYINT': return { prismaType: 'Int', nativeHint: native(pg ? '@db.SmallInt' : '@db.TinyInt') };
    case 'MEDIUMINT': return { prismaType: 'Int', nativeHint: native(my && '@db.MediumInt') };
    case 'VARCHAR':
      if (col.length === 'MAX') return { prismaType: 'String', nativeHint: native(ms ? '@db.VarChar(Max)' : my ? '@db.LongText' : '@db.Text') };
      return { prismaType: 'String', nativeHint: native(n !== undefined && `@db.VarChar(${n})`) };
    case 'CHAR': return { prismaType: 'String', nativeHint: native(`@db.Char(${n ?? 1})`) };
    case 'NVARCHAR':
      if (col.length === 'MAX') return { prismaType: 'String', nativeHint: native(ms ? '@db.NVarChar(Max)' : my ? '@db.LongText' : '@db.Text') };
      return { prismaType: 'String', nativeHint: native(`@db.${ms ? 'NVarChar' : 'VarChar'}(${n ?? 255})`) };
    case 'NCHAR': return { prismaType: 'String', nativeHint: native(`@db.${ms ? 'NChar' : 'Char'}(${n ?? 1})`) };
    // SQL Server: the NVARCHAR(MAX) the DDL export writes for TEXT and NTEXT
    case 'TEXT': return { prismaType: 'String', nativeHint: native(ms ? '@db.NVarChar(Max)' : '@db.Text') };
    case 'NTEXT': return { prismaType: 'String', nativeHint: native(ms ? '@db.NVarChar(Max)' : my ? '@db.LongText' : '@db.Text') };
    case 'BOOLEAN': return { prismaType: 'Boolean' };
    case 'BIT': return { prismaType: 'Boolean', nativeHint: native(ms && '@db.Bit') };
    case 'DATE': return { prismaType: 'DateTime', nativeHint: native('@db.Date') };
    case 'TIME': return { prismaType: 'DateTime', nativeHint: native(ms ? '@db.Time' : `@db.Time${prec(col)}`) };
    // PostgreSQL: Prisma's DateTime is already a timestamp
    case 'DATETIME': return { prismaType: 'DateTime', nativeHint: native(ms ? '@db.DateTime2' : my ? `@db.DateTime${prec(col)}` : len(col) !== undefined && `@db.Timestamp${prec(col)}`) };
    case 'TIMESTAMP': return { prismaType: 'DateTime', nativeHint: native(ms ? `@db.DateTime2` : `@db.Timestamp${prec(col)}`) };
    // MySQL: the TIMESTAMP the DDL export writes (it is kept in UTC)
    case 'DATETIMEOFFSET': return { prismaType: 'DateTime', nativeHint: native(pg ? `@db.Timestamptz${prec(col)}` : ms ? '@db.DateTimeOffset' : `@db.Timestamp${prec(col)}`) };
    case 'YEAR': return { prismaType: 'Int', nativeHint: native(my && '@db.Year') };
    case 'INTERVAL': return { prismaType: 'String' };
    case 'DECIMAL':
    case 'NUMERIC':
      return { prismaType: 'Decimal', nativeHint: native(n !== undefined && `@db.Decimal(${n}, ${col.scale ?? 0})`) };
    case 'FLOAT': return { prismaType: 'Float', nativeHint: native(my && '@db.Float') };
    case 'DOUBLE': return { prismaType: 'Float', nativeHint: native(pg ? '@db.DoublePrecision' : my && '@db.Double') };
    case 'REAL': return { prismaType: 'Float', nativeHint: native(my ? '@db.Float' : '@db.Real') };
    // Prisma reads SQL Server's MONEY as Float
    case 'MONEY': return ms ? { prismaType: 'Float', nativeHint: '@db.Money' } : { prismaType: 'Decimal', nativeHint: native(my ? '@db.Decimal(19, 4)' : '@db.Money') };
    case 'BINARY': return { prismaType: 'Bytes', nativeHint: native(pg ? '@db.ByteA' : `@db.Binary(${n ?? 1})`) };
    case 'VARBINARY':
      if (col.length === 'MAX') return { prismaType: 'Bytes', nativeHint: native(ms ? '@db.VarBinary(Max)' : my ? '@db.LongBlob' : '@db.ByteA') };
      return { prismaType: 'Bytes', nativeHint: native(pg ? '@db.ByteA' : `@db.VarBinary(${n ?? 255})`) };
    case 'BLOB': return { prismaType: 'Bytes', nativeHint: native(ms ? '@db.VarBinary(Max)' : my ? '@db.LongBlob' : '@db.ByteA') };
    // SQL Server has no JSON type: the text it is kept in
    case 'JSON': return ms ? { prismaType: 'String', nativeHint: '@db.NVarChar(Max)' } : { prismaType: 'Json' };
    case 'JSONB': return ms ? { prismaType: 'String', nativeHint: '@db.NVarChar(Max)' } : { prismaType: 'Json', nativeHint: native(pg && '@db.JsonB') };
    case 'UUID': return { prismaType: 'String', nativeHint: native(pg ? '@db.Uuid' : ms ? '@db.UniqueIdentifier' : '@db.Char(36)') };
    case 'ENUM': return ms ? { prismaType: 'String', nativeHint: '@db.NVarChar(255)' } : { prismaType: '__ENUM__' };
    default: return { prismaType: 'String' };
  }
}

function toPascalCase(name: string): string {
  return name
    .replace(/[_-]+(.)/g, (_, c) => c.toUpperCase())
    .replace(/^(.)/, (_, c) => c.toUpperCase());
}

function toCamelCase(name: string): string {
  const pascal = toPascalCase(name);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

/** A Prisma identifier — a letter, then letters, digits, _ — for any SQL name. */
function identifier(name: string, prefix: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!cleaned) return prefix;
  return /^[A-Za-z]/.test(cleaned) ? cleaned : `${prefix}_${cleaned}`;
}

/** Names Prisma or its client claim: no model or enum may take them. */
const RESERVED_TYPE_NAMES = new Set(['String', 'Boolean', 'Int', 'BigInt', 'Float', 'Decimal', 'DateTime', 'Json', 'Bytes', 'Unsupported', 'Prisma', 'PrismaClient']);

/** The first of base, base2, base3 … not yet taken (taken is updated). */
function unique(base: string, taken: Set<string>): string {
  let name = base;
  for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base}${i}`;
  taken.add(name.toLowerCase());
  return name;
}

const str = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const unquote = (s: string) => (/^'(?:[^']|'')*'$/.test(s) ? s.slice(1, -1).replace(/''/g, "'") : undefined);

function defaultValueToPrisma(col: Column, prismaType: string, provider: PrismaProvider, enumValues?: Map<string, string>): string | undefined {
  if (col.autoIncrement && (prismaType === 'Int' || prismaType === 'BigInt')) return '@default(autoincrement())';
  if (!col.defaultValue) return undefined;

  let dv = col.defaultValue.trim();
  // MySQL expression defaults come in parentheses: (UUID()), ('{}')
  while (/^\((.*)\)$/s.test(dv) && !/^\(.*\)\s*.+\(.*\)$/s.test(dv)) dv = dv.slice(1, -1).trim();
  if (/^null$/i.test(dv)) return undefined;
  const literal = unquote(dv);

  // the expression as the DDL export writes it for this database (SYSDATE, sysutcdatetime() … translated)
  const dbgenerated = () => `@default(dbgenerated(${str(defaultValueSql(col, DIALECT[provider]) ?? dv)}))`;
  // now() is CURRENT_TIMESTAMP(3) in MySQL: only a DATETIME(3) / TIMESTAMP(3) takes it
  if (prismaType === 'DateTime' && /^(?:now\(\)|current_timestamp(?:\(\s*\d*\s*\))?|localtimestamp|getdate\(\)|sysdatetime\(\)|systimestamp)$/i.test(dv)) {
    return provider === 'mysql' && len(col) !== 3 ? dbgenerated() : '@default(now())';
  }
  if (prismaType === 'String' && /^(?:uuid\(\)|gen_random_uuid\(\)|uuid_generate_v4\(\)|newid\(\))$/i.test(dv)) return '@default(uuid())';
  if (prismaType === 'Boolean') {
    if (/^(?:true|1|'1'|b'1')$/i.test(dv)) return '@default(true)';
    if (/^(?:false|0|'0'|b'0')$/i.test(dv)) return '@default(false)';
  }
  if (['Int', 'BigInt', 'Float', 'Decimal'].includes(prismaType)) {
    const num = literal ?? dv;
    if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(num)) return `@default(${num})`;
  }
  // Prisma writes a Json default unquoted for SQLite
  if (prismaType === 'Json' && provider === 'sqlite' && literal !== undefined) return dbgenerated();
  if ((prismaType === 'String' || prismaType === 'Json') && literal !== undefined) return `@default(${str(literal)})`;
  if (prismaType === 'String' && /^-?\d+(?:\.\d+)?$/.test(dv)) return `@default(${str(dv)})`;
  if (enumValues && literal !== undefined && enumValues.has(literal)) return `@default(${enumValues.get(literal)})`;
  // anything else is an expression the database evaluates
  return dbgenerated();
}

function refActionToPrisma(action: string, provider: PrismaProvider): string | undefined {
  switch (action) {
    case 'CASCADE': return 'Cascade';
    case 'SET NULL': return 'SetNull';
    // SQL Server has no RESTRICT: NO ACTION is what it does
    case 'RESTRICT': return provider === 'sqlserver' ? 'NoAction' : 'Restrict';
    case 'NO ACTION': return 'NoAction';
    case 'SET DEFAULT': return 'SetDefault';
    default: return undefined;
  }
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** Column-id sets a table holds unique: the primary key, unique columns, unique keys and unique indexes. */
function uniqueSets(table: Table): string[][] {
  const pk = table.columns.filter((c) => c.primaryKey).map((c) => c.id);
  return [
    ...(pk.length ? [pk] : []),
    ...table.columns.filter((c) => c.unique && !c.primaryKey).map((c) => [c.id]),
    ...(table.uniqueKeys ?? []).map((uk) => uk.columnIds),
    ...(table.indexes ?? []).filter((ix) => ix.unique).map((ix) => ix.columnIds),
  ].filter((s) => s.length > 0);
}

const DEFAULT_SCHEMA: Partial<Record<PrismaProvider, string>> = { postgresql: 'public', sqlserver: 'dbo' };

/** Names and lookups every part of the Prisma schema shares. */
interface PrismaContext {
  opts: PrismaExportOptions;
  provider: PrismaProvider;
  tables: Table[];
  multiSchema: boolean;
  schemaOf: (t: Table) => string;
  /** model and enum names taken so far (lowercase) */
  typeNames: Set<string>;
  modelName: Map<string, string>;
  /** table id → field names taken so far */
  fieldNames: Map<string, Set<string>>;
  field: (t: Table, colId: string) => string;
  /** tables with nothing unique: @@ignore'd */
  ignored: Set<string>;
}

interface EnumInfo { name: string; values: Map<string, string> }

/** Each FK: a relation field on its table and a back-relation on the referenced one. */
interface Relation {
  fk: ForeignKey;
  src: Table;
  ref: Table;
  srcCols: Column[];
  refCols: Column[];
  name?: string;
  optional: boolean;
  oneToOne: boolean;
  forwardField: string;
  backField: string;
}

export function exportPrisma(schema: ERDSchema, options?: Partial<PrismaExportOptions>): string {
  const ctx = prismaContext(schema.tables, { ...DEFAULT_OPTIONS, ...options });
  const sections: string[] = [];
  if (ctx.opts.includeDatasource) sections.push(datasourceBlock(ctx));
  const enumOf = new Map<string, EnumInfo>();
  sections.push(...enumBlocks(ctx, enumOf));
  const fieldType = fieldTypes(ctx, enumOf);
  const { relations, skipped } = prismaRelations(ctx);
  for (const table of ctx.tables) sections.push(modelBlock(ctx, table, enumOf, fieldType, relations, skipped.get(table.id) ?? []));
  return sections.join('\n\n') + '\n';
}

function prismaContext(tables: Table[], opts: PrismaExportOptions): PrismaContext {
  const provider = opts.provider;
  // Multi-schema (PostgreSQL, SQL Server): every model and enum names its schema
  const defaultSchema = DEFAULT_SCHEMA[provider];
  // public / dbo / main of any database is the default schema (H2's PUBLIC is SQL Server's public role)
  const isDefault = (schema?: string) => !schema || /^(?:public|dbo|main)$/i.test(schema);
  const multiSchema = !!defaultSchema && tables.some((t) => !isDefault(t.schema));
  const schemaOf = (t: Table) => (isDefault(t.schema) ? defaultSchema! : t.schema!);

  // Model names: unique, PascalCase; a table in a named schema is told apart by it
  const typeNames = new Set([...RESERVED_TYPE_NAMES].map((n) => n.toLowerCase()));
  const modelName = new Map<string, string>();
  for (const t of tables) {
    const base = toPascalCase(identifier(t.name, 'T'));
    const taken = typeNames.has(base.toLowerCase());
    const qualified = !isDefault(t.schema) && taken ? toPascalCase(identifier(`${t.schema}_${t.name}`, 'T')) : base;
    modelName.set(t.id, unique(qualified, typeNames));
  }

  // Field names per table: column fields first (in column order), relation fields after
  const fieldNames = new Map<string, Set<string>>();
  const columnField = new Map<string, Map<string, string>>();
  for (const t of tables) {
    const taken = new Set<string>();
    const map = new Map<string, string>();
    for (const c of t.columns) map.set(c.id, unique(identifier(c.name, 'c'), taken));
    fieldNames.set(t.id, taken);
    columnField.set(t.id, map);
  }

  return {
    opts, provider, tables, multiSchema, schemaOf, typeNames, modelName, fieldNames,
    field: (t, colId) => columnField.get(t.id)!.get(colId)!,
    // A model needs something unique to be a Prisma model; without, it is @@ignore'd
    ignored: new Set(tables.filter((t) => uniqueSets(t).length === 0).map((t) => t.id)),
  };
}

function datasourceBlock(ctx: PrismaContext): string {
  const lines = ['datasource db {', `  provider = "${ctx.provider}"`];
  if (ctx.multiSchema) lines.push(`  schemas  = [${[...new Set(ctx.tables.map(ctx.schemaOf))].sort().map(str).join(', ')}]`);
  lines.push('}');
  return lines.join('\n');
}

/** One enum per ENUM column, values made identifiers (@map keeps the real value). Fills enumOf. */
function enumBlocks(ctx: PrismaContext, enumOf: Map<string, EnumInfo>): string[] {
  const { provider, multiSchema } = ctx;
  const out: string[] = [];
  if (provider === 'sqlserver') return out;
  for (const t of ctx.tables) {
    for (const c of t.columns) {
      if (c.type !== 'ENUM' || !c.enumValues?.length) continue;
      const name = unique(toPascalCase(identifier(`${t.name}_${c.name}`, 'E')), ctx.typeNames);
      const taken = new Set<string>();
      const values = new Map<string, string>();
      for (const v of c.enumValues) if (!values.has(v)) values.set(v, unique(identifier(v, 'v'), taken));
      enumOf.set(c.id, { name, values });
      const lines = [`enum ${name} {`];
      // Prisma writes enum values into its migration SQL without escaping quotes (as of Prisma 6/7)
      if ([...values.keys()].some((v) => v.includes("'"))) {
        lines.unshift("// NOTE: a value here has a ' in it, which `prisma migrate` writes into the SQL unescaped: check the migration");
      }
      for (const [value, id] of values) lines.push(`  ${id}${id !== value ? ` @map(${str(value)})` : ''}`);
      // the type name the DDL export gives it (PostgreSQL)
      if (provider === 'postgresql') lines.push('', `  @@map(${str(`${t.name}_${c.name}_enum`)})`);
      if (multiSchema) lines.push(...(provider === 'postgresql' ? [] : ['']), `  @@schema(${str(ctx.schemaOf(t))})`);
      lines.push('}');
      out.push(lines.join('\n'));
    }
  }
  return out;
}

/**
 * Field types. The column as the DDL export writes it: a key on TEXT becomes VARCHAR(255)
 * (MySQL, SQL Server); an identity NUMBER(p) is an integer — and so are FK columns referencing it,
 * since Prisma wants a relation's fields of the referenced fields' type.
 */
function fieldTypes(ctx: PrismaContext, enumOf: Map<string, EnumInfo>): Map<string, PrismaTypeInfo> {
  const { tables, provider } = ctx;
  const fieldType = new Map<string, PrismaTypeInfo>();
  for (const t of tables) {
    for (const c of t.columns) {
      const col = writtenColumn(c, t, tables, DIALECT[provider]);
      let info = mapColumnType(col, provider);
      if (info.prismaType === '__ENUM__') info = enumOf.has(col.id) ? { prismaType: enumOf.get(col.id)!.name } : { prismaType: 'String' };
      if (col.autoIncrement && info.prismaType === 'Decimal' && !col.scale) info = { prismaType: (len(col) ?? 10) > 9 ? 'BigInt' : 'Int' };
      fieldType.set(c.id, info);
    }
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const t of tables) {
      for (const fk of t.foreignKeys) {
        fk.columnIds.forEach((id, i) => {
          const own = fieldType.get(id), ref = fieldType.get(fk.referencedColumnIds[i]);
          if (own && ref && own.prismaType !== ref.prismaType) { fieldType.set(id, ref); changed = true; }
        });
      }
    }
  }
  return fieldType;
}

/** The relations Prisma can hold, and per table a note for each FK it cannot. */
function prismaRelations(ctx: PrismaContext): { relations: Relation[]; skipped: Map<string, string[]> } {
  const { tables, provider, ignored, modelName, fieldNames, field } = ctx;
  const relations: Relation[] = [];
  const skipped = new Map<string, string[]>();
  if (!ctx.opts.includeForeignKeys) return { relations, skipped };
  const pairCount = new Map<string, number>();
  const pairKey = (a: string, b: string) => [a, b].sort().join('|');
  const candidates: Omit<Relation, 'name' | 'forwardField' | 'backField' | 'optional' | 'oneToOne'>[] = [];
  for (const src of tables) {
    for (const fk of src.foreignKeys) {
      const ref = tables.find((t) => t.id === fk.referencedTableId);
      const srcCols = fk.columnIds.map((id) => src.columns.find((c) => c.id === id));
      const refCols = ref ? fk.referencedColumnIds.map((id) => ref.columns.find((c) => c.id === id)) : [];
      if (!ref || srcCols.some((c) => !c) || refCols.some((c) => !c) || !srcCols.length || srcCols.length !== refCols.length) continue;
      const why = ignored.has(src.id) || ignored.has(ref.id) ? 'a model without a unique key is @@ignore\'d'
        : !uniqueSets(ref).some((s) => sameSet(s, fk.referencedColumnIds)) ? 'the referenced columns are not unique' : undefined;
      if (why) {
        const list = skipped.get(src.id) ?? [];
        list.push(`// relation to ${ref.name} (${refCols.map((c) => c!.name).join(', ')}) left out: ${why}`);
        skipped.set(src.id, list);
        continue;
      }
      // Prisma on SQL Server wants references in a unique key's own order: there the pairs are reordered to it
      const sets = uniqueSets(ref);
      const key = provider !== 'sqlserver' ? fk.referencedColumnIds
        : sets.find((u) => u.join() === fk.referencedColumnIds.join()) ?? sets.find((u) => sameSet(u, fk.referencedColumnIds))!;
      const order = key.map((id) => fk.referencedColumnIds.indexOf(id));
      candidates.push({ fk, src, ref, srcCols: order.map((i) => srcCols[i]) as Column[], refCols: order.map((i) => refCols[i]) as Column[] });
      pairCount.set(pairKey(src.id, ref.id), (pairCount.get(pairKey(src.id, ref.id)) ?? 0) + 1);
    }
  }
  for (const c of candidates) {
    // Prisma needs a name for a self relation and wherever two models have more than one
    const named = c.src.id === c.ref.id || (pairCount.get(pairKey(c.src.id, c.ref.id)) ?? 0) > 1;
    const srcFields = c.srcCols.map((col) => field(c.src, col.id));
    const name = named ? `${modelName.get(c.src.id)}_${srcFields.join('_')}` : undefined;
    const single = c.srcCols.length === 1 ? c.srcCols[0].name : undefined;
    const fromColumn = single && /^(.+?)_?(?:id|Id|ID)$/.exec(single)?.[1];
    const forwardField = unique(toCamelCase(identifier(fromColumn || c.ref.name, 'r')), fieldNames.get(c.src.id)!);
    const oneToOne = uniqueSets(c.src).some((s) => sameSet(s, c.fk.columnIds));
    const plural = toCamelCase(identifier(c.src.name, 'r'));
    const back = plural + (oneToOne || /s$/i.test(plural) ? '' : 's') + (named ? `By${toPascalCase(srcFields.join('_'))}` : '');
    const backField = unique(back, fieldNames.get(c.ref.id)!);
    relations.push({ ...c, name, optional: c.srcCols.some((col) => col.nullable), oneToOne, forwardField, backField });
  }
  return { relations, skipped };
}

function modelBlock(
  ctx: PrismaContext,
  table: Table,
  enumOf: Map<string, EnumInfo>,
  fieldType: Map<string, PrismaTypeInfo>,
  relations: Relation[],
  skipped: string[],
): string {
  const { opts, provider, tables, field } = ctx;
  const lines: string[] = [];
  const mName = ctx.modelName.get(table.id)!;

  if (opts.includeComments && table.comment) {
    for (const line of table.comment.split('\n')) lines.push(`/// ${line}`);
  }
  lines.push(`model ${mName} {`);

  const pkCols = table.columns.filter((c) => c.primaryKey);
  const isCompositePk = pkCols.length > 1;
  const declaredUnique: string[][] = pkCols.length ? [pkCols.map((c) => c.id)] : [];

  for (const modelCol of table.columns) {
    if (opts.includeComments && modelCol.comment) {
      for (const line of modelCol.comment.split('\n')) lines.push(`  /// ${line}`);
    }
    const col = writtenColumn(modelCol, table, tables, DIALECT[provider]);
    const { prismaType, nativeHint } = fieldType.get(col.id)!;
    const enumInfo = enumOf.get(col.id);

    const attrs: string[] = [];
    if (col.primaryKey && !isCompositePk) attrs.push('@id');
    if (col.unique && !col.primaryKey) {
      attrs.push('@unique');
      declaredUnique.push([col.id]);
    }
    const defStr = defaultValueToPrisma(col, prismaType, provider, enumInfo?.values);
    if (defStr) attrs.push(defStr);
    // ON UPDATE CURRENT_TIMESTAMP is what Prisma's @updatedAt does
    if (prismaType === 'DateTime' && col.onUpdate && /^current_timestamp\b/i.test(col.onUpdate.trim())) attrs.push('@updatedAt');
    const fieldName = field(table, col.id);
    if (fieldName !== col.name) attrs.push(`@map(${str(col.name)})`);
    if (nativeHint) attrs.push(nativeHint);

    lines.push(`  ${fieldName} ${prismaType}${col.nullable ? '?' : ''}${attrs.length ? ' ' + attrs.join(' ') : ''}`);
  }

  lines.push(...relationLines(ctx, table, relations));
  for (const note of skipped) lines.push(`  ${note}`);

  if (isCompositePk) lines.push(`  @@id([${pkCols.map((c) => field(table, c.id)).join(', ')}])`);
  lines.push(...keyLines(ctx, table, declaredUnique));

  if (ctx.ignored.has(table.id)) {
    lines.push('  // no primary or unique key: Prisma needs one to use the model');
    lines.push('  @@ignore');
  }
  if (mName !== table.name) lines.push(`  @@map(${str(table.name)})`);
  if (ctx.multiSchema) lines.push(`  @@schema(${str(ctx.schemaOf(table))})`);

  lines.push('}');
  return lines.join('\n');
}

/** A table's relation fields, then its back-relations. */
function relationLines(ctx: PrismaContext, table: Table, relations: Relation[]): string[] {
  const { provider, tables, field, modelName } = ctx;
  const fkMap = fkMapFor(provider);
  const lines: string[] = [];
  for (const r of relations.filter((x) => x.src.id === table.id)) {
    const parts = [
      ...(r.name ? [`name: ${str(r.name)}`] : []),
      `fields: [${r.srcCols.map((c) => field(r.src, c.id)).join(', ')}]`,
      `references: [${r.refCols.map((c) => field(r.ref, c.id)).join(', ')}]`,
      // SQLite has no named foreign keys in Prisma
      ...(provider !== 'sqlite' && fkMap(r.src, r.fk, r.srcCols) ? [`map: ${str(fkMap(r.src, r.fk, r.srcCols)!)}`] : []),
    ];
    const actions = writtenReferentialActions(r.fk, tables, DIALECT[provider]);
    // SQL Server: a self relation cannot cascade
    const self = provider === 'sqlserver' && r.src.id === r.ref.id;
    const onDel = refActionToPrisma(self ? 'NO ACTION' : actions.onDelete, provider);
    const onUpd = refActionToPrisma(self ? 'NO ACTION' : actions.onUpdate, provider);
    // SET NULL on a required column is refused by the database as well: left to its default
    if (onDel && !(onDel === 'SetNull' && !r.optional)) parts.push(`onDelete: ${onDel}`);
    if (onUpd && !(onUpd === 'SetNull' && !r.optional)) parts.push(`onUpdate: ${onUpd}`);
    lines.push(`  ${r.forwardField} ${modelName.get(r.ref.id)}${r.optional ? '?' : ''} @relation(${parts.join(', ')})`);
  }
  for (const r of relations.filter((x) => x.ref.id === table.id)) {
    lines.push(`  ${r.backField} ${modelName.get(r.src.id)}${r.oneToOne ? '?' : '[]'}${r.name ? ` @relation(name: ${str(r.name)})` : ''}`);
  }
  return lines;
}

/** @@unique and @@index lines, each column set once (declaredUnique: sets already unique). */
function keyLines(ctx: PrismaContext, table: Table, declaredUnique: string[][]): string[] {
  const lines: string[] = [];
  const keyLine = (kind: '@@unique' | '@@index', colIds: string[], name?: string) =>
    `  ${kind}([${colIds.map((id) => ctx.field(table, id)).join(', ')}]${name ? `, map: ${str(name)}` : ''})`;
  for (const uk of table.uniqueKeys ?? []) {
    const ids = uk.columnIds.filter((id) => table.columns.some((c) => c.id === id));
    if (!ids.length || declaredUnique.some((s) => s.join() === ids.join())) continue;
    declaredUnique.push(ids);
    lines.push(keyLine('@@unique', ids, uk.name));
  }
  if (ctx.opts.includeIndexes) {
    const declaredIndexes: string[][] = [];
    for (const idx of table.indexes ?? []) {
      const ids = idx.columnIds.filter((id) => table.columns.some((c) => c.id === id));
      if (!ids.length) continue;
      if (idx.unique) {
        if (declaredUnique.some((s) => s.join() === ids.join())) continue;
        declaredUnique.push(ids);
        lines.push(keyLine('@@unique', ids, idx.name));
      } else {
        if (declaredIndexes.some((s) => s.join() === ids.join())) continue;
        declaredIndexes.push(ids);
        lines.push(keyLine('@@index', ids, idx.name));
      }
    }
  }
  return lines;
}
