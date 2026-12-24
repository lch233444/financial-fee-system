import { useEffect, useState } from "react";
import { Clipboard, Download, RefreshCw } from "lucide-react";
import { api, download } from "./api";
import { EmptyState, ErrorBanner, Field, Loading, Money, Pagination, Panel } from "./components";
import DocumentPreviewDialog, { type PreviewDocument } from "./DocumentPreviewDialog";
import { usePagination } from "./hooks";
import { matchesSearch } from "./SearchableSelect";
import { isAnnualDataset } from "./settlementCycle";
import { formatDate } from "./types";
import "./styles/precheck.css";

const levels = {
  block: "需处理", missing: "待补件", review: "待复核", future: "未到期",
  excluded: "未启用", ready: "检查通过", locked: "已锁定",
};
type Status = keyof typeof levels;
type Issue = { kind: string; message: string; request: string; level: Status };
type Entry = { label: string; date: string; id: number; amount: string; files: string[] };
type Row = {
  id: number; client_id: number; client: string; number: string; platform: string; plan: string;
  rate: string | null; profile: string; start: string | null; end: string | null; exit: boolean;
  opening: string | null; closing: string | null; inherited: boolean; issues: Issue[];
  settlement: string | null; settlement_id: number | null; records: Entry[]; account_files: string[];
  transfer?: string;
  exit_review?: string;
};
type Report = { package: string; period: string; today: string; revision: string; rows: Row[] };

function statuses(row: Row): Status[] {
  const result = row.issues.map(issue => issue.level);
  if (row.settlement === "FINALIZED") result.push("locked");
  return result.length ? result : ["ready"];
}

function fileList(paths: string[], title: string): PreviewDocument[] {
  return paths.map((path, i) => ({ path, title, label: "原件 " + (i + 1) }));
}

function AccountDetail({ row, tag, onTag }: { row: Row; tag: string; onTag: (tag: string) => void }) {
  const [docs, setDocs] = useState<PreviewDocument[]>([]);
  const [value, setValue] = useState(tag);
  return <div className="pc-detail">
    <strong>{row.client} · {row.platform || "平台待补"} · {row.number}</strong>
    <p>{row.plan || "收费计划待补"}{row.rate !== null && " · " + row.rate + "%"}
      {row.start && row.end && " ｜ 本期管理范围 " + formatDate(row.start) + " 至 " + formatDate(row.end)}
      {row.inherited && " ｜ 核对上期承接"}
      {row.settlement_id && " ｜ 结算 #" + row.settlement_id + (row.settlement === "FINALIZED" ? " 已锁定" : " 草稿")}</p>
    {row.exit_review && <p className="invoice-candidate-warning">{row.exit_review}</p>}
    <div className="pc-actions">
      <Field label="临时来源组"><input value={value} maxLength={40} placeholder="按已确认的来源填写" onChange={e => setValue(e.target.value)} /></Field>
      <button type="button" className="secondary" onClick={() => onTag(value.trim())} disabled={value.trim() === tag}>应用组别</button>
      <small>仅本次检查页使用，离开页面即清除。清空后应用可移除组别。</small>
    </div>
    {row.account_files.length > 0 && <button type="button" className="ghost" onClick={() => setDocs(fileList(row.account_files, "账户附件"))}>查看账户附件</button>}
    {row.records.length > 0 && <div className="table-wrap" tabIndex={0} role="region" aria-label="结余和资金凭证"><table>
      <thead><tr><th>记录</th><th>日期</th><th>金额（HKD）</th><th>原件</th></tr></thead>
      <tbody>{row.records.map(record => <tr key={record.label + record.id}>
        <td>{record.label} #{record.id}</td><td>{formatDate(record.date)}</td><td><Money value={record.amount} /></td>
        <td>{record.files.length ? <button className="ghost" type="button" onClick={() => setDocs(fileList(record.files, record.label + " #" + record.id))}>查看凭证（{record.files.length}）</button> : "无关联文件"}</td>
      </tr>)}</tbody>
    </table></div>}
    {docs.length > 0 && <DocumentPreviewDialog document={docs[0]} documents={docs} onClose={() => setDocs([])} />}
  </div>;
}

export default function SettlementPrecheck({ initialYear, initialQuarter }: { initialYear: number; initialQuarter: number }) {
  const annual = isAnnualDataset();
  const [year, setYear] = useState(String(initialYear));
  const [quarter, setQuarter] = useState(annual ? 0 : initialQuarter || 1);
  const [refresh, setRefresh] = useState(0);
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState(false);
  const [status, setStatus] = useState("");
  const [kind, setKind] = useState("");
  const [query, setQuery] = useState("");
  const [tags, setTags] = useState<Record<number, string>>({});
  const [group, setGroup] = useState("");
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState("");
  const [expanded, setExpanded] = useState<number | null>(null);
  const valid = /^\d{4}$/.test(year) && Number(year) >= 2000 && Number(year) <= 2200;

  function resetFilters() {
    setStatus(""); setKind(""); setQuery(""); setGroup(""); setExpanded(null); setDraft(""); setNotice("");
  }
  function invalidate() {
    setReport(null); setError(""); resetFilters();
  }
  useEffect(() => {
    if (!valid) return;
    const controller = new AbortController();
    api<Report>("/api/settlements/precheck?year=" + year + "&quarter=" + quarter, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setReport(value); })
      .catch(err => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "检查失败"); });
    return () => controller.abort();
  }, [year, quarter, refresh, valid]);

  const rows = report?.rows ?? [];
  const active = rows.filter(row => row.profile === "ACTIVE" && row.start && row.end);
  const exits = active.filter(row => row.exit);
  const kinds = [...new Set(rows.flatMap(row => row.issues.map(issue => issue.kind)))];
  const groups = [...new Set(rows.map(row => tags[row.id]).filter(Boolean))];
  const filtered = rows.filter(row =>
    (!status || statuses(row).includes(status as Status))
    && (!kind || row.issues.some(i => i.kind === kind && (!status || status === "locked" || i.level === status)))
    && (!group || tags[row.id] === group)
    && matchesSearch([row.client, row.number, row.platform, row.plan].join(" "), query));
  const pages = usePagination(filtered, JSON.stringify([status, kind, query, group, refresh]), 12);

  function changeFilter() {
    setExpanded(null); setDraft(""); setNotice("");
  }
  const requests = filtered.flatMap(row => {
    if (row.profile !== "ACTIVE" || row.settlement === "FINALIZED" || row.issues.some(i => i.kind === "转仓")) return [];
    const ask = row.issues.filter(i => i.request && (!kind || i.kind === kind) && (!status || status === i.level));
    return ask.length ? [row.client + "（" + row.platform + "，尾号 " + row.number.slice(-4) + "）" + ask.map(i => i.request).join("，")] : [];
  });
  async function exportList() {
    if (!report || !filtered.length) return;
    setExporting(true); setNotice("");
    try {
      await download("/api/settlements/precheck/excel", "结算前检查_" + report.period + ".xlsx", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ year: Number(year), quarter, revision: report.revision,
          accounts: Object.fromEntries(filtered.map(row => [row.id, tags[row.id] || ""])) }),
      });
      setNotice("已请求下载所选账户的全部核对事项，请在本机妥善保存。");
    } catch (err) { setNotice(err instanceof Error ? err.message : "导出失败"); }
    finally { setExporting(false); }
  }

  return <Panel title="结算前检查" className="precheck" subtitle="检查当前数据包的结余、资金凭证和结算来源。检查不会建草稿或锁定收费，仍须核对原件、转仓及未登记的资金变动。">
    <div className="pc-content">
    <div className="pc-actions">
      <Field label="检查年份"><input type="number" value={year} min={2000} max={2200} disabled={exporting} onChange={e => { invalidate(); setYear(e.target.value); }} /></Field>
      {!annual && <Field label="检查季度"><select value={quarter} disabled={exporting} onChange={e => { invalidate(); setQuarter(Number(e.target.value)); }}>
        {[1, 2, 3, 4].map(q => <option key={q} value={q}>第{q}季度</option>)}</select></Field>}
      <button type="button" className="primary" disabled={exporting || !valid} onClick={() => { invalidate(); setRefresh(n => n + 1); }}><RefreshCw size={16} />重新检查</button>
      {report && <span className="pc-context">{report.package} · {report.period} · {formatDate(report.today)}</span>}
    </div>
    {!valid ? <p role="status">请填写 2000 至 2200 年。</p> : error ? <ErrorBanner message={error} /> : !report ? <Loading /> :
      !rows.length ? <EmptyState title="本期没有可检查的账户" detail="请核对当前数据包和结算期间。" /> : <>
      <div className="pc-summary">
        {[
          ["期间受管", active.length], ["期末仍管", active.length - exits.length], ["期内退出", exits.length],
          ["有期初来源", active.filter(r => r.opening).length],
          ["有期末来源", active.filter(r => r.closing).length],
          ["已锁定", rows.filter(r => r.settlement === "FINALIZED").length],
        ].map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}
      </div>
      <h3>账户核对清单</h3>
      <div className="pc-filters" role="group" aria-label="按检查状态筛选">
        {["", ...Object.keys(levels)].map(key => <button key={key} type="button" aria-pressed={key === status}
          onClick={() => { changeFilter(); setStatus(key); setKind(""); }}>
          {key ? levels[key as Status] : "全部"} <b>{key ? rows.filter(r => statuses(r).includes(key as Status)).length : rows.length}</b>
        </button>)}
      </div>
      <p className="pc-note">同一户可有多项问题。未启用档案单列。检查通过仍需人工核实未登记的变动。展开账户可填写临时组别。</p>
      <div className="pc-fields">
        <Field label="查找账户"><input type="search" placeholder="客户、户口号、平台或计划" value={query} onChange={e => { changeFilter(); setQuery(e.target.value); }} /></Field>
        <Field label="问题类型"><select value={kind} onChange={e => { changeFilter(); setKind(e.target.value); }}><option value="">全部问题类型</option>
          {kinds.map(k => <option key={k}>{k}</option>)}</select></Field>
        <Field label="来源组别"><select value={group} onChange={e => { changeFilter(); setGroup(e.target.value); }}><option value="">全部临时分组</option>
          {groups.map(g => <option key={g}>{g}</option>)}</select></Field>
        <button type="button" className="ghost" onClick={resetFilters}>重置筛选</button>
      </div>
      <div className="pc-actions">
        <strong role="status">符合条件 {filtered.length} 户</strong>
        <button type="button" className="secondary" disabled={!filtered.length || exporting} onClick={exportList}><Download size={16}/>{exporting ? "正在核验…" : "导出检查清单 Excel"}</button>
        <button type="button" className="secondary" disabled={!requests.length} onClick={() => { setNotice(""); setDraft("麻烦协助核实以下" + report.period + "资料，如已提供请告知对应凭证，谢谢。\n" + requests.map((r, i) => (i + 1) + ". " + r).join("\n")); }}>生成补件文字（{requests.length}）</button>
      </div>
      {notice && <p role="status">{notice}</p>}
      {draft && <div className="pc-detail">
        <Field label="微信补件草稿" hint="只含匹配的缺件与月供核对事项，已排除疑似内部转仓。请核对同名、尾号和已发请求后自行发送。">
          <textarea rows={6} value={draft} onChange={e => setDraft(e.target.value)} /></Field>
        <button type="button" className="secondary" onClick={async () => {
          try { await navigator.clipboard.writeText(draft); setNotice("已复制，未发送。"); }
          catch { setNotice("无法访问剪贴板，请选中文字手动复制。"); }
        }}><Clipboard size={16}/>复制草稿</button>
        <button type="button" className="ghost" onClick={() => setDraft("")}>关闭草稿</button>
      </div>}
      {pages.rows.map(row => <article className="pc-item" key={row.id}>
        <div className="pc-head">
          <div><strong>{row.client}</strong><span>{row.platform || "平台待补"} · 尾号 {row.number.slice(-4)}{tags[row.id] && " · " + tags[row.id]}</span></div>
          {row.exit && <span className="pc-label">期内退出</span>}
          {row.transfer && <span className="pc-label">已登记全额转仓</span>}
          {row.settlement === "FINALIZED" && <span className="pc-label">已锁定</span>}
          {!row.issues.length && !row.settlement && <span className="pc-label">检查通过</span>}
          <button type="button" className="ghost" aria-expanded={expanded === row.id} onClick={() => setExpanded(expanded === row.id ? null : row.id)}>
            {expanded === row.id ? "收起详情" : "查看账户与凭证"}</button>
        </div>
        {row.issues.map((issue, i) => <div className="pc-issue" key={i}>
          <span className={"pc-label " + issue.level}>{levels[issue.level]} · {issue.kind}</span><span>{issue.message}</span>
        </div>)}
        {expanded === row.id && <AccountDetail row={row} tag={tags[row.id] || ""} onTag={tag => {
          setTags(old => ({...old, [row.id]: tag})); setGroup(""); setDraft(""); setNotice("已更新本页临时分组。");
        }}/>}
      </article>)}
      {!filtered.length && <EmptyState title="没有符合条件的账户" detail="请更换筛选条件或重置筛选。" />}
      <Pagination {...pages} />
    </>}
    </div>
  </Panel>;
}
