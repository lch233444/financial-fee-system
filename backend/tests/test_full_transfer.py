"""Synthetic common-start transfers. No production fixtures."""
from io import BytesIO
from contextlib import closing
import sqlite3
import pytest
from openpyxl import load_workbook
from pypdf import PdfReader
from app.services import backup
from test_datasets import workspace, headers
from test_annual_settlement import annual, finalize
from test_invoice_aggregation import _group, _snapshot
from evidence_fixtures import upload_evidence

URL = "/api/settlements"


def cash(client, aid, day, kind, amount):
    result = client.post("/api/transactions", json={"account_id": aid, "transaction_date": day,
        "transaction_type": kind, "amount": amount, "remark": "模拟外部资金", "attachment_ids": [upload_evidence(client, "TRANSACTION")]})
    assert result.status_code == 201, result.text
    return result.json()


def pair(client, data, quarter=0, closing_amount="1700.00"):
    source = data["accounts"][0]["id"]
    first, day, end = ("2026-01-01", "2026-03-03", "2026-03-31") if quarter else (
        "2026-03-12", "2026-08-14", "2026-12-31")
    assert client.patch(f"/api/accounts/{source}", json={"start_date": first, "end_date": day}).status_code == 200
    group = dict(client_id=data["client"]["id"], platform_id=data["platforms"][0]["id"], fee_plan_id=data["plan"]["id"])
    target = client.post("/api/accounts", json=dict(**group, account_number="00123456",
                        start_date=first, status="ACTIVE")).json()["id"]
    x = dict(source_id=source, opening_id=_snapshot(client, source, first, "400.01", closing=False)["id"],
             amount="510.12", transfer_date=day, confirmed=True, proof_id=upload_evidence(client, "ACCOUNT", source))
    line = dict(account_id=target, start_date=first, closing_date=end, transfer=x,
                beginning_snapshot_id=_snapshot(client, target, first, "900.00", closing=False)["id"],
                closing_snapshot_id=_snapshot(client, target, end, closing_amount, closing=True)["id"])
    return dict(**group, year=2026, quarter=quarter, account_lines=[line])


def calc(c, payload):
    res = c.post(URL + "/calculate", json=payload)
    assert res.status_code == 200, res.text
    return res


def test_transfer_single_fee_cash_boundaries_lock_carry_and_reversal(annual):
    c, _, settings, data = annual
    p = pair(c, data)
    line = p["account_lines"][0]
    source, target = line["transfer"]["source_id"], line["account_id"]
    cash(c, source, "2026-03-12", "CONTRIBUTION", "25")
    t = cash(c, source, "2026-06-01", "MONTHLY_CONTRIBUTION", "200")
    assert c.post(f"/api/transactions/{t['id']}/void", json={"reason": "测试撤销"}).status_code == 200
    cash(c, source, "2026-08-14", "CONTRIBUTION", "100")
    cash(c, target, "2026-12-31", "WITHDRAWAL", "50")
    draft = calc(c, p)
    assert calc(c, p).json()["id"] == draft.json()["id"]
    result = finalize(c, draft)
    assert len(result["account_lines"]) == 1
    r = result["account_lines"][0]
    assert r["original_hwm"] == r["beginning"] == "1300.01"
    assert r["net_contribution"] == "50.00" and r["next_hwm"] == "1700.00"
    assert r["service_fee"] == "70.00" and r["transfer"]["amount"] == "510.12"
    assert c.patch(f"/api/accounts/{source}", json={"end_date": None}).status_code == 409
    with closing(sqlite3.connect(settings.database_path)) as db:
        for sql in ("UPDATE settlement_transfers SET amount_cents=1", "DELETE FROM settlement_transfers",
                    "UPDATE transactions SET amount_cents=1 WHERE account_id=? AND void_reason IS NULL",
                    "UPDATE balance_snapshots SET total_balance_cents=1 WHERE account_id=?"):
            with pytest.raises(sqlite3.IntegrityError):
                db.execute(sql, (source,) if "?" in sql else ())
    nxt = dict(p, year=2027, account_lines=[dict(account_id=target,
              closing_snapshot_id=_snapshot(c, target, "2027-12-31", "1900", closing=True)["id"])])
    next_row = finalize(c, calc(c, nxt))
    after = next_row["account_lines"][0]
    assert after["original_hwm"] == "1700.00" and after["previous_line_id"] == r["id"]
    assert after["service_fee"] == "40.00" and not after["transfer"]
    def void(item):
        return c.post(f"{URL}/{item['id']}/void", json={"reason": "合成测试更正"})
    assert void(result).status_code == 409
    assert void(next_row).status_code == void(result).status_code == 200
    replacement = finalize(c, calc(c, p))
    assert replacement["replaces_settlement_id"] == result["id"] and replacement["service_fee"] == "70.00"


def test_transfer_rejections_and_stale_draft(annual):
    c, _, settings, data = annual
    p = pair(c, data)
    line = p["account_lines"][0]
    x = line["transfer"]
    for change in ({"confirmed": False}, {"transfer_date": "2026-08-13"}, {"source_id": line["account_id"]},
                   {"source_id": data["accounts"][1]["id"]}, {"opening_id": line["beginning_snapshot_id"]},
                   {"proof_id": upload_evidence(c, "ACCOUNT", line["account_id"])}, {"amount": "0"},
                   {"amount": "510.123"}, {"partial": True}):
        bad = dict(p, account_lines=[dict(line, transfer={**x, **change})])
        assert c.post(URL + "/calculate", json=bad).status_code in (400, 409, 422), change
    assert c.get(URL).json() == []
    draft = calc(c, p).json()
    lock = f"{URL}/{draft['id']}/finalize"
    assert c.post(URL + "/calculate", json=dict(p, account_lines=[dict(line, transfer=None)])).status_code == 409
    cash(c, x["source_id"], "2026-05-01", "CONTRIBUTION", "100")
    assert c.post(lock).status_code == 409
    calc(c, p)
    cash(c, line["account_id"], x["transfer_date"], "CONTRIBUTION", x["amount"])
    assert c.post(lock).status_code == 409
    assert c.post(URL + "/calculate", json=p).status_code == 409
    assert c.delete(f"{URL}/{draft['id']}").status_code == 200


def test_transfer_quarter_loss_keeps_combined_watermark(workspace):
    c, manager, _ = workspace
    c.headers.update(headers(manager))
    p = pair(c, _group(c, "Transfer"), quarter=1, closing_amount="1100")
    first = finalize(c, calc(c, p))["account_lines"][0]
    assert first["service_fee"] == "0.00" and first["next_hwm"] == "1300.01"
    aid = first["account_id"]
    nxt = dict(p, quarter=2, account_lines=[dict(account_id=aid,
        closing_snapshot_id=_snapshot(c, aid, "2026-06-30", "1250", closing=True)["id"])])
    row = finalize(c, calc(c, nxt))["account_lines"][0]
    assert row["beginning"] == "1100.00" and row["original_hwm"] == "1300.01" and row["service_fee"] == "0.00"


def test_transfer_exports_invoices_and_restored_evidence(annual, tmp_path):
    c, manager, _, data = annual
    p = pair(c, data)
    draft = calc(c, p)
    result = finalize(c, draft)
    check = URL + "/precheck?year=2026&quarter=0"
    rows = [r for r in c.get(check).json()["rows"] if r.get("transfer")]
    assert len(rows) == 2 and all(r["settlement"] == "FINALIZED" and not r["issues"] for r in rows)
    assert rows[0]["closing"] is None
    output = c.post(f"/api/exports/excel?settlement_ids={result['id']}")
    assert output.status_code == 200, output.text
    cells = [c for s in load_workbook(BytesIO(output.content)) for row in s for c in row if "全额内部转仓" in str(c.value)]
    assert len(cells) == 1 and "510.12" in cells[0].value and "00123456" in cells[0].value
    assert cells[0].offset(column=14).value == 80
    pdf = c.post(f"/api/exports/pdf?settlement_id={result['id']}&language=en")
    assert pdf.status_code == 200
    text = "".join(page.extract_text() for page in PdfReader(BytesIO(pdf.content)).pages)
    assert data["accounts"][0]["account_number"] in text and "00123456" in text
    inv = c.post("/api/invoices", json=dict(client_id=p["client_id"], year=2026, quarter=0,
                 payee_company_id=data["company"]["id"])).json()
    assert inv["amount"] == "80.00" and len(inv["account_lines"]) == 1
    assert " -> 00123456" in inv["account_lines"][0]["account_number"]
    issued = c.post(f"/api/invoices/{inv['id']}/issue", json={"issue_date": "2027-01-05"})
    assert issued.status_code == 200, issued.text
    package = backup.create_backup(snapshot_year=2026, snapshot_quarter=0)
    backup.validate_backup(package, tmp_path / "verified")
    with package.open("rb") as stream:
        copy = c.post("/api/datasets/import", data={"name": "Transfer copy"},
                      files={"file": ("sample.zip", stream, "application/zip")})
    assert copy.status_code == 200, copy.text
    assert c.post("/api/datasets/switch", json={"id": copy.json()["id"]}).status_code == 200
    c.headers.update(headers(manager))
    assert [r for r in c.get(check).json()["rows"] if r.get("transfer")] == rows
    assert c.get(URL).json()[0]["account_lines"] == result["account_lines"]
    assert c.get(f"/api/attachments/{p['account_lines'][0]['transfer']['proof_id']}/file").status_code == 200


def test_transfer_proof_on_disk_rechecked_at_lock(annual):
    c, _, settings, data = annual
    p = pair(c, data)
    draft = calc(c, p).json()
    proof = next((settings.data_root / "attachments" / "account").rglob("*.png"))
    proof.write_bytes(b"damaged synthetic evidence")
    result = c.post(f"{URL}/{draft['id']}/finalize")
    assert result.status_code == 409 and "证明" in result.text
    assert c.get(URL).json()[0]["status"] == "DRAFT"


def test_transfer_does_not_offset_unrelated_loss_or_accept_hwm_override(annual):
    c, _, _, data = annual
    p = pair(c, data)
    line = p["account_lines"][0]
    assert c.post(URL + "/calculate", json=dict(p, account_lines=[dict(line, original_hwm="90.00",
        hwm_override_reason="人工覆盖", hwm_override_confirmed=True)])).status_code == 409
    third = c.post("/api/accounts", json={
        "client_id": p["client_id"], "platform_id": p["platform_id"], "fee_plan_id": p["fee_plan_id"],
        "account_number": "SINGLE", "start_date": "2026-03-12", "status": "ACTIVE"}).json()["id"]
    p["account_lines"].append(dict(account_id=third, start_date="2026-03-12",
        beginning_snapshot_id=_snapshot(c, third, "2026-03-12", "1200", closing=False)["id"],
        closing_snapshot_id=_snapshot(c, third, "2026-12-31", "200", closing=True)["id"]))
    result = finalize(c, calc(c, p))
    assert len(result["account_lines"]) == 2
    assert result["service_fee"] == "80.00" and result["next_hwm"] == "2900.00"
    assert sorted(r["service_fee"] for r in result["account_lines"]) == ["0.00", "80.00"]


def test_unlocked_transfer_cannot_be_skipped_or_finalized_twice(annual):
    from concurrent.futures import ThreadPoolExecutor
    c, _, _, data = annual
    p = pair(c, data)
    draft = calc(c, p).json()
    receiver = p["account_lines"][0]["account_id"]
    nxt = dict(p, year=2027, account_lines=[dict(account_id=receiver,
               beginning_snapshot_id=p["account_lines"][0]["closing_snapshot_id"],
               closing_snapshot_id=_snapshot(c, receiver, "2027-12-31", "1900", closing=True)["id"])])
    result = c.post(URL + "/calculate", json=nxt)
    assert result.status_code == 409 and "请先锁定前期转仓" in result.text
    with ThreadPoolExecutor(max_workers=2) as pool:
        calls = [pool.submit(c.post, f"{URL}/{draft['id']}/finalize") for _ in range(2)]
        assert sorted(f.result().status_code for f in calls) == [200, 409]
    assert len(c.get(URL).json()) == 1


def test_transfer_migration_rolls_back_incomplete_guards(tmp_path, monkeypatch):
    from sqlalchemy import event
    from sqlalchemy.engine import Engine
    from alembic import command
    from test_deletion_guard_migration import _settings, _alembic_config, _trigger_sql
    settings = _settings(tmp_path, "rollback", monkeypatch)
    config = _alembic_config(settings)
    command.upgrade(config, backup.TRANSACTION_VOID_REVISION)
    before = _trigger_sql(settings.database_path)

    def fail(conn, cursor, statement, parameters, context, executemany):
        if statement.startswith("CREATE TRIGGER trg_transfer_finalize"):
            raise RuntimeError("synthetic guard failure")

    event.listen(Engine, "before_cursor_execute", fail)
    try:
        with pytest.raises(RuntimeError, match="synthetic guard failure"):
            command.upgrade(config, "head")
    finally:
        event.remove(Engine, "before_cursor_execute", fail)
    assert before == _trigger_sql(settings.database_path)
    with closing(sqlite3.connect(settings.database_path)) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (backup.TRANSACTION_VOID_REVISION,)
        assert not db.execute("SELECT 1 FROM sqlite_master WHERE name='settlement_transfers'").fetchone()
        backup.validate_database_structure(db)
    command.upgrade(config, "head")
    with closing(sqlite3.connect(settings.database_path)) as db:
        db.execute("DROP TRIGGER trg_transfer_cash_update")
        with pytest.raises(ValueError, match="转仓"):
            backup.validate_database_structure(db)
