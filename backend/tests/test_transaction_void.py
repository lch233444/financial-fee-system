from concurrent.futures import ThreadPoolExecutor

from fastapi.testclient import TestClient
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
import pytest

from app.database import SessionLocal
from app.main import app
from app.models import AuditEvent, TransactionRecord
from test_finance_meeting import transaction_payload
from test_settlement_finalize_integrity import WRITE_HEADERS, _calculate, _master, _snapshot


def settlement_fixture(client, code):
    data = _master(client, code)
    account_id = data["account"]["id"]
    body = transaction_payload(client, account_id, "MONTHLY_CONTRIBUTION")
    response = client.post("/api/transactions", json=body)
    assert response.status_code == 201, response.text
    opening = _snapshot(client, account_id, "2026-01-01", "1000", closing=False)
    closing = _snapshot(client, account_id, "2026-03-31", "1500", closing=True)
    return data, body, response.json()["id"], opening, closing


def test_void_preserves_history_and_proof_but_rejects_old_draft():
    with TestClient(app, headers=WRITE_HEADERS) as client:
        data, body, record_id, opening, closing = settlement_fixture(client, "VCA")
        draft = _calculate(client, data, opening, closing)
        assert draft["contribution"] == "100.00"
        route = f"/api/transactions/{record_id}/void"
        assert client.post(route, json={"reason": " "}).status_code == 422
        with ThreadPoolExecutor(max_workers=2) as workers:
            statuses = sorted(workers.map(lambda _: client.post(route, json={"reason": "重复录入"}).status_code, range(2)))
        assert statuses == [200, 409]
        records = client.get("/api/transactions", params={"account_id": body["account_id"]}).json()
        assert len(records) == 1
        assert records[0]["void_reason"] == "重复录入"
        assert records[0]["amount"] == "100.00"
        assert not records[0]["correction_allowed"] and not records[0]["void_allowed"]
        assert records[0]["attachment_ids"] == body["attachment_ids"]
        proof_id = body["attachment_ids"][0]
        assert client.get(f"/api/attachments/{proof_id}/file").status_code == 200
        assert client.patch(f"/api/transactions/{record_id}", json={**body, "correction_reason": "修改旧流水"}).status_code == 409
        assert client.post("/api/attachments", data={"entity_type":"TRANSACTION","entity_id":record_id},
                           files={"file":("other.png", b"new evidence", "image/png")}).status_code == 409
        assert client.post(f"/api/settlements/{draft['id']}/finalize").status_code == 409
        recalculated = _calculate(client, data, opening, closing)
        assert recalculated["contribution"] == "0.00"
        assert client.post(f"/api/settlements/{recalculated['id']}/finalize").status_code == 200
        with SessionLocal() as db:
            events = db.scalars(select(AuditEvent).where(AuditEvent.action == "TRANSACTION_VOIDED",
                                                        AuditEvent.entity_id == record_id)).all()
            assert len(events) == 1
            assert events[0].details_json["reason"] == "重复录入"
            assert events[0].details_json["attachment_ids"] == [proof_id]
            assert db.get(TransactionRecord, record_id).amount_cents == 10000
            for statement in ("UPDATE transactions SET void_reason=NULL WHERE id=:id", "DELETE FROM transactions WHERE id=:id"):
                with pytest.raises(IntegrityError):
                    db.execute(text(statement), {"id":record_id})
                db.rollback()


def test_locked_transaction_cannot_be_voided():
    with TestClient(app, headers=WRITE_HEADERS) as client:
        data, body, record_id, opening, closing = settlement_fixture(client, "VCL")
        draft = _calculate(client, data, opening, closing)
        assert client.post(f"/api/settlements/{draft['id']}/finalize").status_code == 200
        assert client.post(f"/api/transactions/{record_id}/void", json={"reason":"重复录入"}).status_code == 409
        records = client.get("/api/transactions", params={"account_id":body["account_id"]}).json()
        assert len(records) == 1
        assert not records[0]["void_allowed"]
        assert records[0]["void_reason"] is None
