import { isAnnualDataset, cycleText } from "../settlementCycle";
import { DetailBack } from "../Progressive";
import { TaskTabs, TaskView } from "../TaskTabs";
import ChineseDateInput from "../ChineseDateInput";
import SearchableSelect from "../SearchableSelect";
import { FormEvent, useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { api, patchJson, postJson } from "../api";
import { EmptyState, ErrorBanner, Field, PageHeader, Panel, StatusBadge, Pagination, Loading, WorkflowSection } from "../components";
import { useApiList, usePagination } from "../hooks";
import { useFormAction } from "../useFormAction";
import { accountIdentityLabel, clientIdentityLabel, formatDate } from "../types";
import type { Account, Client, FC, FeePlan, Platform } from "../types";
import RecordFilters from "../RecordFilters";
import { accountManagedInPeriod, defaultRecordFilters } from "../periodFilters";
import StatementProfileFields, { statementProfile } from "../StatementProfileFields";
import ImportsPage from "./ImportsPage";

export default function ClientsPage({ notify, initialYear = "2026", initialQuarter = "" }: { notify: (message: string) => void; initialYear?: string; initialQuarter?: string }) {
  const clients = useApiList<Client>("/api/clients");
  const accounts = useApiList<Account>("/api/accounts");
  const fcs = useApiList<FC>("/api/fcs");
  const platforms = useApiList<Platform>("/api/platforms");
  const plans = useApiList<FeePlan>("/api/fee-plans");
  const [accountClientId, setAccountClientId] = useState("");
  const [importerBusy, setImporterBusy] = useState(false);
  const [creationMode, setCreationMode] = useState<"client-auto" | "client-manual-entry">("client-auto");
  const [detailId, setDetailId] = useState<number | null>(null);
  const [editingClientName, setEditingClientName] = useState(false);
  const detailClient = clients.data.find((client) => client.id === detailId);
  const [profileAccountId, setProfileAccountId] = useState<number | null>(null);
  const profileAccount = accounts.data.find((item) => item.id === profileAccountId && item.client_id === detailId && item.status === "DRAFT");
  const [manualStep, setManualStep] = useState<"manual-client" | "manual-account">("manual-client");
  const [view, setView] = useState<"query" | "create">("query");
  const [filters, setFilters] = useState({ ...defaultRecordFilters, year: initialYear, quarter: isAnnualDataset() ? "" : initialQuarter });
  const [queryScope, setQueryScope] = useState<"period" | "all">("period");
  const [clientStatus, setClientStatus] = useState("");
  useEffect(() => { setQueryScope("period"); setFilters((current) => ({ ...current, year: initialYear, quarter: isAnnualDataset() ? "" : initialQuarter })); }, [initialYear, initialQuarter]);
  const managedAccounts = accounts.data.filter((account) => accountManagedInPeriod(account, filters.year, filters.quarter));
  const filteredAccounts = (queryScope === "all" ? accounts.data : managedAccounts).filter((account) => !filters.feePlanId || account.fee_plan_id === Number(filters.feePlanId));
  const managedClientIds = new Set(managedAccounts.map((account) => account.client_id));
  const filteredClientIds = new Set(filteredAccounts.map((account) => account.client_id));
  const visibleClients = clients.data.filter((item) => (filteredClientIds.has(item.id) || (queryScope === "all" && !filters.feePlanId)) && (!filters.clientId || item.id === Number(filters.clientId)) && (!filters.fcId || item.fc_id === Number(filters.fcId)) && (!clientStatus || item.status === clientStatus));
  const clientPages = usePagination(visibleClients, `${JSON.stringify(filters)}:${clientStatus}:${queryScope}`, 10);
  const [localError, setLocalError] = useState("");
  const formAction = useFormAction(setLocalError, notify);
  const [deletingKey, setDeletingKey] = useState("");
  const deleteBusyRef = useRef(false);
  const error = localError || clients.error || accounts.error || fcs.error || platforms.error || plans.error;
  const clientOption = (client: Client) => ({ value: String(client.id), label: clientIdentityLabel(client, clients.data, accounts.data) });

  function submitClient(event: FormEvent<HTMLFormElement>) {
    const fields = new FormData(event.currentTarget);
    const active = Boolean(fields.get("fc_id") && fields.get("start_date"));
    return formAction.submit(event, {
      save: (data) => postJson("/api/clients", {
        fc_id: Number(data.get("fc_id")) || null, name: String(data.get("name")).trim(),
        management_start_date: data.get("start_date") || null, contact: data.get("contact") || null,
        remark: data.get("remark") || null, status: active ? "ACTIVE" : "DRAFT",
      }),
      afterSave: () => setManualStep("manual-account"),
      refresh: clients.reload,
      message: active ? "客户已建立" : "客户已保存为待补全，可继续建立账户",
    });
  }

  function submitAccount(event: FormEvent<HTMLFormElement>) {
    const fields = new FormData(event.currentTarget);
    const owner = clients.data.find((item) => item.id === Number(fields.get("client_id")));
    const active = owner?.status === "ACTIVE" && fields.get("platform_id") && fields.get("fee_plan_id") && fields.get("start_date");
    return formAction.submit(event, {
      save: (data) => postJson("/api/accounts", {
        client_id: Number(data.get("client_id")), platform_id: Number(data.get("platform_id")) || null,
        fee_plan_id: Number(data.get("fee_plan_id")) || null, account_number: String(data.get("account_number")).trim(),
        scheme_name: data.get("scheme_name") || null, start_date: data.get("start_date") || null,
        end_date: data.get("end_date") || null, status: active ? "ACTIVE" : "DRAFT",
      }),
      afterSave: () => setAccountClientId(""),
      refresh: accounts.reload,
      message: active ? "子账户已建立" : "账户已保存为待补全，可录入结余和凭证，暂不参与结算",
    });
  }

  function completeProfile(event: FormEvent<HTMLFormElement>, account: Account, client: Client) {
    return formAction.submit(event, {
      save: (data) => postJson("/api/accounts/" + account.id + "/confirm-profile", statementProfile(data, client)),
      refresh: () => Promise.all([clients.reload(), accounts.reload()]),
      afterSave: () => setProfileAccountId(null),
      message: "资料已补全，账户已启用，历史结余和凭证保持不变",
    });
  }

  function submitClientName(event: FormEvent<HTMLFormElement>, client: Client) {
    return formAction.submit(event, {
      save: (data) => {
        const name = String(data.get("name") ?? "").trim();
        if (!name || name.length > 200) throw new Error("请填写1至200个字符的客户姓名。");
        if (name === client.name) throw new Error("客户姓名尚未更改。");
        return patchJson("/api/clients/" + client.id, { name });
      },
      afterSave: () => setEditingClientName(false),
      refresh: () => Promise.all([clients.reload(), accounts.reload()]),
      message: "客户姓名已更新",
    });
  }

  async function deleteProfile(kind: "客户" | "子账户", path: string, id: number, label: string) {
    if (deleteBusyRef.current) return;
    const warning = kind === "客户"
      ? `确认删除客户“${label}”？\n\n仅误建或确认不再需要、且没有任何子账户、结算、账单、附件或导出记录引用的客户可以删除；系统不会级联删除其他数据，此操作不可撤销。`
      : `确认删除子账户“${label}”？\n\n仅误建或确认不再需要、且没有账单入账、历史结余、供款加款取款记录、凭证、导出记录或结算引用的账户可以删除；系统不会级联删除其他数据，此操作不可撤销。\n\n若账户由误入账记录建立，请先在“导入季度结余”撤销并删除对应记录。`;
    if (!window.confirm(warning)) return;

    const key = `${path}:${id}`;
    deleteBusyRef.current = true;
    setDeletingKey(key);
    setLocalError("");
    try {
      await api<Record<string, unknown>>(`${path}/${id}`, { method: "DELETE" });
      if (kind === "客户") {
        if (detailId === id) setDetailId(null);
        if (accountClientId === String(id)) setAccountClientId("");
        if (filters.clientId === String(id)) setFilters((current) => ({ ...current, clientId: "" }));
      }
      const refreshResults = await Promise.all([clients.reload(), accounts.reload()]);
      if (refreshResults.some((refreshed) => !refreshed)) {
        setLocalError(`${kind}已删除，但页面资料刷新失败，请重新载入页面确认最新状态`);
        notify(`${kind}已删除，但清单刷新失败`);
      } else {
        notify(`${kind}已删除`);
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : `${kind}删除失败`);
    } finally {
      deleteBusyRef.current = false;
      setDeletingKey("");
    }
  }

  function deleteButton(kind: "客户" | "子账户", path: string, id: number, label: string) {
    const key = `${path}:${id}`;
    const deleting = deletingKey === key;
    return <button
      className="danger master-delete-button"
      type="button"
      title={`删除${kind}`}
      aria-label={`删除${kind} ${label}`}
      disabled={formAction.pending || Boolean(deletingKey)}
      onClick={() => void deleteProfile(kind, path, id, label)}
    >
      <Trash2 size={14} />
      {deleting ? "删除中..." : "删除"}
    </button>;
  }

  function accountTable(rows: Account[]) {
    return rows.length ? <div tabIndex={0} role="region" aria-label="可滚动数据表格" className="table-wrap client-account-table"><table><thead><tr><th>投资平台</th><th>账户号码</th><th>平台计划</th><th>收费计划</th><th>管理期间</th><th>状态</th><th>备注</th><th className="master-actions-column">操作</th></tr></thead><tbody>{rows.map((account) => <tr key={account.id}><td>{account.platform_name || "待确认投资平台"}</td><td><strong>{account.account_number}</strong></td><td>{account.scheme_name || "-"}</td><td>{account.fee_plan_name || "待确认收费计划"}</td><td>{account.start_date ? formatDate(account.start_date) : "待补全"}<small className="cell-note">至 {account.end_date ? formatDate(account.end_date) : account.status === "CLOSED" ? "待补全结束日期" : "持续管理"}</small></td><td><StatusBadge value={account.status} /></td><td>{account.remark || "-"}</td><td className="master-actions-column">
      {account.status === "DRAFT" && detailClient?.status !== "CLOSED" ?
        <button type="button" className="secondary" disabled={formAction.pending || Boolean(deletingKey)}
          onClick={() => { setProfileAccountId(account.id); setLocalError(""); }}>补全资料</button> : null}
      {deleteButton("子账户", "/api/accounts", account.id, accountIdentityLabel(account))}</td></tr>)}</tbody></table></div> : <div className="client-account-empty">尚无子账户</div>;
  }

  return (
    <div className="workflow-page">
      <PageHeader title="客户与账户" subtitle="管理客户资料与独立收费账户。首次办理先新增客户，已有客户可直接查询。" />
      <div className="tabs workflow-tabs" role="group" aria-label="客户功能"><button type="button" className={view === "query" ? "active" : ""} aria-pressed={view === "query"} disabled={importerBusy || formAction.pending || Boolean(deletingKey)} onClick={() => { setView("query"); setAccountClientId(""); }}>查询信息</button><button type="button" className={view === "create" ? "active" : ""} aria-pressed={view === "create"} disabled={importerBusy || formAction.pending || Boolean(deletingKey)} onClick={() => { setView("create"); setEditingClientName(false); setFilters((current) => ({ ...current, clientId: "" })); }}>新增客户</button></div>
      {error ? <ErrorBanner message={error} /> : null}
      <div hidden={view !== "query" || detailId !== null}>
      {view === "query" ? <Panel id="client-directory" title="客户与账户清单" subtitle={queryScope === "all" ? cycleText("全部客户档案，不受年／季度限制；选择客户后查看账户，空档案仍按原有规则删除。") : "所选期间实际受管客户；中介人及收费计划显示当前档案关系，无收费或尚未出账单也计入。"}>

        <Field label="查询范围"><select value={queryScope} disabled={Boolean(deletingKey)} onChange={(event) => { setQueryScope(event.target.value as "period" | "all"); setFilters((current) => ({ ...current, clientId: "" })); }}><option value="period">所选期间在管客户</option><option value="all">全部档案</option></select></Field>
        <RecordFilters showPeriod={queryScope === "period"} value={filters} onChange={setFilters} clients={clients.data} accounts={accounts.data} fcs={fcs.data} plans={plans.data} clientLabel="查询客户账户" disabled={Boolean(deletingKey)}>
          <Field label="客户状态"><select value={clientStatus} disabled={Boolean(deletingKey)} onChange={(event) => setClientStatus(event.target.value)}><option value="">全部状态</option><option value="ACTIVE">已启用</option><option value="DRAFT">待补全</option><option value="CLOSED">已结束</option></select></Field>

        </RecordFilters>
        <p className="list-count" role="status">显示 {visibleClients.length} / {queryScope === "all" ? clients.data.length : managedClientIds.size} 位{queryScope === "all" ? "客户" : "在管客户"}</p>

        {clients.loading || accounts.loading ? <Loading /> : visibleClients.length ? (
          <div className="client-list">
            {clientPages.rows.map((client) => {
              const rows = filteredAccounts.filter((account) => account.client_id === client.id);
              const planNames = [...new Set(rows.map((account) => account.fee_plan_name || "待补全收费计划"))];

              return <article className="client-card" key={client.id}>
                <header><div className="client-card-copy"><strong>{client.name}</strong><span>中介人：{client.fc_name || "待确认中介人"}</span><span>收费计划：{planNames.join("、") || "尚无账户"}</span></div><div className="client-card-actions"><StatusBadge value={client.status} /><button type="button" onClick={() => { setDetailId(client.id); setEditingClientName(false); }}>查看账户</button>{queryScope === "all" ? deleteButton("客户", "/api/clients", client.id, clientIdentityLabel(client, clients.data, accounts.data)) : null}</div></header>

              </article>;
            })}
          </div>
        ) : <EmptyState title={queryScope === "all" ? "所选条件下没有客户档案" : "所选条件下没有在管客户"} detail={queryScope === "all" ? "请调整客户、中介人、收费计划或状态筛选。" : "客户须有管理期间与所选年季重叠的受管账户；待补全、未开始管理及无账户客户可切换到全部档案查看。"} />}
        <Pagination {...clientPages} />
      </Panel> : null}
      </div>
      {view === "query" && detailId !== null ? <>
        <DetailBack title={detailClient?.name || "客户账户"} disabled={formAction.pending || Boolean(deletingKey)}
          onBack={() => { setDetailId(null); setProfileAccountId(null); setEditingClientName(false); }}
          action={detailClient ? <button type="button" className="secondary"
            aria-expanded={editingClientName} aria-controls={editingClientName ? "client-name-editor" : undefined}
            disabled={editingClientName || formAction.pending || Boolean(deletingKey)}
            onClick={() => { setEditingClientName(true); setLocalError(""); }}>修改姓名</button> : null} />
        {detailClient && editingClientName ? <Panel id="client-name-editor" title="修改客户姓名">
          <form key={detailClient.id} className="form-grid" onSubmit={(event) => void submitClientName(event, detailClient)}>
            <Field label="客户姓名" hint="更正此档案的姓名。已有关联账户会继续归在此档案。">
              <input name="name" defaultValue={detailClient.name} maxLength={200} required autoFocus disabled={formAction.pending} />
            </Field>
            <div className="form-actions">
              <button type="button" className="secondary" disabled={formAction.pending}
                onClick={() => { setEditingClientName(false); setLocalError(""); }}>取消</button>
              <button type="submit" className="primary" disabled={formAction.pending}>{formAction.pending ? "正在保存…" : "保存姓名"}</button>
            </div>
          </form>
        </Panel> : null}
        {detailClient && profileAccount ? <Panel title={"补全资料 · " + profileAccount.account_number}>
          <form key={profileAccount.id} className="form-grid" onSubmit={(event) => void completeProfile(event, profileAccount, detailClient)}>
            <StatementProfileFields client={detailClient} account={profileAccount} fcs={fcs.data} plans={plans.data} platforms={platforms.data}
              disabled={formAction.pending || Boolean(error)} />
            <div className="form-actions">
              <button type="button" className="secondary" disabled={formAction.pending} onClick={() => setProfileAccountId(null)}>取消</button>
              <button type="submit" className="primary" disabled={formAction.pending || Boolean(error) || Boolean(deletingKey)}>确认补全并启用</button>
            </div>
          </form>
        </Panel> : null}
        <Panel title="账户资料">{accountTable(filteredAccounts.filter((item) => item.client_id === detailId))}</Panel>
      </> : null}

      <div hidden={view !== "create"}>
      <TaskTabs label="建档方式" value={creationMode} onChange={setCreationMode} disabled={importerBusy || formAction.pending || Boolean(deletingKey)} items={[
        { id: "client-auto", label: "自动导入", detail: "有原始账单，识别后人工核对" },
        { id: "client-manual-entry", label: "手动导入", detail: "直接填写客户与账户资料" },
      ]} />
      <TaskView id="client-auto" active={creationMode === "client-auto"}>
      {view === "create" ? <WorkflowSection compact id="client-import" title="自动导入" description="上传原件 → 选择导入记录 → 核对资料并确认。确认成功后，可在查询信息中查看客户及账户。"><ImportsPage notify={notify} onBusyChange={setImporterBusy} embedded guided aiAssistantEnabled={false} title="新增客户自动导入" onConfirmed={async () => { await Promise.all([clients.reload(), accounts.reload()]); }} /></WorkflowSection> : null}
      </TaskView>
      <TaskView id="client-manual-entry" active={creationMode === "client-manual-entry"}>
      <WorkflowSection compact id="client-manual" title="手动导入" description="新客户先建立客户档案，再建立账户；已有客户可直接选择其档案新增账户。">
      <TaskTabs label="手动建档步骤" value={manualStep} onChange={setManualStep} disabled={formAction.pending} items={[{ id: "manual-client", label: "1 · 建立客户" }, { id: "manual-account", label: "2 · 建立账户" }]} />
      <TaskView id="manual-client" active={manualStep === "manual-client"}>
        <Panel id="client-create" title="新增客户" step="第1步 · 建立客户档案" subtitle="先填姓名即可保存。中介人或管理日期未填时，客户为待补全。">
          <form className="form-grid" onSubmit={(e) => void submitClient(e)}>
            <Field label="中介人"><select name="fc_id" defaultValue=""><option value="">稍后补全</option>{fcs.data.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
            <Field label="客户姓名"><input name="name" required /></Field>
            <Field label="开始管理日期"><ChineseDateInput aria-label="开始管理日期" name="start_date" /></Field>
            <Field label="联系方式"><input name="contact" /></Field>
            <Field label="备注"><textarea name="remark" rows={2} /></Field>
            <button className="primary" type="submit" disabled={formAction.pending}>{formAction.pending ? "保存中..." : "保存客户"}</button>
            <p className="workflow-next">保存成功后：在第2步选择该客户，继续建立账户。</p>
          </form>
        </Panel>
      </TaskView>
      <TaskView id="manual-account" active={manualStep === "manual-account"}>
        <Panel id="account-create" title="新增子账户" step="第2步 · 建立客户账户" subtitle="先选客户并填账户号码。客户待补全或平台、收费计划、开始日期未填时，账户暂不参与结算。">
          <form className="form-grid" onSubmit={(e) => void submitAccount(e)}>
            <Field group label="客户"><SearchableSelect label="新增账户客户" name="client_id" value={accountClientId} required onChange={setAccountClientId} options={clients.data.filter((x) => x.status === "ACTIVE" || x.status === "DRAFT").map(clientOption)} /></Field>
            <Field label="投资平台"><select name="platform_id" defaultValue=""><option value="">稍后补全</option>{platforms.data.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
            <Field label="收费计划"><select key={accountClientId} name="fee_plan_id" defaultValue=""><option value="">稍后补全</option>{plans.data.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
            <Field label="账户号码"><input name="account_number" required /></Field>
            <Field label="平台计划名称"><input name="scheme_name" /></Field>
            <Field label="开始管理日期"><ChineseDateInput aria-label="开始管理日期" name="start_date" /></Field>
            <Field label="实际结束日期（如适用）"><ChineseDateInput aria-label="实际结束日期（如适用）" name="end_date"  /></Field>
            <button className="primary" type="submit" disabled={formAction.pending}>{formAction.pending ? "保存中..." : "保存子账户"}</button>
            <p className="workflow-next">在“查询信息 → 全部档案”核对和补全账户，在“资金与余额”录入结余及原件。</p>
          </form>
        </Panel>
      </TaskView>
      </WorkflowSection>
      </TaskView>
      </div>
    </div>
  );
}
