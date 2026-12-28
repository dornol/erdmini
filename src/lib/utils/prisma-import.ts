import { parsePrismaSchema } from '@loancrate/prisma-schema-parser';
import {
  findIdFieldAttribute,
  findIdBlockAttribute,
  findDefaultFieldAttribute,
  findUniqueFieldAttribute,
  findUniqueBlockAttributes,
  findIndexBlockAttributes,
  findRelationFieldAttribute,
  findMapFieldAttribute,
  findMapBlockAttribute,
} from '@loancrate/prisma-schema-parser';
import {
  findFirstAttribute,
  getDeclarationAttributes,
} from '@loancrate/prisma-schema-parser';
import type {
  ModelDeclaration,
  EnumDeclaration,
  EnumValue,
  FieldDeclaration,
  PrismaType,
  SchemaExpression,
  CommentBlock,
} from '@loancrate/prisma-schema-parser';
import type { Column, ColumnLength, ColumnType, ReferentialAction, Table, UniqueKey, TableIndex } from '#lib/types/erd.ts';
import type { ImportResult } from '#lib/utils/ddl-import-types.ts';
import { generateId } from '#lib/utils/common.ts';
import { IMPORT_GRID_COLS, IMPORT_GRID_GAP_X, IMPORT_GRID_GAP_Y, IMPORT_GRID_OFFSET } from '#lib/constants/layout.ts';

// Prisma scalar type → ERD ColumnType
const PRISMA_TYPE_MAP: Record<string, ColumnType> = {
  String: 'VARCHAR',
  Int: 'INT',
  BigInt: 'BIGINT',
  Float: 'FLOAT',
  Decimal: 'DECIMAL',
  Boolean: 'BOOLEAN',
  DateTime: 'DATETIME',
  Json: 'JSON',
  Bytes: 'TEXT',
};

// Prisma @db.* native type → override
const NATIVE_TYPE_MAP: Record<string, { type: ColumnType; length?: number; scale?: number; unsigned?: boolean }> = {
  UnsignedInt: { type: 'INT', unsigned: true },
  UnsignedBigInt: { type: 'BIGINT', unsigned: true },
  UnsignedSmallInt: { type: 'SMALLINT', unsigned: true },
  UnsignedTinyInt: { type: 'TINYINT', unsigned: true },
  UnsignedMediumInt: { type: 'MEDIUMINT', unsigned: true },
  Text: { type: 'TEXT' },
  SmallInt: { type: 'SMALLINT' },
  DoublePrecision: { type: 'DOUBLE' },
  Uuid: { type: 'UUID' },
  Char: { type: 'CHAR' },
  Date: { type: 'DATE' },
  Timestamp: { type: 'TIMESTAMP' },
  TinyInt: { type: 'TINYINT' },
  MediumInt: { type: 'MEDIUMINT' },
  Real: { type: 'FLOAT' },
};

interface PrismaImportMessages {
  noModels: () => string;
  implicitM2m: (params: { detail: string }) => string;
  noPkWarning: (params: { model: string }) => string;
  fkResolveFailed: (params: { detail: string }) => string;
}

const DEFAULT_MESSAGES: PrismaImportMessages = {
  noModels: () => 'No model definitions found.',
  implicitM2m: ({ detail }) => `Implicit many-to-many skipped: ${detail}`,
  noPkWarning: ({ model }) => `Model ${model} has no primary key (Prisma requires @id).`,
  fkResolveFailed: ({ detail }) => `FK resolve failed: ${detail}`,
};

function getBaseTypeName(prismaType: PrismaType): { name: string; isList: boolean; isOptional: boolean } {
  switch (prismaType.kind) {
    case 'typeId':
      return { name: prismaType.name.value, isList: false, isOptional: false };
    case 'optional':
      return { name: prismaType.type.kind === 'typeId' ? prismaType.type.name.value : '', isList: false, isOptional: true };
    case 'list':
      return { name: prismaType.type.kind === 'typeId' ? prismaType.type.name.value : '', isList: true, isOptional: false };
    case 'required':
      return { name: prismaType.type.kind === 'typeId' ? prismaType.type.name.value : '', isList: false, isOptional: false };
    case 'unsupported':
      return { name: '', isList: false, isOptional: false };
    default:
      return { name: '', isList: false, isOptional: false };
  }
}

function expressionToString(expr: SchemaExpression): string {
  if (expr.kind === 'literal') return String(expr.value);
  if (expr.kind === 'functionCall') {
    const fname = expr.path.value.join('.');
    return `${fname.toUpperCase()}()`;
  }
  if (expr.kind === 'path') return expr.value.join('.');
  if (expr.kind === 'array') return `[${expr.items.map(expressionToString).join(', ')}]`;
  return '';
}

function mapReferentialAction(action: string | undefined): ReferentialAction {
  if (!action) return 'RESTRICT';
  switch (action) {
    case 'Cascade': return 'CASCADE';
    case 'SetNull': return 'SET NULL';
    case 'Restrict': return 'RESTRICT';
    case 'NoAction': return 'NO ACTION';
    case 'SetDefault': return 'RESTRICT';
    default: return 'RESTRICT';
  }
}

function getDocComment(members: (FieldDeclaration | CommentBlock | { kind: string })[], fieldIndex: number): string | undefined {
  // Look for a CommentBlock immediately preceding this field
  if (fieldIndex <= 0) return undefined;
  const prev = members[fieldIndex - 1];
  if (prev && 'kind' in prev && prev.kind === 'commentBlock') {
    const cb = prev as CommentBlock;
    const docComments = cb.comments.filter(c => c.kind === 'docComment');
    if (docComments.length > 0) {
      return docComments.map(c => c.text.replace(/^\s*/, '')).join('\n');
    }
  }
  return undefined;
}

function hasFieldIgnore(field: FieldDeclaration): boolean {
  return !!findFirstAttribute(field.attributes, 'ignore');
}

function hasBlockIgnore(model: ModelDeclaration): boolean {
  const attrs = getDeclarationAttributes(model);
  return !!findFirstAttribute(attrs, 'ignore');
}

function hasUpdatedAt(field: FieldDeclaration): boolean {
  return !!findFirstAttribute(field.attributes, 'updatedAt');
}

/** @relation(map: "...") — the FK constraint's name (the parser's helper leaves it out). */
function findRelationMap(field: FieldDeclaration): string | undefined {
  for (const attr of field.attributes ?? []) {
    if (attr.kind !== 'fieldAttribute' || attr.path.value.join('.') !== 'relation') continue;
    for (const arg of attr.args ?? []) {
      if (arg.kind === 'namedArgument' && arg.name.value === 'map' && arg.expression.kind === 'literal' && typeof arg.expression.value === 'string') return arg.expression.value;
    }
  }
  return undefined;
}

function findDbAttribute(field: FieldDeclaration): { nativeType: string; args: SchemaExpression[] } | undefined {
  if (!field.attributes) return undefined;
  for (const attr of field.attributes) {
    if (attr.kind === 'fieldAttribute' && attr.path.value.length === 2 && attr.path.value[0] === 'db') {
      return {
        nativeType: attr.path.value[1],
        args: attr.args
          ? attr.args.filter((a): a is SchemaExpression => a.kind !== 'namedArgument')
          : [],
      };
    }
  }
  return undefined;
}

interface PrismaEnums {
  /** enum → its database values (a value's @map wins) */
  values: Map<string, string[]>;
  /** enum → identifier → database value */
  valueOf: Map<string, Map<string, string>>;
}

/** Relation fields, resolved to FKs once every model has its table. */
interface RelationInfo {
  tableId: string;
  tableName: string;
  fieldName: string;
  targetModel: string;
  fields?: string[];
  references?: string[];
  onDelete?: string;
  onUpdate?: string;
  map?: string;
  isList: boolean;
}

interface ImportState {
  msg: PrismaImportMessages;
  warnings: string[];
  enums: PrismaEnums;
  modelNames: Set<string>;
  modelNameToTableId: Map<string, string>;
  /** tableId → (field or column name → column id) */
  columnNameToId: Map<string, Map<string, string>>;
  relations: RelationInfo[];
}

type Declarations = ReturnType<typeof parsePrismaSchema>['declarations'];

const isModelKind = (kind: string) => kind === 'model' || kind === 'type' || kind === 'view';

export function importPrisma(
  source: string,
  messages?: Partial<PrismaImportMessages>,
): ImportResult {
  const msg: PrismaImportMessages = { ...DEFAULT_MESSAGES, ...messages };
  const errors: string[] = [];
  const warnings: string[] = [];

  let schema;
  try {
    schema = parsePrismaSchema(source);
  } catch (e) {
    return { tables: [], errors: [`Parse error: ${e instanceof Error ? e.message : e}`], warnings: [] };
  }

  // Model names, to tell relation fields from columns
  const modelNames = new Set<string>();
  for (const decl of schema.declarations) {
    if (isModelKind(decl.kind)) modelNames.add((decl as ModelDeclaration).name.value);
  }
  if (modelNames.size === 0) {
    errors.push(msg.noModels());
    return { tables: [], errors, warnings };
  }

  const state: ImportState = {
    msg, warnings, enums: collectEnums(schema.declarations), modelNames,
    modelNameToTableId: new Map(), columnNameToId: new Map(), relations: [],
  };
  const tables: Table[] = [];
  for (const decl of schema.declarations) {
    if (!isModelKind(decl.kind)) continue;
    const table = modelToTable(decl as ModelDeclaration, schema.declarations, tables.length, state);
    if (table) tables.push(table);
  }
  resolveRelations(tables, state);
  return { tables, errors, warnings };
}

function collectEnums(declarations: Declarations): PrismaEnums {
  const values = new Map<string, string[]>();
  const valueOf = new Map<string, Map<string, string>>();
  for (const decl of declarations) {
    if (decl.kind !== 'enum') continue;
    const enumDecl = decl as EnumDeclaration;
    const byIdent = new Map<string, string>();
    const list = enumDecl.members
      .filter(m => m.kind === 'enumValue')
      .map(m => {
        const ev = m as EnumValue;
        const value = findMapFieldAttribute(ev)?.name ?? ev.name.value;
        byIdent.set(ev.name.value, value);
        return value;
      });
    values.set(enumDecl.name.value, list);
    valueOf.set(enumDecl.name.value, byIdent);
  }
  return { values, valueOf };
}

/** The doc comment (///) block right before a declaration. */
function docCommentBefore(declarations: Declarations, decl: Declarations[number]): string | undefined {
  const declIndex = declarations.indexOf(decl);
  if (declIndex <= 0) return undefined;
  const prev = declarations[declIndex - 1];
  if (prev.kind !== 'commentBlock') return undefined;
  const docComments = (prev as CommentBlock).comments.filter(c => c.kind === 'docComment');
  return docComments.length > 0 ? docComments.map(c => c.text.replace(/^\s*/, '')).join('\n') : undefined;
}

/** A model's table, or undefined for an @@ignore'd one. Relation fields go to state.relations. */
function modelToTable(model: ModelDeclaration, declarations: Declarations, tableIndex: number, state: ImportState): Table | undefined {
  const modelName = model.name.value;
  if (hasBlockIgnore(model)) {
    state.warnings.push(`Model "${modelName}" has @@ignore, skipped.`);
    return undefined;
  }

  const tableName = findMapBlockAttribute(model)?.name ?? modelName;
  const tableId = generateId();
  state.modelNameToTableId.set(modelName, tableId);
  const colMap = new Map<string, string>();
  state.columnNameToId.set(tableId, colMap);

  const compositeId = findIdBlockAttribute(model);
  const compositePkFields = compositeId ? new Set(compositeId.fields.map(f => f.name)) : new Set<string>();

  const columns: Column[] = [];
  for (let i = 0; i < model.members.length; i++) {
    const member = model.members[i];
    if (member.kind !== 'field') continue;
    const field = member as FieldDeclaration;
    if (hasFieldIgnore(field)) continue;

    const { name: typeName, isList, isOptional } = getBaseTypeName(field.type);
    if (field.type.kind === 'unsupported' || (field.type.kind === 'optional' && field.type.type.kind === 'unsupported') || (field.type.kind === 'list' && field.type.type.kind === 'unsupported')) {
      state.warnings.push(`Unsupported type skipped: ${modelName}.${field.name.value}`);
      continue;
    }

    // A relation field (its type is another model, or a list of one)
    if (state.modelNames.has(typeName)) {
      const relAttr = findRelationFieldAttribute(field);
      state.relations.push({
        tableId,
        tableName,
        fieldName: field.name.value,
        targetModel: typeName,
        fields: relAttr?.fields,
        references: relAttr?.references,
        onDelete: relAttr?.onDelete,
        onUpdate: relAttr?.onUpdate,
        map: findRelationMap(field),
        isList,
      });
      continue;
    }

    const colName = findMapFieldAttribute(field)?.name ?? field.name.value;
    const colId = generateId();
    colMap.set(field.name.value, colId);
    colMap.set(colName, colId);

    const type = fieldType(field, typeName, state.enums);
    const def = fieldDefault(field, typeName, state.enums);
    if (def.uuid) {
      type.colType = 'UUID';
      type.length = undefined;
    }
    let defaultValue = def.defaultValue;
    // @updatedAt → default NOW() if no explicit default
    if (hasUpdatedAt(field) && !defaultValue) defaultValue = 'NOW()';

    const comment = getDocComment(model.members, i) || (field.comment?.kind === 'docComment' ? field.comment.text.replace(/^\s*/, '') : undefined);
    columns.push({
      id: colId,
      name: colName,
      type: type.colType,
      length: type.length,
      scale: type.scale,
      nullable: isOptional,
      primaryKey: !!findIdFieldAttribute(field) || compositePkFields.has(field.name.value),
      unique: !!findUniqueFieldAttribute(field),
      autoIncrement: def.autoIncrement,
      ...(type.unsigned ? { unsigned: type.unsigned } : {}),
      defaultValue,
      ...(hasUpdatedAt(field) ? { onUpdate: 'CURRENT_TIMESTAMP' } : {}),
      enumValues: type.enumValues,
      comment,
    });
  }

  const { uniqueKeys, indexes } = modelKeys(model, colMap);
  if (!compositeId && !columns.some(c => c.primaryKey)) {
    state.warnings.push(state.msg.noPkWarning({ model: tableName }));
  }
  const col = tableIndex % IMPORT_GRID_COLS;
  const row = Math.floor(tableIndex / IMPORT_GRID_COLS);
  return {
    id: tableId,
    name: tableName,
    columns,
    foreignKeys: [],
    uniqueKeys,
    indexes,
    position: { x: IMPORT_GRID_OFFSET + col * IMPORT_GRID_GAP_X, y: IMPORT_GRID_OFFSET + row * IMPORT_GRID_GAP_Y },
    comment: docCommentBefore(declarations, model),
  };
}

interface FieldType { colType: ColumnType; length?: ColumnLength; scale?: number; unsigned: boolean; enumValues?: string[] }

/** The column type of a scalar or enum field: Prisma's type, then any @db.* native type. */
function fieldType(field: FieldDeclaration, typeName: string, enums: PrismaEnums): FieldType {
  const t: FieldType = { colType: 'VARCHAR', unsigned: false };
  if (enums.values.has(typeName)) {
    t.colType = 'ENUM';
    t.enumValues = enums.values.get(typeName);
  } else if (PRISMA_TYPE_MAP[typeName]) {
    t.colType = PRISMA_TYPE_MAP[typeName];
  }

  const dbAttr = findDbAttribute(field);
  if (dbAttr) {
    const override = NATIVE_TYPE_MAP[dbAttr.nativeType];
    if (override) {
      t.colType = override.type;
      if (override.unsigned) t.unsigned = true;
      if (override.length) t.length = override.length;
      if (override.scale !== undefined) t.scale = override.scale;
    }
    // SQL Server (MAX) lengths: @db.NVarChar(Max), @db.VarChar(Max), @db.VarBinary(Max)
    const maxType = ({ VarChar: 'VARCHAR', NVarChar: 'NVARCHAR', VarBinary: 'VARBINARY' } as const)[dbAttr.nativeType as 'VarChar'];
    const firstArg = dbAttr.args[0];
    if (maxType && firstArg && firstArg.kind === 'path' && String(firstArg.value).toLowerCase() === 'max') {
      t.colType = maxType;
      t.length = 'MAX';
    } else if (dbAttr.nativeType === 'NVarChar' && firstArg?.kind === 'literal') {
      t.colType = 'NVARCHAR';
      t.length = Number(firstArg.value);
    }
    // VarChar(N), Char(N), Decimal(P,S)
    if ((dbAttr.nativeType === 'VarChar' || dbAttr.nativeType === 'Char') && t.length !== 'MAX') {
      t.colType = dbAttr.nativeType === 'VarChar' ? 'VARCHAR' : 'CHAR';
      if (dbAttr.args.length > 0 && dbAttr.args[0].kind === 'literal') t.length = Number(dbAttr.args[0].value);
    }
    if (dbAttr.nativeType === 'Decimal') {
      t.colType = 'DECIMAL';
      if (dbAttr.args.length >= 1 && dbAttr.args[0].kind === 'literal') t.length = Number(dbAttr.args[0].value);
      if (dbAttr.args.length >= 2 && dbAttr.args[1].kind === 'literal') t.scale = Number(dbAttr.args[1].value);
    }
  }

  if (t.colType === 'VARCHAR' && !t.length) t.length = 255;
  return t;
}

/** @default(...) as SQL; uuid() also makes the column a UUID. */
function fieldDefault(field: FieldDeclaration, typeName: string, enums: PrismaEnums): { defaultValue?: string; autoIncrement: boolean; uuid: boolean } {
  const out: { defaultValue?: string; autoIncrement: boolean; uuid: boolean } = { autoIncrement: false, uuid: false };
  const defaultAttr = findDefaultFieldAttribute(field);
  if (!defaultAttr) return out;
  const expr = defaultAttr.expression;
  if (expr.kind === 'functionCall') {
    const fname = expr.path.value.join('.').toLowerCase();
    if (fname === 'autoincrement') out.autoIncrement = true;
    else if (fname === 'now') out.defaultValue = 'NOW()';
    else if (fname === 'uuid') {
      out.uuid = true;
      out.defaultValue = 'UUID()';
    } else if (fname === 'cuid') out.defaultValue = 'CUID()';
    else if (fname === 'dbgenerated') {
      if (expr.args && expr.args.length > 0) {
        const arg = expr.args[0];
        out.defaultValue = expressionToString(arg.kind === 'namedArgument' ? arg.expression : arg);
      }
    } else out.defaultValue = `${fname.toUpperCase()}()`;
  } else if (expr.kind === 'literal' && typeof expr.value === 'string') {
    // the model keeps defaults as SQL: a string is a string literal
    out.defaultValue = `'${expr.value.replace(/'/g, "''")}'`;
  } else if (expr.kind === 'path' && enums.valueOf.has(typeName)) {
    const ident = expr.value.join('.');
    out.defaultValue = `'${(enums.valueOf.get(typeName)!.get(ident) ?? ident).replace(/'/g, "''")}'`;
  } else {
    const val = expressionToString(expr);
    if (val !== '') out.defaultValue = val;
  }
  return out;
}

/** @@unique (two or more columns) and @@index. */
function modelKeys(model: ModelDeclaration, colMap: Map<string, string>): { uniqueKeys: UniqueKey[]; indexes: TableIndex[] } {
  const ids = (fields: { name: string }[]) => fields.map(f => colMap.get(f.name)).filter((id): id is string => !!id);
  const uniqueKeys: UniqueKey[] = [];
  for (const uk of findUniqueBlockAttributes(model)) {
    const columnIds = ids(uk.fields);
    if (columnIds.length >= 2) uniqueKeys.push({ id: generateId(), columnIds, name: uk.name || uk.map });
  }
  const indexes: TableIndex[] = [];
  for (const idx of findIndexBlockAttributes(model)) {
    const columnIds = ids(idx.fields);
    if (columnIds.length > 0) indexes.push({ id: generateId(), columnIds, name: idx.name || idx.map, unique: false });
  }
  return { uniqueKeys, indexes };
}

/** Relation fields with fields/references become FKs; back-relations and implicit M:N are skipped. */
function resolveRelations(tables: Table[], state: ImportState): void {
  const { msg, warnings } = state;
  for (const rel of state.relations) {
    if (!rel.fields || !rel.references) {
      // a list without fields is the back-relation of a 1:N (or an implicit M:N): nothing to add
      if (!rel.isList) warnings.push(msg.implicitM2m({ detail: `${rel.tableName}.${rel.fieldName} → ${rel.targetModel}` }));
      continue;
    }

    const targetTableId = state.modelNameToTableId.get(rel.targetModel);
    if (!targetTableId) {
      warnings.push(msg.fkResolveFailed({ detail: `Target model "${rel.targetModel}" not found for ${rel.tableName}.${rel.fieldName}` }));
      continue;
    }
    const sourceColMap = state.columnNameToId.get(rel.tableId);
    const targetColMap = state.columnNameToId.get(targetTableId);
    if (!sourceColMap || !targetColMap) continue;

    const srcColIds = rel.fields.map(f => sourceColMap.get(f)).filter((id): id is string => !!id);
    const refColIds = rel.references.map(f => targetColMap.get(f)).filter((id): id is string => !!id);
    if (srcColIds.length !== rel.fields.length || refColIds.length !== rel.references.length) {
      warnings.push(msg.fkResolveFailed({ detail: `Column resolution failed for ${rel.tableName}.${rel.fieldName}` }));
      continue;
    }

    const table = tables.find(t => t.id === rel.tableId);
    if (!table) continue;
    table.foreignKeys.push({
      id: generateId(),
      columnIds: srcColIds,
      referencedTableId: targetTableId,
      referencedColumnIds: refColIds,
      onDelete: mapReferentialAction(rel.onDelete),
      onUpdate: mapReferentialAction(rel.onUpdate),
      ...(rel.map ? { name: rel.map } : {}),
    });
  }
}
