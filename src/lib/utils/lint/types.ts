import type { ERDSchema, Table } from '#lib/types/erd.ts';
import type { EffectiveNamingRules } from '#lib/types/naming-rules.ts';

export interface LintIssue {
  id: string;
  severity: 'error' | 'warning' | 'info';
  ruleId: string;
  tableId?: string;
  columnId?: string;
  message: string;
}

/** An issue before lintSchema numbers it. */
export type Issue = Omit<LintIssue, 'id'>;

export interface LintContext {
  schema: ERDSchema;
  tableById: Map<string, Table>;
  namingRules?: EffectiveNamingRules;
  dictionaryWords?: Set<string>;
}

/** One rule: the issues it finds, in the order it finds them. */
export type LintRule = (ctx: LintContext) => Issue[];
