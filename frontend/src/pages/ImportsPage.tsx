import { DetailBack } from "../Progressive";
import ChineseDateInput from "../ChineseDateInput";
import DocumentPreviewDialog, { type PreviewDocument } from "../DocumentPreviewDialog";
import { systemMessage } from "../uiText";
import SearchableSelect, { matchesSearch } from "../SearchableSelect";
import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { searchClientOptions } from "../clientSimilarity";
import {
  BrainCircuit,
  CheckCircle2,
  FileSearch,
  RefreshCw,
  Sparkles,
  Trash2,
  TriangleAlert,
  UploadCloud,
} from "lucide-react";
import {
  api,
  getAiAssistantStatus,
  postJson,
  recognizeStatementWithAi,
} from "../api";
import { EmptyState, ErrorBanner, Field, Loading, PageHeader, Panel, StatusBadge, Pagination } from "../components";
import { useApiList, usePagination } from "../hooks";
import type { Account, AiAssistantStatus, BalanceSnapshot, Client, FC, FeePlan, Platform, StatementImport } from "../types";
import { accountIdentityLabel, clientIdentityLabel, formatDate, SOL_MODEL_ID } from "../types";
import StatementProfileFields, { statementProfile } from "../StatementProfileFields";

type ReviewKey = "client_name" | "account_number" | "scheme_name" | "trustee" | "as_of_date" | "total_balance";

type ComparisonField = {
  key: string;
  label: string;
  editable?: ReviewKey;
};

type ReviewIssue = {
  id: string;
  field: string;
  label: string;
  reasons: string[];
  ocrValue: unknown;
  aiValue: unknown;
  detail?: string;
};

const comparisonFields: ComparisonField[] = [
  { key: "document_type", label: "文档类型" },
  { key: "client_name", label: "客户姓名", editable: "client_name" },
  { key: "account_number", label: "账户号码", editable: "account_number" },
  { key: "scheme_name", label: "平台计划名称", editable: "scheme_name" },
  { key: "trustee", label: "受托机构", editable: "trustee" },
  { key: "currency", label: "币种" },
  { key: "as_of_date", label: "结余日期", editable: "as_of_date" },
  { key: "total_balance", label: "总余额", editable: "total_balance" },
  { key: "lifetime_net_contributions", label: "累计净供款（仅参考）" },
  { key: "lifetime_gain_loss", label: "累计投资盈亏（仅参考）" },
];

const documentTypeLabels: Record<string, string> = {
  empf_account_page: "eMPF账户余额页面",
  contribution_record: "eMPF供款记录详情",
  contribution_asset_transfer_record: "供款／资产转入记录",
  unknown: "未知或不支持的文件",
};

function value(record: StatementImport | null, key: string) {
  const current = record?.extracted?.[key];
  return current == null ? "" : String(current);
}

function confirmedValue(record: StatementImport | null, key: string) {
  const current = record?.reviewed?.[key] ?? record?.extracted?.[key];
  return current == null ? "" : String(current);
}

function aiValue(record: StatementImport | null, key: string) {
  const current = record?.ai_recognition?.values?.[key] ?? record?.ai_recognition?.extracted?.[key];
  return current == null ? "" : String(current);
}

function confidence(record: StatementImport | null, key: string) {
  const score = record?.confidence?.[key] ?? 0;
  return `本地文字识别置信度 ${Math.round(score * 100)}%${score < 0.85 ? " · 请重点核对" : ""}`;
}

function comparableValue(key: string, raw: unknown) {
  const text = raw == null ? "" : String(raw).trim();
  if (!text) return "";
  if (["total_balance", "lifetime_net_contributions", "lifetime_gain_loss"].includes(key)) {
    const numeric = Number(text.replace(/HKD|[$,\s]/gi, "").replace(/[()]/g, (token) => token === "(" ? "-" : ""));
    return Number.isFinite(numeric) ? numeric.toFixed(2) : text.toLowerCase();
  }
  if (key === "account_number") return text.replace(/[^a-z0-9]/gi, "").toUpperCase();
  if (key === "as_of_date") {
    const dayFirst = text.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/);
    if (dayFirst) return `${dayFirst[3]}-${dayFirst[2].padStart(2, "0")}-${dayFirst[1].padStart(2, "0")}`;
  }
  return text.replace(/\s+/g, " ").toLowerCase();
}

function valuesAgree(key: string, left: unknown, right: unknown) {
  return comparableValue(key, left) === comparableValue(key, right);
}

function localReviewValue(record: StatementImport | null, key: ReviewKey) {
  const text = value(record, key);
  if (key !== "client_name" || value(record, "document_type") !== "empf_account_page") return text;
  const name = text.trim();
  if (!/^[A-Za-z][A-Za-z.'’-]*(?:\s+[A-Za-z][A-Za-z.'’-]*)+$/.test(name)) return text;
  const words = name.split(/\s+/);
  const surname = words.pop();
  return [surname, ...words].join(" ");
}

function initialReviewValues(record: StatementImport | null): Record<ReviewKey, string> {
  return {
    client_name: localReviewValue(record, "client_name"),
    account_number: value(record, "account_number"),
    scheme_name: value(record, "scheme_name"),
    trustee: value(record, "trustee"),
    as_of_date: value(record, "as_of_date"),
    total_balance: value(record, "total_balance"),
  };
}

function recognitionSucceeded(record: StatementImport | null) {
  const status = record?.ai_recognition?.status?.toUpperCase();
  return status === "AGREED" || status === "CONFLICT" || status === "INCOMPLETE";
}

function fieldHasConflict(record: StatementImport | null, field: ComparisonField) {
  if (!recognitionSucceeded(record)) return false;
  const serverConflicts = record?.ai_recognition?.conflicts || [];
  const serverUncorroborated = record?.ai_recognition?.uncorroborated || [];
  const aiValues = record?.ai_recognition?.values || record?.ai_recognition?.extracted || {};
  return serverConflicts.some((item) => item.field === field.key)
    || serverUncorroborated.some((item) => item.field === field.key)
    || !valuesAgree(field.key, record?.extracted?.[field.key], aiValues[field.key]);
}

const validationLabels: Record<string, string> = {
  total_equals_lifetime_net_plus_gain_loss: "总余额 = 累计净供款 + 累计投资盈亏",
};

function reviewFieldLabel(field: string) {
  const topLevel = comparisonFields.find((item) => item.key === field);
  if (topLevel) return topLevel.label;
  return field;
}

function issueDisplayValue(raw: unknown, field?: string) {
  if (field === "as_of_date" && raw) return formatDate(String(raw));
  if (raw == null || raw === "") return "未识别";
  if (typeof raw === "object") return JSON.stringify(raw);
  return String(raw);
}

function retiredReviewField(field: string) {
  return /^(?:ai_)?holdings(?:\b|[.[])/i.test(field) || field === "total_equals_sum_of_holding_market_values";
}

function visibleWarnings(warnings?: string[]) {
  return (warnings || []).filter((warning) => !/持仓|holdings|季末|Closing资格/i.test(warning));
}

function buildReviewIssues(record: StatementImport | null): ReviewIssue[] {
  const recognition = record?.ai_recognition;
  if (!recognition) return [];
  const issues = new Map<string, ReviewIssue>();
  const aiValues = recognition.values || recognition.extracted || {};

  function addField(field: string, reason: string, ocrValue: unknown, aiValue: unknown, detail?: string) {
    if (retiredReviewField(field)) return;
    const id = `field:${field}`;
    const current = issues.get(id);
    if (current) {
      if (!current.reasons.includes(reason)) current.reasons.push(reason);
      if (detail && !current.detail) current.detail = detail;
      return;
    }
    issues.set(id, { id, field, label: reviewFieldLabel(field), reasons: [reason], ocrValue, aiValue, detail });
  }

  for (const item of recognition.conflicts || []) {
    addField(item.field, "值冲突", item.ocr_value, item.ai_value);
  }
  for (const item of recognition.uncorroborated || []) {
    addField(item.field, "仅单边识别", item.ocr_value, item.ai_value);
  }
  for (const field of recognition.missing_critical_fields || []) {
    addField(field, "关键字段缺失", record?.extracted?.[field], aiValues[field]);
  }
  for (const field of recognition.uncorroborated_critical_fields || []) {
    addField(field, "关键字段缺少交叉确认", record?.extracted?.[field], aiValues[field]);
  }

  const rawUncertain = Array.isArray(aiValues.uncertain_fields) ? aiValues.uncertain_fields.map(String) : [];
  const uncertainCritical = new Set([
    ...(recognition.uncertain_critical_fields || []),
    ...rawUncertain,
  ]);
  for (const field of uncertainCritical) {
    addField(field, "智能辅助标记不确定", record?.extracted?.[field], aiValues[field]);
  }

  for (const field of comparisonFields) {
    if (fieldHasConflict(record, field) && !issues.has(`field:${field.key}`)) {
      addField(field.key, "识别结果不一致", record?.extracted?.[field.key], aiValues[field.key]);
    }
  }

  for (const checkName of recognition.validation_failures || []) {
    if (retiredReviewField(checkName)) continue;
    const check = recognition.validation_checks?.find((item) => item.check === checkName);
    const id = `validation:${checkName}`;
    issues.set(id, {
      id,
      field: checkName,
      label: validationLabels[checkName] || checkName,
      reasons: ["数学校验失败"],
      ocrValue: "不适用",
      aiValue: "校验不通过",
      detail: check?.difference != null ? `差额 ${check.difference}` : undefined,
    });
  }

  const hasRetiredIssues = [...(recognition.conflicts || []), ...(recognition.uncorroborated || [])].some((item) => retiredReviewField(item.field))
    || [...(recognition.validation_failures || []), ...rawUncertain].some(retiredReviewField);
  if (!issues.size && ((recognition.recognition_requires_human_review && !hasRetiredIssues) || recognition.status?.toUpperCase() === "FAILED")) {
    issues.set("recognition:manual", {
      id: "recognition:manual",
      field: "recognition",
      label: "智能辅助识别结果",
      reasons: ["服务端要求人工复核"],
      ocrValue: "请查看原图",
      aiValue: "请查看识别值",
    });
  }
  return [...issues.values()];
}

function DocumentRoutingNotice({ record }: { record: StatementImport }) {
  const documentType = value(record, "document_type") || "unknown";
  const solType = aiValue(record, "document_type");
  const details = (record.extracted?.document_details as Record<string, unknown> | undefined) || {};
  return <div className="document-routing-notice">
    <TriangleAlert size={30} />
    <div>
      <strong>{documentTypeLabels[documentType] || documentTypeLabels.unknown}</strong>
      <p>这不是账户余额页面，系统已禁止生成历史结余。请保留原始凭证，并在“资金与余额”模块人工复核后登记交易。</p>
      {solType ? <span>智能辅助分类：{documentTypeLabels[solType] || solType}</span> : null}
    </div>
    {Object.keys(details).length ? <div className="document-routing-details">{Object.entries(details).map(([key, raw]) => <span key={key}><small>{key}</small><b>{String(raw)}</b></span>)}</div> : null}
  </div>;
}

type UploadItem = { file: File; state: "pending" | "uploaded" | "duplicate" | "failed"; error?: string; recordId?: number };

export default function ImportsPage({ notify, embedded = false, guided = false, aiAssistantEnabled = true, onConfirmed, onBusyChange, title = "导入季度结余" }: {
  notify: (message: string) => void;
  embedded?: boolean;
  guided?: boolean;
  aiAssistantEnabled?: boolean;
  onConfirmed?: () => void | Promise<void>;
  onBusyChange?: (busy: boolean) => void;
  title?: string;
}) {
  const imports = useApiList<StatementImport>("/api/statement-imports");
  const accounts = useApiList<Account>("/api/accounts");
  const clients = useApiList<Client>("/api/clients");
  const snapshots = useApiList<BalanceSnapshot>("/api/balance-snapshots");
  const fcs = useApiList<FC>("/api/fcs");
  const plans = useApiList<FeePlan>("/api/fee-plans");
  const platforms = useApiList<Platform>("/api/platforms");
  const [importSearch, setImportSearch] = useState("");
  const [importStatus, setImportStatus] = useState("");
  const filteredImports = imports.data.filter((item) => matchesSearch(item.original_name, importSearch) && (!importStatus || item.status === importStatus));
  const importPages = usePagination(filteredImports, `${importSearch}:${importStatus}`, 12);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [selected, setSelected] = useState<StatementImport | null>(null);
  const [previewDocument, setPreviewDocument] = useState<PreviewDocument | null>(null);
  useEffect(() => { setPreviewDocument(null); }, [selected?.id]);
  const [uploading, setUploading] = useState(false);
  const [uploadItems, setUploadItems] = useState<UploadItem[]>([]);
  const [uploadPaused, setUploadPaused] = useState(false);
  const uploadBusy = useRef(false);
  const carryAccount = useRef<{ clientId: string; accountId: string; clientName: string } | null>(null);
  const [recognizing, setRecognizing] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [localError, setLocalError] = useState("");
  const [assistant, setAssistant] = useState<AiAssistantStatus | null>(null);
  const [assistantLoading, setAssistantLoading] = useState(true);
  const [conflictsAcknowledged, setConflictsAcknowledged] = useState(false);
  const [solDocumentTypeReviewed, setSolDocumentTypeReviewed] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const deleteBusyRef = useRef(false);
  const confirmBusyRef = useRef(false);
  const [deferProfile, setDeferProfile] = useState(false);
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [selectedClientId, setSelectedClientId] = useState("");
  const [reviewValues, setReviewValues] = useState<Record<ReviewKey, string>>(initialReviewValues(null));
  const recognized = recognitionSucceeded(selected);
  const reviewIssues = buildReviewIssues(selected);
  const reviewIssueCount = reviewIssues.length;
  const assistantReady = assistant?.status === "ready";
  const localDocumentType = value(selected, "document_type") || "unknown";
  const solDocumentType = aiValue(selected, "document_type");
  const usesSolBalanceClassification = localDocumentType === "unknown" && solDocumentType === "empf_account_page";
  const canReviewAsBalancePage = localDocumentType === "empf_account_page" || usesSolBalanceClassification;
  const batchRecords = uploadItems.map((item) => item.recordId).filter((id): id is number => id !== undefined);
  const visibleImportIds = new Set(filteredImports.map((record) => record.id));
  const queue = selected && batchRecords.includes(selected.id)
    ? [...new Set(batchRecords)].flatMap((id) => imports.data.filter((record) => record.id === id))
    : imports.data.filter((record) => record.id === selected?.id || visibleImportIds.has(record.id));
  const queueIndex = queue.findIndex((record) => record.id === selected?.id);
  const confirmedAccount = accounts.data.find((item) => item.id === selected?.confirmed_account_id);
  const confirmedSnapshot = snapshots.data.find((item) => item.id === selected?.confirmed_snapshot_id);
  const selectedExistingAccount = accounts.data.find((item) => item.id === Number(selectedAccountId) && item.client_id === Number(selectedClientId));
  const selectedClient = clients.data.find((item) => item.id === Number(selectedClientId));
  const confirmedClient = clients.data.find((item) => item.id === confirmedAccount?.client_id);
  const needsProfile = !selectedExistingAccount || selectedExistingAccount.status === "DRAFT" || selectedClient?.status === "DRAFT";
  const saveDraft = needsProfile && deferProfile;
  const profileLoading = fcs.loading || plans.loading || platforms.loading;
  const profileError = fcs.error || plans.error || platforms.error;
  const normalizedName = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
  const reviewName = normalizedName(reviewValues.client_name);
  const originalName = normalizedName(value(selected, "client_name"));
  const reviewingPrefill = reviewName !== originalName && reviewName === normalizedName(localReviewValue(selected, "client_name"));
  const matchingClients = clients.data.filter((item) => normalizedName(item.name) === reviewName
    || (reviewingPrefill && normalizedName(item.name) === originalName));
  const clientNameMismatch = Boolean(selectedClient && normalizedName(selectedClient.name) !== reviewName);
  const canUseSavedName = selectedClient && reviewingPrefill && normalizedName(selectedClient.name) === originalName;
  const clientOptions = useMemo(() => clients.data.filter((item) => item.status !== "CLOSED").map((item) => ({
    value: String(item.id), name: item.name, label: clientIdentityLabel(item, clients.data, accounts.data),
    searchText: [item.name, item.fc_name, item.contact, ...accounts.data.filter((account) => account.client_id === item.id).map(accountIdentityLabel)].filter(Boolean).join(" "),
  })), [clients.data, accounts.data]);
  const findClients = useCallback((query: string) => searchClientOptions(clientOptions, query, reviewValues.client_name), [clientOptions, reviewValues.client_name]);
  const needsClientSelection = !selectedClientId && (matchingClients.length > 0
    || accounts.data.some((item) => item.account_number === reviewValues.account_number));
  const needsAccountSelection = Boolean(selectedClient && !selectedExistingAccount
    && accounts.data.some((item) => item.client_id === selectedClient.id && item.account_number === reviewValues.account_number));
  const statementWriteBusy = uploading || recognizing || reviewing || deletingId !== null;
  useEffect(() => { onBusyChange?.(statementWriteBusy); }, [onBusyChange, statementWriteBusy]);
  useEffect(() => () => { onBusyChange?.(false); }, [onBusyChange]);

  useEffect(() => {
    if (!aiAssistantEnabled) return;
    getAiAssistantStatus()
      .then(setAssistant)
      .catch((err: Error) => setAssistant({
        available: false,
        authenticated: false,
        status: "unavailable",
        model: SOL_MODEL_ID,
        message: err.message,
      }))
      .finally(() => setAssistantLoading(false));
  }, [aiAssistantEnabled]);

  useEffect(() => {
    if (selected) {
      const refreshed = imports.data.find((item) => item.id === selected.id);
      if (refreshed) setSelected(refreshed);
    }
  }, [imports.data]);

  useEffect(() => {
    const account = carryAccount.current;
    const values = initialReviewValues(selected);
    if (account) values.client_name = account.clientName;
    setReviewValues(values);
    setDeferProfile(false);
    setConflictsAcknowledged(false);
    setSolDocumentTypeReviewed(false);
    carryAccount.current = null;
    setSelectedAccountId(account?.accountId || "");
    setSelectedClientId(account?.clientId || "");
  }, [selected?.id]);

  function updateReviewValue(key: ReviewKey, value: string) {
    if ((key === "client_name" || key === "account_number" || key === "scheme_name") && value !== reviewValues[key]) {
      setSelectedAccountId("");
    }
    setReviewValues((current) => ({ ...current, [key]: value }));
  }

  async function uploadFiles(items: UploadItem[]) {
    if (uploadBusy.current || statementWriteBusy) return;
    uploadBusy.current = true;
    setUploading(true);
    setLocalError("");
    setUploadItems(items);
    setUploadPaused(false);
    let first: StatementImport | null = null;
    let recoveryPending = false;
    const progress = [...items];
    try {
      for (const [index, item] of items.entries()) {
        if (item.state !== "pending" || recoveryPending) continue;
        const form = new FormData();
        form.set("file", item.file);
        try {
          const result = await api<StatementImport & { duplicate: boolean; upload_recovery_pending?: boolean }>("/api/statement-imports", { method: "POST", body: form });
          first ??= result;
          progress[index] = { file: item.file, state: result.duplicate ? "duplicate" : "uploaded", recordId: result.id };
          recoveryPending = Boolean(result.upload_recovery_pending);
          if (recoveryPending) setUploadPaused(true);
        } catch (error) {
          progress[index] = { file: item.file, state: "failed", error: error instanceof Error ? error.message : "上传失败" };
        }
        setUploadItems([...progress]);
      }
      if (first) {
        await imports.reload();
        setSelected(first);
        setReviewOpen(items.length === 1);
        setReviewValues(initialReviewValues(first));
      }
      if (recoveryPending) {
        setLocalError("上传对账标记待重启清理，本批已暂停。请安全退出并重启后继续。");
      } else if (items.length === 1 && first) {
        notify(progress[0].state === "duplicate" ? "该文件已经上传，已打开原记录"
          : aiAssistantEnabled ? "本地文字识别已完成，可选择智能辅助识别后复核" : "本地文字识别已完成，请核对原件");
      } else {
        notify("批次已处理，请查看每份文件的结果");
      }
    } finally {
      uploadBusy.current = false;
      setUploading(false);
    }
  }

  function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (uploadBusy.current || statementWriteBusy) return;
    const form = event.currentTarget;
    const input = form.elements.namedItem("file") as HTMLInputElement;
    const files = Array.from(input.files || []);
    if (!files.length) return;
    void uploadFiles(files.map((file) => ({ file, state: "pending" }))).finally(() => form.reset());
  }

  function stepReview(offset: number) {
    const next = queue[queueIndex + offset];
    if (!next || statementWriteBusy) return;
    const account = selectedExistingAccount || confirmedAccount;
    const client = selectedClient || confirmedClient;
    const values = initialReviewValues(next);
    const sameIdentity = account && client
      && [values.client_name, value(next, "client_name")].some((name) => normalizedName(name) === normalizedName(client.name))
      && normalizedName(values.account_number) === normalizedName(account.account_number)
      && Boolean(values.scheme_name && [account.scheme_name, account.platform_name]
        .some((name) => name && normalizedName(name) === normalizedName(values.scheme_name)));
    carryAccount.current = sameIdentity ? { accountId: String(account.id), clientId: String(client.id), clientName: client.name } : null;
    setLocalError("");
    setSelected(next);
  }

  async function reparse() {
    if (!selected || selected.ai_recognition || uploading || recognizing || reviewing || deletingId !== null) return;
    setReviewing(true);
    setLocalError("");
    try {
      const result = await postJson<StatementImport>(`/api/statement-imports/${selected.id}/reparse`, {});
      setSelected(result);
      setReviewOpen(true);
      setReviewValues(initialReviewValues(result));
      setConflictsAcknowledged(false);
      setSelectedAccountId("");
      await imports.reload();
      notify(result.ai_recognition ? "本地文字识别已重新执行；将继续与原智能辅助结果比较，不会再次调用模型"
        : aiAssistantEnabled ? "本地文字识别已重新执行，可运行一次智能辅助识别" : "本地文字识别已重新执行，请核对原件");
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "重新识别失败");
    } finally {
      setReviewing(false);
    }
  }

  async function runSol() {
    if (!aiAssistantEnabled || !selected || !assistantReady || selected.ai_recognition || uploading || reviewing || deletingId !== null) return;
    setRecognizing(true);
    setLocalError("");
    setConflictsAcknowledged(false);
    try {
      const result = await recognizeStatementWithAi(selected.id);
      setSelected(result);
      setReviewOpen(true);
      await imports.reload();
      const reviewIssueTotal = buildReviewIssues(result).length;
      notify(reviewIssueTotal ? `智能辅助识别完成，有${reviewIssueTotal}项需人工复核` : "智能辅助与本地文字识别结果一致，请财务最终复核");
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "智能辅助识别失败，已转入人工复核");
    } finally {
      setRecognizing(false);
    }
  }

  function chooseValue(key: ReviewKey, source: "local" | "ai") {
    updateReviewValue(key, source === "local" ? localReviewValue(selected, key) : aiValue(selected, key));
  }

  async function deleteImport(record: StatementImport) {
    if (deleteBusyRef.current || uploading || recognizing || reviewing) return;
    const confirmed = record.status === "CONFIRMED";
    let reason = "";
    if (confirmed) {
      const enteredReason = window.prompt(
        `请输入撤销并删除误入账记录 #${record.id} 的原因（2至500个字符）：`,
      );
      if (enteredReason === null) return;
      reason = enteredReason.trim();
      if (reason.length < 2 || reason.length > 500) {
        setLocalError("删除原因必须为2至500个字符");
        return;
      }
      if (!window.confirm(
        `最终确认撤销并删除已入账记录 #${record.id}？\n\n` +
        "系统将删除这次入账生成且未被后续业务引用的历史结余、原始文件及文字识别/智能辅助结果，但不会删除客户或子账户。只有尚未用于结算且没有其他受保护引用时才允许删除；审计记录会保留，此操作不可撤销。",
      )) return;
    } else if (!window.confirm(
      `确定删除导入记录 #${record.id}？原始文件及文字识别/智能辅助结果也会删除，审计记录会保留，此操作不可撤销。`,
    )) return;

    deleteBusyRef.current = true;
    setDeletingId(record.id);
    setLocalError("");
    try {
      const result = await api<{
        deleted: boolean;
        source_file_deleted: boolean;
        source_file_cleanup_pending?: boolean;
        cleanup_audit_failed?: boolean;
      }>(`/api/statement-imports/${record.id}`, {
        method: "DELETE",
        ...(confirmed ? { body: JSON.stringify({ reason }) } : {}),
      });
      if (selected?.id === record.id) setSelected(null);
      const refreshResults = await Promise.all([imports.reload(), accounts.reload(), snapshots.reload()]);
      const refreshFailed = refreshResults.some((refreshed) => !refreshed);
      if (result.source_file_cleanup_pending) {
        let message = result.cleanup_audit_failed
          ? "导入记录已删除，但原始文件仍待系统清理，且补充清理记录未能写入；请安全退出并重新启动，若仍有提示请停止操作并检查数据目录"
          : "导入记录已删除，但原始文件仍待系统清理；请安全退出并重新启动，若仍有提示请停止操作并检查数据目录";
        if (refreshFailed) message += "；页面资料刷新也失败，请重新载入页面确认最新状态";
        setLocalError(message);
        notify(result.cleanup_audit_failed
          ? "导入记录已删除；原始文件和补充清理记录需要系统启动时核对"
          : "导入记录已删除，原始文件待清理");
      } else if (refreshFailed) {
        setLocalError("导入记录已删除，但页面资料刷新失败，请重新载入页面确认最新状态");
        notify("导入记录已删除，但清单刷新失败");
      } else {
        notify(confirmed
          ? "误入账记录、未使用历史结余及原件已删除；客户和子账户未删除"
          : result.source_file_deleted
            ? "未确认导入记录及其原始文件已删除"
            : "未确认导入记录及文字识别/智能辅助结果已删除；原始文件原本不存在");
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "删除导入记录失败");
    } finally {
      deleteBusyRef.current = false;
      setDeletingId(null);
    }
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || confirmBusyRef.current || statementWriteBusy) return;
    if (clients.loading || accounts.loading || clients.error || accounts.error) {
      setLocalError("客户或账户清单未能完整加载，请重新载入后核对归属。");
      return;
    }
    if (needsClientSelection) {
      setLocalError("已发现同名客户，请先选择客户归属，再新增他的子账户。");
      return;
    }
    if (clientNameMismatch) {
      setLocalError("复核姓名与所选客户不一致，请核对原件并手工修正客户姓名，或重新选择客户归属。");
      return;
    }
    if (needsAccountSelection) {
      setLocalError("该客户已有同号码账户，请明确选择原账户。");
      return;
    }
    if (needsProfile && !saveDraft && (profileLoading || profileError)) {
      setLocalError("中介人、投资平台或收费计划未完整加载，请重新载入后确认。");
      return;
    }
    if (reviewIssueCount > 0 && !conflictsAcknowledged) {
      setLocalError("智能辅助与本地文字识别存在冲突，请完成逐项核对并勾选人工确认声明。");
      return;
    }
    if (usesSolBalanceClassification && !solDocumentTypeReviewed) {
      setLocalError("请查看原件并勾选已确认采用智能辅助的余额页分类。");
      return;
    }
    const form = new FormData(event.currentTarget);
    let saved = false;
    confirmBusyRef.current = true;
    setReviewing(true);
    setLocalError("");
    try {
      const result = await postJson<{
        statement_import: StatementImport;
        account_id: number;
        created_draft: boolean;
        created_client: boolean;
        snapshot: { id: number; as_of_date: string; total_balance: string };
      }>(`/api/statement-imports/${selected.id}/confirm`, {
        client_name: reviewValues.client_name,
        client_id: selectedClientId ? Number(selectedClientId) : null,
        account_number: reviewValues.account_number,
        scheme_name: reviewValues.scheme_name || null,
        trustee: reviewValues.trustee || null,
        as_of_date: reviewValues.as_of_date,
        total_balance: reviewValues.total_balance,
        account_id: selectedExistingAccount?.id ?? null,
        account_platform_id: selectedExistingAccount?.platform_id ?? null,
        profile: needsProfile && !saveDraft ? statementProfile(form, selectedClient) : null,
        ...(saveDraft ? { defer_profile: true } : {}),
        ai_conflicts_reviewed: reviewIssueCount > 0 && conflictsAcknowledged,
        luna_document_type_reviewed: usesSolBalanceClassification && solDocumentTypeReviewed,
      });
      saved = true;
      setSelected(result.statement_import);
      const refreshed = await Promise.all([imports.reload(), clients.reload(), accounts.reload(), snapshots.reload()]);
      await onConfirmed?.();
      if (refreshed.some((data) => !data)) setLocalError("已确认入账，但清单刷新失败，请重新载入查看结果，勿重复提交。");
      notify(saveDraft ? "历史结余与原件已保存，账户待补全，暂不参与结算" : needsProfile ? "客户与账户已确认，历史结余已入账" : "历史结余已正式入账");
    } catch (err) {
      setLocalError(saved ? "已确认入账，但页面刷新失败，请重新载入查看结果，勿重复提交。" : err instanceof Error ? err.message : "确认入账失败");
    } finally {
      confirmBusyRef.current = false;
      setReviewing(false);
    }
  }

  async function confirmHistoricalProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || !confirmedAccount || !confirmedClient || confirmBusyRef.current || statementWriteBusy || profileLoading || profileError) return;
    const form = new FormData(event.currentTarget);
    let saved = false;
    confirmBusyRef.current = true;
    setReviewing(true);
    setLocalError("");
    try {
      await postJson(`/api/statement-imports/${selected.id}/confirm-profile`, statementProfile(form, confirmedClient));
      saved = true;
      const refreshed = await Promise.all([clients.reload(), accounts.reload()]);
      await onConfirmed?.();
      if (refreshed.some((data) => !data)) setLocalError("档案已确认，但清单刷新失败，请重新载入查看结果，勿重复提交。");
      notify("客户与账户资料已确认，原历史结余保持不变");
    } catch (err) {
      setLocalError(saved ? "档案已确认，但页面刷新失败，请重新载入查看结果，勿重复提交。" : err instanceof Error ? err.message : "确认档案失败");
    } finally {
      confirmBusyRef.current = false;
      setReviewing(false);
    }
  }

  return (
    <>
      {!embedded ? <PageHeader
        title={title}
        subtitle="本地文字识别 + 智能辅助独立识别 · 冲突直接交由财务确认"
      /> : null}
      {(localError || imports.error || clients.error || accounts.error || snapshots.error || profileError) ? <ErrorBanner message={localError || imports.error || clients.error || accounts.error || snapshots.error || profileError} /> : null}

      <div hidden={reviewOpen}>
      <Panel id="statement-upload" step={guided ? "第1步 · 上传原件" : undefined} title={embedded ? title : "上传eMPF文件"} subtitle="支持账户余额页及供款凭证JPG、PNG、PDF；系统会先分类，单个文件不超过25MB">
        <form className="upload-box" onSubmit={(event) => void upload(event)}>
          <UploadCloud size={32} />
          <div><strong>选择一份或多份账单、余额页面或供款凭证</strong><span>先在本机分类并执行文字识别；非余额文件不会生成历史结余</span></div>
          <input aria-label="选择账单文件" name="file" type="file" multiple accept=".jpg,.jpeg,.png,.pdf" required disabled={statementWriteBusy || uploadPaused} />
          <button className="primary" type="submit" disabled={statementWriteBusy || uploadPaused}>{uploading ? "正在执行本地文字识别..." : "上传并本地识别"}</button>
        </form>
        {uploadItems.length > 1 || uploadItems.some((item) => item.state === "failed") ? <div className="upload-progress">
          <p role="status">已处理 {uploadItems.filter((item) => item.state !== "pending").length} / {uploadItems.length}</p>
          <ul>{uploadItems.map((item, index) => <li key={index}><span>{item.file.name}</span> · {
            item.state === "uploaded" ? "待复核" : item.state === "duplicate" ? "重复文件，保留原记录"
            : item.state === "failed" ? item.error || "上传失败" : "待处理"
          }</li>)}</ul>
          {uploadItems.some((item) => item.state === "failed") ? <button type="button" className="secondary" disabled={statementWriteBusy || uploadPaused}
            onClick={() => void uploadFiles(uploadItems.map((item) => item.state === "failed" ? { file: item.file, state: "pending" } : item))}>仅重试失败文件</button> : null}
        </div> : null}
      </Panel>

      </div>
      {reviewOpen ? <>
        <DetailBack label="返回导入记录" title={selected?.original_name || "核对资料"} disabled={statementWriteBusy} onBack={() => setReviewOpen(false)} />
        {queueIndex >= 0 && queue.length > 1 ? <div className="statement-queue" role="group" aria-label="连续复核">
          <button type="button" className="secondary" disabled={statementWriteBusy || queueIndex === 0} onClick={() => stepReview(-1)}>上一份</button>
          <span aria-live="polite">{queueIndex + 1} / {queue.length}</span>
          <button type="button" className="secondary" disabled={statementWriteBusy || queueIndex === queue.length - 1} onClick={() => stepReview(1)}>下一份</button>
        </div> : null}
      </> : null}
      {aiAssistantEnabled ? <section hidden={!reviewOpen} aria-label="智能辅助识别" className="ai-assistant-compact">
          <BrainCircuit size={20} aria-hidden="true" />
          <div className="ai-assistant-summary">
            <h2>智能辅助识别</h2>
            <p>{assistantLoading ? "正在检查ChatGPT登录状态..." : assistantReady ? "智能辅助已就绪 · 识别后仅列出待核对异常" : assistant?.message || "尚未登录或智能辅助当前不可用，请到“数据与系统”处理"}</p>
          </div>
          <StatusBadge value={assistantReady ? "READY" : assistant?.status || "UNAVAILABLE"} />
          <button className="secondary" type="button" disabled={!selected || !assistantReady || statementWriteBusy || Boolean(selected?.ai_recognition) || selected?.status === "CONFIRMED"} onClick={() => void runSol()}>
            <Sparkles size={15} />{recognizing ? "智能辅助识别中..." : selected?.ai_recognition ? "智能辅助识别已完成" : "运行智能辅助识别"}
          </button>
      </section> : null}

      <div hidden={reviewOpen} className="import-layout">
        <Panel id="statement-records" step={guided ? "第2步 · 选择导入记录" : undefined} title="导入记录" className="import-list-panel">
          <div className="list-search"><Field label="搜索导入文件"><input type="search" value={importSearch} onChange={(event) => setImportSearch(event.target.value)} placeholder="文件名称…" /></Field><Field label="复核状态"><select value={importStatus} onChange={(event) => setImportStatus(event.target.value)}><option value="">全部记录</option><option value="NEEDS_REVIEW">待复核</option><option value="CONFIRMED">已入账</option></select></Field></div>
          {imports.loading ? <Loading /> : filteredImports.length ? <div className="import-list">{importPages.rows.map((item) => {
            const type = String(item.extracted?.document_type || "unknown");
            const solType = String(item.ai_recognition?.values?.document_type ?? item.ai_recognition?.extracted?.document_type ?? "");
            const typeLabel = type === "unknown" && solType === "empf_account_page" ? "本地未知 · 智能辅助余额页" : documentTypeLabels[type] || documentTypeLabels.unknown;
            return <div key={item.id} className={`import-list-item ${selected?.id === item.id ? "active" : ""}`}>
              <button aria-pressed={selected?.id === item.id} className="import-select" disabled={statementWriteBusy} onClick={() => { setSelected(item); setReviewOpen(true); }}><FileSearch size={18} /><span><strong>{item.original_name}</strong><small>#{item.id} · {typeLabel}</small></span><StatusBadge value={item.status} /></button>
              <button className="import-delete" type="button" title={item.status === "CONFIRMED" ? "撤销并删除误入账记录（须填写原因且未进入结算）" : "删除未确认导入记录"} aria-label={`删除导入记录 #${item.id}`} disabled={statementWriteBusy} onClick={() => void deleteImport(item)}><Trash2 size={14} /></button>
            </div>;
          })}</div> : <EmptyState title={importSearch || importStatus ? "没有匹配的导入记录" : "暂无导入记录"} detail={importSearch || importStatus ? "更换关键词或复核状态后重试。" : "上传第一份eMPF文件开始。"} />}
          <Pagination {...importPages} />
        </Panel>

      </div>
      <div hidden={!reviewOpen} className="import-layout review-layout">
        <Panel title="原始文件" subtitle={selected ? selected.original_name : "选择一条记录查看"}>
          {selected ? <><div className="document-open"><button type="button" className="secondary" onClick={() => setPreviewDocument({ path: `/api/statement-imports/${selected.id}/file`, title: "原始文件预览", filename: selected.original_name })}>打开文件</button><small>在弹窗中查看完整原件，图片可放大核对。</small></div>{selected.mime_type?.startsWith("image/") ? <img className="document-preview" src={`/api/statement-imports/${selected.id}/file`} alt={`原始账单：${selected.original_name}`} /> : <div className="document-placeholder"><FileSearch size={40} aria-hidden="true" /><strong>PDF 原始文件</strong><p>点击“打开文件”查看完整内容。</p></div>}</> : <EmptyState title="尚未选择文件" detail="从导入记录选择文件后查看原件。" />}
        </Panel>

        <Panel id="statement-review" step={guided ? "第3步 · 核对并确认" : undefined} title="识别结果与财务复核" subtitle="智能识别只提供待确认结果，不会直接保存历史结余或资金记录">
          {selected ? selected.status === "CONFIRMED" ? <div className="confirmed-receipt">
            <header><CheckCircle2 /><div><strong>该账单已经复核并生成历史结余</strong><span>原始账单、人工确认值、账户和历史结余均已关联保留</span></div>{confirmedAccount ? <StatusBadge value={confirmedAccount.status} /> : null}</header>
            <div className="confirmed-trace-grid">
              <span><small>客户</small><b>{confirmedAccount?.client_name || confirmedValue(selected, "client_name") || "账户资料加载中"}</b></span>
              <span><small>投资平台</small><b>{confirmedAccount?.platform_name || "待确认投资平台"}</b></span>
              <span><small>账户号码</small><b>{confirmedAccount?.account_number || confirmedValue(selected, "account_number") || "账户资料加载中"}</b></span>
              <span><small>平台计划</small><b>{confirmedAccount?.scheme_name || confirmedValue(selected, "scheme_name") || "-"}</b></span>
              <span><small>受托机构（强积金计划受托机构）</small><b>{confirmedValue(selected, "trustee") || "-"}</b></span>
              <span><small>收费计划</small><b>{confirmedAccount?.fee_plan_name || "待补全收费计划"}</b></span>
              <span><small>结余日期</small><b>{formatDate(confirmedSnapshot?.as_of_date || confirmedValue(selected, "as_of_date"))}</b></span>
              <span><small>结余金额</small><b>港币 {confirmedSnapshot?.total_balance || confirmedValue(selected, "total_balance") || "-"}</b></span>
            </div>
            <p className="confirmed-next-step">{!confirmedAccount || !confirmedSnapshot
              ? "正在加载已关联的账户与历史结余资料。"
              : confirmedAccount.status === "DRAFT"
              ? "历史结余与原件已保存。账户待补全，暂不参与结算。可稍后在这里或账户详情补全资料，无需再次上传。"
              : "该历史结余已在“资金与余额”可查，可在账单计算时按实际期间选择。系统不会自动结算。"}</p>
            {selected.confirmed_snapshot_id ? <small className="confirmed-audit-reference">审计引用：历史结余 #{selected.confirmed_snapshot_id}</small> : null}
            {confirmedAccount?.status === "DRAFT" && confirmedClient ? <form className="form-grid" onSubmit={(event) => void confirmHistoricalProfile(event)}>
              <StatementProfileFields key={`${selected.id}:${confirmedAccount.id}`} client={confirmedClient} account={confirmedAccount} fcs={fcs.data} plans={plans.data} platforms={platforms.data} disabled={statementWriteBusy || profileLoading || Boolean(profileError)} />
              <button className="primary" type="submit" disabled={statementWriteBusy || profileLoading || Boolean(profileError)}>{reviewing ? "处理中..." : "确认资料"}</button>
            </form> : null}
          </div> : !canReviewAsBalancePage ? <DocumentRoutingNotice record={selected} /> : <form className="form-grid" onSubmit={(event) => void confirm(event)}>
            {usesSolBalanceClassification ? <label className="conflict-acknowledgement document-type-acknowledgement"><input type="checkbox" checked={solDocumentTypeReviewed} onChange={(event) => setSolDocumentTypeReviewed(event.target.checked)} /><span><strong>我已查看原件，确认这是eMPF账户余额页面</strong><small>本地文字识别未能分类；勾选后采用智能辅助的文档类型进入人工复核，智能辅助不会自动生成历史结余。</small></span></label> : null}
            <div className="review-toolbar"><span>本地文字识别最高置信度：{Math.round(Math.max(0, ...Object.values(selected.confidence || {})) * 100)}%</span><button type="button" className="ghost" disabled={Boolean(selected.ai_recognition) || statementWriteBusy} onClick={() => void reparse()}><RefreshCw size={15} />{selected.ai_recognition ? "本地文字识别已锁定" : reviewing ? "处理中..." : "重新执行本地文字识别"}</button></div>
            {visibleWarnings(selected.warnings).length ? <div className="warning-list">{visibleWarnings(selected.warnings).map((warning, index) => <p key={index}>{systemMessage(warning)}</p>)}</div> : null}
            {visibleWarnings(selected.ai_recognition?.warnings).length ? <div className="warning-list ai-warning-list">{visibleWarnings(selected.ai_recognition?.warnings).map((warning, index) => <p key={index}>智能辅助：{systemMessage(warning)}</p>)}</div> : null}
            {selected.ai_recognition?.status?.toUpperCase() === "FAILED" ? <div className="ai-failure"><TriangleAlert size={17} /><span>智能辅助识别失败：{systemMessage(selected.ai_recognition.error || "未返回有效结果")}。不会切换其他模型，请直接人工复核。</span></div> : null}

            {reviewIssueCount ? <section className="ai-review-summary" aria-label="待核对异常">
              <header><h3>待核对异常 · {reviewIssueCount}项</h3><p>一致字段已隐藏；以下问题请逐项对照原件核对。</p></header>
              <ul className="ai-review-issues">{reviewIssues.map((issue) => {
                const editable = comparisonFields.find((field) => field.key === issue.field)?.editable;
                const local = value(selected, issue.field);
                const sol = aiValue(selected, issue.field);
                return <li key={issue.id}>
                  <div><h4>{issue.label}</h4><p className="ai-issue-reasons">{issue.reasons.join(" / ")}</p>{issue.detail ? <p>{issue.detail}</p> : null}</div>
                  <dl><div><dt>本地文字识别</dt><dd>{issueDisplayValue(issue.ocrValue, issue.field)}</dd></div><div><dt>智能辅助</dt><dd>{issueDisplayValue(issue.aiValue, issue.field)}</dd></div></dl>
                  {editable && (local || sol) ? <div className="ai-issue-actions">
                    {local ? <button type="button" disabled={statementWriteBusy} onClick={() => chooseValue(editable, "local")}>采用本地</button> : null}
                    {sol ? <button type="button" disabled={statementWriteBusy} onClick={() => chooseValue(editable, "ai")}>采用智能辅助</button> : null}
                  </div> : null}
                </li>;
              })}</ul>
            </section> : recognized ? <div className="ai-review-clear" role="status"><CheckCircle2 size={18} aria-hidden="true" /><span>未发现待核对异常，一致字段已隐藏；请核对下方资料后确认。</span></div>
              : selected.ai_recognition || !aiAssistantEnabled ? null : <div className="ai-not-run"><BrainCircuit size={18} aria-hidden="true" /><span>尚未运行智能辅助。本地文字识别结果仍可由财务人工复核；运行智能辅助前请确认可以将此账单发送至OpenAI。</span></div>}

            <Field group label="客户归属" hint="同一位客户的不同账户归在同一个客户档案下；新增子账户时，请先选择已有客户。">
              <SearchableSelect label="选择已有客户" name="client_id" value={selectedClientId}
                disabled={statementWriteBusy || clients.loading || Boolean(clients.error)}
                onChange={(id) => { setSelectedClientId(id); setSelectedAccountId(""); }}
                placeholder="新客户 / 尚未选择已有客户" searchPlaceholder="搜索客户姓名、中介人、联系方式或账户…"
                options={clientOptions} searchOptions={findClients} />
              <small>打开列表时按下方复核姓名的文字相似度排序；也可输入姓名、中介人、联系方式或账户搜索。请结合原件明确选择客户。</small>
              {selectedClient ? <small>本次账户归属：{clientIdentityLabel(selectedClient, clients.data, accounts.data)}。新账户沿用该客户档案，收费计划仍按子账户分配。</small>
                : needsClientSelection ? <small role="alert">发现{matchingClients.length}个同名客户档案，请先选择已有客户，再为他新增子账户。若确为不同的人，请先在“客户与账户”建立独立档案。</small> : null}
            </Field>
            {clientNameMismatch ? <p className="client-name-mismatch" role="alert">复核姓名“{reviewValues.client_name || "未填写"}”与所选客户“{selectedClient?.name}”不一致。若确认是同一人，请手工修正下方客户姓名；客户选择已保留，修正后重新核对账户。</p> : null}
            {canUseSavedName ? <button type="button" className="ghost" disabled={statementWriteBusy} onClick={() => updateReviewValue("client_name", selectedClient.name)}>使用档案姓名</button> : null}
            <Field group label="匹配已有子账户" hint="账户已经登记时选择原账户；属于已有客户的新账户，选择上方客户后保留此项为空。"><SearchableSelect label="匹配已有账户" name="account_id" value={selectedAccountId}
              disabled={!selectedClient || statementWriteBusy || accounts.loading || Boolean(accounts.error)}
              onChange={setSelectedAccountId}
              placeholder={selectedClient ? "选择已有账户 / 新增子账户" : "请先搜索并选定客户"} searchPlaceholder="搜索客户、账户号码或平台…"
              options={accounts.data.filter((item) => selectedClient && item.client_id === selectedClient.id).map((item) => ({ value: String(item.id), label: accountIdentityLabel(item) }))} /></Field>
            <Field label="客户姓名" hint={confidence(selected, "client_name")}><input name="client_name" required value={reviewValues.client_name} onChange={(event) => updateReviewValue("client_name", event.target.value)} /></Field>
            <Field label="账户号码" hint={confidence(selected, "account_number")}><input name="account_number" required value={reviewValues.account_number} onChange={(event) => updateReviewValue("account_number", event.target.value)} /></Field>
            <Field label="平台计划名称"><input name="scheme_name" required={saveDraft && !selectedExistingAccount} value={reviewValues.scheme_name} onChange={(event) => updateReviewValue("scheme_name", event.target.value)} /></Field>
            <Field label="受托机构（强积金计划受托机构）" hint="不是中介人，不参与账单编号"><input name="trustee" value={reviewValues.trustee} onChange={(event) => setReviewValues((current) => ({ ...current, trustee: event.target.value }))} /></Field>
            <Field label="结余日期" hint={confidence(selected, "as_of_date")}><ChineseDateInput aria-label="结余日期" name="as_of_date" required value={reviewValues.as_of_date} onValueChange={(date) => setReviewValues((current) => ({ ...current, as_of_date: date }))} /></Field>
            <Field label="总余额（港币）" hint={confidence(selected, "total_balance")}><input name="total_balance" type="number" min="0" step="0.01" required value={reviewValues.total_balance} onChange={(event) => setReviewValues((current) => ({ ...current, total_balance: event.target.value }))} /></Field>
            {needsAccountSelection ? <p className="form-wide" role="alert">该客户已有同号码账户，请在“匹配已有账户”中选择原账户。</p> : null}
            {needsProfile && !needsClientSelection && !needsAccountSelection ? <>
              <label className="profile-choice form-wide">
                <input type="checkbox" checked={deferProfile} disabled={statementWriteBusy}
                  onChange={(event) => setDeferProfile(event.target.checked)} />
                <span><strong>先保存结余与原件，稍后补全资料</strong>
                  <small>可暂不填中介人、收费计划和管理日期。待补全账户不参与结算。</small></span>
              </label>
              {saveDraft ? <p className="form-wide">{selectedExistingAccount
                ? "结余将记入已选账户，现有档案资料保持不变。"
                : "请核对平台计划名称。系统会按该名称匹配或建立投资平台，并将新账户保存为待补全。"}</p> :
              <StatementProfileFields
              key={`${selected.id}:${selectedClientId}:${selectedAccountId}:${reviewValues.client_name}:${reviewValues.account_number}:${reviewValues.scheme_name}`}
              client={selectedClient} account={selectedExistingAccount} scheme={reviewValues.scheme_name}
              fcs={fcs.data} plans={plans.data} platforms={platforms.data}
              disabled={statementWriteBusy || profileLoading || Boolean(profileError)} />}
            </> : null}
            <div className="readonly-grid"><span><small>累计净供款（仅参考）</small><b>{value(selected, "lifetime_net_contributions") || "未识别"}</b></span><span><small>累计投资盈亏（仅参考）</small><b>{value(selected, "lifetime_gain_loss") || "未识别"}</b></span></div>
            {reviewIssueCount > 0 ? <label className="conflict-acknowledgement"><input type="checkbox" checked={conflictsAcknowledged} onChange={(event) => setConflictsAcknowledged(event.target.checked)} /><span><strong>我已人工核对完整清单中的{reviewIssueCount}项差异与校验问题</strong><small>包含账户资料、单边识别、关键字段不确定或缺失及余额校验。</small></span></label> : null}
            <button className="primary" type="submit" disabled={statementWriteBusy || clients.loading || accounts.loading || Boolean(clients.error || accounts.error) || needsClientSelection || clientNameMismatch || needsAccountSelection || (needsProfile && !saveDraft && (profileLoading || Boolean(profileError))) || (usesSolBalanceClassification && !solDocumentTypeReviewed)}>{reviewing ? "处理中..." : saveDraft ? "确认保存结余与原件" : reviewIssueCount ? "人工复核完成并生成历史结余" : "确认并生成历史结余"}</button>
          </form> : <EmptyState title="等待选择" detail="从导入记录选择文件后，在此核对识别字段。" />}
        </Panel>
      </div>
      {previewDocument ? <DocumentPreviewDialog key={previewDocument.path} document={previewDocument} onClose={() => setPreviewDocument(null)} /> : null}
    </>
  );
}
