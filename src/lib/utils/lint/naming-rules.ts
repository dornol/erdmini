/** Naming convention rules (server mode, set by an admin): only with naming rules. */
import type { NamingConvention } from '#lib/types/naming-rules.ts';
import type { LintRule, Issue } from './types';

// Naming convention matchers
const SNAKE_CASE_RE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
const CAMEL_CASE_RE = /^[a-z][a-zA-Z0-9]*$/;
const PASCAL_CASE_RE = /^[A-Z][a-zA-Z0-9]*$/;
const PASCAL_SNAKE_CASE_RE = /^[A-Z][a-zA-Z0-9]*(_[A-Z][a-zA-Z0-9]*)*$/;
const UPPER_SNAKE_CASE_RE = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/;

export function matchesNamingConvention(name: string, convention: NamingConvention): boolean {
  switch (convention) {
    case 'snake_case': return SNAKE_CASE_RE.test(name);
    case 'camelCase': return CAMEL_CASE_RE.test(name);
    case 'PascalCase': return PASCAL_CASE_RE.test(name);
    case 'Pascal_Snake_Case': return PASCAL_SNAKE_CASE_RE.test(name);
    case 'UPPER_SNAKE_CASE': return UPPER_SNAKE_CASE_RE.test(name);
    default: return true;
  }
}

/** Split a name into words based on convention */
export function splitNameToWords(name: string): string[] {
  // Handle snake_case / UPPER_SNAKE_CASE
  if (name.includes('_')) {
    return name.split('_').filter(Boolean).map(w => w.toLowerCase());
  }
  // Handle camelCase / PascalCase
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').split('_').filter(Boolean).map(w => w.toLowerCase());
}

export function stripAffixes(name: string, prefix?: string, suffix?: string): string {
  let core = name;
  if (prefix && core.startsWith(prefix)) core = core.slice(prefix.length);
  if (suffix && core.endsWith(suffix)) core = core.slice(0, -suffix.length);
  return core;
}

/** naming-table-case — Table name violates case convention */
export const namingTableCase: LintRule = ({ schema, namingRules }) => {
  const issues: Issue[] = [];
  if (!namingRules) return issues;
  const { tablePrefix, tableSuffix } = namingRules;
  const tableCase = namingRules.tableCase;
  if (tableCase) {
    for (const table of schema.tables) {
      const nameCore = stripAffixes(table.name, tablePrefix?.value, tableSuffix?.value);
      if (!matchesNamingConvention(nameCore, tableCase.value as NamingConvention)) {
        issues.push({
          severity: 'warning',
          ruleId: 'naming-table-case',
          tableId: table.id,
          message: `${table.name} (${tableCase.value})`,
        });
      }
    }
  }
  return issues;
};

/** naming-column-case — Column name violates case convention */
export const namingColumnCase: LintRule = ({ schema, namingRules }) => {
  const issues: Issue[] = [];
  if (!namingRules) return issues;
  const { columnPrefix, columnSuffix } = namingRules;
  const columnCase = namingRules.columnCase;
  if (columnCase) {
    for (const table of schema.tables) {
      for (const col of table.columns) {
        const nameCore = stripAffixes(col.name, columnPrefix?.value, columnSuffix?.value);
        if (!matchesNamingConvention(nameCore, columnCase.value as NamingConvention)) {
          issues.push({
            severity: 'warning',
            ruleId: 'naming-column-case',
            tableId: table.id,
            columnId: col.id,
            message: `${table.name}.${col.name} (${columnCase.value})`,
          });
        }
      }
    }
  }
  return issues;
};

/** naming-table-prefix — Table name missing required prefix */
export const namingTablePrefix: LintRule = ({ schema, namingRules }) => {
  const issues: Issue[] = [];
  if (!namingRules) return issues;
  const { tablePrefix } = namingRules;
  if (tablePrefix && tablePrefix.value) {
    for (const table of schema.tables) {
      if (!table.name.startsWith(tablePrefix.value)) {
        issues.push({
          severity: 'warning',
          ruleId: 'naming-table-prefix',
          tableId: table.id,
          message: `${table.name} (${tablePrefix.value}*)`,
        });
      }
    }
  }
  return issues;
};

/** naming-table-suffix — Table name missing required suffix */
export const namingTableSuffix: LintRule = ({ schema, namingRules }) => {
  const issues: Issue[] = [];
  if (!namingRules) return issues;
  const { tableSuffix } = namingRules;
  if (tableSuffix && tableSuffix.value) {
    for (const table of schema.tables) {
      if (!table.name.endsWith(tableSuffix.value)) {
        issues.push({
          severity: 'warning',
          ruleId: 'naming-table-suffix',
          tableId: table.id,
          message: `${table.name} (*${tableSuffix.value})`,
        });
      }
    }
  }
  return issues;
};

/** naming-column-prefix — Column name missing required prefix */
export const namingColumnPrefix: LintRule = ({ schema, namingRules }) => {
  const issues: Issue[] = [];
  if (!namingRules) return issues;
  const { columnPrefix } = namingRules;
  if (columnPrefix && columnPrefix.value) {
    for (const table of schema.tables) {
      for (const col of table.columns) {
        if (!col.name.startsWith(columnPrefix.value)) {
          issues.push({
            severity: 'warning',
            ruleId: 'naming-column-prefix',
            tableId: table.id,
            columnId: col.id,
            message: `${table.name}.${col.name} (${columnPrefix.value}*)`,
          });
        }
      }
    }
  }
  return issues;
};

/** naming-column-suffix — Column name missing required suffix */
export const namingColumnSuffix: LintRule = ({ schema, namingRules }) => {
  const issues: Issue[] = [];
  if (!namingRules) return issues;
  const { columnSuffix } = namingRules;
  if (columnSuffix && columnSuffix.value) {
    for (const table of schema.tables) {
      for (const col of table.columns) {
        if (!col.name.endsWith(columnSuffix.value)) {
          issues.push({
            severity: 'warning',
            ruleId: 'naming-column-suffix',
            tableId: table.id,
            columnId: col.id,
            message: `${table.name}.${col.name} (*${columnSuffix.value})`,
          });
        }
      }
    }
  }
  return issues;
};

/** naming-dictionary — Name contains words not in dictionary */
export const namingDictionary: LintRule = ({ schema, namingRules, dictionaryWords }) => {
  const issues: Issue[] = [];
  if (!namingRules) return issues;
  const { tablePrefix, tableSuffix, columnPrefix, columnSuffix } = namingRules;
  const dictCheck = namingRules.dictionaryCheck;
  if (dictCheck && dictionaryWords && dictionaryWords.size > 0) {
    const target = dictCheck.value as 'table' | 'column' | 'both';
    if (target === 'table' || target === 'both') {
      for (const table of schema.tables) {
        const words = splitNameToWords(stripAffixes(table.name, tablePrefix?.value, tableSuffix?.value));
        const unknown = words.filter(w => !dictionaryWords.has(w));
        if (unknown.length > 0) {
          issues.push({
            severity: 'info',
            ruleId: 'naming-dictionary',
            tableId: table.id,
            message: `${table.name}: ${unknown.join(', ')}`,
          });
        }
      }
    }
    if (target === 'column' || target === 'both') {
      for (const table of schema.tables) {
        for (const col of table.columns) {
          const words = splitNameToWords(stripAffixes(col.name, columnPrefix?.value, columnSuffix?.value));
          const unknown = words.filter(w => !dictionaryWords.has(w));
          if (unknown.length > 0) {
            issues.push({
              severity: 'info',
              ruleId: 'naming-dictionary',
              tableId: table.id,
              columnId: col.id,
              message: `${table.name}.${col.name}: ${unknown.join(', ')}`,
            });
          }
        }
      }
    }
  }
  return issues;
};
