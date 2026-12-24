import { isAnnualDataset, periodLabel, cycleText } from "../settlementCycle";
import { datasetUrl } from "../datasetSession";
import { DetailBack } from "../Progressive";
import { TaskTabs, TaskView, TaskHelp } from "../TaskTabs";
import { paymentMethodLabel } from "../uiText";
import { clientIdentityLabel, formatDate } from "../types";
import InvoiceCorrectionForm, { type CorrectionChoice } from "../InvoiceCorrectionForm";
import { InvoiceHistoryLinks } from "../GeneratedBills";
import PaymentEvidenceDialog from "../PaymentEvidenceDialog";
import SearchableSelect, { matchesSearch } from "../SearchableSelect";
import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { Ban, CheckCircle2, FileDown, FilePlus2, ReceiptText, RotateCcw } from "lucide-react";
import { api, download, patchJson, postJson } from "../api";
import { EmptyState, ErrorBanner, Field, Loading, Money, PageHeader, Panel, StatusBadge, Pagination, WorkflowSection, WorkflowStep } from "../components";
import { useCoverage, confirmCoverage, reviewReplacement } from "../InvoiceCoverage";
import { todayIso, useApiList, usePagination } from "../hooks";
import { settlementSourcesFollowOriginal } from "../invoiceSources";
import { useFormAction } from "../useFormAction";
import type { Account, Company, FeePlan, Invoice, InvoiceCorrection, Settlement } from "../types";

type UploadedAttachment = {
  id: number;
  entity_type: string;
  entity_id: number | null;
  original_name: string;
  duplicate?: boolean;
};

function invoicePdfDownloadName(invoice: Invoice, language: "zh" | "en") {
  const safeNumber = (invoice.invoice_number || "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/g, "");
  const readablePrefix = safeNumber.slice(0, 130).replace(/[. ]+$/g, "");
  return `${readablePrefix || "Invoice"}-record-${invoice.id}_${language}.pdf`;
}

const ACTIVE_INVOICE_STATUSES = new Set<Invoice["lifecycle_status"]>(["DRAFT", "ISSUING", "ISSUED"]);

type InvoiceCandidateLine = {
  id: number;
  settlement_id: number;
  platform_name: string;
  fee_plan_name?: string;
  fee_rate_percent?: number;
  account_number: string;
  scheme_name: string | null;
  start_date: string | null;
  closing_date: string | null;
  service_fee: string;
};

type InvoiceCandidate = {
  key: string;
  clientId: number;
  clientName: string;
  year: number;
  quarter: number;
  sourceIds: number[];
  feePlanName: string;
  companyName: string;
  payeeCompanyId: number | null;
  fcName: string;
  sourceCount: number;
  totalCents: number;
  accountLines: InvoiceCandidateLine[];
};

function invoiceGroupKey(clientId: number, year: number, quarter: number) {
  return `${clientId}:${year}:${quarter}`;
}

function moneyToCents(value: string | null | undefined) {
  return parseMoneyInput(value ?? "0.00") ?? 0;
}

function parseMoneyInput(value: string) {
  const normalized = (value ?? "0.00").trim();
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(normalized);
  if (!match) return null;
  const cents = Number(match[2]) * 100 + Number((match[3] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(cents)) return null;
  return match[1] ? -cents : cents;
}

function moneyFromCents(value: number) {
  return (value / 100).toFixed(2);
}

async function uploadUnclaimedProof(file: File, entityType: "PAYMENT" | "PAYMENT_REFUND") {
  const data = new FormData();
  data.set("file", file);
  data.set("entity_type", entityType);
  return api<UploadedAttachment>("/api/attachments", { method: "POST", body: data });
}

type PendingRefund = {
  payment_id: number;
  refund_date: string;
  amount: string;
  method: string;
  reason: string;
  proof: File;
};

type RefundRequest = Omit<PendingRefund, "proof"> & { proof_attachment_id: number };

function InvoiceLifecycleBadge({ invoice }: { invoice: Pick<Invoice, "lifecycle_status" | "invoice_number" | "last_issue_status"> }) {
  const value = invoice.lifecycle_status;
  if (value === "ISSUED") return <span className="status status-issued">账单已生成</span>;
  if (value === "VOID" && invoice.invoice_number) return <span className="status status-void">账单已作废</span>;
  if (value === "DRAFT" && invoice.last_issue_status === "FAILED") return <span className="status status-void">出具失败</span>;
  return value === "ISSUING"
    ? <span className="status status-issuing">出具中</span>
    : <StatusBadge value={value} />;
}

function AccountLineTable({ lines }: { lines: InvoiceCandidateLine[] }) {
  return lines.length ? (
    <div tabIndex={0} role="region" aria-label="可滚动数据表格" className="table-wrap invoice-account-lines">
      <table>
        <thead><tr><th>投资平台 / 收费计划</th><th>子账户 / 平台计划</th><th>账户期间</th><th>锁定服务费</th></tr></thead>
        <tbody>{lines.map((line) => (
          <tr key={`${line.settlement_id}:${line.id}`}>
            <td>{line.platform_name}<small className="cell-note">{line.fee_plan_name || "历史来源"}{line.fee_rate_percent != null && Number.isFinite(line.fee_rate_percent) ? ` · ${line.fee_rate_percent.toFixed(2)}%` : ""}</small></td>
            <td><strong>{line.account_number}</strong><small className="cell-note">平台计划（当前资料）· {line.scheme_name?.trim() || "未填写"}</small><small className="cell-note">结算 #{line.settlement_id}</small></td>
            <td>{formatDate(line.start_date)}<small className="cell-note">至 {formatDate(line.closing_date)}</small></td>
            <td><Money value={line.service_fee} /></td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  ) : <EmptyState title="暂无账户收费明细" detail="该账单没有可展示的冻结账户行。" />;
}

export default function InvoicesPage({ notify, mode = "issue" }: { notify: (message: string) => void; mode?: "issue" | "payment" }) {
  const accounts = useApiList<Account>("/api/accounts");
  const invoices = useApiList<Invoice>("/api/invoices");
  const settlements = useApiList<Settlement>("/api/settlements");
  const corrections = useApiList<InvoiceCorrection>("/api/invoice-corrections");
  const companies = useApiList<Company>("/api/companies");
  const plans = useApiList<FeePlan>("/api/fee-plans");
  const [directoryTask, setDirectoryTask] = useState<"invoice-new" | "invoice-list">(() => Number(window.location.hash.split("/")[2]) ? "invoice-list" : "invoice-new");
  const [payeeCompanyId, setPayeeCompanyId] = useState("");
  const [showCorrection, setShowCorrection] = useState(false);
  const [editingCorrection, setEditingCorrection] = useState<InvoiceCorrection | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(() => Number(window.location.hash.split("/")[2]) || null);
  useEffect(() => {
    const selectFromAddress = () => {
      if (window.location.hash.split("/")[1] === (mode === "payment" ? "payments" : "invoices")) {
        setSelectedId(Number(window.location.hash.split("/")[2]) || null);
        if (Number(window.location.hash.split("/")[2])) setDirectoryTask("invoice-list");
      }
    };
    window.addEventListener("hashchange", selectFromAddress);
    return () => window.removeEventListener("hashchange", selectFromAddress);
  }, [mode]);
  const [candidateKey, setCandidateKey] = useState("");
  const [invoiceSearch, setInvoiceSearch] = useState("");
  const [invoiceFilter, setInvoiceFilter] = useState("");
  const [filterYear, setFilterYear] = useState("");
  const [filterQuarter, setFilterQuarter] = useState("");
  const [filterClientId, setFilterClientId] = useState("");
  const [filterPlanId, setFilterPlanId] = useState("");
  const [filterCompanyId, setFilterCompanyId] = useState("");
  const [filterFcId, setFilterFcId] = useState("");
  const [proofInvoiceId, setProofInvoiceId] = useState<number | null>(null);
  const invoiceYears = [...new Set(invoices.data.map((item) => item.year))].sort((a, b) => b - a);
  const invoiceClients = [...new Map(invoices.data.map((item) => [item.client_id, { id: item.client_id, name: item.client_name || "待核对客户", fc_name: item.fc_name }])).values()];
  const clientOptions = invoiceClients.map((client) => ({ value: String(client.id), label: clientIdentityLabel(client, invoiceClients, accounts.data) }));
  const fcOptions = [...new Map(invoices.data.filter((item) => item.fc_id != null).map((item) => [item.fc_id, { value: String(item.fc_id), label: `${item.fc_name || "待补全中介人"} · #${item.fc_id}` }])).values()];
  const proofInvoice = invoices.data.find((item) => item.id === proofInvoiceId && item.lifecycle_status === "ISSUED" && item.payment_status === "PAID");
  function changeFilter(setter: (value: string) => void, value: string) {
    setter(value); setSelectedId(null); setProofInvoiceId(null);
  }
  const visibleInvoices = invoices.data.filter((item) => (mode === "issue" || item.lifecycle_status === "ISSUED" || (item.lifecycle_status === "VOID" && Boolean(item.invoice_number))) && matchesSearch(`${item.client_name ?? ""} ${item.invoice_number ?? ""}`, invoiceSearch)
    && (!filterYear || item.year === Number(filterYear))
    && (!filterQuarter || item.quarter === Number(filterQuarter))
    && (!filterClientId || item.client_id === Number(filterClientId))
    && (!filterPlanId || (item.fee_plan_ids?.length ? item.fee_plan_ids : [item.fee_plan_id]).includes(Number(filterPlanId)))
    && (!filterCompanyId || item.payee_company_id === Number(filterCompanyId))
    && (!filterFcId || item.fc_id === Number(filterFcId))
    && (!invoiceFilter || (invoiceFilter === "OVERDUE" ? item.is_overdue : invoiceFilter === "PAID" || invoiceFilter === "UNPAID" || invoiceFilter === "NOT_REQUIRED" ? item.lifecycle_status === "ISSUED" && item.payment_status === invoiceFilter : item.lifecycle_status === invoiceFilter)));
  const invoicePages = usePagination(visibleInvoices, `${invoiceSearch}:${invoiceFilter}:${filterYear}:${filterQuarter}:${filterClientId}:${filterPlanId}:${filterCompanyId}:${filterFcId}`);
  const [error, setError] = useState("");
  const draftAction = useFormAction(setError, notify);
  const [paymentBusy, setPaymentBusy] = useState(false);
  const [correctionBusy, setCorrectionBusy] = useState(false);
  const [invoiceVoidBusy, setInvoiceVoidBusy] = useState(false);
  const [issueBusy, setIssueBusy] = useState(false);
  const [recoveryBusy, setRecoveryBusy] = useState<"COMPLETE" | "RETURN_TO_DRAFT" | "">("");
  const [paymentDifference, setPaymentDifference] = useState("0.00");
  const [replacementInvoiceId, setReplacementInvoiceId] = useState("");
  const [retainedAmounts, setRetainedAmounts] = useState<Record<number, string>>({});
  const [refundAmounts, setRefundAmounts] = useState<Record<number, string>>({});
  const [correctionDifference, setCorrectionDifference] = useState("0.00");
  const paymentBusyRef = useRef(false);
  const correctionBusyRef = useRef(false);
  const invoiceVoidBusyRef = useRef(false);
  const issueBusyRef = useRef(false);
  const recoveryBusyRef = useRef(false);
  const selected = invoices.data.find((item) => item.id === selectedId) || null;
  const selectedOriginalCorrection = corrections.data.find((item) =>
    item.original_invoice.id === selectedId) ?? null;
  const selectedReplacementCorrection = corrections.data.find((item) =>
    item.replacement_invoice?.id === selectedId) ?? null;
  const selectedCorrection = selectedOriginalCorrection ?? selectedReplacementCorrection;
  const hasIncompleteHistoricalFunds = Boolean(
    selected && selected.payment_status === "UNPAID" && selected.payments.length,
  );
  const invoiceMutationBusy = draftAction.pending || paymentBusy || correctionBusy || invoiceVoidBusy || issueBusy || Boolean(recoveryBusy);
  const correctionContextReady = !corrections.loading
    && !settlements.loading
    && !corrections.error
    && !settlements.error;

  useEffect(() => {
    setPaymentDifference("0.00");
    setShowCorrection(false);
  }, [selectedId]);

  useEffect(() => {
    const openCorrection = selectedOriginalCorrection?.status === "OPEN"
      ? selectedOriginalCorrection
      : null;
    setReplacementInvoiceId("");
    setRetainedAmounts(Object.fromEntries(
      openCorrection?.payments.map((payment) => [payment.id, payment.amount]) ?? [],
    ));
    setRefundAmounts(Object.fromEntries(
      openCorrection?.payments.map((payment) => [payment.id, "0.00"]) ?? [],
    ));
    setCorrectionDifference("0.00");
  }, [selectedOriginalCorrection?.id, selectedOriginalCorrection?.status]);
  const candidateState = useMemo(() => {
    const activeInvoices = invoices.data.filter((invoice) => ACTIVE_INVOICE_STATUSES.has(invoice.lifecycle_status));
    const claimedSettlementIds = new Set(activeInvoices.flatMap((invoice) =>
      invoice.settlement_ids?.length ? invoice.settlement_ids : [invoice.settlement_id]));
    const correctionSourceIds = new Set<number>();
    for (const correction of corrections.data.filter((item) => item.status === "OPEN" && item.recalculate_settlements)) {
      const original = invoices.data.find((invoice) => invoice.id === correction.original_invoice.id);
      for (const settlementId of original?.settlement_ids ?? []) correctionSourceIds.add(settlementId);
    }
    const activeInvoiceGroups = new Set(activeInvoices.map((invoice) =>
      invoiceGroupKey(invoice.client_id, invoice.year, invoice.quarter)));
    const groups = new Map<string, Settlement[]>();

    for (const settlement of settlements.data) {
      if (settlement.status !== "FINALIZED") continue;
      const key = invoiceGroupKey(settlement.client_id, settlement.year, settlement.quarter);
      groups.set(key, [...(groups.get(key) ?? []), settlement]);
    }

    const candidates: InvoiceCandidate[] = [];
    let lateSettlementGroupCount = 0;
    let ownershipMismatchGroupCount = 0;

    for (const [key, groupedSettlements] of groups) {
      const availableSettlements = groupedSettlements.filter((settlement) =>
        !claimedSettlementIds.has(settlement.id) && !correctionSourceIds.has(settlement.id))
        .sort((a, b) => a.platform_id - b.platform_id || a.fee_plan_id - b.fee_plan_id || a.id - b.id);
      if (activeInvoiceGroups.has(key)) {
        if (availableSettlements.length) lateSettlementGroupCount += 1;
        continue;
      }
      if (!availableSettlements.length) continue;

      const fcIds = new Set(availableSettlements.map((settlement) => settlement.fc_id));
      if (fcIds.size !== 1 || availableSettlements[0].fc_id == null) {
        ownershipMismatchGroupCount += 1;
        continue;
      }

      const totalCents = availableSettlements.reduce((total, settlement) => total + moneyToCents(settlement.service_fee), 0);
      if (totalCents < 0) continue;
      const first = availableSettlements[0];
      const openCorrection = corrections.data.find((correction) => correction.status === "OPEN" &&
        invoices.data.some((invoice) => invoice.id === correction.original_invoice.id &&
          invoiceGroupKey(invoice.client_id, invoice.year, invoice.quarter) === key));
      const originalInvoice = invoices.data.find((invoice) => invoice.id === openCorrection?.original_invoice.id);
      const accountLines = availableSettlements.flatMap((settlement) => settlement.account_lines.length
        ? settlement.account_lines.map((line) => ({
            id: line.id,
            settlement_id: settlement.id,
            platform_name: settlement.platform_name,
            fee_plan_name: settlement.fee_plan_name,
            fee_rate_percent: settlement.fee_rate * 100,
            account_number: line.transfer ? line.transfer.source_number + " -> " + line.account_number : line.account_number,
            scheme_name: line.scheme_name,
            start_date: line.start_date,
            closing_date: line.closing_date,
            service_fee: line.service_fee ?? "0.00",
          }))
        : [{
            id: -settlement.id,
            settlement_id: settlement.id,
            platform_name: settlement.platform_name,
            fee_plan_name: settlement.fee_plan_name,
            fee_rate_percent: settlement.fee_rate * 100,
            account_number: "历史组合",
            scheme_name: null,
            start_date: settlement.start_date,
            closing_date: settlement.closing_date,
            service_fee: settlement.service_fee,
          }]);
      candidates.push({
        key,
        clientId: first.client_id,
        clientName: first.client_name,
        year: first.year,
        quarter: first.quarter,
        sourceIds: availableSettlements.map(item => item.id),
        feePlanName: [...new Set(availableSettlements.map((item) => item.fee_plan_name))].join(" / "),
        companyName: openCorrection?.target_company_name ?? originalInvoice?.company_name ?? "请选择收款公司",
        payeeCompanyId: openCorrection ? openCorrection.target_company_id ?? originalInvoice?.payee_company_id ?? null : null,
        fcName: first.fc_name ?? "未冻结中介人",
        sourceCount: availableSettlements.length,
        totalCents,
        accountLines,
      });
    }

    candidates.sort((left, right) => right.year - left.year || right.quarter - left.quarter || left.clientName.localeCompare(right.clientName, "zh-Hans-CN"));
    return { candidates, lateSettlementGroupCount, ownershipMismatchGroupCount };
  }, [settlements.data, invoices.data, corrections.data, accounts.data]);
  const selectedCandidate = candidateState.candidates.find((candidate) => candidate.key === candidateKey) ?? null;
  const draftCoverage = useCoverage(selectedCandidate && {
    client_id: selectedCandidate.clientId, year: selectedCandidate.year, quarter: selectedCandidate.quarter,
  }, selectedCandidate?.sourceIds ?? [], "create");
  const issueCoverage = useCoverage(mode === "issue" && selected?.lifecycle_status === "DRAFT" ? selected : null,
    selected?.settlement_ids?.length ? selected.settlement_ids : selected ? [selected.settlement_id] : [], "issue-" + selected?.id);
  const pendingReplacementCorrection = useMemo(() => {
    if (!selected || selected.lifecycle_status !== "ISSUED") return null;
    const settlementById = new Map(settlements.data.map((settlement) => [settlement.id, settlement]));
    for (const correction of corrections.data) {
      if (correction.status !== "OPEN") continue;
      const original = invoices.data.find((invoice) => invoice.id === correction.original_invoice.id);
      if (!original
        || selected.id === original.id
        || selected.client_id !== original.client_id
        || selected.year !== original.year
        || selected.quarter !== original.quarter) continue;
      const originalSettlementIds = original.settlement_ids?.length
        ? original.settlement_ids
        : [original.settlement_id];
      const selectedSettlementIds = selected.settlement_ids?.length
        ? selected.settlement_ids
        : [selected.settlement_id];
      if (settlementSourcesFollowOriginal(originalSettlementIds, selectedSettlementIds, settlementById, !correction.recalculate_settlements)) {
        return correction;
      }
    }
    return null;
  }, [corrections.data, invoices.data, selected, settlements.data]);
  const replacementCandidates = useMemo(() => {
    if (!selectedOriginalCorrection || selectedOriginalCorrection.status !== "OPEN") return [];
    const original = invoices.data.find((invoice) => invoice.id === selectedOriginalCorrection.original_invoice.id);
    if (!original) return [];
    const alreadyLinked = new Set(corrections.data.flatMap((correction) =>
      correction.replacement_invoice ? [correction.replacement_invoice.id] : []));
    const settlementById = new Map(settlements.data.map((settlement) => [settlement.id, settlement]));
    const originalSettlementIds = original.settlement_ids?.length
      ? original.settlement_ids
      : [original.settlement_id];
    return invoices.data.filter((invoice) =>
      invoice.id !== original.id
      && invoice.lifecycle_status === "ISSUED"
      && invoice.client_id === original.client_id
      && invoice.year === original.year
      && invoice.quarter === original.quarter
      && (invoice.payment_status === "UNPAID" || invoice.payment_status === "NOT_REQUIRED")
      && !invoice.payments.length
      && moneyToCents(invoice.adjustment_amount) === 0
      && !alreadyLinked.has(invoice.id)
      && invoice.payee_company_id === (selectedOriginalCorrection.target_company_id ?? original.payee_company_id)
      && settlementSourcesFollowOriginal(
        originalSettlementIds,
        invoice.settlement_ids?.length ? invoice.settlement_ids : [invoice.settlement_id],
        settlementById,
        !selectedOriginalCorrection.recalculate_settlements,
      ));
  }, [corrections.data, invoices.data, selectedOriginalCorrection, settlements.data]);
  const selectedReplacementCandidate = replacementCandidates.find((invoice) =>
    invoice.id === Number(replacementInvoiceId)) ?? null;
  const correctionOriginal = invoices.data.find((invoice) => invoice.id === selectedCorrection?.original_invoice.id);
  const activeReplacement = correctionOriginal ? invoices.data.find((invoice) => invoice.id !== correctionOriginal.id
    && ACTIVE_INVOICE_STATUSES.has(invoice.lifecycle_status) && invoice.client_id === correctionOriginal.client_id
    && invoice.year === correctionOriginal.year && invoice.quarter === correctionOriginal.quarter) : null;
  const correctionSourcesReady = Boolean(selectedCorrection && correctionOriginal && settlementSourcesFollowOriginal(
    correctionOriginal.settlement_ids?.length ? correctionOriginal.settlement_ids : [correctionOriginal.settlement_id],
    settlements.data.filter((item) => item.client_id === correctionOriginal.client_id && item.year === correctionOriginal.year
      && item.quarter === correctionOriginal.quarter && item.status === "FINALIZED").map((item) => item.id),
    new Map(settlements.data.map((item) => [item.id, item])), !selectedCorrection.recalculate_settlements,
  ));
  const retainedTotalCents = Object.values(retainedAmounts).reduce(
    (total, amount) => total + moneyToCents(amount), 0,
  );
  const correctionTargetBalanced = Boolean(
    selectedReplacementCandidate
    && retainedTotalCents + moneyToCents(correctionDifference) === moneyToCents(selectedReplacementCandidate.amount),
  );

  function createDraft(event: FormEvent<HTMLFormElement>) {
    if (!selectedCandidate) { event.preventDefault(); setError(cycleText("请选择可建立账单的客户季度组合")); return; }
    const payeeId = selectedCandidate.payeeCompanyId ?? (Number(payeeCompanyId) || null);
    if (!payeeId) { event.preventDefault(); setError("请选择本次账单的收款公司"); return; }
    const review = draftCoverage.report && confirmCoverage(draftCoverage.report, "建立草稿");
    if (!review) { event.preventDefault(); return; }
    return draftAction.submit(event, {
      save: async (data) => {
        const result = await postJson<Invoice>("/api/invoices", {
          ...review, client_id: selectedCandidate.clientId, year: selectedCandidate.year,
          quarter: selectedCandidate.quarter,
          payee_company_id: payeeId,
          language: data.get("language"),
        });
        setSelectedId(result.id);
        setDirectoryTask("invoice-list");
      },
      afterSave: () => { setCandidateKey(""); setPayeeCompanyId(""); },
      refresh: invoices.reload,
      message: "账单 草稿已建立",
    });
  }

  function showInvoice(id: number) {
    setDirectoryTask("invoice-list");
    setSelectedId(id);
    window.setTimeout(() => {
      const panel = document.getElementById("invoice-detail");
      panel?.scrollIntoView?.({ block: "start" });
      panel?.focus({ preventScroll: true });
    }, 0);
  }

  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || issueBusyRef.current || invoiceVoidBusyRef.current) return;
    const target = selected;
    const data = new FormData(event.currentTarget);
    const review = issueCoverage.report && confirmCoverage(issueCoverage.report, "正式出具");
    if (!review) return;
    issueBusyRef.current = true;
    try {
      setIssueBusy(true);
      setError("");
      await postJson<Invoice>(`/api/invoices/${target.id}/issue`, { ...review, issue_date: data.get("issue_date"), due_date: data.get("due_date") || null, language: data.get("language") });
      await invoices.reload();
      notify("账单已出具并锁定编号");
    } catch (err) {
      const message = err instanceof Error ? err.message : "出具失败";
      await invoices.reload();
      setError(message);
    } finally {
      issueBusyRef.current = false;
      setIssueBusy(false);
    }
  }

  async function addPayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || !correctionContextReady || pendingReplacementCorrection || paymentBusyRef.current || correctionBusyRef.current || invoiceVoidBusyRef.current) return;
    const target = selected;
    const form = event.currentTarget;
    const data = new FormData(form);
    let uploadedProofId: number | null = null;
    paymentBusyRef.current = true;
    try {
      setError("");
      setPaymentBusy(true);
      const paymentDate = String(data.get("payment_date") || "").trim();
      const amount = String(data.get("amount") || "").trim();
      const companyDifference = String(data.get("company_difference") || "0.00").trim();
      const differenceReason = String(data.get("difference_reason") || "").trim();
      const amountCents = parseMoneyInput(amount);
      const differenceCents = parseMoneyInput(companyDifference);
      if (!paymentDate) throw new Error("必须填写收款日期");
      if (amountCents == null || amountCents <= 0) throw new Error("实际现金必须为大于0且最多两位小数的金额");
      if (differenceCents == null || differenceCents < 0) throw new Error("公司承担差额必须为非负且最多两位小数的金额");
      if (amountCents + differenceCents !== moneyToCents(target.amount)) {
        throw new Error(`实际现金与公司承担差额必须精确等于账单金额 港币 ${target.amount}`);
      }
      if (differenceCents > 0 && !differenceReason) throw new Error("公司承担差额大于0时必须填写原因");
      const proof = data.get("proof");
      if (!(proof instanceof File) || !proof.size) throw new Error("必须选择付款凭证文件");
      const uploaded = await uploadUnclaimedProof(proof, "PAYMENT");
      uploadedProofId = uploaded.id;
      await postJson<Invoice>(`/api/invoices/${target.id}/payments`, {
        payment_date: paymentDate,
        amount,
        method: String(data.get("method") || "BANK_TRANSFER"),
        proof_attachment_id: uploaded.id,
        company_difference: companyDifference,
        difference_reason: differenceReason || null,
        remark: String(data.get("remark") || "").trim() || null,
      });
      form.reset();
      setPaymentDifference("0.00");
      await Promise.all([invoices.reload(), corrections.reload()]);
      notify("付款已一次确认并锁定凭证");
    } catch (err) {
      const message = err instanceof Error ? err.message : "付款登记失败";
      if (uploadedProofId != null) {
        try {
          const refreshed = await api<Invoice>(`/api/invoices/${target.id}`);
          if (refreshed.payments.some((payment) => payment.proof_attachment_id === uploadedProofId)) {
            form.reset();
            setPaymentDifference("0.00");
            await Promise.all([invoices.reload(), corrections.reload()]);
            notify("付款已一次确认并锁定凭证");
            return;
          }
        } catch {
          // Preserve the original error and the selected file for a safe retry.
        }
      }
      // Local validation/upload failures cannot have changed invoice accounting.
      // Reloading here would unmount the form and erase the user's inputs.
      if (uploadedProofId != null) await Promise.all([invoices.reload(), corrections.reload()]);
      setError(message);
    } finally {
      paymentBusyRef.current = false;
      setPaymentBusy(false);
    }
  }

  async function saveCorrection(choice: CorrectionChoice) {
    if (!selected || !correctionContextReady || invoiceMutationBusy || correctionBusyRef.current) return;
    correctionBusyRef.current = true;
    setCorrectionBusy(true);
    setError("");
    try {
      if (editingCorrection) {
        await patchJson<InvoiceCorrection>(`/api/invoice-corrections/${editingCorrection.id}`, {
          ...choice, expected_revision: editingCorrection.revision_no,
        });
      } else {
        await postJson<InvoiceCorrection>(`/api/invoices/${selected.id}/corrections`, choice);
      }
      setShowCorrection(false);
      await Promise.all([invoices.reload(), corrections.reload(), settlements.reload()]);
      notify(choice.recalculate_settlements ? "更正已保存；请完成结算版本链后建立替代账单" : "更正已保存；可直接建立替代账单，原结算和金额保持不变");
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存更正失败");
      await Promise.all([invoices.reload(), corrections.reload(), settlements.reload()]);
    } finally {
      correctionBusyRef.current = false;
      setCorrectionBusy(false);
    }
  }

  async function createReplacement(correction: InvoiceCorrection) {
    const original = invoices.data.find((invoice) => invoice.id === correction.original_invoice.id);
    if (!original || invoiceMutationBusy || correctionBusyRef.current) return;
    const existing = invoices.data.find((invoice) => invoice.id !== original.id && ACTIVE_INVOICE_STATUSES.has(invoice.lifecycle_status)
      && invoiceGroupKey(invoice.client_id, invoice.year, invoice.quarter)
        === invoiceGroupKey(original.client_id, original.year, original.quarter));
    if (existing) { if (mode === "payment") window.location.hash = `/invoices/${existing.id}`; else setSelectedId(existing.id); return; }
    correctionBusyRef.current = true;
    setCorrectionBusy(true);
    setError("");
    try {
      const review = await reviewReplacement(original);
      if (!review) return;
      const draft = await postJson<Invoice>("/api/invoices", { ...review, client_id: original.client_id, year: original.year,
        quarter: original.quarter, language: original.language });
      await invoices.reload();
      if (mode === "payment") window.location.hash = `/invoices/${draft.id}`; else setSelectedId(draft.id);
      notify("替代草稿已建立；请核对新收款公司及付款期限后签发");
    } catch (err) {
      setError(err instanceof Error ? err.message : "建立替代草稿失败");
      await invoices.reload();
    } finally {
      correctionBusyRef.current = false;
      setCorrectionBusy(false);
    }
  }

  async function completeCorrection(event: FormEvent<HTMLFormElement>, correction: InvoiceCorrection) {
    event.preventDefault();
    if (!correctionContextReady || correctionBusyRef.current || paymentBusyRef.current || invoiceVoidBusyRef.current) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const replacementId = Number(data.get("replacement_invoice_id"));
    const replacement = replacementCandidates.find((invoice) => invoice.id === replacementId);
    if (!replacement) {
      setError("请选择已经出具且通过来源校验的替代账单");
      return;
    }
    correctionBusyRef.current = true;
    try {
      setCorrectionBusy(true);
      setError("");
      const retainedAllocations: Array<{ payment_id: number; amount: string }> = [];
      const pendingRefunds: PendingRefund[] = [];
      let retainedTotalCents = 0;
      for (const payment of correction.payments) {
        const retained = String(data.get(`retained_${payment.id}`) || "0.00").trim();
        const refundAmount = String(data.get(`refund_${payment.id}`) || "0.00").trim();
        const retainedCents = parseMoneyInput(retained);
        const refundCents = parseMoneyInput(refundAmount);
        if (retainedCents == null || retainedCents < 0 || refundCents == null || refundCents < 0) {
          throw new Error(`付款记录 #${payment.id} 的留存分配与退款必须为非负且最多两位小数的金额`);
        }
        if (retainedCents + refundCents !== moneyToCents(payment.amount)) {
          throw new Error(`付款记录 #${payment.id} 的留存分配与退款必须精确等于本轮可处置现金 港币 ${payment.amount}`);
        }
        retainedTotalCents += retainedCents;
        retainedAllocations.push({ payment_id: payment.id, amount: retained });
        if (refundCents > 0) {
          const refundDate = String(data.get(`refund_date_${payment.id}`) || "").trim();
          const method = String(data.get(`refund_method_${payment.id}`) || "").trim();
          const reason = String(data.get(`refund_reason_${payment.id}`) || "").trim();
          const proof = data.get(`refund_proof_${payment.id}`);
          if (!refundDate) throw new Error(`付款记录 #${payment.id} 有退款金额时必须填写退款日期`);
          if (!method) throw new Error(`付款记录 #${payment.id} 有退款金额时必须选择退款方式`);
          if (reason.length < 2 || reason.length > 500) {
            throw new Error(`付款记录 #${payment.id} 的退款原因必须为2至500个字符`);
          }
          if (!(proof instanceof File) || !proof.size) {
            throw new Error(`付款记录 #${payment.id} 有退款金额时必须选择退款凭证`);
          }
          pendingRefunds.push({
            payment_id: payment.id,
            refund_date: refundDate,
            amount: refundAmount,
            method,
            reason,
            proof,
          });
        }
      }
      const companyDifference = String(data.get("company_difference") || "0.00").trim();
      const differenceReason = String(data.get("difference_reason") || "").trim();
      const differenceCents = parseMoneyInput(companyDifference);
      if (differenceCents == null || differenceCents < 0) {
        throw new Error("替代账单公司承担差额必须为非负且最多两位小数的金额");
      }
      if (!correction.payments.length && differenceCents !== 0) {
        throw new Error("原账单没有付款记录时不能在更正完成步骤登记公司承担差额");
      }
      if (differenceCents > 0 && !differenceReason) throw new Error("公司承担差额大于0时必须填写原因");
      if (correction.payments.length && retainedTotalCents + differenceCents !== moneyToCents(replacement.amount)) {
        throw new Error(`留存现金与公司承担差额必须精确等于替代账单金额 港币 ${replacement.amount}`);
      }

      const refunds: RefundRequest[] = [];
      for (const pending of pendingRefunds) {
        const uploaded = await uploadUnclaimedProof(pending.proof, "PAYMENT_REFUND");
        refunds.push({
          payment_id: pending.payment_id,
          refund_date: pending.refund_date,
          amount: pending.amount,
          method: pending.method,
          reason: pending.reason,
          proof_attachment_id: uploaded.id,
        });
      }
      await postJson<InvoiceCorrection>(`/api/invoice-corrections/${correction.id}/complete`, {
        replacement_invoice_id: replacement.id,
        retained_allocations: retainedAllocations,
        refunds,
        company_difference: companyDifference,
        difference_reason: differenceReason || null,
      });
      form.reset();
      setReplacementInvoiceId("");
      setRetainedAmounts({});
      setRefundAmounts({});
      setCorrectionDifference("0.00");
      await Promise.all([invoices.reload(), corrections.reload(), settlements.reload()]);
      notify("账单更正已完成；留存现金、退款和差额均已锁定审计");
    } catch (err) {
      const message = err instanceof Error ? err.message : "完成账单更正失败";
      try {
        const refreshed = await api<InvoiceCorrection>(`/api/invoice-corrections/${correction.id}`);
        if (refreshed.status === "COMPLETED") {
          form.reset();
          setReplacementInvoiceId("");
          setRetainedAmounts({});
          setRefundAmounts({});
          setCorrectionDifference("0.00");
          await Promise.all([invoices.reload(), corrections.reload(), settlements.reload()]);
          notify("账单更正已完成；留存现金、退款和差额均已锁定审计");
          return;
        }
      } catch {
        // Preserve the original error and all selected refund files for retry.
      }
      await Promise.all([invoices.reload(), corrections.reload(), settlements.reload()]);
      setError(message);
    } finally {
      correctionBusyRef.current = false;
      setCorrectionBusy(false);
    }
  }

  async function voidInvoice() {
    if (!selected || (selected.lifecycle_status === "ISSUED" && !correctionContextReady)
      || invoiceVoidBusyRef.current || issueBusyRef.current || paymentBusyRef.current || correctionBusyRef.current) return;
    const target = selected;
    const enteredReason = window.prompt(target.lifecycle_status === "DRAFT" ? "请输入作废草稿的原因：" : "请输入作废原因。编号不会复用：");
    const reason = enteredReason?.trim() ?? "";
    if (!reason) return;
    if (reason.length < 2 || reason.length > 500) {
      setError("作废原因必须为2至500个字符");
      return;
    }
    const confirmed = window.confirm(target.lifecycle_status === "DRAFT"
      ? `最终确认作废 草稿 #${target.id}？\n\n草稿会永久标记为已作废，但不会生成或占用账单编号。`
      : `最终确认作废 ${target.invoice_number || `账单 #${target.id}`}？\n\n该操作不可撤销；原编号与归档PDF永久保留且编号不会复用。`);
    if (!confirmed) return;
    invoiceVoidBusyRef.current = true;
    try {
      setInvoiceVoidBusy(true);
      setError("");
      await postJson<Invoice>(`/api/invoices/${target.id}/void`, { reason });
      await Promise.all([invoices.reload(), corrections.reload()]);
      notify(target.invoice_number ? "账单已作废，原编号永久保留" : "账单 草稿已作废，可按最新结算重新建立");
    } catch (err) {
      const message = err instanceof Error ? err.message : "作废失败";
      try {
        const refreshed = await api<Invoice>(`/api/invoices/${target.id}`);
        if (refreshed.lifecycle_status === "VOID" && refreshed.void_reason === reason) {
          await Promise.all([invoices.reload(), corrections.reload()]);
          notify(target.invoice_number ? "账单已作废，原编号永久保留" : "账单 草稿已作废，可按最新结算重新建立");
          return;
        }
      } catch {
        // Preserve the original mutation error when current state cannot be confirmed.
      }
      await Promise.all([invoices.reload(), corrections.reload()]);
      setError(message);
    } finally {
      invoiceVoidBusyRef.current = false;
      setInvoiceVoidBusy(false);
    }
  }

  async function recoverIssuing(action: "COMPLETE" | "RETURN_TO_DRAFT") {
    if (!selected || selected.lifecycle_status !== "ISSUING" || recoveryBusyRef.current) return;
    recoveryBusyRef.current = true;
    try {
      setError("");
      setRecoveryBusy(action);
      await postJson<Invoice>(`/api/invoices/${selected.id}/recover-issuing`, { action });
      await invoices.reload();
      notify(action === "COMPLETE" ? "已核验归档文件并完成账单签发" : "账单已退回草稿；预留编号不会复用");
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复账单失败");
    } finally {
      recoveryBusyRef.current = false;
      setRecoveryBusy("");
    }
  }

  async function downloadInvoicePdf(language: "zh" | "en") {
    if (!selected?.invoice_number) return;
    try {
      setError("");
      await download(
        `/api/invoices/${selected.id}/pdf?language=${language}`,
        invoicePdfDownloadName(selected, language),
        { method: "POST" },
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "账单 PDF下载失败");
    }
  }

  const nextAction = !selected ? "先建立新草稿，或从账单清单选择已有记录。"
    : !correctionContextReady ? "正在核对更正记录和结算来源；请等待读取完成或处理页面错误。"
    : selectedCorrection?.status === "OPEN" || pendingReplacementCorrection ? "当前有待完成更正，请在下方“错单更正与记录”继续处理替代账单及资金关联。"
    : selected.lifecycle_status === "VOID" ? "本单已作废，保留原编号及历史。需要重新出具时，按实际情况建立新草稿或继续更正流程。"
    : selected.lifecycle_status === "ISSUING" ? "本单出具曾中断，请在账单出具页面核对归档后恢复，或退回草稿。"
    : selected.lifecycle_status === "DRAFT" ? "当前为草稿。核对客户、收款公司、完整账户费用后，在账单出具第3步填写日期并正式出具。"
    : selected.payment_status === "NOT_REQUIRED" ? "本单已正式出具，服务费为零，无需付款。可在第3步下载归档PDF，不用登记收款或上传付款凭证。"
    : mode === "issue" ? "本单已正式出具，可在第3步下载归档PDF，再前往收款情况登记付款或查看凭证。"
    : selected.payment_status === "PAID" ? "本单已付清。第3步可查看付款及退款凭证；发生错单时使用更正流程。"
    : hasIncompleteHistoricalFunds ? "本单已有历史资金但未完整结清，请先人工核对台账，不能追加或部分付款。"
    : "核对本单应付金额后，在第3步填写实际现金、公司差额和付款凭证，确认已付款。";

  return (
    <div className="workflow-page invoice-workflow">
      <PageHeader title={mode === "issue" ? "账单出具" : "收款情况"} subtitle={mode === "issue" ? cycleText("建立或选择客户季度账单，核对完整来源与收款公司，再正式出具。") : "先找到账单，核对金额与状态，再登记收款或查看已付款凭证。"} />
      <TaskHelp title="本环节的办理条件"><strong>{mode === "issue" ? cycleText("开始前：完成该客户本季度所需结算的锁定") : "开始前：确认账单已正式出具，并备齐本次付款凭证"}</strong>{mode === "issue" ? cycleText("同客户同季度跨平台、跨收费计划合并一张缴费单。新建前核对账户是否齐全；已有账单直接从清单进入第2步。") : "实际现金与公司承担差额必须精确结清本单；有差额须填写原因。已付款直接查看凭证，错单使用下方更正流程。"}</TaskHelp>
      {error || invoices.error || settlements.error || corrections.error || accounts.error || companies.error || plans.error ? <ErrorBanner message={error || invoices.error || settlements.error || corrections.error || accounts.error || companies.error || plans.error} /> : null}
      {selected ? <DetailBack title={`${selected.client_name} · ${periodLabel(selected.year, selected.quarter)}`} disabled={invoiceMutationBusy} onBack={() => { setSelectedId(null); setShowCorrection(false); setEditingCorrection(null); setDirectoryTask("invoice-list"); }} /> : null}
      <div hidden={Boolean(selected)}>
      <WorkflowSection compact id="invoice-start" title={mode === "issue" ? "第1步 · 建立或选择账单" : "第1步 · 找到账单"} description={mode === "issue" ? cycleText("新账单先选择已锁定的客户季度组合；已有账单可直接从清单选择，继续核对。") : "按客户、编号或期间找到已出具账单；点击编号核对明细，已付款可直接查看凭证。"}>
        {mode === "issue" ? <TaskTabs label="账单任务" value={directoryTask} onChange={setDirectoryTask} disabled={invoiceMutationBusy} items={[
          { id: "invoice-new", label: "建立新账单", detail: cycleText("汇总本季已锁定收费") },
          { id: "invoice-list", label: "查询已有账单", detail: "继续出具或查看归档" },
        ]} /> : null}
        {mode === "issue" ? <TaskView id="invoice-new" active={directoryTask === "invoice-new"}><Panel id="invoice-create" title="1 · 选择账单来源" subtitle={cycleText("汇总客户同季度已确认的账户收费；跨平台、跨收费计划合并出具一张缴费单")}>
          <form className="form-grid" onSubmit={(e) => void createDraft(e)}>

            <Field group label={cycleText("客户季度账单组合")}><SearchableSelect label={cycleText("客户季度账单组合")} name="candidate_key" required disabled={invoiceMutationBusy || invoices.loading || settlements.loading || accounts.loading || Boolean(accounts.error) || !candidateState.candidates.length} value={selectedCandidate?.key ?? ""} onChange={(value) => { setCandidateKey(value); setPayeeCompanyId(""); }} options={candidateState.candidates.map((candidate) => ({ value: candidate.key, label: `${candidate.clientName} · ${periodLabel(candidate.year, candidate.quarter)} · ${candidate.feePlanName} · ${candidate.sourceCount}份结算 · 港币 ${moneyFromCents(candidate.totalCents)}` }))} /></Field>
            <div className="workflow-fields">
            <Field label="本次账单收款公司" hint={selectedCandidate?.payeeCompanyId ? "更正账单沿用已确定的收款公司" : "请按客户本次要求选择；出具前核对公司名称及收款信息"}>
              <select name="payee_company_id" required value={selectedCandidate?.payeeCompanyId ?? payeeCompanyId} onChange={(event) => setPayeeCompanyId(event.target.value)} disabled={invoiceMutationBusy || companies.loading || !selectedCandidate || selectedCandidate.payeeCompanyId != null}>
                <option value="" disabled>请选择收款公司</option>
                {companies.data.map((company) => <option key={company.id} value={company.id}>{company.name}</option>)}
              </select>
            </Field>
            <Field label="默认PDF语言"><select name="language" defaultValue="zh"><option value="zh">中文</option><option value="en">英文</option></select></Field>
            </div>
            {candidateState.lateSettlementGroupCount ? <div className="invoice-candidate-warning">有 {candidateState.lateSettlementGroupCount} {cycleText(" 个客户季度已有有效账单，但后来又出现未纳入的结算。迟到结算需先更正或作废原账单后重开，系统不会建立第二张有效季度账单。")}</div> : null}
            {candidateState.ownershipMismatchGroupCount ? <div className="invoice-candidate-warning">有 {candidateState.ownershipMismatchGroupCount} 个组合的冻结中介人缺失或不一致，已从候选中排除；请先处理结算归属。</div> : null}
            {selectedCandidate ? <h3 className="workflow-form-heading">核对账户与金额</h3> : null}
            {selectedCandidate ? <div className="invoice-group-preview">
              <header><div><strong>{selectedCandidate.clientName} · {periodLabel(selectedCandidate.year, selectedCandidate.quarter)}</strong><span>{selectedCandidate.payeeCompanyId ? selectedCandidate.companyName : companies.data.find((company) => company.id === Number(payeeCompanyId))?.name ?? "请选择收款公司"} · {selectedCandidate.fcName} · {selectedCandidate.feePlanName}</span></div><div><small>{selectedCandidate.sourceCount}份结算</small><Money value={moneyFromCents(selectedCandidate.totalCents)} emphasis /></div></header>
              {draftCoverage.panel}
              <AccountLineTable lines={selectedCandidate.accountLines} />
            </div> : invoices.loading || settlements.loading ? <Loading /> : candidateState.candidates.length ? null : <EmptyState title={cycleText("暂无可建立的客户季度账单")} detail="需要同组已锁定结算，且冻结中介人一致；零服务费也可建立账单。" />}

            <button className="primary" type="submit" disabled={invoiceMutationBusy || accounts.loading || Boolean(accounts.error) || companies.loading || Boolean(companies.error) || !draftCoverage.report || !selectedCandidate || !(selectedCandidate.payeeCompanyId ?? payeeCompanyId)}><FilePlus2 size={17} />{draftAction.pending ? "正在建立…" : "建立草稿"}</button>
          </form>
        </Panel></TaskView> : null}
      <div hidden={mode === "issue" && directoryTask !== "invoice-list"} id="invoice-list-panel" role={mode === "issue" ? "tabpanel" : undefined} aria-labelledby={mode === "issue" ? "invoice-list-tab" : undefined}>
      <Panel id="invoice-directory" title={mode === "issue" ? "账单清单" : "付款账单清单"} subtitle={mode === "issue" ? "已有账单从这里选择，进入第2步核对明细；新账单使用上方建立入口。计划筛选匹配整张账单，金额保持完整。" : "点击编号进入第2步；未付款可继续登记，已付款可直接查看凭证。计划筛选匹配整张账单，金额保持完整。"}>
        <div className="invoice-list-filters">
          <Field label="搜索账单客户或编号"><input type="search" disabled={invoiceMutationBusy} value={invoiceSearch} onChange={(event) => changeFilter(setInvoiceSearch, event.target.value)} placeholder="输入客户名称或账单编号…" /></Field>
          <Field label="账单年度"><select disabled={invoiceMutationBusy} value={filterYear} onChange={(event) => changeFilter(setFilterYear, event.target.value)}><option value="">全部年度</option>{invoiceYears.map((value) => <option key={value} value={value}>{value}年</option>)}</select></Field>
          {!isAnnualDataset() && <Field label={cycleText("账单季度")}><select disabled={invoiceMutationBusy} value={filterQuarter} onChange={(event) => changeFilter(setFilterQuarter, event.target.value)}><option value="">{cycleText("全部季度")}</option>{[1, 2, 3, 4].map((value) => <option key={value} value={value}>第{value}{cycleText("季度")}</option>)}</select></Field>}
          <Field group label="客户"><SearchableSelect label="账单客户" value={filterClientId} disabled={invoiceMutationBusy} onChange={(value) => changeFilter(setFilterClientId, value)} placeholder="全部客户" options={clientOptions} /></Field>
          <details className="filter-more"><summary>更多筛选{filterPlanId || filterCompanyId || filterFcId || invoiceFilter ? " · 已启用" : ""}</summary><div className="invoice-list-filters">
          <Field group label="收费计划"><SearchableSelect label="账单收费计划" value={filterPlanId} disabled={invoiceMutationBusy || plans.loading || Boolean(plans.error)} onChange={(value) => changeFilter(setFilterPlanId, value)} placeholder="全部收费计划" searchPlaceholder="搜索计划名称…" options={plans.data.map((item) => ({ value: String(item.id), label: item.name }))} /></Field>
          <Field group label="收款公司"><SearchableSelect label="账单收款公司" value={filterCompanyId} disabled={invoiceMutationBusy} onChange={(value) => changeFilter(setFilterCompanyId, value)} placeholder="全部收款公司" searchPlaceholder="搜索收款公司…" options={companies.data.map((item) => ({ value: String(item.id), label: `${item.name} · #${item.id}` }))} /></Field>
          <Field group label="中介人"><SearchableSelect label="账单中介人" value={filterFcId} disabled={invoiceMutationBusy} onChange={(value) => changeFilter(setFilterFcId, value)} placeholder="全部中介人" searchPlaceholder="搜索中介人…" options={fcOptions} /></Field>
          <Field label="账单状态"><select disabled={invoiceMutationBusy} value={invoiceFilter} onChange={(event) => changeFilter(setInvoiceFilter, event.target.value)}><option value="">全部账单</option><option value="UNPAID">已出具 · 未付款</option><option value="OVERDUE">已逾期</option><option value="PAID">已付款</option><option value="NOT_REQUIRED">无需付款</option>{mode === "issue" ? <><option value="DRAFT">草稿</option><option value="ISSUING">出具中</option></> : null}<option value="VOID">已作废</option></select></Field>
          </div></details>
        </div>
        <div className="invoice-payment-filters" role="group" aria-label="按付款状态筛选">
          {[{ value: "", label: "全部账单" }, { value: "UNPAID", label: "未付款" }, { value: "PAID", label: "已付款" }, { value: "NOT_REQUIRED", label: "无需付款" }].map((item) => <button key={item.value} type="button" className={invoiceFilter === item.value ? "primary" : "secondary"} aria-pressed={invoiceFilter === item.value} disabled={invoiceMutationBusy} onClick={() => changeFilter(setInvoiceFilter, item.value)}>{item.label}</button>)}
          <small role="status">显示 {visibleInvoices.length} / {invoices.data.length} 张账单</small>
        </div>
        {invoices.loading ? <Loading /> : invoices.error ? null : visibleInvoices.length ? <div tabIndex={0} role="region" aria-label="可滚动数据表格" className="table-wrap"><table><thead><tr><th>账单编号</th><th>客户／期间</th><th>收款公司 / 收费计划</th><th>出具／到期日期</th><th>金额</th><th>付款记录</th><th>账单状态</th></tr></thead><tbody>
          {invoicePages.rows.map((item) => <tr key={item.id} className={selectedId === item.id ? "selected" : ""}>
            <td><button type="button" className="ghost invoice-open-button" disabled={invoiceMutationBusy} onClick={() => showInvoice(item.id)} aria-label={`查看${item.invoice_number || `草稿 #${item.id}`}`}>{item.invoice_number || `草稿 #${item.id}`}</button></td>
            <td>{item.client_name || "未识别客户"}<small className="cell-note">{periodLabel(item.year, item.quarter)} · {item.fc_name || "未识别中介人"}</small></td>
            <td>{item.company_name}<small className="cell-note">{item.fee_plan_name}</small><small className="cell-note">{item.source_count}份结算 · {item.account_lines.length}行账户明细</small></td>
            <td>{formatDate(item.issue_date)}<small className="cell-note">{item.payment_status === "NOT_REQUIRED" ? "无需付款" : `到期 ${formatDate(item.due_date)}`}</small></td><td><Money value={item.amount} /></td>
            <td>{item.lifecycle_status === "ISSUED" && item.payment_status === "NOT_REQUIRED" ? <StatusBadge value="NOT_REQUIRED" /> : item.lifecycle_status === "ISSUED" ? <button type="button" className={item.payment_status === "PAID" ? "secondary payment-paid-button" : "secondary"} disabled={invoiceMutationBusy || (item.payment_status === "PAID" && !correctionContextReady)} aria-label={`${item.payment_status === "PAID" ? "已付款，查看凭证" : "未付款，登记付款"} ${item.invoice_number}`} onClick={() => {
              if (mode === "issue") { window.location.hash = `/payments/${item.id}`; return; }
              if (item.payment_status === "PAID") setProofInvoiceId(item.id);
              else { setSelectedId(item.id); window.setTimeout(() => { const panel = document.getElementById("invoice-payment"); panel?.scrollIntoView?.({ block: "start" }); panel?.focus({ preventScroll: true }); }, 0); }
            }}>{item.payment_status === "PAID" ? "已付款" : "未付款"}</button> : <span className="cell-note">{item.lifecycle_status === "VOID" ? "已作废" : "尚未出具"}</span>}{item.is_overdue ? <small className="cell-note overdue-note">已逾期</small> : null}</td>
            <td><InvoiceLifecycleBadge invoice={item} /><InvoiceHistoryLinks invoice={item} /></td>
          </tr>)}
        </tbody></table></div> : <EmptyState title="没有匹配的账单" detail="调整筛选条件，或先完成账单计算并建立账单。" />}
        <Pagination {...invoicePages} />
      </Panel>
      </div>
      </WorkflowSection>

      </div>
      {proofInvoice ? <PaymentEvidenceDialog key={proofInvoice.id} invoice={proofInvoice} corrections={corrections.data} onClose={() => setProofInvoiceId(null)} /> : null}


      <div hidden={!selected}>
        <Panel id="invoice-detail" step="第2步 · 核对当前账单" title="账单明细">
          {selected ? <div className="workflow-current"><strong>当前：{selected.invoice_number || `草稿 #${selected.id}`} · {selected.client_name} · {periodLabel(selected.year, selected.quarter)}</strong><p>{nextAction}</p></div> : null}
          {selected ? <div className="invoice-summary"><header><ReceiptText /><div><strong>{selected.invoice_number || `草稿 #${selected.id}`}</strong><span>{selected.client_name || "未识别客户"} · {selected.company_name || "未识别收款公司"} · {periodLabel(selected.year, selected.quarter)} · {selected.fee_plan_name || "未识别收费计划"}</span></div><InvoiceLifecycleBadge invoice={selected} /><InvoiceHistoryLinks invoice={selected} /></header><div className="invoice-source-summary"><span><small>结算来源</small><strong>{selected.source_count} 份</strong></span><span><small>账户收费明细</small><strong>{selected.account_lines.length} 行</strong></span></div><div className="invoice-amount"><small>服务费合计</small><Money value={selected.amount} emphasis /></div><div className="invoice-balance"><span>计入本单现金 <Money value={selected.paid_amount} /></span><span>公司差额 <Money value={selected.adjustment_amount} /></span><span>未结 <Money value={selected.outstanding_amount} /></span><StatusBadge value={selected.payment_status} />{selected.is_overdue ? <span className="status status-overdue">已逾期</span> : null}</div>{selected.payments.length ? <div tabIndex={0} role="region" aria-label="可滚动数据表格" className="table-wrap compact-table payment-ledger"><table><thead><tr><th>付款记录</th><th>日期／付款方式</th><th>计入本单现金</th><th>凭证</th></tr></thead><tbody>{selected.payments.map((payment) => <tr key={payment.id}><td>#{payment.id}</td><td>{formatDate(payment.payment_date)}<small className="cell-note">{paymentMethodLabel(payment.method)}</small></td><td><Money value={payment.amount} /></td><td><a className="text-link" href={datasetUrl(`/api/attachments/${payment.proof_attachment_id}/file`)} target="_blank" rel="noreferrer" aria-label={`查看付款记录 #${payment.id}付款凭证`}>查看付款凭证</a></td></tr>)}</tbody></table></div> : null}<Field group label="账户明细客户"><SearchableSelect label="查看账单账户的客户" value={filterClientId} disabled={invoiceMutationBusy} onChange={(value) => { setFilterClientId(value); setProofInvoiceId(null); }} placeholder="搜索并选定本单客户后显示账户" options={clientOptions} /></Field>{filterClientId === String(selected.client_id) ? <AccountLineTable lines={selected.account_lines} /> : <EmptyState title="请先搜索并选定本单客户" detail="账户明细在选定对应客户后显示；账单金额及归档文件保持完整。" />}</div> : <EmptyState title="尚未选择账单" detail={mode === "issue" ? "从第1步建立或选择账单，核对明细后到第3步正式出具。" : "从第1步选择账单，核对明细后到第3步登记付款或查看凭证。"} />}
        </Panel>

      <WorkflowSection id="invoice-action" title={selected?.payment_status === "NOT_REQUIRED" && selected.lifecycle_status === "ISSUED" ? "第3步 · 查看无需付款账单" : mode === "issue" ? "第3步 · 正式出具或查看归档" : "第3步 · 登记付款或查看凭证"} description={selected?.payment_status === "NOT_REQUIRED" && selected.lifecycle_status === "ISSUED" ? "本单无需付款，可下载中英文PDF或办理账单更正。" : mode === "issue" ? "核对第2步的客户、期间、公司和逐行费用，再办理当前状态对应的操作。" : "付款前核对本单金额、实际现金、公司差额及凭证；已经付清的账单直接查阅记录。"}>
      {!selected ? <EmptyState title="先选择并核对账单" detail="完成第1、2步后，这里显示当前账单可办理的操作。" /> : null}
      {mode === "payment" && (selected?.lifecycle_status === "DRAFT" || selected?.lifecycle_status === "ISSUING") ? <p className="workflow-next">该账单尚未正式出具。<a className="text-link" href={`#/invoices/${selected.id}`}>前往账单出具处理</a></p> : null}
      {mode === "issue" && selected?.lifecycle_status === "DRAFT" ? <Panel title="正式出具" subtitle="编号为公司全名-中介人英文姓名各词首字母-出具年月及三位流水，例如香港智石科技有限公司-TW-202609002。各公司及中介人共用当月流水，次月从001开始，预留号码不复用。">{issueCoverage.panel}<form key={selected.id} className="inline-form" onSubmit={(e) => void issue(e)}><Field label="出具日期"><input name="issue_date" type="date" defaultValue={todayIso()} required disabled={invoiceMutationBusy} /></Field><Field label="到期日期" hint="留空则采用收款公司默认天数"><input name="due_date" type="date" disabled={invoiceMutationBusy} /></Field><Field label="账单语言"><select name="language" defaultValue={selected.language} disabled={invoiceMutationBusy}><option value="zh">中文</option><option value="en">英文</option></select></Field><button className="primary" type="submit" disabled={invoiceMutationBusy || !issueCoverage.report}>{issueBusy ? "正在出具..." : "确认出具并分配编号"}</button><button className="danger" type="button" disabled={invoiceMutationBusy} onClick={() => void voidInvoice()}><Ban size={17} />{invoiceVoidBusy ? "作废处理中..." : "作废草稿"}</button></form><small className="cell-note">请先核对：收款公司全名为“{selected.company_name || "未识别"}”，中介人为“{selected.fc_name || "未识别"}”，收费计划为“{selected.fee_plan_name || "未识别"}”，并逐行核对投资平台、子账户及当前平台计划。若草稿建立后同组结算发生变化，服务端会拒绝漏项签发。</small></Panel> : null}
      {mode === "issue" && selected?.lifecycle_status === "ISSUING" ? <Panel title="恢复出具中的账单" subtitle="系统在预留编号后曾中断。请依据归档文件完整性完成签发，或退回草稿重新出具；已预留编号永久保留且不会复用。"><div className="invoice-recovery"><div><strong>{!selected.issue_recovery ? "恢复状态尚未就绪" : selected.issue_recovery.files_complete ? "中英文归档文件完整" : "归档文件不完整"}</strong><span>{!selected.issue_recovery ? "请刷新账单清单；恢复状态可用前不会开放任何操作。" : selected.issue_recovery.files_complete ? "可以完成签发，也可以退回草稿重新核对。" : "不能直接完成签发，请退回草稿后重新生成两份归档PDF。"}</span></div><div className="invoice-actions"><button className="primary" type="button" disabled={Boolean(recoveryBusy) || !selected.issue_recovery?.can_complete} onClick={() => void recoverIssuing("COMPLETE")}><CheckCircle2 size={17} />{recoveryBusy === "COMPLETE" ? "正在核验..." : "完成签发"}</button><button className="secondary" type="button" disabled={Boolean(recoveryBusy) || !selected.issue_recovery?.can_return_to_draft} onClick={() => void recoverIssuing("RETURN_TO_DRAFT")}><RotateCcw size={17} />{recoveryBusy === "RETURN_TO_DRAFT" ? "正在退回..." : "退回草稿"}</button></div></div></Panel> : null}
      {selected?.lifecycle_status === "ISSUED" ? <Panel id="invoice-payment" title={mode === "issue" || selected.payment_status === "NOT_REQUIRED" ? "账单PDF与更正" : "付款确认与更正"} subtitle={selected.payment_status === "NOT_REQUIRED" ? "本单服务费为零，无需付款。中英文账单已归档，可下载或按正常流程更正。" : mode === "issue" ? "本单已正式出具，可下载中英文归档PDF；登记付款或查看付款凭证，请前往收款情况。" : selected.payment_status === "PAID" ? "本单已结清，可查看原始付款及相关退款凭证；如需修正账单，请使用更正流程。" : "新付款只允许一次完整确认；实际现金与人工确认的公司承担差额必须精确结清账单，付款凭证是硬前置。"}>
        <div className="workflow-current"><strong>本次账单：{selected.invoice_number} · {selected.client_name}</strong><p>应付 <Money value={selected.amount} /> · 已计现金 <Money value={selected.paid_amount} /> · 公司差额 <Money value={selected.adjustment_amount} /></p></div>
        {mode === "payment" && selected.payment_status === "PAID" ? <div className="invoice-actions"><button className="primary" type="button" disabled={invoiceMutationBusy || !correctionContextReady} onClick={() => setProofInvoiceId(selected.id)}>查看本单付款凭证</button></div> : null}
        <div className="invoice-actions"><button className="secondary" type="button" onClick={() => void downloadInvoicePdf("zh")}><FileDown size={17} />中文PDF</button><button className="secondary" type="button" onClick={() => void downloadInvoicePdf("en")}><FileDown size={17} />英文PDF</button><button className="danger" type="button" aria-expanded={showCorrection} onClick={() => { setEditingCorrection(null); setShowCorrection((value) => !value); }} disabled={invoiceMutationBusy || !correctionContextReady || Boolean(selectedOriginalCorrection) || Boolean(pendingReplacementCorrection) || hasIncompleteHistoricalFunds} title={selectedOriginalCorrection ? "该账单已经作为原单发起过更正" : pendingReplacementCorrection ? `请先完成账单更正 #${pendingReplacementCorrection.id}` : hasIncompleteHistoricalFunds ? "历史资金台账未完整平账，必须先人工核对" : undefined}><RotateCcw size={17} />{correctionBusy ? "更正处理中..." : "更正账单"}</button>{!selected.payments.length && !selectedCorrection ? <button className="ghost" type="button" onClick={() => void voidInvoice()} disabled={invoiceMutationBusy || !correctionContextReady}><Ban size={17} />{invoiceVoidBusy ? "作废处理中..." : "直接作废（无替代）"}</button> : null}</div>
        {selected.payment_status === "NOT_REQUIRED" ? <p className="workflow-next">本单无需付款，不用登记收款或上传付款凭证。{pendingReplacementCorrection ? `请返回更正 #${pendingReplacementCorrection.id} 完成旧新账单关联及必要退款。` : ""}</p> : mode === "issue" ? <a className="text-link" href={`#/payments/${selected.id}`}>前往收款情况，登记付款或查看凭证</a> : !correctionContextReady ? <div className="invoice-candidate-warning pending-replacement-warning">更正记录或结算版本链尚未读取完成，付款、更正和直接作废暂时停用；请等待读取完成或处理上方错误。</div> : pendingReplacementCorrection ? <div className="invoice-candidate-warning pending-replacement-warning">该账单已通过更正 #{pendingReplacementCorrection.id} 的来源校验，是待关联替代单。完成上一更正前不得登记新付款记录或再次发起更正；如替代单有误且尚无资金，可直接作废后重建。</div> : selected.payment_status === "UNPAID" && !selected.payments.length ? <form key={selected.id} className="inline-form payment-confirmation-form" onSubmit={(e) => void addPayment(e)}>
          <h3 className="workflow-form-heading">填写收款金额与日期</h3>
          <Field label="收款日期"><input name="payment_date" type="date" defaultValue={todayIso()} required disabled={paymentBusy} /></Field>
          <Field label="实际现金（港币）"><input name="amount" type="number" min="0.01" step="0.01" required disabled={paymentBusy} /></Field>
          <Field label="公司承担差额（港币）" hint={`实际现金＋差额必须等于 港币 ${selected.amount}`}><input name="company_difference" type="number" min="0" step="0.01" value={paymentDifference} onChange={(event) => setPaymentDifference(event.target.value)} required disabled={paymentBusy} /></Field>
          {moneyToCents(paymentDifference) > 0 ? <Field label="差额原因" hint="差额大于0时必填"><input name="difference_reason" maxLength={500} required disabled={paymentBusy} /></Field> : null}
          <Field label="付款方式"><select name="method" defaultValue="BANK_TRANSFER" disabled={paymentBusy}><option value="BANK_TRANSFER">银行转账</option><option value="CHEQUE">支票</option><option value="OTHER">其他</option></select></Field>
          <h3 className="workflow-form-heading">附上凭证并最终确认</h3>
          <Field label="付款凭证"><input name="proof" type="file" accept=".jpg,.jpeg,.png,.pdf,.xlsx,.xls,.csv" required disabled={paymentBusy} /></Field>
          <Field label="备注"><input name="remark" disabled={paymentBusy} /></Field>
          <p className="workflow-next">保存前核对：实际现金＋公司差额＝本单应付金额，付款凭证对应本次收款。成功后在已付款记录中查看凭证；不得重复登记。</p>
          <button className="primary" type="submit" disabled={invoiceMutationBusy}>{paymentBusy ? "正在核验并锁定..." : "确认已付款"}</button>
        </form> : <div className="invoice-candidate-warning">{selected.payment_status === "PAID" ? "该账单已结清。付款记录、现金分配、公司差额及凭证均已锁定；如发生错单，请使用受控更正流程。" : "该账单已有历史资金台账但未完整结清，不能追加或部分付款；请先人工核对台账。"}</div>}
      </Panel> : null}
      {selected?.lifecycle_status === "VOID" ? <Panel title="作废账单档案" subtitle="保留作废账单的原始文件"><p role="status">作废原因：{selected.void_reason || "未记录"}</p>{selected.invoice_number ? <div className="invoice-actions"><button className="secondary" onClick={() => void downloadInvoicePdf("zh")}><FileDown size={17} />原中文PDF</button><button className="secondary" onClick={() => void downloadInvoicePdf("en")}><FileDown size={17} />英文账单原件</button></div> : <EmptyState title="草稿在签发前已作废" detail="该记录未分配账单编号，因此没有正式归档PDF。" />}</Panel> : null}
      </WorkflowSection>

      </div>
      <details className="correction-disclosure" open={showCorrection || Boolean(selectedCorrection)}><summary>错单更正与历史记录</summary>
      <WorkflowSection id="invoice-correction-workflow" title="错单更正与记录" description="发现错单时使用：确认更正内容 → 核对并出具替代账单 → 处理留存及退款、完成关联。日常开单和正常收款无需重复此流程。">
      {showCorrection && selected ? <Panel step="更正第1步 · 确认内容与影响" title={editingCorrection ? "调整本次更正" : "更正账单"} subtitle="在同一处选择收款公司及是否重新核算；提交时重新核对收款和结算状态。">
        {companies.error ? <ErrorBanner message={companies.error} /> : null}
        <InvoiceCorrectionForm key={`${selected.id}:${editingCorrection?.revision_no ?? "new"}`} original={selected}
          correction={editingCorrection} companies={companies.data}
          busy={invoiceMutationBusy || companies.loading || Boolean(companies.error) || !correctionContextReady}
          onSubmit={(choice) => void saveCorrection(choice)} onCancel={() => setShowCorrection(false)} />
      </Panel> : null}


      {selectedCorrection ? <Panel title={`账单更正 #${selectedCorrection.id}`} subtitle={`${selectedOriginalCorrection ? "当前账单作为本轮原单" : "当前账单作为上一轮替代单"} · 状态：${selectedCorrection.status === "OPEN" ? "处理中" : "已完成"} · 原因：${selectedCorrection.reason}`}>
        {selectedCorrection.status === "OPEN" ? <WorkflowStep number={2} title="核对来源并出具替代账单" detail={selectedCorrection.recalculate_settlements ? "先按版本链完成结算作废、重建和锁定，再建立并签发替代账单。" : "保留原结算及金额，核对新的收款公司后建立并签发替代账单。"} /> : <div className="workflow-current"><strong>本轮更正已完成</strong><p>核对下方替代关系、现金分配及退款记录；无需重复办理。</p></div>}
        {selectedOriginalCorrection && selectedReplacementCorrection ? <div className="correction-continuity">连续更正：当前账单曾是更正 #{selectedReplacementCorrection.id} 的替代单，现在又是更正 #{selectedOriginalCorrection.id} 的原单；两轮关系均保留。</div> : null}
        <div className="correction-continuity">收款公司：{selectedCorrection.original_company_name}{selectedCorrection.target_company_id != null ? ` → ${selectedCorrection.target_company_name}` : "（保持不变）"}。
          {selectedCorrection.recalculate_settlements ? "需要按版本链重新核算费用／结算来源。" : "保留原结算和金额，无需重新核算。"}
          {selectedCorrection.status === "OPEN" ? <div className="invoice-actions">
            <button className="secondary" type="button" disabled={invoiceMutationBusy || !correctionContextReady || (!activeReplacement && !correctionSourcesReady)} onClick={() => void createReplacement(selectedCorrection)}>建立或查看替代账单</button>
            {selectedOriginalCorrection?.can_amend ? <button className="secondary" type="button" disabled={invoiceMutationBusy || !correctionContextReady || Boolean(activeReplacement)}
              onClick={() => { setEditingCorrection(selectedOriginalCorrection); setShowCorrection(true); }}>调整本次更正</button> : null}
          </div> : null}
          {selectedCorrection.status === "OPEN" && activeReplacement ? <small>已有替代账单。若需调整更正内容，请先核对并作废该替代账单。</small>
            : selectedCorrection.status === "OPEN" && !correctionSourcesReady ? <small>结算来源尚未齐备；请完成结算版本链后建立替代账单。</small> : null}
        </div>
        <div className="correction-chain">
          <span><small>原账单</small><strong>{selectedCorrection.original_invoice.invoice_number || `#${selectedCorrection.original_invoice.id}`}</strong><InvoiceLifecycleBadge invoice={selectedCorrection.original_invoice} /></span>
          <b>→</b>
          <span><small>替代账单</small><strong>{selectedCorrection.replacement_invoice?.invoice_number || "等待建立并出具"}</strong>{selectedCorrection.replacement_invoice ? <InvoiceLifecycleBadge invoice={selectedCorrection.replacement_invoice} /> : null}</span>
        </div>
        {selectedCorrection.status === "OPEN" ? <WorkflowStep number={3} title="核对留存、退款并完成关联" detail="替代账单正式出具后，到收款情况完成本轮更正；有退款须附上对应凭证，无现金也须完成旧新账单关联。" /> : null}
        {selectedCorrection.status === "OPEN" && mode === "issue" ? <a className="text-link" href={`#/payments/${selectedCorrection.original_invoice.id}`}>前往收款情况完成更正及资金关联</a> : selectedCorrection.status === "OPEN" ? <form className="correction-form" onSubmit={(event) => void completeCorrection(event, selectedCorrection)}>
          <Field label="替代账单"><select name="replacement_invoice_id" required value={replacementInvoiceId} onChange={(event) => setReplacementInvoiceId(event.target.value)} disabled={correctionBusy || !replacementCandidates.length}><option value="" disabled>{!selectedCorrection.recalculate_settlements ? "请选择新收款公司的已出具替代账单" : "请选择通过完整结算版本链校验的同组已出具 账单"}</option>{replacementCandidates.map((invoice) => <option key={invoice.id} value={invoice.id}>{invoice.invoice_number || `账单 #${invoice.id}`} · 港币 {invoice.amount}</option>)}</select></Field>
          {!replacementCandidates.length ? <div className="invoice-candidate-warning">{!selectedCorrection.recalculate_settlements ? "点击上方建立或查看替代账单，核对新公司并签发后，回到本更正记录完成关联；原结算保持不变。" : "请先在结算页按版本链作废并重建全部相关结算，再建立并出具空白替代账单。已有资金、差额、其他更正占用或版本链不完整的账单不会出现在候选中。"}</div> : null}
          {selectedCorrection.payments.length ? <>
            <div className="correction-payment-heading">逐笔处理本轮可处置现金；每笔必须满足“留存分配＋退款＝本轮可处置现金”。只有退款金额大于0时才要求退款日期、方式、原因及实体凭证。</div>
            {selectedCorrection.payments.map((payment) => {
              const retained = retainedAmounts[payment.id] ?? payment.amount;
              const refund = refundAmounts[payment.id] ?? "0.00";
              const hasRefund = moneyToCents(refund) > 0;
              const paymentBalanced = moneyToCents(retained) + moneyToCents(refund) === moneyToCents(payment.amount);
              const paymentLabelId = `correction-payment-${selectedCorrection.id}-${payment.id}`;
              return <div className="correction-payment" key={payment.id} role="group" aria-labelledby={paymentLabelId}>
                <div id={paymentLabelId}><strong>付款记录 #{payment.id}</strong><span>{formatDate(payment.payment_date)} · {paymentMethodLabel(payment.method)}</span><small>本轮可处置现金</small><Money value={payment.amount} /></div>
                <Field label="留存分配到替代账单"><input name={`retained_${payment.id}`} type="number" min="0" max={payment.amount} step="0.01" value={retained} onChange={(event) => setRetainedAmounts((current) => ({ ...current, [payment.id]: event.target.value }))} required disabled={correctionBusy} /></Field>
                <Field label="退款金额"><input name={`refund_${payment.id}`} type="number" min="0" max={payment.amount} step="0.01" value={refund} onChange={(event) => setRefundAmounts((current) => ({ ...current, [payment.id]: event.target.value }))} required disabled={correctionBusy} /></Field>
                <div className={`correction-balance-note ${paymentBalanced ? "balanced" : "unbalanced"}`} role="status">{paymentBalanced ? "本笔现金守恒" : `留存＋退款须等于 港币 ${payment.amount}`}</div>
                {hasRefund ? <div className="correction-refund-fields">
                  <Field label="退款日期"><input name={`refund_date_${payment.id}`} type="date" defaultValue={todayIso()} required disabled={correctionBusy} /></Field>
                  <Field label="退款方式"><select name={`refund_method_${payment.id}`} defaultValue="BANK_TRANSFER" required disabled={correctionBusy}><option value="BANK_TRANSFER">银行转账</option><option value="CHEQUE">支票</option><option value="OTHER">其他</option></select></Field>
                  <Field label="退款原因"><input name={`refund_reason_${payment.id}`} minLength={2} maxLength={500} required disabled={correctionBusy} /></Field>
                  <Field label="退款凭证"><input name={`refund_proof_${payment.id}`} type="file" accept=".jpg,.jpeg,.png,.pdf,.xlsx,.xls,.csv" required disabled={correctionBusy} /></Field>
                </div> : null}
              </div>;
            })}
            <div className="correction-adjustment">
              <Field label="替代账单公司承担差额"><input name="company_difference" type="number" min="0" step="0.01" value={correctionDifference} onChange={(event) => setCorrectionDifference(event.target.value)} required disabled={correctionBusy} /></Field>
              {moneyToCents(correctionDifference) > 0 ? <Field label="差额原因"><input name="difference_reason" maxLength={500} required disabled={correctionBusy} /></Field> : null}
            </div>
            {selectedReplacementCandidate ? <div className={`correction-balance-note correction-target-balance ${correctionTargetBalanced ? "balanced" : "unbalanced"}`} role="status">{correctionTargetBalanced ? "留存现金与公司差额已精确覆盖替代账单" : `留存现金＋公司差额须等于替代账单 港币 ${selectedReplacementCandidate.amount}`}</div> : null}
          </> : <div className="invoice-candidate-warning">原账单没有现金记录；完成后只建立旧新账单替代关系，新账单仍保持未付款。</div>}
          <button className="primary" type="submit" disabled={correctionBusy || !correctionContextReady || !replacementInvoiceId}><CheckCircle2 size={17} />{correctionBusy ? "正在核验守恒..." : "完成更正并锁定"}</button>
        </form> : <>
          <div className="correction-ledger">
            <span>现金分配 {selectedCorrection.allocations.filter((item) => item.entry_type === "APPLY").length} 条</span>
            <span>冲正 {selectedCorrection.allocations.filter((item) => item.entry_type === "REVERSAL").length} 条</span>
            <span>退款 {selectedCorrection.refunds.length} 条</span>
            <span>公司差额 {selectedCorrection.adjustments.length} 条</span>
          </div>
          {selectedCorrection.allocations.length ? <div tabIndex={0} role="region" aria-label="可滚动数据表格" className="table-wrap correction-record-table"><table><thead><tr><th>付款记录</th><th>分配类型</th><th>账单</th><th>金额</th></tr></thead><tbody>{selectedCorrection.allocations.map((allocation) => <tr key={allocation.id}><td>#{allocation.payment_id}</td><td>{allocation.entry_type === "APPLY" ? "留存分配" : "冲正"}</td><td>#{allocation.invoice_id}</td><td><Money value={allocation.amount} /></td></tr>)}</tbody></table></div> : null}
          {selectedCorrection.refunds.length ? <div tabIndex={0} role="region" aria-label="可滚动数据表格" className="table-wrap correction-record-table"><table><thead><tr><th>付款记录</th><th>退款日期 / 方式</th><th>金额 / 原因</th><th>凭证</th></tr></thead><tbody>{selectedCorrection.refunds.map((refund) => <tr key={refund.id}><td>#{refund.payment_id}</td><td>{formatDate(refund.refund_date)}<small className="cell-note">{paymentMethodLabel(refund.method)}</small></td><td><Money value={refund.amount} /><small className="cell-note">{refund.reason}</small></td><td><a className="text-link" href={datasetUrl(`/api/attachments/${refund.proof_attachment_id}/file`)} target="_blank" rel="noreferrer" aria-label={`查看付款记录 #${refund.payment_id}退款凭证`}>查看退款凭证</a></td></tr>)}</tbody></table></div> : null}
          {selectedCorrection.adjustments.length ? <div tabIndex={0} role="region" aria-label="可滚动数据表格" className="table-wrap correction-record-table"><table><thead><tr><th>账单</th><th>差额类型</th><th>金额</th><th>原因</th></tr></thead><tbody>{selectedCorrection.adjustments.map((adjustment) => <tr key={adjustment.id}><td>#{adjustment.invoice_id}</td><td>公司承担差额</td><td><Money value={adjustment.amount} /></td><td>{adjustment.reason}</td></tr>)}</tbody></table></div> : null}
        </>}
      </Panel> : null}

      <Panel id="invoice-corrections" title="账单更正清单" subtitle="处理中记录可直接进入原账单完成更正；连续更正的每一轮独立保留，不需要手工输入更正或付款记录编号。">{corrections.loading ? <Loading /> : corrections.data.length ? <div tabIndex={0} role="region" aria-label="可滚动数据表格" className="table-wrap"><table><thead><tr><th>更正记录</th><th>原账单</th><th>替代账单</th><th>现金处理</th><th>状态</th><th>操作</th></tr></thead><tbody>{corrections.data.map((correction) => <tr key={correction.id}><td>#{correction.id}<small className="cell-note">{formatDate(correction.opened_at)}</small></td><td>{correction.original_invoice.invoice_number || `#${correction.original_invoice.id}`}</td><td>{correction.replacement_invoice?.invoice_number || "等待替代单"}</td><td>{correction.payments.length}笔可处置付款记录<small className="cell-note">{correction.refunds.length}笔退款 · {correction.adjustments.length}笔差额</small></td><td><span className={`status ${correction.status === "OPEN" ? "status-draft" : "status-confirmed"}`}>{correction.status === "OPEN" ? "处理中" : "已完成"}</span></td><td><button className="ghost correction-open-button" type="button" disabled={invoiceMutationBusy} onClick={() => showInvoice(correction.original_invoice.id)}>{correction.status === "OPEN" ? "继续处理" : "查看记录"}</button></td></tr>)}</tbody></table></div> : <EmptyState title="暂无账单更正" detail="只有受控错单更正会出现在这里。" />}</Panel>


      </WorkflowSection>
      </details>
    </div>
  );
}
