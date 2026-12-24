"""One confirmed full transfer per receiving settlement line. No synthetic closing balance."""
TRANSFER_REVISION = "c42a6b7e1400"
FINALIZE = "trg_settlement_validate_finalize"
TABLE = """CREATE TABLE settlement_transfers (
    line_id INTEGER PRIMARY KEY REFERENCES settlement_account_lines(id) ON DELETE CASCADE,
    source_id INTEGER NOT NULL REFERENCES sub_accounts(id) ON DELETE RESTRICT,
    source_number TEXT NOT NULL,
    opening_id INTEGER NOT NULL REFERENCES balance_snapshots(id) ON DELETE RESTRICT,
    opening_cents INTEGER NOT NULL,
    contribution_cents INTEGER NOT NULL,
    withdrawal_cents INTEGER NOT NULL,
    transfer_date DATE NOT NULL,
    amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
    proof_id INTEGER NOT NULL REFERENCES attachments(id) ON DELETE RESTRICT,
    proof_hash TEXT NOT NULL,
    confirmed BOOLEAN NOT NULL CHECK(confirmed = 1)
)"""

# Keep ordinary lines on their original arithmetic. The additional terms are
# independently reconciled to the source ledger in the transfer finalize guard.
EXTENSIONS = {
    "beginning.total_balance_cents != line.beginning_cents":
        "beginning.total_balance_cents + COALESCE((SELECT x.opening_cents FROM settlement_transfers x WHERE x.line_id=line.id),0) != line.beginning_cents",
    **{f"line.{key}_cents IS NOT COALESCE((":
       f"line.{key}_cents IS NOT COALESCE((SELECT x.{key}_cents FROM settlement_transfers x WHERE x.line_id=line.id),0) + COALESCE(("
       for key in ("contribution", "withdrawal")},
}


def upgrade_finalize(sql):
    for old, new in EXTENSIONS.items():
        if sql.count(old) != 1:
            raise RuntimeError("转仓升级前结算保护定义不符")
        sql = sql.replace(old, new)
    return sql


JOIN = """FROM settlement_transfers x
 JOIN settlement_account_lines l ON l.id=x.line_id
 JOIN quarterly_settlements q ON q.id=l.settlement_id"""
FLOW = """t.account_id=x.source_id AND t.void_reason IS NULL
 AND t.transaction_date > b.as_of_date AND t.transaction_date <= x.transfer_date"""
TRANSFER_TRIGGERS = {
    "trg_transfer_insert": f"""CREATE TRIGGER trg_transfer_insert BEFORE INSERT ON settlement_transfers
    BEGIN
      SELECT RAISE(ABORT,'transfer_requires_draft') WHERE NOT EXISTS (
        SELECT 1 FROM settlement_account_lines l JOIN quarterly_settlements q ON q.id=l.settlement_id
        WHERE l.id=NEW.line_id AND q.status='DRAFT' AND l.account_id!=NEW.source_id);
      SELECT RAISE(ABORT,'transfer_duplicate') WHERE EXISTS (
        SELECT 1 {JOIN} WHERE q.status!='VOID' AND
        (x.source_id=NEW.source_id OR x.proof_id=NEW.proof_id OR x.line_id=NEW.line_id))
        OR EXISTS (SELECT 1 FROM settlement_account_lines a JOIN quarterly_settlements s ON s.id=a.settlement_id
                   WHERE a.account_id=NEW.source_id AND s.status!='VOID');
    END""",
    "trg_transfer_update": """CREATE TRIGGER trg_transfer_update BEFORE UPDATE ON settlement_transfers
    BEGIN SELECT RAISE(ABORT,'transfer_immutable'); END""",
    "trg_transfer_delete": f"""CREATE TRIGGER trg_transfer_delete BEFORE DELETE ON settlement_transfers
    WHEN EXISTS (SELECT 1 {JOIN} WHERE x.line_id=OLD.line_id AND q.status!='DRAFT')
    BEGIN SELECT RAISE(ABORT,'transfer_locked'); END""",
    "trg_transfer_finalize": f"""CREATE TRIGGER trg_transfer_finalize BEFORE UPDATE OF status ON quarterly_settlements
    WHEN NEW.status='FINALIZED' AND OLD.status='DRAFT'
    BEGIN
      SELECT RAISE(ABORT,'transfer_previous_draft') WHERE EXISTS (
        SELECT 1 {JOIN} JOIN settlement_account_lines a ON a.account_id=l.account_id
        WHERE a.settlement_id=NEW.id AND q.status='DRAFT' AND q.year*4+q.quarter < NEW.year*4+NEW.quarter);
      SELECT RAISE(ABORT,'transfer_source_already_settled') WHERE EXISTS (
        SELECT 1 {JOIN} JOIN settlement_account_lines a ON a.account_id=x.source_id
        JOIN quarterly_settlements s ON s.id=a.settlement_id
        WHERE q.status!='VOID' AND s.status!='VOID' AND (s.id=NEW.id OR q.id=NEW.id));
      SELECT RAISE(ABORT,'transfer_invalid') WHERE EXISTS (
        SELECT 1 {JOIN}
        JOIN sub_accounts a ON a.id=x.source_id JOIN sub_accounts r ON r.id=l.account_id
        JOIN balance_snapshots b ON b.id=x.opening_id JOIN balance_snapshots rb ON rb.id=l.beginning_snapshot_id
        JOIN attachments p ON p.id=x.proof_id
        WHERE q.id=NEW.id AND (
          a.status!='ACTIVE' OR a.account_number IS NOT x.source_number OR a.client_id IS NOT NEW.client_id
          OR a.platform_id IS NOT NEW.platform_id OR a.fee_plan_id IS NOT NEW.fee_plan_id
          OR a.start_date IS NOT r.start_date OR a.end_date IS NOT x.transfer_date
          OR x.transfer_date<l.start_date OR x.transfer_date>=l.closing_date
          OR l.start_date != max(a.start_date,printf('%04d-%s',NEW.year,CASE NEW.quarter
            WHEN 2 THEN '04-01' WHEN 3 THEN '07-01' WHEN 4 THEN '10-01' ELSE '01-01' END))
          OR l.closing_date != printf('%04d-%s',NEW.year,CASE NEW.quarter
            WHEN 1 THEN '03-31' WHEN 2 THEN '06-30' WHEN 3 THEN '09-30' ELSE '12-31' END)
          OR l.previous_line_id IS NOT NULL OR l.original_hwm_cents IS NOT l.beginning_cents
          OR l.hwm_override_confirmed!=0 OR l.hwm_override_reason IS NOT NULL
          OR b.account_id IS NOT a.id OR b.total_balance_cents IS NOT x.opening_cents
          OR b.as_of_date IS NOT rb.as_of_date OR p.entity_type!='ACCOUNT' OR p.entity_id IS NOT a.id
          OR EXISTS (SELECT 1 FROM transactions t WHERE t.void_reason IS NULL AND t.account_id=a.id
                     AND t.transaction_date>x.transfer_date AND t.transaction_date<=l.closing_date)
          OR p.sha256 IS NOT x.proof_hash OR p.superseded!=0
          OR (b.statement_import_id IS NULL AND NOT EXISTS (SELECT 1 FROM attachments e
              WHERE e.entity_type='SNAPSHOT' AND e.entity_id=b.id AND e.superseded=0))
          OR (b.statement_import_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM statement_imports i
              WHERE i.id=b.statement_import_id AND i.confirmed_snapshot_id=b.id
              AND i.confirmed_account_id=a.id AND i.status='CONFIRMED'))
          OR EXISTS (SELECT 1 FROM transactions t WHERE {FLOW} AND NOT EXISTS (
              SELECT 1 FROM attachments e WHERE e.entity_type='TRANSACTION' AND e.entity_id=t.id AND e.superseded=0))
          OR x.contribution_cents IS NOT COALESCE((SELECT SUM(t.amount_cents) FROM transactions t
              WHERE {FLOW} AND t.transaction_type IN ('CONTRIBUTION','MONTHLY_CONTRIBUTION')),0)
          OR x.withdrawal_cents IS NOT COALESCE((SELECT SUM(t.amount_cents) FROM transactions t
              WHERE {FLOW} AND t.transaction_type='WITHDRAWAL'),0)
          OR EXISTS (SELECT 1 FROM transactions t WHERE t.void_reason IS NULL AND
              t.transaction_date=x.transfer_date AND t.amount_cents=x.amount_cents AND
              ((t.account_id=a.id AND t.transaction_type='WITHDRAWAL') OR
               (t.account_id=r.id AND t.transaction_type IN ('CONTRIBUTION','MONTHLY_CONTRIBUTION'))))
        ));
    END""",
}

# Apply the same frozen-period protection to the second account and its evidence.
for action in ("INSERT", "UPDATE", "DELETE"):
    name = "trg_transfer_cash_" + action.lower()
    targets = {"INSERT": ["NEW"], "UPDATE": ["NEW", "OLD"], "DELETE": ["OLD"]}[action]
    matches = " OR ".join(f"({v}.account_id=x.source_id AND {v}.transaction_date BETWEEN l.start_date AND x.transfer_date)" for v in targets)
    TRANSFER_TRIGGERS[name] = f"""CREATE TRIGGER {name} BEFORE {action} ON transactions
        WHEN EXISTS (SELECT 1 {JOIN} WHERE q.status='FINALIZED' AND ({matches}))
        BEGIN SELECT RAISE(ABORT,'transfer_cash_locked'); END"""

for table, condition in {
    "balance_snapshots": "OLD.id=x.opening_id",
    "statement_imports": "OLD.id=b.statement_import_id",
    "attachments": f"""OLD.id=x.proof_id OR (OLD.entity_type='SNAPSHOT' AND OLD.entity_id=b.id)
        OR (OLD.entity_type='TRANSACTION' AND EXISTS (SELECT 1 FROM transactions t WHERE t.id=OLD.entity_id AND {FLOW}))""",
}.items():
    for action in ("UPDATE", "DELETE"):
        name = f"trg_transfer_{table}_{action.lower()}"
        TRANSFER_TRIGGERS[name] = f"""CREATE TRIGGER {name} BEFORE {action} ON {table}
            WHEN EXISTS (SELECT 1 {JOIN} JOIN balance_snapshots b ON b.id=x.opening_id
                WHERE q.status='FINALIZED' AND ({condition}))
            BEGIN SELECT RAISE(ABORT,'transfer_evidence_locked'); END"""

TRANSFER_TRIGGERS["trg_transfer_source_lock"] = f"""CREATE TRIGGER trg_transfer_source_lock
    BEFORE UPDATE OF client_id,platform_id,fee_plan_id,start_date,end_date,account_number,status ON sub_accounts
    WHEN EXISTS (SELECT 1 {JOIN} WHERE q.status!='VOID' AND x.source_id=OLD.id)
    AND (NEW.client_id IS NOT OLD.client_id OR NEW.platform_id IS NOT OLD.platform_id
      OR NEW.fee_plan_id IS NOT OLD.fee_plan_id OR NEW.start_date IS NOT OLD.start_date
      OR NEW.end_date IS NOT OLD.end_date OR NEW.account_number IS NOT OLD.account_number OR NEW.status IS NOT OLD.status)
    BEGIN SELECT RAISE(ABORT,'transfer_account_locked'); END"""


def transfer_schema_is_current(connection):
    execute = getattr(connection, "exec_driver_sql", None) or connection.execute
    definitions = dict(execute("SELECT name,sql FROM sqlite_master WHERE type IN ('table','trigger')").fetchall())
    normalize = lambda sql: " ".join(sql.split())
    return (all(normalize(definitions.get(name, "")) == normalize(sql)
                for name, sql in {"settlement_transfers": TABLE, **TRANSFER_TRIGGERS}.items())
            and all(normalize(definitions.get(FINALIZE, "")).count(normalize(term)) == 1
                    for term in EXTENSIONS.values()))
