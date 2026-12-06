import { describe, it, expect } from 'vitest';
import { splitSqlStatements, stripSqlComments } from './sql-text';
import { importDDL } from './ddl-import';

const trimmed = (xs: string[]) => xs.map((x) => x.trim());

describe('splitSqlStatements', () => {
  it('splits on ; and drops empty statements', () => {
    expect(trimmed(splitSqlStatements('CREATE TABLE a (x int);;\n  ;CREATE TABLE b (y int);\n'))).toEqual(['CREATE TABLE a (x int)', 'CREATE TABLE b (y int)']);
    expect(trimmed(splitSqlStatements('CREATE TABLE a (x int)'))).toEqual(['CREATE TABLE a (x int)']);
    expect(splitSqlStatements('  \n ; ')).toEqual([]);
  });

  it.each([
    ['single-quoted string', "INSERT INTO t VALUES ('a;b')"],
    ["a doubled ''", "INSERT INTO t VALUES ('it''s; ok')"],
    ['double-quoted name', 'CREATE TABLE "a;b" (x int)'],
    ['a doubled "" in a name', 'CREATE TABLE "a"";b" (x int)'],
    ['backquoted name', 'CREATE TABLE `a;b` (x int)'],
    ['bracketed name', 'CREATE TABLE [a;b] (x int)'],
    ['a line comment', "CREATE TABLE a (x int -- the table's; first\n)"],
    ['a block comment', "CREATE TABLE a (x int /* it's; */)"],
  ])('keeps a ; inside a %s', (_, stmt) => {
    expect(trimmed(splitSqlStatements(`${stmt};\nCREATE TABLE z (id int);`))).toEqual([stmt, 'CREATE TABLE z (id int)']);
  });

  it("MySQL backslash escapes only when asked: 'it\\'s; x'", () => {
    const sql = "INSERT INTO t VALUES ('it\\'s; x');\nCREATE TABLE z (id int);";
    expect(trimmed(splitSqlStatements(sql, true))).toEqual(["INSERT INTO t VALUES ('it\\'s; x')", 'CREATE TABLE z (id int)']);
    // standard SQL: \ is an ordinary character, so the string ends at it\' and the ; after s splits
    expect(trimmed(splitSqlStatements(sql, false))[0]).toBe("INSERT INTO t VALUES ('it\\'s");
    // \\ is an escaped backslash: the string ends after it
    expect(trimmed(splitSqlStatements("SELECT 'a\\\\';SELECT 2", true))).toEqual(["SELECT 'a\\\\'", 'SELECT 2']);
  });

  it('PostgreSQL dollar quotes only when asked: function bodies stay whole', () => {
    const fn = 'CREATE FUNCTION f() RETURNS trigger AS $$ BEGIN NEW.x := 1; RETURN NEW; END; $$ LANGUAGE plpgsql';
    const tagged = "CREATE FUNCTION g() RETURNS int AS $body$ SELECT 1; -- $$ is not the end\n $body$ LANGUAGE sql";
    const sql = `${fn};\n${tagged};\nCREATE TABLE t (id int);`;
    expect(trimmed(splitSqlStatements(sql, false, true))).toEqual([fn, tagged, 'CREATE TABLE t (id int)']);
    expect(splitSqlStatements(sql).length).toBeGreaterThan(3);
    // $1 parameters and names with $ are not quotes
    expect(trimmed(splitSqlStatements('SELECT $1;SELECT a$b$c;SELECT 3', false, true))).toEqual(['SELECT $1', 'SELECT a$b$c', 'SELECT 3']);
  });

  it('an unterminated string, comment or dollar quote runs to the end instead of looping', () => {
    expect(splitSqlStatements("CREATE TABLE a (x varchar(5) default 'x); CREATE TABLE b (id int);")).toHaveLength(1);
    expect(splitSqlStatements('CREATE TABLE a (x int); /* open; ')).toHaveLength(2);
    expect(splitSqlStatements('SELECT 1; -- no newline;')).toHaveLength(2);
    expect(splitSqlStatements('SELECT $$ a; b', false, true)).toHaveLength(1);
  });
});

describe('stripSqlComments', () => {
  it('removes line and block comments, keeping the newline of a line comment', () => {
    expect(stripSqlComments('a -- one\nb /* two\nlines */ c')).toBe('a \nb   c');
    expect(stripSqlComments('a -- to the end')).toBe('a ');
    expect(stripSqlComments('a /* open')).toBe('a  ');
  });

  it('leaves comment markers inside strings and quoted names alone', () => {
    for (const s of ["'a -- b'", "'x /* y */'", '"col--name"', '[p/*q]', '`r--s`', "'it''s -- here'"]) {
      expect(stripSqlComments(`SELECT ${s} -- gone`)).toBe(`SELECT ${s} `);
    }
  });

  it('a block comment between tokens leaves a space, so they stay apart', () => {
    expect(stripSqlComments('CREATE/**/TABLE')).toBe('CREATE TABLE');
  });
});

describe('importDDL — PostgreSQL script the parser takes statement by statement', () => {
  it('a function body with ; does not break the tables after it', async () => {
    const sql = `
CREATE FUNCTION touch() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TABLE a (id int PRIMARY KEY, updated_at timestamp);
CREATE TABLE b (id int PRIMARY KEY, a_id int REFERENCES a (id));
`;
    const r = await importDDL(sql, 'postgresql');
    expect(r.tables.map((t) => t.name)).toEqual(['a', 'b']);
    expect(r.tables[1].foreignKeys).toHaveLength(1);
    expect(r.errors).toEqual([]);
  });
});
