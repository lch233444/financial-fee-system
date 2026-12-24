from __future__ import annotations

from datetime import date

from sqlalchemy.orm import Session, object_session

from .config import get_settings
from .money import money_string
from .models import Invoice, InvoiceCorrection, QuarterlySettlement
from .services.evidence_counts import snapshot_evidence_counts
from .services.invoice_recovery import validated_recovery_archives


def _optional_money(value: int | None) -> str | None:
    return None if value is None else money_string(value)


def settlement_dict(
    item: QuarterlySettlement, *, db: Session | None = None,
    evidence_counts: dict[int, int] | None = None,
) -> dict:
    if evidence_counts is None and db is not None:
        evidence_counts = snapshot_evidence_counts(db, (
            snapshot_id for line in item.account_lines
            for snapshot_id in (line.beginning_snapshot_id, line.closing_snapshot_id)
        ))

    def evidence_count(snapshot_id: int | None) -> int | None:
        if evidence_counts is None or snapshot_id is None:
            return None
        return evidence_counts.get(snapshot_id, 0)

    return {
        "id": item.id,
        "client_id": item.client_id,
        "client_name": item.client.name if item.client else None,
        "company_id": item.company_id,
        "company_name": item.company.name if item.company else None,
        "fc_id": item.fc_id,
        "fc_name": item.fc.name if item.fc else None,
        "previous_settlement_id": item.previous_settlement_id,
        "version_no": item.version_no,
        "replaces_settlement_id": item.replaces_settlement_id,
        "platform_id": item.platform_id,
        "platform_name": item.platform.name if item.platform else None,
        "fee_plan_id": item.fee_plan_id,
        "fee_plan_name": item.fee_plan.name if item.fee_plan else None,
        "year": item.year,
        "quarter": item.quarter,
        "period_type": item.period_type,
        "start_date": item.start_date.isoformat(),
        "closing_date": item.closing_date.isoformat(),
        "days": item.days,
        "beginning": money_string(item.beginning_cents),
        "contribution": money_string(item.contribution_cents),
        "withdrawal": money_string(item.withdrawal_cents),
        "net_contribution": money_string(item.net_contribution_cents),
        "closing": money_string(item.closing_cents),
        "gain_loss": money_string(item.gain_loss_cents),
        "period_rate": None if item.period_rate_ppm is None else item.period_rate_ppm / 1_000_000,
        "original_hwm": money_string(item.original_hwm_cents),
        "adjusted_hwm": money_string(item.adjusted_hwm_cents),
        "watermark_difference": money_string(item.watermark_difference_cents),
        "chargeable_above_hwm": money_string(item.chargeable_above_hwm_cents),
        "service_fee": money_string(item.service_fee_cents),
        "next_hwm": money_string(item.next_hwm_cents),
        "fee_rate": item.fee_rate_bps / 10_000,
        "formula_version": item.formula_version,
        "calculation_mode": item.calculation_mode,
        "status": item.status,
        "void_reason": item.void_reason,
        "account_lines": [
            {
                "id": line.id,
                "account_id": line.account_id,
                "account_number": line.account.account_number if line.account else None,
                "transfer": {
                    "source_id": line.transfer.source_id, "source_number": line.transfer.source_number,
                    "opening_id": line.transfer.opening_id, "opening": money_string(line.transfer.opening_cents),
                    "contribution": money_string(line.transfer.contribution_cents),
                    "withdrawal": money_string(line.transfer.withdrawal_cents),
                    "transfer_date": line.transfer.transfer_date.isoformat(),
                    "amount": money_string(line.transfer.amount_cents), "proof_id": line.transfer.proof_id,
                    "confirmed": line.transfer.confirmed,
                } if line.transfer else None,
                "scheme_name": line.account.scheme_name if line.account else None,
                "previous_line_id": line.previous_line_id,
                "start_date": line.start_date.isoformat(),
                "closing_date": line.closing_date.isoformat(),
                "days": line.days,
                "beginning_snapshot_id": line.beginning_snapshot_id,
                "beginning": money_string(line.beginning_cents),
                "contribution": _optional_money(line.contribution_cents),
                "withdrawal": _optional_money(line.withdrawal_cents),
                "net_contribution": _optional_money(line.net_contribution_cents),
                "closing": money_string(line.closing_cents),
                "gain_loss": _optional_money(line.gain_loss_cents),
                "period_rate": None if line.period_rate_ppm is None else line.period_rate_ppm / 1_000_000,
                "original_hwm": _optional_money(line.original_hwm_cents),
                "hwm_source_type": line.hwm_source_type,
                "hwm_override_reason": line.hwm_override_reason,
                "hwm_override_confirmed": line.hwm_override_confirmed,
                "adjusted_hwm": _optional_money(line.adjusted_hwm_cents),
                "watermark_difference": _optional_money(line.watermark_difference_cents),
                "chargeable_above_hwm": _optional_money(line.chargeable_above_hwm_cents),
                "service_fee": _optional_money(line.service_fee_cents),
                "next_hwm": _optional_money(line.next_hwm_cents),
                "closing_snapshot_id": line.closing_snapshot_id,
                "beginning_evidence_count": evidence_count(line.beginning_snapshot_id),
                "closing_evidence_count": evidence_count(line.closing_snapshot_id),
                "remark": line.remark,
            }
            for line in item.account_lines
        ],
    }


def invoice_accounting_cents(item: Invoice) -> tuple[int, int, int]:
    """Return net cash allocation, company adjustment, and outstanding cents."""

    paid_cents = sum(
        allocation.amount_cents if allocation.entry_type == "APPLY" else -allocation.amount_cents
        for allocation in item.payment_allocations
        if _allocation_is_effective(allocation)
    )
    adjustment_cents = sum(
        adjustment.amount_cents
        for adjustment in item.adjustments
        if _adjustment_is_effective(adjustment)
    )
    outstanding_cents = max(item.amount_cents - paid_cents - adjustment_cents, 0)
    return paid_cents, adjustment_cents, outstanding_cents


def _allocation_is_effective(allocation) -> bool:
    # Opening a correction immediately reverses the original allocation.  New
    # APPLY rows are only accounting-effective when that correction completes;
    # this keeps an OPEN replacement financially blank even if a direct SQL
    # writer commits pending rows between the two lifecycle transitions.
    return (
        allocation.entry_type == "REVERSAL"
        or allocation.correction_id is None
        or (allocation.correction is not None and allocation.correction.status == "COMPLETED")
    )


def _adjustment_is_effective(adjustment) -> bool:
    # Ordinary adjustments are atomically generated from Payment and have no
    # correction_id.  Correction adjustments become visible only with the
    # OPEN -> COMPLETED transition.
    return adjustment.correction_id is None or (
        adjustment.correction is not None and adjustment.correction.status == "COMPLETED"
    )


def _active_payment_allocations(item: Invoice) -> list:
    reversed_ids = {
        allocation.reverses_allocation_id
        for allocation in item.payment_allocations
        if allocation.entry_type == "REVERSAL" and _allocation_is_effective(allocation)
    }
    return [
        allocation
        for allocation in item.payment_allocations
        if allocation.entry_type == "APPLY"
        and _allocation_is_effective(allocation)
        and allocation.id not in reversed_ids
    ]


def invoice_payment_status(item: Invoice, today: date | None = None) -> str:
    _ = today  # Kept for callers from earlier versions; overdue is now a separate flag.
    if item.amount_cents == 0:
        return "NOT_REQUIRED"
    _, _, outstanding_cents = invoice_accounting_cents(item)
    return "PAID" if outstanding_cents == 0 else "UNPAID"


def invoice_is_overdue(item: Invoice, today: date | None = None) -> bool:
    today = today or date.today()
    return (
        item.lifecycle_status == "ISSUED"
        and invoice_payment_status(item) == "UNPAID"
        and item.due_date is not None
        and item.due_date < today
    )


def invoice_dict(item: Invoice) -> dict:
    paid_cents, adjustment_cents, outstanding_cents = invoice_accounting_cents(item)
    active_allocations = _active_payment_allocations(item)
    allocated_by_payment: dict[int, int] = {}
    displayed_payments = {payment.id: payment for payment in item.payments}
    for allocation in active_allocations:
        allocated_by_payment[allocation.payment_id] = (
            allocated_by_payment.get(allocation.payment_id, 0) + allocation.amount_cents
        )
        displayed_payments[allocation.payment_id] = allocation.payment
    sources = sorted(item.sources, key=lambda source: (source.settlement_id, source.id))
    lines = sorted(item.lines, key=lambda line: (line.display_order, line.id))
    latest_attempt = max(item.issue_attempts, key=lambda attempt: attempt.id, default=None)
    issue_recovery = None
    if item.lifecycle_status == "ISSUING":
        settings = get_settings()
        pdf_root = settings.data_root / "output" / "pdf"
        try:
            validated_recovery_archives(item, pdf_root, object_session(item))
            files_complete = True
        except ValueError:
            files_complete = False
        issue_recovery = {
            "files_complete": files_complete,
            "can_complete": files_complete,
            "can_return_to_draft": True,
            "invoice_number": item.invoice_number,
            "attempt_id": latest_attempt.id if latest_attempt else None,
            "attempt_status": latest_attempt.status if latest_attempt else None,
        }
    return {
        "id": item.id,
        "settlement_id": item.settlement_id,
        "settlement_ids": [source.settlement_id for source in sources],
        "client_id": item.client_id,
        "client_name": item.client.name if item.client else None,
        "year": item.year,
        "quarter": item.quarter,
        "period_type": item.period_type,
        "fee_plan_id": item.fee_plan_id,
        "fee_plan_name": " / ".join(dict.fromkeys(
            source.settlement.fee_plan.name for source in sources
            if source.settlement and source.settlement.fee_plan
        )) or (item.fee_plan.name if item.fee_plan else None),
        "fee_plan_ids": sorted({source.settlement.fee_plan_id for source in sources if source.settlement}),
        "source_count": len(sources),
        "account_lines": [
            {
                "id": line.id,
                "settlement_id": line.source_settlement_id,
                "platform_name": line.platform_name_snapshot,
                "fee_plan_id": line.source_settlement.fee_plan_id,
                "fee_plan_name": line.source_settlement.fee_plan.name,
                "fee_rate_percent": line.source_settlement.fee_rate_bps / 100,
                "account_number": line.account_number_snapshot,
                "scheme_name": (
                    line.source_account_line.account.scheme_name
                    if line.source_account_line and line.source_account_line.account
                    else None
                ),
                "start_date": line.start_date.isoformat() if line.start_date else None,
                "closing_date": line.closing_date.isoformat() if line.closing_date else None,
                "service_fee": money_string(line.service_fee_cents),
            }
            for line in lines
        ],
        "invoice_number": item.invoice_number,
        "lifecycle_status": item.lifecycle_status,
        "payment_status": invoice_payment_status(item),
        "is_overdue": invoice_is_overdue(item),
        "issue_date": item.issue_date.isoformat() if item.issue_date else None,
        "due_date": item.due_date.isoformat() if item.due_date else None,
        "amount": money_string(item.amount_cents),
        "paid_amount": money_string(paid_cents),
        "adjustment_amount": money_string(adjustment_cents),
        "outstanding_amount": money_string(outstanding_cents),
        "language": item.language,
        "company_name": item.receiving_company.name if item.receiving_company else None,
        "payee_company_id": item.receiving_company_id,
        "can_correct_company": (item.lifecycle_status == "ISSUED" and not item.payments
                                and not item.payment_allocations and not item.adjustments
                                and item.original_correction is None),
        "fc_name": item.fc.name if item.fc else None,
        "fc_id": item.fc_id,
        "issue_recovery": issue_recovery,
        "last_issue_status": latest_attempt.status if latest_attempt else None,
        "replacement_invoice_id": item.original_correction.replacement_invoice_id if item.original_correction else None,
        "original_invoice_id": item.replacement_correction.original_invoice_id if item.replacement_correction else None,
        "void_reason": item.void_reason,
        "adjustments": [
            {"id": adjustment.id, "amount": money_string(adjustment.amount_cents),
             "reason": adjustment.reason}
            for adjustment in item.adjustments
            if _adjustment_is_effective(adjustment)
        ],
        "payments": [
            {
                "id": payment.id,
                "payment_date": payment.payment_date.isoformat(),
                "amount": money_string(allocated_by_payment.get(payment.id, 0)),
                "method": payment.method,
                "proof_attachment_id": payment.proof_attachment_id,
                "original_invoice_id": payment.invoice_id,
                "original_amount": money_string(payment.amount_cents),
                "remark": payment.remark,
            }
            for payment in sorted(displayed_payments.values(), key=lambda payment: payment.id)
        ],
    }


def invoice_correction_dict(item: InvoiceCorrection) -> dict:
    original = item.original_invoice
    replacement = item.replacement_invoice
    reversible_by_payment: dict[int, int] = {}
    correction_payments = {}
    for allocation in item.allocations:
        if allocation.entry_type != "REVERSAL":
            continue
        reversible_by_payment[allocation.payment_id] = (
            reversible_by_payment.get(allocation.payment_id, 0) + allocation.amount_cents
        )
        correction_payments[allocation.payment_id] = allocation.payment
    return {
        "id": item.id,
        "target_company_id": item.target_company_id,
        "target_company_name": item.target_company.name if item.target_company else None,
        "recalculate_settlements": item.requires_recalculation,
        "revision_no": item.revision_no,
        "can_amend": item.status == "OPEN" and item.replacement_invoice_id is None
        and not (original.payments or original.payment_allocations or original.adjustments
                 or item.allocations or item.refunds or item.adjustments),
        "original_company_name": original.receiving_company.name,
        "status": item.status,
        "reason": item.reason,
        "opened_at": item.opened_at.isoformat(),
        "completed_at": item.completed_at.isoformat() if item.completed_at else None,
        "original_invoice": {
            "id": original.id,
            "invoice_number": original.invoice_number,
            "lifecycle_status": original.lifecycle_status,
            "amount": money_string(original.amount_cents),
        },
        "replacement_invoice": (
            {
                "id": replacement.id,
                "invoice_number": replacement.invoice_number,
                "lifecycle_status": replacement.lifecycle_status,
                "amount": money_string(replacement.amount_cents),
            }
            if replacement
            else None
        ),
        "payments": [
            {
                "id": payment.id,
                "payment_date": payment.payment_date.isoformat(),
                "amount": money_string(reversible_by_payment[payment.id]),
                "method": payment.method,
                "proof_attachment_id": payment.proof_attachment_id,
            }
            for payment in sorted(correction_payments.values(), key=lambda payment: payment.id)
        ],
        "allocations": [
            {
                "id": allocation.id,
                "payment_id": allocation.payment_id,
                "invoice_id": allocation.invoice_id,
                "amount": money_string(allocation.amount_cents),
                "entry_type": allocation.entry_type,
                "reverses_allocation_id": allocation.reverses_allocation_id,
            }
            for allocation in sorted(item.allocations, key=lambda allocation: allocation.id)
            if allocation.entry_type == "REVERSAL" or item.status == "COMPLETED"
        ],
        "refunds": [
            {
                "id": refund.id,
                "payment_id": refund.payment_id,
                "refund_date": refund.refund_date.isoformat(),
                "amount": money_string(refund.amount_cents),
                "method": refund.method,
                "reason": refund.reason,
                "proof_attachment_id": refund.proof_attachment_id,
            }
            for refund in sorted(item.refunds, key=lambda refund: refund.id)
            if item.status == "COMPLETED"
        ],
        "adjustments": [
            {
                "id": adjustment.id,
                "invoice_id": adjustment.invoice_id,
                "adjustment_type": adjustment.adjustment_type,
                "amount": money_string(adjustment.amount_cents),
                "reason": adjustment.reason,
            }
            for adjustment in sorted(item.adjustments, key=lambda adjustment: adjustment.id)
            if item.status == "COMPLETED"
        ],
    }
