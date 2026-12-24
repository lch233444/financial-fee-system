"""Resolve an explicitly confirmed pair from the active package, never by name."""
from dataclasses import asdict, dataclass
from datetime import date

from sqlalchemy import select

from ..models import (Attachment, BalanceSnapshot, QuarterlySettlement, SettlementAccountLine,
                      SettlementTransfer, TransactionRecord)
from .evidence_integrity import _attachment_problem, snapshot_evidence_problem, transaction_evidence_problem
from .settlement_period import cash_flow_conditions


@dataclass(frozen=True)
class TransferSpec:
    source_id: int
    opening_id: int
    transfer_date: date
    amount_cents: int
    proof_id: int
    confirmed: bool

    @classmethod
    def from_line(cls, line):
        x = line.transfer
        return cls(x.source_id, x.opening_id, x.transfer_date, x.amount_cents, x.proof_id, x.confirmed) if x else None


def transfer_values(db, spec, source, receiver, receiver_opening, start, end, period_start, period_end, exclude_id):
    x = spec.transfer
    if not x.confirmed or x.amount_cents <= 0:
        raise ValueError("请核实转仓原件、金额及全额转仓关系并明确确认")
    if (source.start_date != receiver.start_date or start != max(period_start, source.start_date)
            or source.end_date != x.transfer_date or not start <= x.transfer_date < end or end != period_end):
        raise ValueError("仅支持共同起管、转出日等于停止管理日、承接户管理至自然期末的全额转仓")
    if spec.hwm_override_reason or spec.hwm_override_confirmed:
        raise ValueError("转仓须按两户期初自动合并高水位线，不能覆盖")
    prior = select(SettlementAccountLine.id).join(QuarterlySettlement).where(
        SettlementAccountLine.account_id.in_([source.id, receiver.id]), QuarterlySettlement.status != "VOID")
    used = (select(SettlementTransfer.line_id).join(SettlementAccountLine)
            .join(QuarterlySettlement).where(QuarterlySettlement.status != "VOID",
                                            SettlementTransfer.proof_id == x.proof_id))
    if exclude_id is not None:
        prior = prior.where(QuarterlySettlement.id != exclude_id)
        used = used.where(QuarterlySettlement.id != exclude_id)
    if db.scalar(prior):
        raise ValueError("转仓涉及其他未作废结算，不能覆盖旧高水位线或重复计费")
    if db.scalar(used):
        raise ValueError("转仓凭证已被其他结算使用")
    opening = db.get(BalanceSnapshot, x.opening_id)
    if not opening or opening.account_id != source.id or opening.as_of_date != receiver_opening.as_of_date:
        raise ValueError("必须指定转出户本人的同日真实期初结余")
    proof = db.get(Attachment, x.proof_id)
    problem = _attachment_problem(proof, entity_type="ACCOUNT", entity_id=source.id)
    if problem:
        raise ValueError(f"转出户转移证明无效：{problem}")
    for snap in (opening, receiver_opening):
        problem = snapshot_evidence_problem(db, snap)
        if problem:
            raise ValueError(f"转仓期初凭证无效：{problem}")
    conflict = db.scalar(select(TransactionRecord.id).where(
        TransactionRecord.void_reason.is_(None),
        TransactionRecord.transaction_date == x.transfer_date, TransactionRecord.amount_cents == x.amount_cents,
        ((TransactionRecord.account_id == source.id) & (TransactionRecord.transaction_type == "WITHDRAWAL"))
        | ((TransactionRecord.account_id == receiver.id) &
           TransactionRecord.transaction_type.in_(["CONTRIBUTION", "MONTHLY_CONTRIBUTION"]))))
    if conflict:
        raise ValueError(f"流水 #{conflict} 与内部转仓同日同额且方向相同，请先核对，不能直接重复计入")
    if db.scalar(select(TransactionRecord.id).where(
            *cash_flow_conditions(source.id, x.transfer_date, period_end))):
        raise ValueError("转出户停止管理后仍有有效流水，请先核实")
    contribution = withdrawal = 0
    for t in db.scalars(select(TransactionRecord).where(
            *cash_flow_conditions(source.id, opening.as_of_date, x.transfer_date))):
        problem = transaction_evidence_problem(db, t)
        if problem:
            raise ValueError(f"转出户流水 #{t.id} 凭证无效：{problem}")
        if t.transaction_type == "WITHDRAWAL":
            withdrawal += t.amount_cents
        else:
            contribution += t.amount_cents
    return dict(**asdict(x), source_number=source.account_number, proof_hash=proof.sha256,
                opening_cents=opening.total_balance_cents, contribution_cents=contribution,
                withdrawal_cents=withdrawal)
