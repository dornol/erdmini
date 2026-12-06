/** Reading SQL text: comments and statement boundaries, outside strings and quoted names. */

const CLOSER: Record<string, string> = { "'": "'", '"': '"', '`': '`', '[': ']' };

/** The index just past the quoted run that starts at i ('' "" `` escape their quote). */
function quotedEnd(sql: string, i: number, backslashEscapes = false): number {
  const close = CLOSER[sql[i]];
  let j = i + 1;
  while (j < sql.length) {
    // MySQL / MariaDB: 'it\'s'
    if (backslashEscapes && sql[j] === '\\' && close !== ']') { j += 2; continue; }
    if (sql[j] === close) {
      if (sql[j + 1] === close && close !== ']') { j += 2; continue; }
      break;
    }
    j++;
  }
  return j + 1;
}

/**
 * SQL without its -- and /* *\/ comments; strings and quoted names are left alone
 * ('a -- b', "x/*y", [p;q], `r`). A line comment keeps its newline.
 */
export function stripSqlComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end;
    } else if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += ' ';
    } else if (CLOSER[ch]) {
      const end = quotedEnd(sql, i);
      out += sql.slice(i, end);
      i = end;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/**
 * The statements of a script, split on the ; that are not in strings or quoted names
 * or comments. backslashEscapes: MySQL / MariaDB strings ('it\\'s').
 */
export function splitSqlStatements(sql: string, backslashEscapes = false): string[] {
  const out: string[] = [];
  let start = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (CLOSER[ch]) i = quotedEnd(sql, i, backslashEscapes);
    // a comment is kept, its quotes and ; are not looked at: -- the table's; …
    else if (ch === '-' && sql[i + 1] === '-') { const end = sql.indexOf('\n', i); i = end === -1 ? sql.length : end; }
    else if (ch === '/' && sql[i + 1] === '*') { const end = sql.indexOf('*/', i + 2); i = end === -1 ? sql.length : end + 2; }
    else if (ch === ';') {
      out.push(sql.slice(start, i));
      start = ++i;
    } else i++;
  }
  out.push(sql.slice(start));
  return out.filter((x) => x.trim());
}
