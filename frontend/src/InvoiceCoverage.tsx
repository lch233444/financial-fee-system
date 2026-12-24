import { useEffect, useState } from "react";
import { api } from "./api";

type Scope = { client_id: number; year: number; quarter: number };
type Row = {
  account_id: number; number: string; platform: string; plan: string; free: boolean;
  exit: boolean; end: string; reason: string | null; transfer: boolean; settlement_id: number | null;
};
type Report = Scope & { source_ids: number[]; rows: Row[]; revision: string };

function url(scope: Scope) {
  return "/api/invoices/coverage?client_id=" + scope.client_id + "&year=" + scope.year + "&quarter=" + scope.quarter;
}

function describe(r: Row) {
  return [r.platform, r.number, r.free ? "免费管理" : r.plan, r.exit && r.end + " 退出", r.reason].filter(Boolean).join(" · ");
}

export function confirmCoverage(report: Report, step: string) {
  if (!report.revision || !Array.isArray(report.rows)) throw Error("开票范围读取失败");
  const gaps = report.rows.filter(r => r.reason);
  if (gaps.length && !window.confirm([
    "本次仅纳入已锁定来源。请核对以下账户及期间", ...gaps.map(describe),
    "同一客户同一期间仅可有一张有效账单，后补结算可能需要更正或重开。确认按当前范围" + step + "？",
  ].join("\n"))) return null;
  return { coverage_revision: report.revision, coverage_confirmed: gaps.length > 0 };
}

export async function reviewReplacement(scope: Scope) {
  return confirmCoverage(await api<Report>(url(scope)), "建立替代草稿");
}

export function useCoverage(scope: Scope | null, ids: number[], context: string) {
  const path = scope ? url(scope) : "";
  const [attempt, retry] = useState(0);
  const sources = [...ids].sort((a, b) => a - b).join(",");
  const key = [context, path, sources, attempt].join("|");
  const [result, setResult] = useState<{ key: string; data?: Report; error?: string }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    api<Report>(path, { signal: controller.signal }).then(data => {
      if (!data.revision || !Array.isArray(data.rows) || !Array.isArray(data.source_ids)) throw Error("开票范围读取失败");
      if (data.source_ids.join(",") !== sources) throw Error("锁定来源与当前账单不一致，请刷新页面并核对结算来源");
      if (!controller.signal.aborted) setResult({ key, data });
    }).catch(err => {
      if (!controller.signal.aborted) setResult({ key, error: err.message || "开票范围读取失败" });
    });
    return () => controller.abort();
  }, [key, path, sources]);

  const active = result?.key === key ? result : null;
  const report = active?.data;
  const gaps = report?.rows.filter(r => r.reason) ?? [];
  const covered = report?.rows.filter(r => r.settlement_id) ?? [];
  const panel = scope && <section className={"coverage-review" + (gaps.length || active?.error ? " invoice-candidate-warning" : "")}
    aria-label="开票完整性检查" aria-live="polite">
    <strong>开票范围核对</strong>
    {report ? <>
      <span> · 已锁定覆盖 {covered.length} / {report.rows.length} 个期间在管账户</span>
      {covered.some(r => r.transfer) && <p>全额内部转仓两端均已覆盖，合并计费一次。</p>}
      {gaps.length > 0 && <>
        <p>以下账户或期间需复核，含期内退出及免费管理。未启用账户不参与。</p>
        <ul>{gaps.map(r => <li key={r.account_id}>{describe(r)}</li>)}</ul>
        <p>本单只含已锁定来源，后补结算可能需要更正或重开。继续时请单独确认。</p>
      </>}
    </> : <span>{active?.error || " · 正在核对账户与已锁定来源…"}</span>}
    {active && <button type="button" className="ghost" onClick={() => retry(n => n + 1)}>重新核对</button>}
  </section>;
  return { report, panel };
}
