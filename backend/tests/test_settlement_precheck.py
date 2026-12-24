"""Only synthetic data in an isolated workspace."""
from io import BytesIO
from openpyxl import load_workbook
from test_annual_settlement import annual, calculate, finalize
from test_datasets import workspace, headers
from test_invoice_aggregation import _group, _snapshot
from evidence_fixtures import upload_evidence

URL = "/api/settlements/precheck"


def check(client, year=2026, quarter=0):
    response = client.get(URL, params={"year": year, "quarter": quarter})
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    return response.json()


def kinds(row):
    return {issue["kind"] for issue in row["issues"]}


def test_quarterly_inventory_is_read_only_and_validates_period(workspace):
    client, manager, settings = workspace
    client.headers.update(headers(manager))
    assert check(client, quarter=1)["rows"] == []
    data = _group(client, "Check")
    aid = data["accounts"][0]["id"]
    _snapshot(client, aid, "2025-12-31", "1234.00", closing=False)
    _snapshot(client, aid, "2026-03-31", "1600.00", closing=True)
    before = settings.database_path.stat().st_size
    rows = check(client, quarter=1)["rows"]
    assert rows[0]["issues"] == [] and rows[0]["opening"] == "2025-12-31"
    assert rows[0]["records"][0]["files"][0].startswith("/api/attachments/")
    assert kinds(rows[1]) == {"期初", "期末"}
    assert settings.database_path.stat().st_size == before
    assert client.get("/api/settlements").json() == []
    assert client.get(URL, params={"year": 2026, "quarter": 0}).status_code == 409
    assert client.get(URL, params={"year": 1999, "quarter": 1}).status_code == 422


def test_opening_candidates_exit_transfer_future_and_draft(annual):
    client, _, _, data = annual
    aid = data["accounts"][0]["id"]
    _snapshot(client, aid, "2025-12-31", "1000", closing=False)
    _snapshot(client, aid, "2026-01-01", "1100", closing=False)
    assert client.patch(f"/api/accounts/{aid}", json={"end_date": "2026-08-04"}).status_code == 200
    assert client.post("/api/accounts", json={"client_id": data["client"]["id"], "account_number": "001111",
        "platform_id": data["platforms"][0]["id"], "fee_plan_id": data["plan"]["id"],
        "start_date": "2026-03-30", "status": "ACTIVE"}).status_code == 201
    owner = client.post("/api/clients", json={"name": "Synthetic draft"}).json()
    client.post("/api/accounts", json={"client_id": owner["id"], "account_number": "0001"})
    rows = check(client)["rows"]
    assert rows[0]["exit"] and rows[0]["opening"] is None
    assert {"期初", "退出日", "转仓"} == kinds(rows[0])
    assert "转仓" not in kinds(rows[1]) and "转仓" in kinds(rows[2])
    assert rows[3]["issues"][0]["level"] == "excluded"
    future = check(client, 2199)["rows"][0]["issues"]
    assert len(future) == 2 and all(i["level"] == "future" and not i["request"] for i in future)
    assert client.get(URL, params={"year": 2026, "quarter": 1}).status_code == 409


def test_draft_staleness_same_day_and_void(annual):
    client, _, _, data = annual
    draft, _ = calculate(client, data)
    assert draft.status_code == 200
    assert check(client)["rows"][0]["issues"][0]["level"] == "review"
    assert "承接" in kinds(check(client, 2027)["rows"][0])
    for _ in range(2):
        tx = client.post("/api/transactions", json={"account_id": data["accounts"][0]["id"],
            "transaction_date": "2026-02-01", "amount": "100.00", "transaction_type": "MONTHLY_CONTRIBUTION",
            "attachment_ids": [upload_evidence(client, "TRANSACTION")]})
        assert tx.status_code == 201
    row = check(client)["rows"][0]
    assert kinds(row) == {"资金", "结算", "月供"}
    assert row["issues"][0]["level"] == "block"
    assert client.post(f"/api/transactions/{tx.json()['id']}/void", json={"reason": "重复录入"}).status_code == 200
    row = check(client)["rows"][0]
    assert "资金" not in kinds(row) and "已撤销" in row["records"][-1]["label"]
    assert "1 笔月供" in row["issues"][-1]["message"]


def test_monthly_request_stops_at_today_or_exit(annual, monkeypatch):
    from datetime import date
    from app.services import settlement_precheck

    class Today(date):
        @classmethod
        def today(cls):
            return cls(2026, 11, 15)

    monkeypatch.setattr(settlement_precheck, "date", Today)
    client, _, _, data = annual
    aid = data["accounts"][0]["id"]
    response = client.post("/api/transactions", json={"account_id": aid,
        "transaction_date": "2026-02-03", "amount": "100", "transaction_type": "MONTHLY_CONTRIBUTION",
        "attachment_ids": [upload_evidence(client, "TRANSACTION")]})
    assert response.status_code == 201

    def request():
        return next(i["request"] for i in check(client)["rows"][0]["issues"] if i["kind"] == "月供")

    assert "2026-11-15" in request() and "2026-12-31" not in request()
    assert client.patch(f"/api/accounts/{aid}", json={"end_date": "2026-08-01"}).status_code == 200
    assert "2026-08-01" in request()


def test_carry_gap_finalized_and_preview_integrity(annual):
    client, _, settings, data = annual
    finalize(client, calculate(client, data)[0])
    assert check(client)["rows"][0]["settlement"] == "FINALIZED"
    row = check(client, 2027)["rows"][0]
    assert row["inherited"] and row["opening"] == "2026-12-31"
    assert "承接" in kinds(check(client, 2028)["rows"][0])
    assert "结算" in kinds(check(client, 2025)["rows"][0])
    for file in (settings.data_root / "attachments").rglob("*.png"):
        file.write_bytes(b"synthetic damaged file")
    assert "凭证" in kinds(check(client)["rows"][0])


def test_excel_filter_text_and_changed_report_rejection(annual):
    client, _, _, data = annual
    report = check(client)
    aid = data["accounts"][0]["id"]
    payload = dict(year=2026, quarter=0, revision=report["revision"], accounts={str(aid): "=1+2"})
    response = client.post(URL + "/excel", json=payload)
    assert response.status_code == 200
    sheet = load_workbook(BytesIO(response.content)).active
    assert sheet["A3"].data_type == "s" and sheet["A3"].value == "=1+2"
    assert {r[3].value for r in list(sheet.rows)[2:]} == {data["accounts"][0]["account_number"]}
    assert client.post(URL + "/excel", json={**payload, "accounts": {"9999": "X"}}).status_code == 400
    _snapshot(client, aid, "2025-12-31", "1000", closing=False)
    assert client.post(URL + "/excel", json=payload).status_code == 409
    assert client.get("/api/settlements").json() == []
