import { isAnnualDataset, periodLabel, cycleText } from "../settlementCycle";
import { DetailBack, HelpTip } from "../Progressive";
import { TaskTabs, TaskView, TaskHelp } from "../TaskTabs";
import { clientIdentityLabel, formatDate } from "../types";
import GeneratedBills, { SettlementBillingStatus } from "../GeneratedBills";
import SearchableSelect, { matchesSearch } from "../SearchableSelect";
import { useEffect, useMemo, useRef, useState } from "react";
import { Ban, Calculator, CheckCircle2, Download, Trash2 } from "lucide-react";
import { api, download, postJson } from "../api";
import { EmptyState, ErrorBanner, Field, Money, PageHeader, Panel, Loading, Pagination } from "../components";
import { hwmBasis } from "../hwmBasis";
import SettlementPrecheck from "../SettlementPrecheck";
import { emptyChoice, pairAmount, TransferEditor, TransferResult, type TransferMap } from "../FullTransfer";
import { settlementGroups } from "../settlementWorkspace";
import { quarterDates, useApiList, usePagination } from "../hooks";
import type { Account, BalanceSnapshot, Client, FeePlan, Platform, Settlement, Invoice } from "../types";
type LineState = Record<number, {
  enabled: boolean;
  startDate: string;
  closingDate: string;
  beginningSnapshotId: string;
  closingSnapshotId: string;
  originalHwm: string;
  overrideReason: string;
  confirmedBasis: string;
  startReason?: string;
  startConfirmed?: boolean;
}>;

type BoundaryFlow = { id: number; transaction_date: string; transaction_type: string; amount: string; void_reason: string | null };

function BoundaryFlows({ accountId, first, late, exit, amount, end }: {
  accountId: number; first: string; late?: string; exit: string | null; amount?: string; end: string;
}) {
  const records = useApiList<BoundaryFlow>("/api/transactions?account_id=" + accountId);
  if (records.loading) return <p>正在核对期间流水…</p>;
  if (records.error) return <p role="alert">流水读取失败，请先到结算前检查复核。{records.error}</p>;
  const relevant = records.data.filter(t => !t.void_reason && t.transaction_date >= first && t.transaction_date <= end);
  const early = relevant.filter(t => late && t.transaction_date <= late);
  const withdrawals = relevant.filter(t => exit && t.transaction_type === "WITHDRAWAL" &&
    (t.transaction_date === exit || (t.transaction_date > exit && t.amount === amount)));
  return <>
    {late && <p>截至所选期初含当日有 {early.length} 笔有效流水不另计。
      {early.map(t => "#" + t.id + " " + t.transaction_date + " 港币 " + t.amount).join("，")}</p>}
    {withdrawals.map(t => <p key={t.id}><strong>{t.transaction_date === exit ? "退出当日取款" : "退出后同额取款（本期不计）"}
      {" #"}{t.id} · {t.transaction_date} · 港币 {t.amount}</strong>。请对照赎回记录核实是否重复。</p>)}
  </>;
}

function SettlementAccountList({ item, accountById, clientId }: { item: Settlement; accountById: Map<number, Account>; clientId: string }) {
  if (String(item.client_id) !== clientId) return <small className="cell-note">选定客户后显示账户</small>;
  if (!item.account_lines.length) return <span>-</span>;
  return <div className="settlement-account-list">{item.account_lines.map((line) => {
    const scheme = accountById.get(line.account_id)?.scheme_name?.trim();
    return <span key={line.id}><strong>{line.transfer && (line.transfer.source_number + " → ")}{line.account_number}</strong><small>平台计划 · {scheme || "未填写"}</small></span>;
  })}</div>;
}

export default function SettlementsPage({ notify }: { notify: (message: string) => void }) {
  const clients = useApiList<Client>("/api/clients");
  const accounts = useApiList<Account>("/api/accounts");
  const platforms = useApiList<Platform>("/api/platforms");
  const plans = useApiList<FeePlan>("/api/fee-plans");
  const snapshots = useApiList<BalanceSnapshot>("/api/balance-snapshots");
  const settlements = useApiList<Settlement>("/api/settlements");
  const invoices = useApiList<Invoice>("/api/invoices");
  const currentYear = new Date().getFullYear();
  const [task, setTask] = useState<"fee-work" | "fee-export" | "fee-history" | "fee-check">("fee-work");
  const [workStep, setWorkStep] = useState<"select" | "entry" | "result">("select");
  const [resultOrigin, setResultOrigin] = useState<"select" | "entry" | "history">("select");
  const [clientId, setClientId] = useState("");
  const [platformId, setPlatformId] = useState("");
  const [planId, setPlanId] = useState("");
  const [year, setYear] = useState(currentYear);
  const [quarter, setQuarter] = useState(() => isAnnualDataset() ? 0 : 1);
  const [lines, setLines] = useState<LineState>({});
  const [transfers, setTransfers] = useState<TransferMap>({});
  const [historyClientId, setHistoryClientId] = useState("");
  const [historySearch, setHistorySearch] = useState("");
  const [historyStatus, setHistoryStatus] = useState("");
  const [result, setResult] = useState<Settlement | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [finalizeBusy, setFinalizeBusy] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [voidBusy, setVoidBusy] = useState(false);
  const calculateBusyRef = useRef(false);
  const finalizeBusyRef = useRef(false);
  const deleteBusyRef = useRef(false);
  const voidBusyRef = useRef(false);
  const resultRevisionRef = useRef(0);
  const [exportYear, setExportYear] = useState(currentYear);
  const [exportQuarter, setExportQuarter] = useState("");
  const [exportClientId, setExportClientId] = useState("");
  const [exportPlanId, setExportPlanId] = useState("");
  const [selectedExportIds, setSelectedExportIds] = useState<number[]>([]);
  const [exportBusy, setExportBusy] = useState(false);
  const settlementMutationBusy = busy || finalizeBusy || deleteBusy || voidBusy;

  const accountById = useMemo(() => new Map(accounts.data.map((account) => [account.id, account])), [accounts.data]);
  const groups = useMemo(() => settlementGroups(accounts.data, settlements.data, year, quarter), [accounts.data, settlements.data, year, quarter]);
  const clientGroups = useMemo(() => groups.filter((group) => clientId && group.accounts[0].client_id === Number(clientId)), [groups, clientId]);
  const groupPages = usePagination(clientGroups, `${clientId}:${year}:${quarter}`, 10);
  const availablePlatforms = platforms.data.filter((platform) => clientId && clientGroups.some((group) => group.accounts[0].platform_id === platform.id));
  const availablePlans = plans.data.filter((plan) => clientId && platformId && clientGroups.some((group) => group.accounts[0].platform_id === Number(platformId) && group.accounts[0].fee_plan_id === plan.id));
  const groupAccounts = useMemo(() => groups.find((group) => group.key === `${clientId}:${platformId}:${planId}`)?.accounts ?? [], [groups, clientId, platformId, planId]);
  const selectedPlan = plans.data.find((plan) => plan.id === Number(planId));
  const [periodStart, periodEnd] = quarterDates(year, quarter);
  const pairs = groupAccounts.flatMap(source => {
    if (!source.end_date || source.end_date >= periodEnd) return [];
    const targets = groupAccounts.filter(a => a.start_date === source.start_date
      && (!a.end_date || a.end_date >= periodEnd));
    return targets.length ? [{ source, targets }] : [];
  });
  const outgoing = (id: number) => Boolean(transfers[id]?.target);
  const incoming = (id: number) => pairs.find(({ source }) => transfers[source.id]?.target === String(id))?.source;
  function opening(id: number) {
    return lines[id] ? hwmBasis(id, lines[id], snapshots.data, settlements.data, year, quarter).snapshot : undefined;
  }
  useEffect(() => { setTransfers({}); }, [clientId, platformId, planId, year, quarter]);
  const history = useMemo(() => settlements.data.filter((item) => (!historyStatus || item.status === historyStatus)
    && (!historyClientId || item.client_id === Number(historyClientId))
    && matchesSearch([item.client_name, item.platform_name, item.fee_plan_name, `${periodLabel(item.year, item.quarter)}`, ...item.account_lines.flatMap((line) => [line.account_number, line.transfer?.source_number])].join(" "), historySearch)), [settlements.data, historySearch, historyStatus, historyClientId]);
  const historyPages = usePagination(history, `${historySearch}:${historyStatus}:${historyClientId}`);

  const exportYears = useMemo(() => Array.from(new Set([
    currentYear,
    ...settlements.data.map((item) => item.year),
  ])).sort((a, b) => b - a), [currentYear, settlements.data]);

  const exportableSettlements = useMemo(() => settlements.data.filter((item) =>
    item.status === "FINALIZED"
    && item.year === exportYear
    && (!exportQuarter || item.quarter === Number(exportQuarter))
    && (!exportClientId || item.client_id === Number(exportClientId))
    && (!exportPlanId || item.fee_plan_id === Number(exportPlanId))),
  [exportClientId, exportPlanId, exportQuarter, exportYear, settlements.data]);

  const selectedExportSettlements = useMemo(() => exportableSettlements.filter((item) =>
    selectedExportIds.includes(item.id)), [exportableSettlements, selectedExportIds]);

  const selectedServiceFee = useMemo(() => selectedExportSettlements.reduce(
    (total, item) => total + Math.round(Number(item.service_fee) * 100), 0,
  ) / 100, [selectedExportSettlements]);

  const allExportableSelected = exportableSettlements.length > 0
    && exportableSettlements.every((item) => selectedExportIds.includes(item.id));

  useEffect(() => {
    setSelectedExportIds([]);
  }, [exportClientId, exportPlanId, exportQuarter, exportYear]);

  useEffect(() => {
    setLines((previous) => {
      const next: LineState = {};
      const [quarterStart, quarterClosing] = quarterDates(year, quarter);
      for (const account of groupAccounts) {
        const defaultStart = account.start_date && account.start_date > quarterStart ? account.start_date : quarterStart;
        const defaultClosing = account.end_date && account.end_date < quarterClosing ? account.end_date : quarterClosing;
        const existing = previous[account.id];
        const existingIsValid = existing
          && existing.startDate >= quarterStart
          && existing.closingDate <= quarterClosing
          && existing.startDate <= existing.closingDate
          && (!account.start_date || existing.startDate >= account.start_date)
          && (!account.end_date || existing.closingDate <= account.end_date);
        next[account.id] = existingIsValid ? existing : {
          enabled: defaultStart <= defaultClosing,
          startDate: defaultStart,
          closingDate: defaultClosing,
          beginningSnapshotId: "",
          closingSnapshotId: "",
          originalHwm: "",
          overrideReason: "",
          confirmedBasis: "",
        };
      }
      return next;
    });
  }, [groupAccounts, year, quarter]);

  function invalidateResult() {
    resultRevisionRef.current += 1;
    setResult(null);
    setWorkStep((current) => current === "result" ? "select" : current);
  }

  function resetCombination() {
    invalidateResult();
    setPlatformId("");
    setPlanId("");
    setLines({});
    setError("");
  }

  function updateLine(accountId: number, patch: Partial<LineState[number]>) {
    invalidateResult();
    const sourceId = outgoing(accountId) ? accountId : incoming(accountId)?.id;
    if (sourceId) setTransfers(old => ({ ...old, [sourceId]: { ...old[sourceId], confirmed: false } }));
    setLines((current) => ({ ...current, [accountId]: { ...current[accountId],
      ...(patch.startReason === undefined && patch.startConfirmed === undefined ? { confirmedBasis: "" } : {}),
      ...(patch.startDate !== undefined ? { startReason: "", originalHwm: "", overrideReason: "" } : {}),
      ...(patch.startDate !== undefined || patch.beginningSnapshotId !== undefined || patch.enabled !== undefined
        || patch.startReason !== undefined ? { startConfirmed: false } : {}), ...patch } }));
  }

  async function calculate() {
    if (calculateBusyRef.current || finalizeBusyRef.current || deleteBusyRef.current || voidBusyRef.current) return;
    calculateBusyRef.current = true;
    setBusy(true);
    setError("");
    const requestRevision = resultRevisionRef.current + 1;
    resultRevisionRef.current = requestRevision;
    setResult(null);
    try {
      const receivers = new Set<string>();
      for (const { source, targets } of pairs) {
        const choice = transfers[source.id];
        if (!choice?.target) continue;
        const target = targets.find(a => String(a.id) === choice.target);
        if (!target || !lines[source.id]?.enabled || !lines[target.id]?.enabled || receivers.has(choice.target)) {
          throw new Error("请核对转仓双方均已加入，承接户不能重复选择");
        }
        receivers.add(choice.target);
        if (!choice.confirmed || !choice.proof || !pairAmount(opening(source.id), opening(target.id))) {
          throw new Error("请核对转仓双方同日期初、金额及转移证明，勾选确认后计算");
        }
      }
      const accountLines = groupAccounts
        .filter((account) => lines[account.id]?.enabled && !outgoing(account.id))
        .map((account) => {
          const input = lines[account.id];
          const source = incoming(account.id);
          const choice = source && transfers[source.id];
          const basis = hwmBasis(account.id, input, snapshots.data, settlements.data, year, quarter);
          if (!basis.snapshot || !basis.value) throw new Error(`${account.account_number}：请选择首次结算的期初结余并核对高水位线`);
          if (basis.modified && (!basis.confirmed || input.overrideReason.trim().length < 2)) {
            throw new Error(`${account.account_number}：修改首次自动高水位线必须填写原因并单独确认`);
          }
          const [first] = quarterDates(year, quarter);
          const late = input.startDate > (account.start_date && account.start_date > first ? account.start_date : first);
          if (late && (!input.startConfirmed || (input.startReason?.trim().length ?? 0) < 2))
            throw new Error(account.account_number + " 请填写前段收益处理依据并逐户确认特殊期初");
          return {
            account_id: account.id,
            ...(late ? { start_reason: input.startReason!.trim(), start_confirmed: true } : {}),
            start_date: input.startDate,
            closing_date: input.closingDate,
            beginning_snapshot_id: basis.snapshot.id,
            closing_snapshot_id: Number(input.closingSnapshotId),
            transfer: source && choice ? {
              source_id: source.id, opening_id: opening(source.id)?.id, amount: choice.amount,
              transfer_date: source.end_date, proof_id: Number(choice.proof), confirmed: choice.confirmed,
            } : undefined,
            original_hwm: source ? null : basis.value,
            hwm_override_reason: basis.modified ? input.overrideReason.trim() : null,
            hwm_override_confirmed: basis.modified && basis.confirmed,
          };
        });
      if (!accountLines.length || accountLines.some((line) => !line.start_date || !line.closing_date || !line.closing_snapshot_id)) {
        throw new Error("每个加入结算的子账户都必须选择期末结余");
      }
      const response = await postJson<Settlement>("/api/settlements/calculate", {
        client_id: Number(clientId),
        platform_id: Number(platformId),
        fee_plan_id: Number(planId),
        year,
        quarter,
        account_lines: accountLines,
      });
      if (resultRevisionRef.current === requestRevision) {
        setResult(response);
        setWorkStep("result");
      }
      await settlements.reload();
      setResultOrigin("entry");
      notify("账户级高水位线已计算并保存为草稿");
    } catch (err) {
      setError(err instanceof Error ? err.message : "计算失败");
    } finally {
      calculateBusyRef.current = false;
      setBusy(false);
    }
  }

  async function finalize(id: number) {
    if (finalizeBusyRef.current || calculateBusyRef.current || deleteBusyRef.current || voidBusyRef.current) return;
    finalizeBusyRef.current = true;
    setFinalizeBusy(true);
    setError("");
    const requestRevision = resultRevisionRef.current;
    try {
      const response = await postJson<Settlement>(`/api/settlements/${id}/finalize`, {});
      if (resultRevisionRef.current === requestRevision) {
        setResult(response);
        setWorkStep("result");
      }
      await settlements.reload();
      setResultOrigin("select");
      notify("结算已确认并锁定");
    } catch (err) {
      setError(err instanceof Error ? err.message : "确认失败");
    } finally {
      finalizeBusyRef.current = false;
      setFinalizeBusy(false);
    }
  }

  async function deleteDraft(item: Settlement) {
    if (
      item.status !== "DRAFT"
      || deleteBusyRef.current
      || calculateBusyRef.current
      || finalizeBusyRef.current
      || voidBusyRef.current
      || !window.confirm(
        `确认删除 ${periodLabel(item.year, item.quarter)} 的 草稿结算？\n\n只会删除尚未锁定的草稿及其账户明细，并保留审计记录；已锁定或已作废记录不能删除。`,
      )
    ) return;
    deleteBusyRef.current = true;
    setDeleteBusy(true);
    setError("");
    try {
      await api<{ status: string; id: number }>(`/api/settlements/${item.id}`, { method: "DELETE" });
      resultRevisionRef.current += 1;
      setResult(null);
      setWorkStep("select");
      await settlements.reload();
      notify("草稿结算已删除，审计记录已保留");
    } catch (err) {
      setError(err instanceof Error ? err.message : "草稿结算删除失败");
    } finally {
      deleteBusyRef.current = false;
      setDeleteBusy(false);
    }
  }

  async function voidFinalized(item: Settlement) {
    if (
      item.status !== "FINALIZED"
      || voidBusyRef.current
      || calculateBusyRef.current
      || finalizeBusyRef.current
      || deleteBusyRef.current
    ) return;
    const enteredReason = window.prompt(
      `请输入作废 ${periodLabel(item.year, item.quarter)} 结算 版本${item.version_no} 的原因：`,
    );
    const reason = enteredReason?.trim() ?? "";
    if (!reason) return;
    if (reason.length < 2 || reason.length > 500) {
      setError("作废原因必须为2至500个字符");
      return;
    }
    if (!window.confirm(
      `最终确认作废 结算 #${item.id} v${item.version_no}？\n\n` +
      "该操作不可撤销；有后续高水位线或活动账单时系统会拒绝。作废后只能建立有完整版本链的替代结算。",
    )) return;
    voidBusyRef.current = true;
    setVoidBusy(true);
    setError("");
    try {
      const response = await postJson<Settlement>(`/api/settlements/${item.id}/void`, { reason });
      resultRevisionRef.current += 1;
      setResult(response);
      setSelectedExportIds((current) => current.filter((id) => id !== item.id));
      await settlements.reload();
      notify("结算已作废并保留完整历史；可按同一自然键建立下一版本");
    } catch (err) {
      const message = err instanceof Error ? err.message : "结算作废失败";
      try {
        const refreshed = await api<Settlement>(`/api/settlements/${item.id}`);
        setResult(refreshed);
        if (refreshed.status === "VOID") {
          setSelectedExportIds((current) => current.filter((id) => id !== refreshed.id));
          await settlements.reload();
          notify("结算已作废并保留完整历史；可按同一自然键建立下一版本");
          return;
        }
      } catch {
        // Keep the original mutation error; the list reload below still refreshes other rows.
      }
      await settlements.reload();
      setError(message);
    } finally {
      voidBusyRef.current = false;
      setVoidBusy(false);
    }
  }

  function showHistoricalResult(item: Settlement) {
    if (calculateBusyRef.current || finalizeBusyRef.current || deleteBusyRef.current || voidBusyRef.current) return;
    setResultOrigin(task === "fee-history" ? "history" : "select");
    setWorkStep("result");
    setTask("fee-work");
    resultRevisionRef.current += 1;
    setError("");
    setResult(item);
    window.setTimeout(() => { const panel = document.getElementById("settlement-result"); panel?.scrollIntoView?.({ block: "start" }); panel?.focus({ preventScroll: true }); }, 0);
  }

  function toggleExportSettlement(id: number) {
    setSelectedExportIds((current) => current.includes(id)
      ? current.filter((item) => item !== id)
      : [...current, id]);
  }

  function toggleAllExportable() {
    setSelectedExportIds(allExportableSelected ? [] : exportableSettlements.map((item) => item.id));
  }

  async function exportInternalExcel() {
    const exportIds = selectedExportSettlements.map((item) => item.id);
    if (!exportIds.length) {
      setError("请先选择至少一份已锁定结算");
      return;
    }
    setExportBusy(true);
    setError("");
    try {
      const period = exportQuarter ? `${exportYear}_Q${exportQuarter}` : `${exportYear}_全年`;
      const ids = [...exportIds].sort((a, b) => a - b).join(",");
      await download(
        `/api/exports/excel?settlement_ids=${ids}${exportPlanId ? `&fee_plan_id=${exportPlanId}` : ""}`,
        `公司内部财务_${period}.xlsx`,
        { method: "POST" },
      );
      notify(`已按公司模板导出${exportIds.length}份已锁定结算`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "内部财务Excel导出失败");
    } finally {
      setExportBusy(false);
    }
  }

  return (
    <div className="workflow-page settlement-workflow">
      <PageHeader title="账单计算" subtitle={cycleText("按客户和季度计算服务费，人工复核后锁定；可先导出 Excel，稍后出具账单。")} />
      <TaskTabs label="收费任务" value={task} onChange={setTask} disabled={settlementMutationBusy || exportBusy} items={[
        { id: "fee-check", label: "结算前检查", detail: "核对本包资料与待补件账户" },
        { id: "fee-work", label: "计算与复核", detail: cycleText("选择客户季度，逐账户核算") },
        { id: "fee-export", label: "导出 Excel", detail: "导出已锁定的收费明细" },
        { id: "fee-history", label: "历史记录", detail: "查计算结果与已生成账单" },
      ]} />
      <TaskHelp title="计算前需要准备什么？">{cycleText("客户及账户须已启用并分配收费计划，备齐期初、期末结余和期间资金凭证；已有前序季度时，先完成其锁定。收款公司可在出具账单时再选择。")}</TaskHelp>
      {error || invoices.error || settlements.error || clients.error || accounts.error || platforms.error || plans.error || snapshots.error ? <ErrorBanner message={error || invoices.error || settlements.error || clients.error || accounts.error || platforms.error || plans.error || snapshots.error} /> : null}
      <TaskView id="fee-check" active={task === "fee-check"}>
        {task === "fee-check" && <SettlementPrecheck initialYear={year} initialQuarter={quarter} />}
      </TaskView>
      <TaskView id="fee-work" active={task === "fee-work"}>
      <div hidden={workStep !== "select"}>
      {isAnnualDataset() && <p role="status">自然年度：{year}-01-01 至 {year}-12-31，全年结算一次；中途加入或退出按实际管理日期。</p>}
      <Panel id="settlement-groups" step={cycleText("第1步 · 选择客户季度与组合")} title={cycleText("1 · 选择客户与季度")} subtitle={`${periodLabel(year, quarter)} · 按客户、平台和收费计划分组。点击“建立此组合”进入第2步；已有计算可直接查看结果。已锁定组合缺少账户时，须通过原结算的作废/更正流程补齐。`}>
        <div className="settlement-controls">
          <Field label="结算年份"><input disabled={settlementMutationBusy} type="number" min="2000" max="2200" value={year} onChange={(e) => { resetCombination(); setYear(Number(e.target.value) || currentYear); }} /></Field>
          {!isAnnualDataset() && <Field label={cycleText("结算季度")}><select disabled={settlementMutationBusy} value={quarter} onChange={(e) => { resetCombination(); setQuarter(Number(e.target.value)); }}><option value={1}>{cycleText("第一季度")}</option><option value={2}>{cycleText("第二季度")}</option><option value={3}>{cycleText("第三季度")}</option><option value={4}>{cycleText("第四季度")}</option></select></Field>}
          <Field group label="客户"><SearchableSelect label="结算客户" disabled={settlementMutationBusy} value={clientId} onChange={(value) => { resetCombination(); setClientId(value); }} options={clients.data.filter((x) => x.status === "ACTIVE").map((x) => ({ value: String(x.id), label: clientIdentityLabel(x, clients.data, accounts.data) }))} /></Field>
        </div>
        {!clientId ? null : accounts.loading || settlements.loading ? <Loading /> : clientGroups.length ? <>
          <div className="table-wrap" tabIndex={0} role="region" aria-label={cycleText("本季客户平台计划组合")}><table><thead><tr><th>客户</th><th>平台 / 收费计划</th><th>子账户</th><th>结算进度</th><th>已锁定服务费</th><th>操作</th></tr></thead><tbody>{groupPages.rows.map((group) => {
            const first = group.accounts[0];
            const settled = group.settlement;
            const covered = settled?.status === "FINALIZED" ? group.accounts.filter((account) => settled.account_lines.some((line) => line.account_id === account.id || line.transfer?.source_id === account.id)).length : 0;
            const rate = settled ? settled.fee_rate * 100 : plans.data.find((plan) => plan.id === first.fee_plan_id)?.fee_rate_percent;
            return <tr key={group.key} className={group.key === `${clientId}:${platformId}:${planId}` ? "selected" : ""}><td><strong>{first.client_name || clients.data.find((client) => client.id === first.client_id)?.name}</strong></td><td>{first.platform_name || platforms.data.find((platform) => platform.id === first.platform_id)?.name}<small className="cell-note">{first.fee_plan_name || plans.data.find((plan) => plan.id === first.fee_plan_id)?.name}{rate != null ? ` · ${rate}%${settled ? "（结算费率）" : ""}` : ""}</small></td><td>{group.accounts.map((account) => <small className="cell-note" key={account.id}>{account.account_number}{account.scheme_name && account.scheme_name !== account.platform_name ? ` · ${account.scheme_name}` : ""}</small>)}</td><td>{settled ? <SettlementBillingStatus settlement={settled} invoices={invoices.data} /> : "待计算"}<small className="cell-note">已锁定 {covered} / {group.accounts.length} 个账户{settled?.status === "FINALIZED" && covered < group.accounts.length ? " · 有账户遗漏" : ""}</small></td><td>{settled?.status === "FINALIZED" ? <Money value={settled.service_fee} /> : "待锁定"}</td><td><button className="ghost" disabled={settlementMutationBusy} onClick={() => {
              if (settled) { showHistoricalResult(settled); return; }
              invalidateResult(); setWorkStep("entry"); setClientId(String(first.client_id)); setPlatformId(String(first.platform_id)); setPlanId(String(first.fee_plan_id));
              const panel = document.getElementById("settlement-create"); panel?.scrollIntoView?.({ block: "start" }); panel?.focus({ preventScroll: true });
            }}>{settled ? "查看结算" : "建立此组合"}</button></td></tr>;
          })}</tbody></table></div><Pagination {...groupPages} />
        </> : <EmptyState title={cycleText("本季没有可计算账户")} detail={cycleText("核对账户是否已启用、已分配平台和收费计划、开始管理日期是否落在本季或之前。")} />}
      </Panel>

      </div>
      <div hidden={workStep !== "entry"}>
      {workStep === "entry" ? <DetailBack label="返回选择" title={`${clients.data.find((item) => item.id === Number(clientId))?.name || ""} · ${periodLabel(year, quarter)}`} disabled={settlementMutationBusy} onBack={() => setWorkStep("select")} /> : null}
      <Panel id="settlement-create" step="第2步 · 填写资料并计算" title="2 · 核对账户并计算" subtitle="先完成第1步，再核对平台、收费计划及下方每个账户；计算保存为草稿后进入第3步。">
        <div className="task-help-inline"><HelpTip title="高水位线与结算规则">{cycleText("逐账户核对管理起止日期、期初及期末结余和原件。结算日期须为季末或实际退出日。首次高水位线自动取本系统首次结算的期初结余金额；修改需填写原因并单独确认。后续只读继承上期结算的下期高水位线。")}</HelpTip><span>计算规则</span></div>
        <div className="settlement-controls">
          <Field label="投资平台"><select disabled={settlementMutationBusy || !clientId} value={platformId} onChange={(e) => { invalidateResult(); setPlatformId(e.target.value); setPlanId(""); }}><option value="">请选择</option>{availablePlatforms.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
          <Field label="收费计划"><select disabled={settlementMutationBusy || !platformId} value={planId} onChange={(e) => { invalidateResult(); setPlanId(e.target.value); }}><option value="">请选择</option>{availablePlans.map((x) => <option key={x.id} value={x.id}>{x.name}{x.fee_rate_percent != null ? ` · ${x.fee_rate_percent}%` : ""}</option>)}</select></Field>
        </div>
        <div className="settlement-scope" role="status"><strong>{clientId ? clients.data.find((client) => client.id === Number(clientId))?.name : "先选择客户"} · {periodLabel(year, quarter)}</strong><span>{platformId ? platforms.data.find((platform) => platform.id === Number(platformId))?.name : "选择平台"} · {selectedPlan ? `${selectedPlan.name} · 利润收费 ${selectedPlan.fee_rate_percent}%` : "选择收费计划"}</span><span>{groupAccounts.length} 个子账户</span></div>
        {workStep === "entry" && pairs.map(({ source, targets }) => {
          const choice = transfers[source.id] ?? emptyChoice;
          return <TransferEditor key={source.id} source={source} targets={targets}
            choice={choice} combined={pairAmount(opening(source.id), opening(Number(choice.target)))}
            disabled={settlementMutationBusy} onChange={next => {
              invalidateResult();
              setTransfers(old => ({...old, [source.id]: next}));
              if (next.target && next.target !== choice.target) setLines(old => {
                const updated = { ...old };
                for (const id of [source.id, Number(next.target)]) {
                  const account = accountById.get(id)!;
                  const start = account.start_date && account.start_date > periodStart ? account.start_date : periodStart;
                  const end = id === source.id ? source.end_date! : periodEnd;
                  updated[id] = { ...old[id], enabled: true, originalHwm: "", overrideReason: "", confirmedBasis: "",
                    startDate: start, closingDate: end, startConfirmed: false, startReason: "",
                    beginningSnapshotId: old[id]?.startDate === start ? old[id].beginningSnapshotId : "",
                    closingSnapshotId: old[id]?.closingDate === end && id !== source.id ? old[id].closingSnapshotId : "" };
                }
                return updated;
              });
            }} />;
        })}
        <div className="account-entry-table" tabIndex={0} role="region" aria-label="账户结算输入，可横向滚动">
          <div className="account-entry header"><span>加入</span><span>子账户</span><span>开始日期</span><span>结算日期</span><span>期初结余</span><span>期末结余</span><span>期初高水位线</span></div>
          {groupAccounts.length ? groupAccounts.map((account) => {
            const line = lines[account.id];
            const [quarterStart, quarterClosing] = quarterDates(year, quarter);
            const minimumStart = account.start_date && account.start_date > quarterStart ? account.start_date : quarterStart;
            const maximumClosing = account.end_date && account.end_date < quarterClosing ? account.end_date : quarterClosing;
            if (!line) return null;
            const sender = incoming(account.id);
            const paired = Boolean(sender || outgoing(account.id));
            const basis = hwmBasis(account.id, line, snapshots.data, settlements.data, year, quarter);
            const beginningOptions = basis.previous && basis.snapshot ? [basis.snapshot] : basis.options;
            const closingOptions = snapshots.data.filter((snapshot) => snapshot.account_id === account.id && snapshot.as_of_date === line?.closingDate && (line.closingDate === quarterClosing || line.closingDate === account.end_date));
            return <div className="account-entry" key={account.id}>
              <span><input type="checkbox" aria-label={`将子账户 ${account.account_number}加入结算`} disabled={settlementMutationBusy || paired} checked={lines[account.id]?.enabled ?? true} onChange={(e) => updateLine(account.id, { enabled: e.target.checked })} /></span>
              <span><strong>{account.account_number}</strong><small>{account.client_name} · {account.platform_name || "待确认投资平台"} · {account.fee_plan_name}{account.scheme_name && account.scheme_name !== account.platform_name ? ` · ${account.scheme_name}` : ""}</small></span>
              <span><input aria-label={`${account.account_number} 开始日期`} type="date" disabled={settlementMutationBusy || paired || !line?.enabled || Boolean(basis.previous)} min={minimumStart} max={line?.closingDate || maximumClosing} value={line?.startDate || ""} onChange={(e) => updateLine(account.id, { startDate: e.target.value, beginningSnapshotId: "" })} /></span>
              <span><input aria-label={`${account.account_number} 结算日期`} type="date" disabled={settlementMutationBusy || paired || !line?.enabled} min={line?.startDate || minimumStart} max={maximumClosing} value={line?.closingDate || ""} onChange={(e) => updateLine(account.id, { closingDate: e.target.value, closingSnapshotId: "" })} /></span>
              <span><select aria-label={`${account.account_number} 期初结余`} disabled={settlementMutationBusy || !line.enabled || Boolean(basis.previous)} value={basis.snapshot ? String(basis.snapshot.id) : ""} onChange={(e) => updateLine(account.id, { beginningSnapshotId: e.target.value })}><option value="">请选择首次期初结余</option>{beginningOptions.map((snapshot) => <option key={snapshot.id} value={snapshot.id}>{formatDate(snapshot.as_of_date)} · 港币 {snapshot.total_balance} · {snapshot.source_type === "STATEMENT_IMPORT" ? "账单导入" : "手动录入"} · {snapshot.evidence_complete ? "有凭证" : "待补凭证"}</option>)}</select></span>
              {outgoing(account.id) ? <span>按转移证明核实</span> : <span><select aria-label={`${account.account_number} 期末结余`} disabled={settlementMutationBusy || !lines[account.id]?.enabled} value={lines[account.id]?.closingSnapshotId || ""} onChange={(e) => updateLine(account.id, { closingSnapshotId: e.target.value })}><option value="">请选择期末结余</option>{closingOptions.map((snapshot) => <option key={snapshot.id} value={snapshot.id}>港币 {snapshot.total_balance} · {snapshot.source_type === "STATEMENT_IMPORT" ? "账单导入" : "手动录入"} · {snapshot.evidence_complete ? "有凭证" : "待补凭证"}</option>)}</select></span>}
              {paired ? <span>{sender ? "合并期初 " + (pairAmount(opening(sender.id), basis.snapshot) || "待选") : "并入承接户"}</span> :
              <span className="hwm-entry"><input aria-label={`${account.account_number} 期初高水位线`} type="number" min="0" step="0.01" placeholder="由期初结余自动填入" disabled={settlementMutationBusy || !line.enabled || !basis.snapshot} readOnly={Boolean(basis.previous)} value={basis.value} onChange={(e) => updateLine(account.id, { originalHwm: e.target.value })} />
                <small>{basis.previous ? `继承账户结算 #${basis.previous.id} · 下期高水位线 ${basis.amount}` : basis.snapshot ? `首次期初结余 #${basis.snapshot.id} · ${formatDate(basis.snapshot.as_of_date)} · 港币 ${basis.amount}` : "先选择首次结算的期初结余"}</small>
                {basis.modified ? <><input aria-label={`${account.account_number} 首次高水位线修改原因`} value={line.overrideReason} minLength={2} maxLength={500} placeholder="填写修改原因（2至500字）" disabled={settlementMutationBusy || !line.enabled} onChange={(e) => updateLine(account.id, { overrideReason: e.target.value })} />
                  <button className="secondary" type="button" disabled={settlementMutationBusy || !line.enabled || line.overrideReason.trim().length < 2 || basis.confirmed} onClick={() => {
                    if (window.confirm(`确认修改 ${account.account_number} 的首次高水位线？\n期初结余 #${basis.snapshot?.id}（${formatDate(basis.snapshot?.as_of_date)}）：港币 ${basis.amount}\n修改为：港币 ${basis.value}\n原因：${line.overrideReason.trim()}`)) updateLine(account.id, { confirmedBasis: basis.signature });
                  }}>{basis.confirmed ? "首次高水位线修改已确认" : "确认首次高水位线修改"}</button></> : null}
              </span>}
            </div>;
          }) : <EmptyState title="没有匹配账户" detail="选择完整的客户、投资平台和收费计划后，系统只显示同组且已填写开始管理日期的已启用账户。" />}
        </div>
        {workStep === "entry" && groupAccounts.map(account => {
          const line = lines[account.id];
          if (!line?.enabled || outgoing(account.id)) return null;
          const [start, end] = quarterDates(year, quarter);
          const first = account.start_date && account.start_date > start ? account.start_date : start;
          const exit = account.end_date && account.end_date <= end ? account.end_date : null;
          const late = line.startDate > first;
          const basis = hwmBasis(account.id, line, snapshots.data, settlements.data, year, quarter);
          const missing = !basis.previous && !basis.options.length;
          if (!missing && !late && !exit) return null;
          const records = snapshots.data.filter(s => s.account_id === account.id);
          const next = records.filter(s => s.as_of_date > first && s.as_of_date <= (exit || end))
            .sort((a,b) => a.as_of_date.localeCompare(b.as_of_date))[0];
          const closing = records.find(s => s.as_of_date === exit);
          return <section key={account.id} className="invoice-candidate-warning boundary-review">
            <strong>{account.account_number} · 本期管理范围 {first} 至 {exit || end}</strong>
            {missing && <p>缺少与计算起点匹配的结余，请先补同日证明或核实替代证明。
              {next && <>可核对 {next.as_of_date} 的结余（港币 {next.total_balance}），不会自动采用。</>}</p>}
            {(exit || late) && <BoundaryFlows accountId={account.id} first={first} end={end}
              late={late ? line.startDate : undefined} exit={exit} amount={closing?.total_balance} />}
            {late && <>
              <p>特殊期初从 {line.startDate} 起算，之前收益未覆盖。期初快照当日及之前的流水不另计。请先在结算前检查中核对原件和流水。</p>
              <Field label="前段收益处理依据"><input maxLength={500} value={line.startReason ?? ""} disabled={settlementMutationBusy}
                placeholder="填写逐户决定和凭证依据" onChange={e => updateLine(account.id, { startReason: e.target.value })} /></Field>
              <label><input type="checkbox" checked={Boolean(line.startConfirmed)}
                disabled={settlementMutationBusy || !basis.snapshot || (line.startReason?.trim().length ?? 0) < 2}
                onChange={e => updateLine(account.id, { startConfirmed: e.target.checked })} />
                已逐户确认 {account.account_number} 的特殊期初及前段收益处理，保留真实管理日期</label>
            </>}
            {exit && <p>退出日 {exit} · {closing ? "港币 " + closing.total_balance + " " + (closing.remark || "") : "缺少退出前结余，不能补零"}。
              {closing?.total_balance === "0.00" && "请核实零余额是否为清仓后记录。"}
              请核实赎回或转出证明、剩余资产和当日取款，避免重复计入同一笔赎回。</p>}
          </section>;
        })}
        <div className="form-actions"><button className="primary" disabled={settlementMutationBusy || !clientId || !platformId || !planId || !groupAccounts.length} onClick={() => void calculate()}><Calculator size={17} />{busy ? "计算中..." : "计算并保存草稿"}</button></div>
      </Panel>

      </div>
      <div hidden={workStep !== "result"}>
      {workStep === "result" ? <DetailBack label={resultOrigin === "entry" ? "返回填写" : resultOrigin === "history" ? "返回历史记录" : "返回选择"} title="3 · 复核计算结果" disabled={settlementMutationBusy} onBack={() => { if (resultOrigin === "history") { setTask("fee-history"); setWorkStep("select"); } else setWorkStep(resultOrigin); }} /> : null}
      {result ? <Panel id="settlement-result" step="第3步 · 核对结果并锁定" title={`计算结果 · 版本${result.version_no}`} subtitle={`${result.calculation_mode === "ACCOUNT_HWM" ? "账户级高水位线" : "历史组合高水位线"} · Formula ${result.formula_version} · ${result.status === "DRAFT" ? "尚未锁定" : result.status === "FINALIZED" ? "已锁定" : "已作废并冻结为历史"}`}>
        <div className="workflow-current"><strong>{result.status === "DRAFT" ? "当前：草稿待人工复核" : result.status === "FINALIZED" ? "当前：本组合已锁定" : "当前：查看作废历史"}</strong><HelpTip title="当前结算的下一步">{result.status === "DRAFT" ? "逐账户核对金额、高水位线、收费及原始凭证；资料完整后点击“确认并锁定”。若来源有变，先重新计算。" : result.status === "FINALIZED" ? cycleText("核对该客户本季其余组合是否完成，再到账单出具建立或查看客户季度缴费单。") : "本记录不能再次锁定；按原组合重新计算并复核替代版本，保留旧记录供追溯。"}</HelpTip>{result.status === "FINALIZED" ? <a className="text-link" href="#/invoices">前往账单出具</a> : null}</div>
        <div className="settlement-scope"><strong>{result.client_name} · {periodLabel(result.year, result.quarter)}</strong><span>{result.platform_name} · {result.fee_plan_name} · 结算费率 {(result.fee_rate * 100).toFixed(2)}%</span><span>结算 #{result.id} · {result.account_lines.length + result.account_lines.filter(l => l.transfer).length} 个账户</span></div>
        <div className="calculation-grid"><span><small>期初结余</small><Money value={result.beginning} /></span><span><small>净供款</small><Money value={result.net_contribution} /></span><span><small>期末结余</small><Money value={result.closing} /></span><span><small>投资盈亏</small><Money value={result.gain_loss} /></span><span><small>期间费率</small><strong>{result.period_rate == null ? "N/A" : `${(result.period_rate * 100).toFixed(2)}%`}</strong></span><span><small>天数（仅展示）</small><strong>{result.days}</strong></span><span><small>调整后高水位线合计</small><Money value={result.adjusted_hwm} /></span><span><small>各账户超过高水位线的收益合计</small><Money value={result.chargeable_above_hwm} /></span><span className="highlight"><small>各账户服务费合计</small><Money value={result.service_fee} emphasis /></span><span><small>下期高水位线合计</small><Money value={result.next_hwm} /></span></div>
        {[clientId, historyClientId].includes(String(result.client_id)) && result.account_lines.map(line =>
          line.transfer ? <TransferResult key={line.id} line={line} /> : null)}
        {result.account_lines.length && [clientId, historyClientId].includes(String(result.client_id)) ? <div tabIndex={0} role="region" aria-label="可滚动数据表格" className="table-wrap settlement-line-results"><table><thead><tr><th>子账户</th><th>账户期间</th><th>期初结余</th><th>净供款</th><th>期末结余</th><th>期初高水位线</th><th>超过高水位线的收益</th><th>服务费</th><th>凭证</th></tr></thead><tbody>{result.account_lines.map((line) => { const account = accountById.get(line.account_id); return <tr key={line.id}><td><strong>{line.transfer && (line.transfer.source_number + " → ")}{line.account_number}</strong><small className="cell-note">{account ? [account.client_name, account.platform_name || "待确认投资平台", account.scheme_name !== account.platform_name ? account.scheme_name : null].filter(Boolean).join(" · ") : `${result.client_name} · ${result.platform_name}`}</small></td><td>{formatDate(line.start_date)} 至 {formatDate(line.closing_date)}<small className="cell-note">{line.days}天</small>{line.remark && <small className="cell-note">{line.remark}</small>}</td><td><Money value={line.beginning} /></td><td><Money value={line.net_contribution || "0.00"} /></td><td><Money value={line.closing} /></td><td><Money value={line.original_hwm || "0.00"} /><small className="cell-note">{line.transfer ? "合并期初 #" + line.transfer.opening_id + " 和 #" + line.beginning_snapshot_id : line.hwm_source_type === "INITIAL_SNAPSHOT" ? `首次期初结余 #${line.beginning_snapshot_id}` : line.hwm_source_type === "PREVIOUS_SETTLEMENT" ? `继承账户结算 #${line.previous_line_id}` : "历史记录"}</small>{line.hwm_override_confirmed ? <small className="cell-note">修改已确认：{line.hwm_override_reason}</small> : null}</td><td><Money value={line.chargeable_above_hwm || "0.00"} /></td><td><Money value={line.service_fee || "0.00"} /></td><td>{(line.beginning_evidence_count || 0) > 0 && (line.closing_evidence_count || 0) > 0 ? "完整" : "待补"}</td></tr>; })}</tbody></table></div> : null}
        {result.status === "VOID" ? <div className="invoice-candidate-warning">作废原因：{result.void_reason || "未记录"}{result.replaces_settlement_id ? ` · 本记录替代结算 #${result.replaces_settlement_id}` : ""}</div> : null}
        <div className="form-actions">{result.status === "DRAFT" ? <><button className="primary" disabled={settlementMutationBusy} onClick={() => void finalize(result.id)}><CheckCircle2 size={17} />{finalizeBusy ? "锁定中..." : "确认并锁定"}</button><button className="danger" disabled={settlementMutationBusy} onClick={() => void deleteDraft(result)}><Trash2 size={17} />{deleteBusy ? "删除中..." : "删除草稿"}</button></> : result.status === "FINALIZED" ? <><button className="ghost" disabled={settlementMutationBusy} onClick={() => void download(`/api/exports/excel?settlement_ids=${result.id}`, `settlement_${result.id}.xlsx`, { method: "POST" })}><Download size={17} />内部Excel</button><button className="danger" disabled={settlementMutationBusy} onClick={() => void voidFinalized(result)}><Ban size={17} />{voidBusy ? "作废处理中..." : "作废结算"}</button></> : null}</div>
      </Panel> : null}
      </div>

      </TaskView>
      <TaskView id="fee-export" active={task === "fee-export"}>
      <Panel id="settlement-export" title="公司内部财务Excel" subtitle="筛选并选择已锁定结算；系统按公司原Excel模板批量导出，逐子账户保留独立高水位线与服务费">
        <div className="settlement-controls internal-export-filters">
          <Field label="年份"><select value={exportYear} onChange={(e) => setExportYear(Number(e.target.value))}>{exportYears.map((item) => <option key={item} value={item}>{item}</option>)}</select></Field>
          {!isAnnualDataset() && <Field label={cycleText("季度")}><select value={exportQuarter} onChange={(e) => setExportQuarter(e.target.value)}><option value="">{cycleText("全部季度")}</option><option value="1">{cycleText("第一季度")}</option><option value="2">{cycleText("第二季度")}</option><option value="3">{cycleText("第三季度")}</option><option value="4">{cycleText("第四季度")}</option></select></Field>}
          <Field group label="客户"><SearchableSelect label="导出客户" value={exportClientId} onChange={setExportClientId} placeholder="全部客户" options={clients.data.map((item) => ({ value: String(item.id), label: clientIdentityLabel(item, clients.data, accounts.data) }))} /></Field>
          <Field group label="收费计划"><SearchableSelect label="导出收费计划" value={exportPlanId} onChange={setExportPlanId} placeholder="全部收费计划" options={plans.data.map((item) => ({ value: String(item.id), label: item.name }))} /></Field>
        </div>
        {exportableSettlements.length ? <>
          <div className="internal-export-toolbar">
            <label><input type="checkbox" checked={allExportableSelected} onChange={toggleAllExportable} />选择当前筛选结果</label>
            <span>已选择 <strong>{selectedExportSettlements.length}</strong> 份结算</span>
            <span>服务费合计 <Money value={selectedServiceFee.toFixed(2)} emphasis /></span>
            <button className="primary" type="button" disabled={exportBusy || !selectedExportSettlements.length} onClick={() => void exportInternalExcel()}><Download size={17} />{exportBusy ? "正在生成..." : "导出所选内部Excel"}</button>
          </div>
          <div tabIndex={0} role="region" aria-label="可滚动数据表格" className="table-wrap"><table><thead><tr><th>选择</th><th>期间</th><th>客户</th><th>投资平台／收费计划</th><th>子账户 / 平台计划</th><th>口径</th><th>期末结余</th><th>服务费</th></tr></thead><tbody>{exportableSettlements.map((item) => <tr key={item.id}><td><input type="checkbox" aria-label={`选择${periodLabel(item.year, item.quarter)} ${item.client_name} ${item.platform_name} ${item.fee_plan_name} 结算 版本${item.version_no}`} checked={selectedExportIds.includes(item.id)} onChange={() => toggleExportSettlement(item.id)} /></td><td>{periodLabel(item.year, item.quarter)}</td><td>{item.client_name}</td><td>{item.platform_name}<small className="cell-note">{item.fee_plan_name}</small></td><td><SettlementAccountList item={item} accountById={accountById} clientId={exportClientId} /></td><td>{item.calculation_mode === "ACCOUNT_HWM" ? "账户级" : "历史组合"}</td><td><Money value={item.closing} /></td><td><Money value={item.service_fee} /></td></tr>)}</tbody></table></div>
        </> : <EmptyState title="没有可导出的结算" detail="当前筛选条件下没有已锁定结算。草稿和已作废不会进入内部财务Excel。" />}
      </Panel>

      </TaskView>
      <TaskView id="fee-history" active={task === "fee-history"}>
      <GeneratedBills invoices={invoices.data} />
      <Panel id="settlement-history" title="计算记录"><div className="list-search"><Field group label="客户"><SearchableSelect label="历史结算客户" value={historyClientId} disabled={settlementMutationBusy} onChange={(value) => { setHistoryClientId(value); invalidateResult(); }} placeholder="搜索并选定客户后显示账户" options={clients.data.map((item) => ({ value: String(item.id), label: clientIdentityLabel(item, clients.data, accounts.data) }))} /></Field><Field label="搜索结算客户、平台、计划或账户"><input type="search" value={historySearch} onChange={(event) => setHistorySearch(event.target.value)} placeholder={isAnnualDataset() ? "客户、平台、计划、账户或2026年度" : "客户、平台、计划、账户或2026年第2季度"} /></Field><Field label="计算锁定状态"><select value={historyStatus} onChange={(event) => setHistoryStatus(event.target.value)}><option value="">全部状态</option><option value="DRAFT">待锁定</option><option value="FINALIZED">已锁定</option><option value="VOID">已作废</option></select></Field></div>{settlements.loading ? <Loading /> : history.length ? <div tabIndex={0} role="region" aria-label="可滚动数据表格" className="table-wrap"><table><thead><tr><th>期间／版本</th><th>客户</th><th>投资平台／收费计划</th><th>子账户 / 平台计划</th><th>口径</th><th>期末结余</th><th>服务费</th><th>状态</th></tr></thead><tbody>{historyPages.rows.map((item) => <tr key={item.id} onClick={() => showHistoricalResult(item)} onKeyDown={(event) => { if (!settlementMutationBusy && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); showHistoricalResult(item); } }} role="button" tabIndex={settlementMutationBusy ? -1 : 0} aria-label={`查看${periodLabel(item.year, item.quarter)} ${item.client_name} ${item.platform_name} ${item.fee_plan_name} 结算 版本${item.version_no}`} className={settlementMutationBusy ? "" : "clickable"}><td>{periodLabel(item.year, item.quarter)}<small className="cell-note">版本{item.version_no}{item.replaces_settlement_id ? ` · replaces #${item.replaces_settlement_id}` : ""}</small></td><td>{item.client_name}</td><td>{item.platform_name}<small className="cell-note">{item.fee_plan_name}</small></td><td><SettlementAccountList item={item} accountById={accountById} clientId={historyClientId} /></td><td>{item.calculation_mode === "ACCOUNT_HWM" ? "账户级" : "历史组合"}</td><td><Money value={item.closing} /></td><td><Money value={item.service_fee} /></td><td><SettlementBillingStatus settlement={item} invoices={invoices.data} />{item.status === "VOID" && item.void_reason ? <small className="cell-note">{item.void_reason}</small> : null}</td></tr>)}</tbody></table></div> : <EmptyState title="暂无结算" detail={cycleText("调整搜索和状态筛选，或上方建立第一份季度结算。")} />}<Pagination {...historyPages} /></Panel>
      </TaskView>
    </div>
  );
}
