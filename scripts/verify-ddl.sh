#!/usr/bin/env bash
# Runs exported DDL against real databases and checks that every table and
# foreign key was created.
#
#   scripts/verify-ddl.sh [--keep]
#
# Sources: a synthetic schema and the real-dump fixtures (re-imported), each
# exported to all 7 dialects by src/lib/utils/ddl-real-db.verify.test.ts.
# Targets: PostgreSQL, MySQL, MariaDB, SQL Server, Oracle XE in Docker
# (started here, removed at the end unless --keep), SQLite through the local
# sqlite3, H2 through H2_JAR (default: the jar in ~/.m2; skipped when absent).
# Needs Docker with ~6 GB free memory. Exits non-zero on any failure.
set -uo pipefail
cd "$(dirname "$0")/.."

KEEP=0; [ "${1:-}" = --keep ] && KEEP=1
OUT=$(mktemp -d)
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
cleanup() { rm -rf "$OUT"; [ $KEEP = 1 ] || docker stop $P-pg $P-my $P-ma $P-ms $P-ora >/dev/null 2>&1; }
trap cleanup EXIT

echo "· starting databases"
start $P-pg postgres:16-alpine -e POSTGRES_PASSWORD=pw
start $P-my mysql:8.4 -e MYSQL_ROOT_PASSWORD=pw
start $P-ma mariadb:11.8 -e MARIADB_ROOT_PASSWORD=pw
start $P-ms mcr.microsoft.com/mssql/server:2022-latest -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD="$SA_PW"
start $P-ora gvenzl/oracle-xe:21-slim-faststart -e ORACLE_PASSWORD=pw
SQLCMD=(docker exec -i $P-ms /opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -P "$SA_PW")
wait_for postgres docker exec $P-pg pg_isready -U postgres
wait_for mysql docker exec $P-my mysql -uroot -ppw -e 'select 1'
wait_for mariadb docker exec $P-ma mariadb -uroot -ppw -e 'select 1'
wait_for mssql "${SQLCMD[@]}" -Q 'select 1'
wait_for oracle sh -c "echo 'select 1 from dual;' | docker exec -i $P-ora sqlplus -s system/pw@XEPDB1 | grep -q 1"

echo "· exporting"
DDL_VERIFY_OUT=$OUT npx vitest run src/lib/utils/ddl-real-db.verify.test.ts >/dev/null || { echo "!! export failed" >&2; exit 1; }

# schema names a script qualifies tables with ($1/$2: the dialect's quotes)
schemas() { grep -oE "(TABLE|REFERENCES) \\$1[A-Za-z_]+\\$2\\." "$f" | sed -E 's/^(TABLE|REFERENCES) //' | tr -d "$1$2." | sort -u; }
ORA_USERS="select username from dba_users where oracle_maintained = 'N' and username not in ('PDBADMIN', 'OPS\$ORACLE')"

# run <dialect>: runs $f in a fresh database, sets $errors and $got ("tables|fks")
run() {
  case $1 in
    postgresql)
      docker exec $P-pg psql -U postgres -q -c 'drop database if exists v' -c 'create database v' >/dev/null 2>&1
      errors=$(docker exec -i $P-pg psql -U postgres -d v -q < "$f" 2>&1 | grep -E 'ERROR')
      got=$(docker exec $P-pg psql -U postgres -d v -tAc "select (select count(*) from information_schema.tables where table_schema not in ('pg_catalog','information_schema')) || '|' || (select count(*) from information_schema.table_constraints where constraint_type = 'FOREIGN KEY')") ;;
    mysql|mariadb)
      local c=$P-my cli=mysql; [ $1 = mariadb ] && c=$P-ma cli=mariadb
      local q="select concat('drop database \`', schema_name, '\`;') from information_schema.schemata where schema_name not in ('mysql','sys','information_schema','performance_schema')"
      docker exec $c $cli -uroot -ppw -e "$(docker exec $c $cli -uroot -ppw -N -e "$q" 2>/dev/null | tr '\n' ' ') create database v" 2>/dev/null
      errors=$(docker exec -i $c $cli -uroot -ppw --force v < "$f" 2>&1 | grep -E '^ERROR')
      got=$(docker exec $c $cli -uroot -ppw -N -e "select concat((select count(*) from information_schema.tables where table_schema not in ('mysql','sys','information_schema','performance_schema')), '|', (select count(*) from information_schema.table_constraints where constraint_type = 'FOREIGN KEY'))" 2>/dev/null) ;;
    mssql)
      "${SQLCMD[@]}" -Q "if db_id('v') is not null begin alter database v set single_user with rollback immediate; drop database v end; create database v" >/dev/null 2>&1
      errors=$("${SQLCMD[@]}" -d v -i /dev/stdin < "$f" 2>&1 | grep -A1 '^Msg' | grep -v '^--')
      got=$("${SQLCMD[@]}" -d v -h -1 -W -Q "set nocount on; select concat((select count(*) from sys.tables), '|', (select count(*) from sys.foreign_keys))" | tr -d '\r') ;;
    oracle)
      {
        echo "begin for u in ($ORA_USERS) loop execute immediate 'drop user \"' || u.username || '\" cascade'; end loop; end;"; echo /
        echo 'create user v identified by pw;'; echo 'grant connect, resource, dba, unlimited tablespace to v;'
        for u in $(schemas '"' '"'); do echo "create user \"$u\" identified by pw quota unlimited on users;"; done
        echo exit
      } | docker exec -i $P-ora sqlplus -s system/pw@XEPDB1 >/dev/null 2>&1
      errors=$( (printf 'set define off\nset sqlblanklines on\n'; cat "$f"; printf '\nexit\n') | docker exec -i $P-ora sqlplus -s v/pw@XEPDB1 2>&1 | grep -E '^(ORA|SP2|PLS)-')
      got=$(printf "set heading off feedback off\nselect (select count(*) from dba_tables where owner in ($ORA_USERS)) || '|' || (select count(*) from dba_constraints where constraint_type = 'R' and owner in ($ORA_USERS)) from dual;\nexit\n" | docker exec -i $P-ora sqlplus -s system/pw@XEPDB1 | tr -d ' \n') ;;
    sqlite)
      local out; out=$( (cat "$f"; printf "\nselect '#' || (select count(*) from sqlite_master where type = 'table' and name not like 'sqlite_%%') || '|' || (select count(*) from sqlite_master m, pragma_foreign_key_list(m.name) p where m.type = 'table' and p.seq = 0);\n") | sqlite3 :memory: 2>&1)
      errors=$(grep -v '^#' <<<"$out"); got=$(grep '^#' <<<"$out" | tr -d '#') ;;
    h2)
      local script=$OUT/h2.sql out
      (cat "$f"; printf "\nselect (select count(*) from information_schema.tables where table_schema <> 'INFORMATION_SCHEMA') || '|' || (select count(*) from information_schema.table_constraints where constraint_type = 'FOREIGN KEY');\n") > "$script"
      out=$(java -cp "$H2_JAR" org.h2.tools.RunScript -url 'jdbc:h2:mem:v' -script "$script" -showResults -continueOnError 2>&1)
      errors=$(grep -E 'Exception:' <<<"$out" | sed 's/; SQL statement:.*//' | sort -u)
      got=$(grep -oE '^--> [0-9]+\|[0-9]+' <<<"$out" | tail -1 | cut -c5-) ;;
  esac
}

failures=0; passed=0
for f in "$OUT"/*.sql; do
  [[ $f == */h2.sql ]] && continue
  name=$(basename "$f" .sql); d=${name##*.}
  if [ $d = h2 ] && [ -z "$H2_JAR" ]; then echo "-- $name: skipped (no H2 jar; set H2_JAR)"; continue; fi
  if [ $d = sqlite ] && ! command -v sqlite3 >/dev/null; then echo "-- $name: skipped (no sqlite3)"; continue; fi
  run $d
  expected="$(grep -c 'CREATE TABLE' "$f")|$(grep -ci 'FOREIGN KEY' "$f")"
  if [ -z "$errors" ] && [ "$got" = "$expected" ]; then passed=$((passed + 1)); continue; fi
  # MySQL cannot name the unqualified tables a schema-qualified table references (the script says so)
  if grep -q '^-- NOTE: tables in a schema reference' "$f" && [ "${got%|*}" = "${expected%|*}" ]; then
    echo "-- $name: known — cross-schema FK to an unqualified table (got $got, expected $expected)"; passed=$((passed + 1)); continue
  fi
  failures=$((failures + 1))
  echo "!! $name: expected $expected, got ${got:-nothing}"
  [ -n "$errors" ] && sed 's/^/   /' <<<"$errors" | head -8
done
echo "· $passed passed, $failures failed"
[ $failures = 0 ]
