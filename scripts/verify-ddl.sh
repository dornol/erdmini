#!/usr/bin/env bash
# Checks generated SQL against real databases.
#
#   scripts/verify-ddl.sh [--keep] [export|roundtrip|migration ...]   (default: all checks)
#   --keep also keeps the generated scripts and dumps, in the directory it prints
#
# export     a synthetic schema and the real-dump fixtures (re-imported), each
#            exported to all 7 dialects (src/lib/utils/ddl-real-db.verify.test.ts):
#            every script must run and create every table and foreign key.
# roundtrip  each export run, then scripted by the database's own tool (pg_dump,
#            mysqldump, mariadb-dump, DBMS_METADATA, SCRIPT, .schema): importing
#            that dump must give the model importing the export gives
#            (src/lib/utils/ddl-roundtrip.verify.test.ts). SQL Server has no
#            scripting tool in its container and is left out.
# orm        every export source as Prisma (4 providers), Drizzle (3 dialects) and
#            DBML (src/lib/utils/orm-tools.verify.test.ts), checked by each format's
#            own tool — prisma validate (Prisma 7), tsc against drizzle-orm, the
#            @dbml/core parser and exporter — and the SQL Prisma and Drizzle make
#            from it (prisma migrate diff, drizzle-kit export) run on the real
#            database: it must create the tables and FKs the DDL export creates.
#            The tools are installed with npm into ORM_TOOLS (default: a temp dir),
#            at pinned versions (ORM_TOOL_VERSIONS, ORM_PRISMA7 override them).
# migration  per scenario (src/lib/utils/migration-real-db.verify.test.ts):
#            v1 + generated migration must leave the same catalog — columns,
#            types, defaults, keys, indexes, FKs, CHECKs — as v2 built fresh.
#
# Targets: PostgreSQL, MySQL, MariaDB, SQL Server, Oracle XE in Docker
# (started here, stopped at the end unless --keep), SQLite through the local
# sqlite3, H2 through H2_JAR (default: the jar in ~/.m2; skipped when absent).
# Needs Docker with ~6 GB free memory. Exits non-zero on any failure.
# In CI: .github/workflows/verify-ddl.yml (Actions > Verify DDL on real databases).
set -uo pipefail
cd "$(dirname "$0")/.."

KEEP=0; [ "${1:-}" = --keep ] && { KEEP=1; shift; }
CHECKS=${*:-export roundtrip orm migration}
OUT=$(mktemp -d); [ $KEEP = 1 ] && echo "· output in $OUT"
HERE=scripts/verify-ddl
H2_JAR=${H2_JAR:-$(ls ~/.m2/repository/com/h2database/h2/*/h2-*.jar 2>/dev/null | grep -vE -- "-(sources|javadoc)\.jar$" | sort -V | tail -1)}
SA_PW='Passw0rd!x'
P=erdv

start() { # name image env... (already running: reused)
  local name=$1 image=$2; shift 2
  docker ps --format '{{.Names}}' | grep -qx "$name" && return
  docker run -d --rm --name "$name" "$@" "$image" >/dev/null
}
wait_for() { # name command...
  local name=$1; shift
  for _ in $(seq 1 120); do "$@" >/dev/null 2>&1 && return; sleep 2; done
  echo "!! $name did not become ready" >&2; exit 1
}
cleanup() { [ $KEEP = 1 ] || { rm -rf "$OUT"; docker stop $P-pg $P-my $P-ma $P-ms $P-ora >/dev/null 2>&1; }; }
trap cleanup EXIT

echo "· starting databases"
start $P-pg postgres:16-alpine -e POSTGRES_PASSWORD=pw
start $P-my mysql:8.4 -e MYSQL_ROOT_PASSWORD=pw
start $P-ma mariadb:11.8 -e MARIADB_ROOT_PASSWORD=pw
start $P-ms mcr.microsoft.com/mssql/server:2022-latest -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD="$SA_PW"
start $P-ora gvenzl/oracle-xe:21-slim-faststart -e ORACLE_PASSWORD=pw
SQLCMD=(docker exec -i $P-ms /opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -P "$SA_PW" -I)
wait_for postgres docker exec $P-pg pg_isready -U postgres
wait_for mysql docker exec $P-my mysql -uroot -ppw -e 'select 1'
wait_for mariadb docker exec $P-ma mariadb -uroot -ppw -e 'select 1'
wait_for mssql "${SQLCMD[@]}" -Q 'select 1'
wait_for oracle sh -c "echo 'select 1 from dual;' | docker exec -i $P-ora sqlplus -s system/pw@XEPDB1 | grep -q 1"

ORA_USERS="select username from dba_users where oracle_maintained = 'N' and username not in ('PDBADMIN', 'OPS\$ORACLE')"
my() { local c=$P-my cli=mysql; [ $1 = mariadb ] && c=$P-ma cli=mariadb; shift; docker exec -i $c $cli -uroot -ppw --default-character-set=utf8mb4 "$@" 2>&1 | grep -v 'Using a password'; }

# reset <dialect> <script>: an empty database, with the schemas (users) <script> qualifies tables with
reset() {
  local d=$1 f=$2
  case $d in
    postgresql) docker exec $P-pg psql -U postgres -q -c 'drop database if exists v' -c 'create database v' >/dev/null 2>&1 ;;
    mysql|mariadb)
      local drops; drops=$(my $d -N -e "select concat('drop database \`', schema_name, '\`;') from information_schema.schemata where schema_name not in ('mysql','sys','information_schema','performance_schema')" | tr '\n' ' ')
      my $d -e "$drops create database v" >/dev/null ;;
    mssql) "${SQLCMD[@]}" -Q "if db_id('v') is not null begin alter database v set single_user with rollback immediate; drop database v end; create database v" >/dev/null 2>&1 ;;
    oracle)
      {
        echo "begin for u in ($ORA_USERS) loop execute immediate 'drop user \"' || u.username || '\" cascade'; end loop; end;"; echo /
        echo 'create user v identified by pw;'; echo 'grant connect, resource, dba, unlimited tablespace to v;'
        for u in $(grep -oE '(TABLE|REFERENCES) "[A-Za-z_]+"\.' "$f" | sed -E 's/^(TABLE|REFERENCES) //' | tr -d '".' | sort -u); do
          echo "create user \"$u\" identified by pw quota unlimited on users;"
        done
        echo exit
      } | docker exec -i $P-ora sqlplus -s system/pw@XEPDB1 >/dev/null 2>&1 ;;
    sqlite) rm -f "$OUT/v.sqlite" ;;
    h2) rm -f "$OUT"/h2v.* ;;
  esac
}

# run <dialect> <script>: runs it in the current database, prints the errors
run() {
  local d=$1 f=$2
  case $d in
    postgresql) docker exec -i $P-pg psql -U postgres -d v -q < "$f" 2>&1 | grep -E 'ERROR' ;;
    mysql|mariadb) my $d --force v < "$f" | grep -E '^ERROR' ;;
    mssql) "${SQLCMD[@]}" -d v -i /dev/stdin < "$f" 2>&1 | grep -A1 '^Msg' | grep -v '^--' ;;
    oracle) (printf 'set define off\nset sqlblanklines on\n'; cat "$f"; printf '\nexit\n') | docker exec -i $P-ora sqlplus -s v/pw@XEPDB1 2>&1 | grep -E '^(ORA|SP2|PLS)-' ;;
    sqlite) sqlite3 "$OUT/v.sqlite" < "$f" 2>&1 ;;
    h2) java -cp "$H2_JAR" org.h2.tools.RunScript -url "jdbc:h2:$OUT/h2v" -script "$f" -continueOnError 2>&1 | grep -E 'Exception:' | sed 's/; SQL statement:.*//' | sort -u ;;
  esac
}

# catalog <dialect>: the current database's structure, one sorted line per fact; generated names masked
catalog() {
  local d=$1 q=$HERE/catalog.$1.sql
  case $d in
    postgresql) docker exec -i $P-pg psql -U postgres -d v -tA < "$q" ;;
    mysql|mariadb) my $d -N v < "$q" ;;
    mssql) "${SQLCMD[@]}" -d v -h -1 -W -i /dev/stdin < "$q" | tr -d '\r' ;;
    oracle) sed "s/&USERS/$ORA_USERS/g" "$q" | docker exec -i $P-ora sqlplus -s system/pw@XEPDB1 ;;
    sqlite) sqlite3 "$OUT/v.sqlite" < "$q" ;;
    h2) java -cp "$H2_JAR" org.h2.tools.RunScript -url "jdbc:h2:$OUT/h2v" -script "$q" -showResults 2>&1 | grep '^--> ' | cut -c5- ;;
  esac | sed -E 's/\b(SYS_C|PK__|UQ__|DF__|CK__|CONSTRAINT_|SYS_IL|SYS_PK|SYS_FK)[0-9A-Za-z_]*/<auto>/g; s/nextval\([^)]*\)/nextval()/g; s/[[:space:]]+$//' | grep -v '^$' | sort
}

# dump <dialect>: the current database as its own tool scripts it
dump() {
  case $1 in
    postgresql) docker exec $P-pg pg_dump -U postgres -d v --schema-only --no-owner --no-privileges ;;
    mysql|mariadb)
      local c=$P-my tool=mysqldump; [ $1 = mariadb ] && c=$P-ma tool=mariadb-dump
      local dbs; dbs=$(my $1 -N -e "select schema_name from information_schema.schemata where schema_name not in ('mysql','sys','information_schema','performance_schema')" | tr '\n' ' ')
      docker exec $c $tool -uroot -ppw --no-data --databases $dbs 2>/dev/null ;;
    oracle) sed "s/&USERS/$ORA_USERS/g" "$HERE/dump.oracle.sql" | docker exec -i $P-ora sqlplus -s system/pw@XEPDB1 ;;
    sqlite) sqlite3 "$OUT/v.sqlite" .schema ;;
    h2) java -cp "$H2_JAR" org.h2.tools.Script -url "jdbc:h2:$OUT/h2v" -script "$OUT/h2dump.sql" -options NODATA >/dev/null 2>&1 && cat "$OUT/h2dump.sql" ;;
  esac
}

skip() { # dialect → reason, when its tool is missing
  [ $1 = h2 ] && [ -z "$H2_JAR" ] && echo 'no H2 jar; set H2_JAR'
  [ $1 = sqlite ] && ! command -v sqlite3 >/dev/null && echo 'no sqlite3'
}

failures=0; passed=0
fail() { failures=$((failures + 1)); echo "!! $1"; [ -n "${2:-}" ] && sed 's/^/   /' <<<"$2" | head -${3:-8}; }

count() { # dialect → "tables|fks" in the current database
  catalog $1 >/dev/null # warm
  case $1 in
    postgresql) docker exec $P-pg psql -U postgres -d v -tAc "select (select count(*) from information_schema.tables where table_schema not in ('pg_catalog','information_schema')) || '|' || (select count(*) from information_schema.table_constraints where constraint_type = 'FOREIGN KEY')" ;;
    mysql|mariadb) my $1 -N -e "select concat((select count(*) from information_schema.tables where table_schema not in ('mysql','sys','information_schema','performance_schema')), '|', (select count(*) from information_schema.table_constraints where constraint_type = 'FOREIGN KEY'))" ;;
    mssql) "${SQLCMD[@]}" -d v -h -1 -W -Q "set nocount on; select concat((select count(*) from sys.tables), '|', (select count(*) from sys.foreign_keys))" | tr -d '\r' ;;
    oracle) printf "set heading off feedback off\nselect (select count(*) from dba_tables where owner in ($ORA_USERS)) || '|' || (select count(*) from dba_constraints where constraint_type = 'R' and owner in ($ORA_USERS)) from dual;\nexit\n" | docker exec -i $P-ora sqlplus -s system/pw@XEPDB1 | tr -d ' \n' ;;
    sqlite) sqlite3 "$OUT/v.sqlite" "select (select count(*) from sqlite_master where type = 'table' and name not like 'sqlite_%') || '|' || (select count(*) from sqlite_master m, pragma_foreign_key_list(m.name) p where m.type = 'table' and p.seq = 0);" ;;
    h2) printf "select (select count(*) from information_schema.tables where table_schema <> 'INFORMATION_SCHEMA') || '|' || (select count(*) from information_schema.table_constraints where constraint_type = 'FOREIGN KEY');\n" > "$OUT/h2count.sql"
        java -cp "$H2_JAR" org.h2.tools.RunScript -url "jdbc:h2:$OUT/h2v" -script "$OUT/h2count.sql" -showResults 2>&1 | grep -oE '^--> [0-9]+\|[0-9]+' | cut -c5- ;;
  esac
}

if [[ " $CHECKS " == *" export "* ]]; then
  echo "· export"
  mkdir -p "$OUT/export"
  DDL_VERIFY_OUT=$OUT/export npx vitest run src/lib/utils/ddl-real-db.verify.test.ts >/dev/null 2>&1 || { echo "!! export generation failed" >&2; exit 1; }
  for f in "$OUT"/export/*.sql; do
    name=$(basename "$f" .sql); d=${name##*.}
    why=$(skip $d); [ -n "$why" ] && { echo "-- $name: skipped ($why)"; continue; }
    reset $d "$f"; errors=$(run $d "$f"); got=$(count $d)
    expected="$(grep -c 'CREATE TABLE' "$f")|$(grep -ci 'FOREIGN KEY' "$f")"
    if [ -z "$errors" ] && [ "$got" = "$expected" ]; then passed=$((passed + 1)); continue; fi
    # MySQL cannot name the unqualified tables a schema-qualified table references (the script says so)
    if grep -q '^-- NOTE: tables in a schema reference' "$f" && [ "${got%|*}" = "${expected%|*}" ]; then
      echo "-- $name: known — cross-schema FK to an unqualified table (got $got, expected $expected)"; passed=$((passed + 1)); continue
    fi
    fail "export $name: expected $expected, got ${got:-nothing}" "$errors"
  done
fi

if [[ " $CHECKS " == *" roundtrip "* ]]; then
  echo "· roundtrip"
  mkdir -p "$OUT/rt"
  DDL_VERIFY_OUT=$OUT/rt npx vitest run src/lib/utils/ddl-real-db.verify.test.ts >/dev/null 2>&1 || { echo "!! export generation failed" >&2; exit 1; }
  rm -f "$OUT"/rt/*.mssql.sql
  for f in "$OUT"/rt/*.sql; do
    name=$(basename "$f" .sql); d=${name##*.}
    why=$(skip $d); [ -n "$why" ] && { echo "-- $name: skipped ($why)"; rm -f "$f"; continue; }
    reset $d "$f"; run $d "$f" >/dev/null; dump $d > "$OUT/rt/$name.dump"
  done
  report=$(DDL_RT_DIR=$OUT/rt npx vitest run src/lib/utils/ddl-roundtrip.verify.test.ts 2>&1; cat "$OUT/rt/report.txt" 2>/dev/null)
  while IFS= read -r line; do
    case $line in
      'ok '*) passed=$((passed + 1)) ;;
      'diff '*) failures=$((failures + 1)); echo "!! roundtrip ${line#diff }" ;;
      '   '*) echo "$line" ;;
    esac
  done < <(grep -E '^(ok |diff |   )' "$OUT/rt/report.txt" 2>/dev/null || echo "diff report missing: $report")
fi

if [[ " $CHECKS " == *" orm "* ]]; then
  echo "· orm"
  T=${ORM_TOOLS:-$OUT/tools}; O=$OUT/orm
  mkdir -p "$T/p7" "$O/ddl"
  # the versions last checked against; ORM_TOOL_VERSIONS / ORM_PRISMA7 to try others
  TOOLS=${ORM_TOOL_VERSIONS:-prisma@6.19.3 drizzle-orm@0.45.4 drizzle-kit@0.31.11 @dbml/core@13.1.0 typescript@7.0.2}
  [ -x "$T/node_modules/.bin/drizzle-kit" ] || (cd "$T" && npm init -y >/dev/null && npm i --silent $TOOLS >/dev/null 2>&1) || { echo "!! npm install $TOOLS failed" >&2; exit 1; }
  [ -x "$T/p7/node_modules/.bin/prisma" ] || (cd "$T/p7" && npm init -y >/dev/null && npm i --silent ${ORM_PRISMA7:-prisma@7.10.1} >/dev/null 2>&1) || { echo "!! npm install prisma 7 failed" >&2; exit 1; }
  ORM_VERIFY_OUT=$O npx vitest run src/lib/utils/orm-tools.verify.test.ts >/dev/null 2>&1 \
    && DDL_VERIFY_OUT=$O/ddl npx vitest run src/lib/utils/ddl-real-db.verify.test.ts >/dev/null 2>&1 || { echo "!! ORM schema generation failed" >&2; exit 1; }
  ln -sfn "$T/node_modules" "$O/node_modules" # tsc and drizzle-kit resolve drizzle-orm from beside the schemas
  declare -A expected=()
  # expect <source> <dialect> <tool-sql> <label>: the tool's SQL makes the tables and FKs the DDL export makes
  expect() {
    local src=$1 d=$2 f=$3 label=$4 why errs got
    why=$(skip $d); [ -n "$why" ] && { echo "-- $label: skipped ($why)"; return; }
    if [ -z "${expected[$src.$d]:-}" ]; then reset $d "$O/ddl/$src.$d.sql"; run $d "$O/ddl/$src.$d.sql" >/dev/null; expected[$src.$d]=$(count $d); fi
    reset $d "$f"; errs=$(run $d "$f"); got=$(count $d)
    if [ -n "$errs" ]; then fail "$label: errors" "$errs"
    # the DDL export cannot make MySQL FKs from a database to the default one (it says so): tables only
    elif grep -q 'MySQL looks those up' "$O/ddl/$src.$d.sql" && [ "${got%|*}" = "${expected[$src.$d]%|*}" ]; then passed=$((passed + 1))
    elif [ "$got" != "${expected[$src.$d]}" ]; then fail "$label: tables|fks $got, the DDL export makes ${expected[$src.$d]}"
    else passed=$((passed + 1)); fi
  }
  for f in "$O"/*.prisma; do
    name=$(basename "$f" .prisma); src=${name%.*}; prov=${name##*.}
    r=$(cd "$T/p7" && NO_COLOR=1 npx prisma validate --schema "$f" 2>&1)
    grep -q 'is valid' <<<"$r" || { fail "prisma validate $name" "$(grep -A3 '^error' <<<"$r")"; continue; }
    passed=$((passed + 1))
    # Prisma's migrate diff writes an enum value with a quote into the SQL unescaped (a Prisma bug)
    if grep -q "@map(\"[^\"]*'[^\"]*\")" "$f"; then echo "-- prisma migrate diff $name: skipped (Prisma writes enum values with quotes unescaped)"; continue; fi
    # Prisma 7 keeps the URL out of the schema; Prisma 6's migrate diff wants one
    sed "s|^  provider = \"$prov\"\$|&\n  url      = env(\"DATABASE_URL\")|" "$f" > "$O/$name.p6.prisma"
    case $prov in postgresql) d=postgresql url=postgresql://x ;; mysql) d=mysql url=mysql://x ;; sqlserver) d=mssql url='sqlserver://x' ;; sqlite) d=sqlite url=file:x ;; esac
    (cd "$T" && DATABASE_URL=$url npx prisma migrate diff --from-empty --to-schema-datamodel "$O/$name.p6.prisma" --script > "$O/$name.prisma.sql" 2>"$O/$name.err") \
      || { fail "prisma migrate diff $name" "$(cat "$O/$name.err")"; continue; }
    expect $src $d "$O/$name.prisma.sql" "prisma → $d: $src"
  done
  for f in "$O"/*.drizzle.ts; do
    name=$(basename "$f" .drizzle.ts); src=${name%.*}; d=${name##*.}
    r=$(cd "$T" && npx tsc --noEmit --strict --module esnext --moduleResolution bundler --target es2022 --skipLibCheck "$f" 2>&1)
    [ -z "$r" ] || { fail "tsc $name.drizzle.ts" "$r"; continue; }
    passed=$((passed + 1))
    # (for MySQL it also prints which schema files it read)
    (cd "$T" && npx drizzle-kit export --dialect $d --schema "$f" 2>"$O/$name.err" | sed '/^Reading schema files:/,/^$/d' > "$O/$name.drizzle.sql") || { fail "drizzle-kit export $name" "$(cat "$O/$name.err")"; continue; }
    expect $src $d "$O/$name.drizzle.sql" "drizzle → $d: $src"
  done
  cp "$HERE/orm-dbml.mjs" "$T/"
  while IFS= read -r line; do
    f=${line#* }; f=${f%%:*}; src=$(basename "$f" .dbml)
    case $line in
      # DBML types are free text, passed through as written: its SQL is not run
      'ok '*) passed=$((passed + 1)) ;;
      *) fail "dbml parse: ${line#FAIL }" ;;
    esac
  done < <(cd "$T" && node orm-dbml.mjs "$O"/*.dbml)
fi

if [[ " $CHECKS " == *" migration "* ]]; then
  echo "· migration"
  mkdir -p "$OUT/mig"
  MIGRATION_VERIFY_OUT=$OUT/mig npx vitest run src/lib/utils/migration-real-db.verify.test.ts >/dev/null 2>&1 || { echo "!! migration generation failed" >&2; exit 1; }
  for f in "$OUT"/mig/*.mig.sql; do
    base=${f%.mig.sql}; name=$(basename "$base"); d=${name##*.}
    why=$(skip $d); [ -n "$why" ] && { echo "-- $name: skipped ($why)"; continue; }
    reset $d "$base.v2.sql"; errors=$(run $d "$base.v1.sql")
    [ -n "$errors" ] && { fail "migration $name: v1 failed" "$errors"; continue; }
    errors=$(run $d "$f"); catalog $d > "$base.migrated.cat"
    reset $d "$base.v2.sql"; v2errors=$(run $d "$base.v2.sql"); catalog $d > "$base.expected.cat"
    [ -n "$v2errors" ] && { fail "migration $name: v2 failed" "$v2errors"; continue; }
    delta=$(diff "$base.expected.cat" "$base.migrated.cat" | grep -E '^[<>]' | sed 's/^</expected:/; s/^>/migrated:/')
    if [ -z "$errors" ] && [ -z "$delta" ]; then passed=$((passed + 1)); continue; fi
    fail "migration $name" "$(printf '%s\n%s' "$errors" "$delta" | grep -v '^$')" 14
  done
fi

echo "· $passed passed, $failures failed"
[ $failures = 0 ]
