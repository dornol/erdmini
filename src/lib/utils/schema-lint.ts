import type { ERDSchema } from '#lib/types/erd.ts';
import type { EffectiveNamingRules } from '#lib/types/naming-rules.ts';
import type { LintIssue, LintRule } from './lint/types';
import { noPk, duplicateColumnName, duplicateTableName, duplicateIndex, emptyTable, nullablePk, domainCircularHierarchy } from './lint/structure-rules';
import { fkTargetMissing, setNullNotNullable, circularFk, fkColumnCountMismatch, fkReferencesNonUnique, fkTypeMismatch, duplicateFkName } from './lint/fk-rules';
import { namingTableCase, namingColumnCase, namingTablePrefix, namingTableSuffix, namingColumnPrefix, namingColumnSuffix, namingDictionary } from './lint/naming-rules';
import { identifierTooLong, mysqlUnqualifiedFkTarget, dialectTypeMismatch } from './lint/dialect-rules';

export type { LintIssue } from './lint/types';
export { matchesNamingConvention, splitNameToWords } from './lint/naming-rules';

/** Every rule, in the order its issues are listed. */
const RULES: LintRule[] = [
  noPk,
  fkTargetMissing,
  setNullNotNullable,
  duplicateColumnName,
  duplicateTableName,
  duplicateIndex,
  circularFk,
  emptyTable,
  nullablePk,
  fkColumnCountMismatch,
  fkReferencesNonUnique,
  fkTypeMismatch,
  duplicateFkName,
  namingTableCase,
  namingColumnCase,
  namingTablePrefix,
  namingTableSuffix,
  namingColumnPrefix,
  namingColumnSuffix,
  namingDictionary,
  domainCircularHierarchy,
  identifierTooLong,
  mysqlUnqualifiedFkTarget,
  dialectTypeMismatch,
];

export function lintSchema(schema: ERDSchema, namingRules?: EffectiveNamingRules, dictionaryWords?: Set<string>): LintIssue[] {
  const ctx = { schema, tableById: new Map(schema.tables.map((t) => [t.id, t])), namingRules, dictionaryWords };
  let n = 0;
  return RULES.flatMap((rule) => rule(ctx)).map((issue) => ({ id: `lint_${++n}`, ...issue }));
}
