#!/usr/bin/env bash
# scripts/db-grants.sh
#
# One-off, idempotent. Runs in the db-grants container AFTER migrations, as MySQL root.
# Creates/updates two least-privilege accounts with PER-TABLE grants (never db.*):
#   - runtime account (DB_USER):  SELECT/INSERT/UPDATE/DELETE on every table, but only
#                                 SELECT+INSERT on APPEND_ONLY_TABLES, SELECT on SequelizeMeta
#   - backup account:             SELECT, SHOW VIEW, TRIGGER, EVENT (enough for mysqldump
#                                 --single-transaction --no-tablespaces; if --routines fails,
#                                 add GRANT SHOW_ROUTINE ON *.* after reviewing the need)
# Re-running it picks up tables created by later migrations and rotates passwords.
# Never prints passwords. Passwords must be 24+ chars of [A-Za-z0-9_-].

set -euo pipefail

MYSQL_HOST="${MYSQL_HOST:-mysql}"
ACCOUNT_HOST="${ACCOUNT_HOST:-172.28.0.%}"
APPEND_ONLY_TABLES="${APPEND_ONLY_TABLES:-CustomerCreditLedgerEntries}"

: "${DB_NAME:?DB_NAME required}"
: "${DB_USER:?DB_USER required}"
: "${DB_PASSWORD:?DB_PASSWORD required}"
: "${DB_MIGRATION_USER:?DB_MIGRATION_USER required}"
: "${BACKUP_DB_USER:?BACKUP_DB_USER required}"
: "${BACKUP_DB_PASSWORD:?BACKUP_DB_PASSWORD required}"
: "${DB_ROOT_PASSWORD:?DB_ROOT_PASSWORD required}"

ident='^[A-Za-z0-9_]+$'
pwre='^[A-Za-z0-9_-]{24,}$'
for v in "$DB_NAME" "$DB_USER" "$BACKUP_DB_USER" "$DB_MIGRATION_USER"; do
  [[ "$v" =~ $ident ]] || { echo "ERROR: identifiers may only contain A-Za-z0-9_" >&2; exit 1; }
done
for v in "$DB_PASSWORD" "$BACKUP_DB_PASSWORD"; do
  [[ "$v" =~ $pwre ]] || { echo "ERROR: passwords must be >= 24 chars of [A-Za-z0-9_-]" >&2; exit 1; }
done
if [[ "$DB_USER" == "$BACKUP_DB_USER" || "$DB_USER" == "$DB_MIGRATION_USER" || "$BACKUP_DB_USER" == "$DB_MIGRATION_USER" || "$DB_USER" == "root" ]]; then
  echo "ERROR: runtime, backup and migration accounts must be three different non-root users" >&2
  exit 1
fi

root_sql() { MYSQL_PWD="$DB_ROOT_PASSWORD" mysql -h "$MYSQL_HOST" -u root --batch --skip-column-names "$@"; }

SQLFILE="$(mktemp)"
trap 'rm -f "$SQLFILE"' EXIT
chmod 600 "$SQLFILE"

mapfile -t TABLES < <(root_sql -e "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA='${DB_NAME}' AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME")
if [[ ${#TABLES[@]} -eq 0 ]]; then
  echo "ERROR: no tables found in ${DB_NAME}. Run migrations first." >&2
  exit 1
fi

is_append_only() { [[ " ${APPEND_ONLY_TABLES} " == *" $1 "* ]]; }

{
  # --- runtime account ---
  echo "CREATE USER IF NOT EXISTS '${DB_USER}'@'${ACCOUNT_HOST}' IDENTIFIED BY '${DB_PASSWORD}';"
  echo "ALTER USER '${DB_USER}'@'${ACCOUNT_HOST}' IDENTIFIED BY '${DB_PASSWORD}';"
  echo "REVOKE ALL PRIVILEGES, GRANT OPTION FROM '${DB_USER}'@'${ACCOUNT_HOST}';"
  for t in "${TABLES[@]}"; do
    if [[ "$t" == "SequelizeMeta" ]]; then
      echo "GRANT SELECT ON \`${DB_NAME}\`.\`${t}\` TO '${DB_USER}'@'${ACCOUNT_HOST}';"
    elif is_append_only "$t"; then
      echo "GRANT SELECT, INSERT ON \`${DB_NAME}\`.\`${t}\` TO '${DB_USER}'@'${ACCOUNT_HOST}';"
    else
      echo "GRANT SELECT, INSERT, UPDATE, DELETE ON \`${DB_NAME}\`.\`${t}\` TO '${DB_USER}'@'${ACCOUNT_HOST}';"
    fi
  done
  # --- backup account ---
  echo "CREATE USER IF NOT EXISTS '${BACKUP_DB_USER}'@'${ACCOUNT_HOST}' IDENTIFIED BY '${BACKUP_DB_PASSWORD}';"
  echo "ALTER USER '${BACKUP_DB_USER}'@'${ACCOUNT_HOST}' IDENTIFIED BY '${BACKUP_DB_PASSWORD}';"
  echo "REVOKE ALL PRIVILEGES, GRANT OPTION FROM '${BACKUP_DB_USER}'@'${ACCOUNT_HOST}';"
  echo "GRANT SELECT, SHOW VIEW, TRIGGER, EVENT ON \`${DB_NAME}\`.* TO '${BACKUP_DB_USER}'@'${ACCOUNT_HOST}';"
  echo "FLUSH PRIVILEGES;"
} > "$SQLFILE"

root_sql < "$SQLFILE"
echo "Applied grants for ${#TABLES[@]} tables (runtime user: ${DB_USER}, backup user: ${BACKUP_DB_USER}, host pattern: ${ACCOUNT_HOST})."

# ------------------------------- verification -------------------------------
fail=0

# 1. runtime account can read every table
for t in "${TABLES[@]}"; do
  if ! MYSQL_PWD="$DB_PASSWORD" mysql -h "$MYSQL_HOST" -u "$DB_USER" -D "$DB_NAME" --batch --skip-column-names \
        -e "SELECT 1 FROM \`${t}\` LIMIT 1" >/dev/null 2>&1; then
    echo "VERIFY FAIL: runtime account cannot SELECT from ${t}" >&2
    fail=1
  fi
done

# 2. runtime grants contain no schema-wide or global privileges, and append-only tables are SELECT+INSERT only
GRANTS="$(root_sql -e "SHOW GRANTS FOR '${DB_USER}'@'${ACCOUNT_HOST}'")"
if grep -F "ON \`${DB_NAME}\`.*" <<<"$GRANTS" >/dev/null; then
  echo "VERIFY FAIL: runtime account has a schema-wide grant" >&2; fail=1
fi
if grep -E "ON \*\.\*" <<<"$GRANTS" | grep -vE "GRANT USAGE ON \*\.\*" >/dev/null; then
  echo "VERIFY FAIL: runtime account has a global grant" >&2; fail=1
fi
for t in $APPEND_ONLY_TABLES; do
  if grep -F "ON \`${DB_NAME}\`.\`${t}\`" <<<"$GRANTS" | grep -qE "UPDATE|DELETE"; then
    echo "VERIFY FAIL: runtime account can UPDATE/DELETE ${t}" >&2; fail=1
  fi
done

# 3. backup account is read-only
BGRANTS="$(root_sql -e "SHOW GRANTS FOR '${BACKUP_DB_USER}'@'${ACCOUNT_HOST}'")"
if grep -E "INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ALL PRIVILEGES" <<<"$BGRANTS" | grep -vE "GRANT USAGE" >/dev/null; then
  echo "VERIFY FAIL: backup account has write/DDL privileges" >&2; fail=1
fi

if [[ $fail -ne 0 ]]; then
  echo "db-grants: verification FAILED" >&2
  exit 1
fi
echo "db-grants: verification passed (every table readable by runtime account; append-only tables protected; backup account read-only)."
