"""Read-only period inventory. No calculation is posted and no approval is inferred."""
from collections import Counter, defaultdict
from datetime import date, timedelta
from hashlib import sha256
import json

from sqlalchemy import func, select
from sqlalchemy.orm import Session, joinedload, selectinload

from ..models import Attachment, BalanceSnapshot, QuarterlySettlement, SubAccount, TransactionRecord
from ..money import money_string
from .datasets import get_datasets
from .evidence_integrity import snapshot_evidence_problem, transaction_evidence_problem
from .settlement_current import (
    ACCOUNT_HWM_MODE, SettlementCurrentStateError, SettlementLineSpec,
    _valid_initial_beginning_date, calculate_current_settlement, current_state_differences,
)
from .settlement_cycle import period_dates, period_label, require_period
from .full_transfer import TransferSpec
from .evidence_integrity import _attachment_problem

FLOW_NAMES = {"MONTHLY_CONTRIBUTION": "月供", "CONTRIBUTION": "加款", "WITHDRAWAL": "取款"}


def _draft_changed(db, item):
    if item.calculation_mode != ACCOUNT_HWM_MODE or not item.account_lines:
        return True
    specs = [SettlementLineSpec(
        account_id=line.account_id, start_date=line.start_date, closing_date=line.closing_date,
        beginning_snapshot_id=line.beginning_snapshot_id, closing_snapshot_id=line.closing_snapshot_id,
        original_hwm_cents=line.original_hwm_cents, hwm_override_reason=line.hwm_override_reason,
        hwm_override_confirmed=line.hwm_override_confirmed, remark=line.remark,
        transfer=TransferSpec.from_line(line),
    ) for line in item.account_lines]
    try:
        current = calculate_current_settlement(
            db, client_id=item.client_id, platform_id=item.platform_id, fee_plan_id=item.fee_plan_id,
            year=item.year, quarter=item.quarter, default_start_date=item.start_date,
            default_closing_date=item.closing_date, line_specs=specs, exclude_settlement_id=item.id,
        )
    except SettlementCurrentStateError:
        return True
    return bool(current_state_differences(item, current))


def _transfer_candidates(accounts, start, end):
    """An exit alongside a continuing account warrants a question, never a transfer entry."""
    groups = defaultdict(list)
    for a in accounts:
        if a.status == "ACTIVE" and a.start_date and a.platform_id and a.fee_plan_id:
            groups[a.client_id, a.platform_id, a.fee_plan_id].append(a)
    candidates = set()
    for group in groups.values():
        for source in group:
            if source.end_date and start <= source.end_date <= end:
                for other in group:
                    if other.start_date <= source.end_date and (not other.end_date or other.end_date > source.end_date):
                        candidates.update((source.id, other.id))
    return candidates


def settlement_precheck(db: Session, year: int, quarter: int) -> dict:
    # Python's SQLite legacy transaction mode does not start a snapshot for SELECT.
    connection = db.connection()
    if not connection.connection.driver_connection.in_transaction:
        connection.exec_driver_sql("BEGIN")
    require_period(db, quarter)
    start, end = period_dates(year, quarter)
    today = date.today()
    period = year * 4 + quarter
    manager = get_datasets()
    package = next(entry["name"] for entry in manager.entries if entry["id"] == manager.active)
    accounts = db.scalars(select(SubAccount).options(
        joinedload(SubAccount.client), joinedload(SubAccount.platform), joinedload(SubAccount.fee_plan)
    ).order_by(SubAccount.client_id, SubAccount.id)).all()
    transfers = _transfer_candidates(accounts, start, end)
    snapshots = defaultdict(dict)
    for s in db.scalars(select(BalanceSnapshot).where(
        BalanceSnapshot.as_of_date.between(start - timedelta(days=1), end)
    )):
        snapshots[s.account_id][s.as_of_date] = s
    prior = select(BalanceSnapshot.account_id, func.max(BalanceSnapshot.as_of_date).label("dt")).where(
        BalanceSnapshot.as_of_date < start - timedelta(days=1)
    ).group_by(BalanceSnapshot.account_id).subquery()
    for s in db.scalars(select(BalanceSnapshot).join(prior, (prior.c.account_id == BalanceSnapshot.account_id)
                                                     & (prior.c.dt == BalanceSnapshot.as_of_date))):
        snapshots[s.account_id][s.as_of_date] = s
    flows = defaultdict(list)
    for t in db.scalars(select(TransactionRecord).where(
        TransactionRecord.transaction_date.between(start, end)
    ).order_by(TransactionRecord.transaction_date, TransactionRecord.id)):
        flows[t.account_id].append(t)
    proofs = defaultdict(list)
    for kind, owner, aid in db.execute(select(Attachment.entity_type, Attachment.entity_id, Attachment.id)
            .where(Attachment.entity_type.in_(["SNAPSHOT", "TRANSACTION", "ACCOUNT"]),
                   Attachment.superseded.is_(False)).order_by(Attachment.id)):
        proofs[kind, owner].append(f"/api/attachments/{aid}/file")

    previous, later, groups, stale = {}, set(), {}, set()
    earlier_drafts = set()
    lines = defaultdict(list)
    for item in db.scalars(select(QuarterlySettlement).where(QuarterlySettlement.status != "VOID")
            .options(selectinload(QuarterlySettlement.account_lines))
            .order_by(QuarterlySettlement.year, QuarterlySettlement.quarter, QuarterlySettlement.id)):
        key = item.year * 4 + item.quarter
        if key == period:
            groups[item.client_id, item.platform_id, item.fee_plan_id] = item
            if item.status == "DRAFT" and _draft_changed(db, item):
                stale.add(item.id)
        for line in item.account_lines:
            if key == period:
                lines[line.account_id].append((item, line))
                if line.transfer:
                    lines[line.transfer.source_id].append((item, line))
            elif key > period:
                later.add(line.account_id)
                if line.transfer:
                    later.add(line.transfer.source_id)
            elif item.status == "DRAFT":
                earlier_drafts.add(line.account_id)
            elif item.status == "FINALIZED" and item.calculation_mode == ACCOUNT_HWM_MODE:
                previous[line.account_id] = (key, line)

    rows = []
    for a in accounts:
        if not lines[a.id] and ((a.start_date and a.start_date > end) or (a.end_date and a.end_date < start)):
            continue
        client = a.client
        row = dict(id=a.id, client_id=a.client_id, client=client.name, number=a.account_number,
                   platform=a.platform.name if a.platform else "", plan=a.fee_plan.name if a.fee_plan else "",
                   rate=money_string(a.fee_plan.fee_rate_bps) if a.fee_plan else None,
                   profile=a.status, start=None, end=None, exit=False, settlement=None, settlement_id=None,
                   opening=None, closing=None, inherited=False, issues=[], records=[],
                   account_files=proofs["ACCOUNT", a.id])
        rows.append(row)

        def issue(kind, level, message, request=""):
            row["issues"].append(dict(kind=kind, level=level, message=message, request=request))

        missing = [label for label, value in (
            ("中介人", client.fc_id), ("客户起管日", client.management_start_date),
            ("平台", a.platform_id), ("收费计划", a.fee_plan_id), ("账户起管日", a.start_date),
        ) if not value]
        if a.status == "DRAFT":
            issue("档案", "excluded", "待补全，不参与结算" + ("。缺少" + "、".join(missing) if missing else ""))
            continue
        if a.status != "ACTIVE" or client.status != "ACTIVE" or missing:
            issue("档案", "block", "请核对客户与账户启用状态" + ("及" + "、".join(missing) if missing else ""))
        if not a.start_date or (a.status == "CLOSED" and not a.end_date):
            continue
        first, last = max(start, a.start_date), min(end, a.end_date or end)
        row.update(start=str(first), end=str(last), exit=a.end_date == last)
        if first > last:
            issue("档案", "block", "管理日期与所选期间不相交，请复核已有结算")
            continue
        group = groups.get((a.client_id, a.platform_id, a.fee_plan_id))
        item, line = lines[a.id][0] if lines[a.id] else (None, None)
        transfer = line.transfer if line else None
        outgoing = transfer and transfer.source_id == a.id
        if transfer:
            row["transfer"] = (f"全额转出至 {line.account.account_number}" if outgoing
                               else f"合并承接自 {transfer.source_number}")
            row["records"].append(dict(label=row["transfer"] + "（内部移动）",
                date=str(transfer.transfer_date), id=transfer.proof_id, amount=money_string(transfer.amount_cents),
                files=[f"/api/attachments/{transfer.proof_id}/file"]))
            proof = db.get(Attachment, transfer.proof_id)
            problem = _attachment_problem(proof, entity_type="ACCOUNT", entity_id=transfer.source_id)
            if problem or proof.sha256 != transfer.proof_hash:
                issue("凭证", "block", "转移证明缺失或已变化，请核实原件")
        if len(lines[a.id]) > 1:
            issue("结算", "block", "同一期间出现多条未作废结算，请核对重复来源")
        if item:
            row.update(settlement=item.status, settlement_id=item.id)
            if item.status == "DRAFT":
                if item.id in stale:
                    issue("结算", "block", "草稿与当前资料不一致，请重新计算")
                else:
                    issue("结算", "review", "已有草稿，待复核锁定")
            if line.start_date and line.start_date != first:
                gap = _gap_summary(flows[a.id], first, line.start_date)
                issue("期初", "review", f"管理起点 {first}，计算起点 {line.start_date}。{gap}。{line.remark or '请复核前段收益处理依据'}")
                first = line.start_date
        elif group:
            issue("结算", "block" if group.status == "FINALIZED" else "review",
                  f"同组合结算 #{group.id} 未覆盖本账户，请核对后按原流程处理")
        if a.id in later and not item:
            issue("结算", "block", "已有后续期间结算，不能直接补算")
        if not transfer and a.id in transfers and (not item or item.status == "DRAFT"):
            issue("转仓", "review", "同客户同平台同计划存在退出与继续管理账户，请核实是否内部转仓。未自动合并")

        balances = snapshots[a.id]
        opening = None
        if a.id in earlier_drafts:
            issue("承接", "block", "存在尚未锁定的前期草稿，请先核实前期结算和高水位线")
        if a.id in previous:
            key, prev = previous[a.id]
            row["inherited"] = True
            if key != period - (4 if quarter == 0 else 1):
                issue("承接", "block", "前一期未锁定，不能跳期承接高水位线")
            elif prev.next_hwm_cents is None or not prev.closing_snapshot_id:
                issue("承接", "block", "前序结算缺少期末来源或高水位线")
            else:
                opening = db.get(BalanceSnapshot, prev.closing_snapshot_id)
                if not opening or opening.account_id != a.id or opening.as_of_date != start - timedelta(days=1):
                    issue("承接", "block", "前序期末与本期期初边界不连续，请核实管理期间")
                    opening = None
                elif opening.total_balance_cents != prev.closing_cents:
                    issue("承接", "block", "前序期末结余金额与已锁定的结算不一致，请核实原件")
        else:
            choices = [s for dt, s in balances.items() if _valid_initial_beginning_date(
                snapshot_date=dt, line_start_date=first, natural_quarter_start=start)]
            if line:
                selected = transfer.opening_id if outgoing else line.beginning_snapshot_id
                choices = [s for s in choices if s.id == selected]
            if len(choices) == 1:
                opening = choices[0]
            elif choices:
                issue("期初", "review", "有多个合格期初，请人工选择并核对首日流水")
            else:
                boundary = f"{first - timedelta(days=1)} 或 {first}" if first == start else str(first)
                if first > today:
                    issue("期初", "future", f"{first} 尚未起算，届时核实期初结余（{boundary}）")
                else:
                    refs = []
                    for day in (max((d for d in balances if d < first), default=None),
                                min((d for d in balances if first < d <= last), default=None)):
                        if day is None:
                            continue
                        snap = balances[day]
                        amount = money_string(snap.total_balance_cents)
                        note = f"{day} 港币 {amount}"
                        if day > first:
                            note += "，" + _gap_summary(flows[a.id], first, day)
                        refs.append(note)
                        row["records"].append(dict(label="参考结余（未采用）", date=str(day), id=snap.id,
                            amount=amount, files=_snapshot_files(snap, proofs)))
                    extra = "。仅供核对 " + " / ".join(refs) if refs else ""
                    issue("期初", "missing", f"缺少期初结余（{boundary}）{extra}",
                          f"请提供 {boundary} 的结余或同日替代证明，或说明无法取得的情况")
        closing = None if outgoing else balances.get(last)
        if row["exit"] and not outgoing:
            row["exit_review"] = "核实退出前价值、赎回或转出凭证及剩余资产。已计入退出结余的赎回不得重复登记取款。"
            if closing:
                row["exit_review"] += f" 退出日 {last} 港币 {money_string(closing.total_balance_cents)}。{closing.remark or ''}"
                if closing.total_balance_cents == 0:
                    issue("退出日", "review", "退出日结余为零，请核实是退出前价值还是清仓后余额，不得以零代填")
                for t in flows[a.id]:
                    if (t.void_reason is None and t.transaction_type == "WITHDRAWAL" and
                            (t.transaction_date == last or
                             (t.transaction_date > last and t.amount_cents == closing.total_balance_cents))):
                        scope = "退出后，不计入本期" if t.transaction_date > last else "退出当日"
                        issue("退出日", "review", f"{scope}取款 #{t.id}（{t.transaction_date}，港币 {money_string(t.amount_cents)}），请核实是否与退出价值重复")
        if not closing and not outgoing:
            label = "退出日" if row["exit"] else "期末"
            if last > today:
                issue(label, "future", f"{last} 尚未到期，届时收集{label}结余")
            else:
                issue(label, "missing", f"缺少 {last} {label}结余",
                      f"请提供 {last} 退出前结余或有效赎回、转出证明，并确认剩余资产" if row["exit"] else f"请提供 {last} 期末结余证明")
        for field, title, snap in (("opening", "期初", opening), ("closing", "退出日" if row["exit"] else "期末", closing)):
            if not snap:
                continue
            row[field] = str(snap.as_of_date)
            problem = snapshot_evidence_problem(db, snap)
            if problem:
                issue("凭证", "block", f"{title}结余 #{snap.id}：{problem}")
            urls = _snapshot_files(snap, proofs)
            row["records"].append(dict(label=title, date=str(snap.as_of_date), id=snap.id,
                                       amount=money_string(snap.total_balance_cents), files=urls))
        _check_flows(db, row, flows[a.id], proofs, first, last, opening, issue, today)
        if transfer and not outgoing and line.period_rate_ppm is None:
            issue("结算", "block", "合并后收益率分母为零，不能锁定")

    report = dict(package=package, period=period_label(year, quarter), today=str(today), rows=rows)
    report["revision"] = sha256(json.dumps(report, sort_keys=True).encode()).hexdigest()
    return report


def _snapshot_files(snap, proofs):
    return ([f"/api/statement-imports/{snap.statement_import_id}/file"] if snap.statement_import_id
            else proofs["SNAPSHOT", snap.id])


def _gap_summary(flows, first, day):
    count = sum(t.void_reason is None and first <= t.transaction_date <= day for t in flows)
    return f"截至该快照含当日有 {count} 笔有效流水，以该日为期初时不另计"


def _check_flows(db, row, transactions, proofs, first, last, opening, issue, today):
    seen = Counter()
    months = []
    net = 0
    for t in transactions:
        day = t.transaction_date
        label = FLOW_NAMES.get(t.transaction_type, "未知类型")
        included = opening is not None and opening.as_of_date < day <= last
        if t.void_reason is not None:
            label += "（已撤销，不计入）"
        elif day < first or day > last:
            issue("资金", "review", f"流水 #{t.id}（{day}）超出管理或计算期间，请复核")
        else:
            if t.transaction_type == "MONTHLY_CONTRIBUTION":
                months.append(day)
            seen[day, t.transaction_type, t.amount_cents] += 1
            if included:
                net += -t.amount_cents if t.transaction_type == "WITHDRAWAL" else t.amount_cents
            elif opening is not None:
                label += "（期初当日，不计入）"
            if included or opening is None:
                problem = transaction_evidence_problem(db, t)
                if problem:
                    issue("凭证", "block", f"{day} 流水 #{t.id}：{problem}")
        row["records"].append(dict(label=label, date=str(day), id=t.id,
                                   amount=money_string(t.amount_cents), files=proofs["TRANSACTION", t.id]))
    for (day, kind, amount), count in seen.items():
        if count > 1:
            issue("资金", "review", f"{day} 有 {count} 笔同额{FLOW_NAMES.get(kind, kind)}（{money_string(amount)}），核对供款期及单号，不自动去重")
    if months and row["settlement"] != "FINALIZED":
        through = min(today, last)
        request = (f"最后登记的月供生效日为 {months[-1]}，请核实此后至 {through} 的变动，如有请提供凭证"
                   if months[-1] < through else "")
        issue("月供", "review", f"已登记 {len(months)} 笔月供，最后生效日 {months[-1]}。请核实期间变动，不据此推断漏供",
              request)
    if opening and not row.get("transfer") and opening.total_balance_cents + net == 0:
        issue("结算", "block", "期初结余加净供款为零，收益率无定义，不能锁定")
