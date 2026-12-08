"""SQLite guards for monthly contributions withdrawn from financial calculation."""

TRANSACTION_VOID_REVISION = "b31f7094c806"
FINALIZE_TRIGGER = "trg_settlement_validate_finalize"
VOID_FILTER = "transaction_record.void_reason IS NULL"
CASH_WHERE = "WHERE transaction_record.account_id = line.account_id"
CASH_JOIN = "JOIN transactions AS transaction_record ON transaction_record.account_id = line.account_id"
VOID_TRIGGER_SQL = {
    "trg_voided_transaction_update": """CREATE TRIGGER trg_voided_transaction_update
        BEFORE UPDATE ON transactions WHEN OLD.void_reason IS NOT NULL
        BEGIN SELECT RAISE(ABORT, 'voided_transaction_immutable'); END""",
    "trg_voided_transaction_delete": """CREATE TRIGGER trg_voided_transaction_delete
        BEFORE DELETE ON transactions WHEN OLD.void_reason IS NOT NULL
        BEGIN SELECT RAISE(ABORT, 'voided_transaction_immutable'); END""",
}


def upgrade_finalize(sql: str) -> str:
    if sql.count(CASH_WHERE) != 2 or sql.count(CASH_JOIN) != 1 or VOID_FILTER in sql:
        raise RuntimeError("撤销供款迁移检测到非预期结算保护定义")
    return sql.replace(CASH_WHERE, f"{CASH_WHERE} AND {VOID_FILTER}").replace(
        CASH_JOIN, f"{CASH_JOIN} AND {VOID_FILTER}"
    )


def transaction_void_schema_is_current(connection) -> bool:
    execute = getattr(connection, "exec_driver_sql", None) or connection.execute
    columns = {row[1]: row for row in execute("PRAGMA table_info(transactions)")}
    column = columns.get("void_reason")
    if column is None or column[2].upper() != "VARCHAR(500)" or column[3] or column[4] is not None:
        return False
    triggers = dict(execute("SELECT name,sql FROM sqlite_master WHERE type='trigger'").fetchall())
    normalize = lambda sql: " ".join(sql.casefold().split())
    final = normalize(triggers.get(FINALIZE_TRIGGER, ""))
    return (
        final.count(normalize(f"{CASH_WHERE} AND {VOID_FILTER}")) == 2
        and final.count(normalize(f"{CASH_JOIN} AND {VOID_FILTER}")) == 1
        and all(normalize(triggers.get(name, "")) == normalize(sql) for name, sql in VOID_TRIGGER_SQL.items())
    )
