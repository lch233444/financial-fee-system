"""Review a client's period independently of which settlements are already billable."""
from hashlib import sha256
import json

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session, joinedload, selectinload

from ..models import Client, QuarterlySettlement, SettlementAccountLine, SubAccount
from .settlement_cycle import period_dates, require_period


def invoice_coverage(db: Session, client_id: int, year: int, quarter: int) -> dict:
    connection = db.connection()
    if not connection.connection.driver_connection.in_transaction:
        connection.exec_driver_sql("BEGIN")
    require_period(db, quarter)
    if not db.get(Client, client_id):
        raise HTTPException(404, "客户不存在")
    start, end = period_dates(year, quarter)
    sources, locked, drafts, voided, groups = [], {}, set(), set(), set()
    for item in db.scalars(select(QuarterlySettlement).where(
        QuarterlySettlement.client_id == client_id, QuarterlySettlement.year == year,
        QuarterlySettlement.quarter == quarter,
    ).options(selectinload(QuarterlySettlement.account_lines).joinedload(SettlementAccountLine.transfer))
            .order_by(QuarterlySettlement.id)):
        if item.status == "FINALIZED":
            sources.append(item.id)
        if item.status != "VOID":
            groups.add((item.platform_id, item.fee_plan_id))
        for line in item.account_lines:
            ids = [line.account_id]
            if line.transfer:
                ids.append(line.transfer.source_id)
            for aid in ids:
                if item.status == "FINALIZED":
                    locked[aid] = line
                elif item.status == "DRAFT":
                    drafts.add(aid)
                else:
                    voided.add(aid)
    rows = []
    for a in db.scalars(select(SubAccount).where(
        SubAccount.client_id == client_id, SubAccount.status == "ACTIVE", SubAccount.start_date <= end,
        (SubAccount.end_date.is_(None) | (SubAccount.end_date >= start)),
    ).options(joinedload(SubAccount.platform), joinedload(SubAccount.fee_plan)).order_by(SubAccount.id)):
        first, last = max(start, a.start_date), min(end, a.end_date or end)
        line = locked.get(a.id)
        reason = None
        if line:
            if line.start_date and line.start_date > first:
                reason = f"特殊期初从 {line.start_date} 起算，请复核 {first} 起的前段收益安排"
            elif line.closing_date and line.closing_date < last:
                reason = f"只结算至 {line.closing_date}，请核对后段"
        elif a.id in drafts:
            reason = "结算草稿未锁定"
        elif (a.platform_id, a.fee_plan_id) in groups:
            reason = "同组结算未纳入此账户"
        elif a.id in voided:
            reason = "原结算已作废"
        else:
            reason = "尚未结算"
        rows.append(dict(account_id=a.id, number=a.account_number, platform=a.platform.name if a.platform else "",
                         plan=a.fee_plan.name if a.fee_plan else "", free=bool(a.fee_plan and a.fee_plan.fee_rate_bps == 0),
                         start=str(first), end=str(last), exit=a.end_date == last,
                         settlement_id=line.settlement_id if line else None,
                         transfer=bool(line and line.transfer), reason=reason))
    report = dict(client_id=client_id, year=year, quarter=quarter, source_ids=sources, rows=rows)
    report["revision"] = sha256(json.dumps(report, sort_keys=True).encode()).hexdigest()
    return report


def review_coverage(db, item, payload):
    report = invoice_coverage(db, item.client_id, item.year, item.quarter)
    gaps = [r for r in report["rows"] if r["reason"]]
    # Existing API integrations may omit the review. Never record that as consent.
    if payload.coverage_revision is not None or payload.coverage_confirmed:
        if payload.coverage_revision != report["revision"]:
            raise HTTPException(409, "开票范围已变化，请刷新并重新核对账户覆盖情况")
        if gaps and not payload.coverage_confirmed:
            raise HTTPException(409, "开票范围存在未覆盖账户或期间，请逐项核对并确认是否继续")
    return dict(revision=report["revision"], source_ids=report["source_ids"],
                covered=[r["account_id"] for r in report["rows"] if r["settlement_id"]],
                gaps=[dict(account_id=r["account_id"], reason=r["reason"]) for r in gaps],
                confirmed=bool(gaps and payload.coverage_confirmed), reviewed=bool(payload.coverage_revision))
