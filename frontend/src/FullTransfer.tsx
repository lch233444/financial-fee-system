import { useEffect, useState } from "react";
import { api } from "./api";
import { Field, Money } from "./components";
import DocumentPreviewDialog from "./DocumentPreviewDialog";
import { formatDate, type Account, type BalanceSnapshot, type Settlement } from "./types";
import "./styles/transfer.css";

type Proof = { id: number; original_name: string; superseded: boolean };
export type TransferChoice = { target: string; proof: string; amount: string; confirmed: boolean };
export type TransferMap = Record<number, TransferChoice>;
export const emptyChoice = { target: "", proof: "", amount: "", confirmed: false };

export function pairAmount(a?: BalanceSnapshot, b?: BalanceSnapshot) {
  if (!a || !b || a.as_of_date !== b.as_of_date) return "";
  const cents = (value: string) => {
    const [whole, fraction = ""] = value.split(".");
    return BigInt(whole + fraction.padEnd(2, "0"));
  };
  const total = cents(a.total_balance) + cents(b.total_balance);
  return String(total / 100n) + "." + String(total % 100n).padStart(2, "0");
}

export function TransferEditor({ source, targets, choice, combined, disabled, onChange }: {
  source: Account; targets: Account[]; choice: TransferChoice; combined: string;
  disabled: boolean; onChange: (next: TransferChoice) => void;
}) {
  const [proofs, setProofs] = useState<Proof[]>([]);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const selected = proofs.find(p => String(p.id) === choice.proof);
  const active = !!choice.target;
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    api<Proof[]>("/api/attachments?entity_type=ACCOUNT&entity_id=" + source.id, { signal: controller.signal })
      .then(list => { if (!controller.signal.aborted) setProofs(list.filter(p => !p.superseded)); })
      .catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [source.id, active]);

  async function upload() {
    if (!file || uploading) return;
    const data = new FormData();
    data.set("entity_type", "ACCOUNT");
    data.set("entity_id", String(source.id));
    data.set("file", file);
    setUploading(true); setError("");
    try {
      const saved = await api<Proof>("/api/attachments", { method: "POST", body: data });
      setProofs(old => [...old.filter(it => it.id !== saved.id), saved]);
      setFile(null);
      onChange({ ...choice, proof: String(saved.id), confirmed: false });
    } catch (e) {
      setError(e instanceof Error ? e.message : "上传失败");
    } finally { setUploading(false); }
  }
  return <fieldset className="full-transfer" disabled={disabled || uploading}>
    <legend>全额内部转仓 · {source.account_number}</legend>
    <div className="ft-fields">
      <Field label="承接账户"><select aria-label="承接账户" value={choice.target} onChange={e => {
        setFile(null); setError(""); setPreview(false);
        onChange({ ...emptyChoice, target: e.target.value });
      }}>
        <option value="">独立结算</option>
        {targets.map(a => <option value={a.id} key={a.id}>{a.account_number}</option>)}
      </select></Field>
      <span>转出户停止管理日 <strong>{formatDate(source.end_date)}</strong></span>
      {active && <Field label="转仓金额（港币）"><input type="text" inputMode="decimal" maxLength={16}
        value={choice.amount} onChange={e => onChange({ ...choice, amount: e.target.value, confirmed: false })} /></Field>}
    </div>
    {active && <>
      <p>请在下方选择两户同日的期初结余和承接户期末结余。内部转仓金额只作记录，两户实际外部流水照常计算。</p>
      <div className="ft-fields">
        <Field label="转出户转移证明"><select aria-label="转出户转移证明" value={choice.proof} onChange={e => onChange({ ...choice, proof: e.target.value, confirmed: false })}>
          <option value="">请选择已核实的原件</option>
          {proofs.map(p => <option key={p.id} value={p.id}>#{p.id} · {p.original_name}</option>)}
        </select></Field>
        {selected && <button type="button" className="secondary" onClick={() => setPreview(true)}>查看转移证明</button>}
      </div>
      <details><summary>上传新的转移证明</summary>
        <p>上传会立即保存到转出户的账户附件。请先检查现有原件，删除结算草稿会保留附件。</p>
        <div className="ft-fields">
          <input aria-label="选择转移证明文件" type="file" accept=".pdf,.jpg,.jpeg,.png" onChange={e => setFile(e.target.files?.[0] ?? null)} />
          <button type="button" disabled={!file} className="secondary" onClick={() => void upload()}>{uploading ? "正在保存…" : "上传至转出户"}</button>
        </div>
      </details>
      {error && <p role="alert">{error}</p>}
      {combined ? <p>合并期初及初始高水位线　<Money value={combined} emphasis /></p> : <p>请先选齐两户同日的期初结余。</p>}
      <label className="ft-confirm"><input type="checkbox" checked={choice.confirmed}
        disabled={!combined || !selected || !/^\d+(\.\d{1,2})?$/.test(choice.amount) || Number(choice.amount) <= 0}
        onChange={e => onChange({ ...choice, confirmed: e.target.checked })}/>
        我已核对原件，确认全额转仓日期与停止管理日一致，转仓款未另记为加款或取款，两户合并计费。</label>
      {selected && preview && <DocumentPreviewDialog document={{ title: "转移证明", filename: selected.original_name,
        path: "/api/attachments/" + selected.id + "/file" }} onClose={() => setPreview(false)} />}
    </>}
  </fieldset>;
}

export function TransferResult({ line }: { line: Settlement["account_lines"][number] }) {
  const [preview, setPreview] = useState(false);
  const x = line.transfer;
  if (!x) return null;
  return <section className="full-transfer">
    <strong>全额内部转仓　{x.source_number} → {line.account_number}</strong>
    <p>{formatDate(x.transfer_date)} 转移 <Money value={x.amount} />，不计净供款。转出户期初 <Money value={x.opening} />，
      期间外部加款及月供 <Money value={x.contribution} />，取款 <Money value={x.withdrawal} />。</p>
    <p>合并期初 <Money value={line.beginning} />，承接户期末 <Money value={line.closing} />，
      承接户下期高水位线 <Money value={line.next_hwm || "0.00"} emphasis />。</p>
    <button className="secondary" type="button" onClick={() => setPreview(true)}>查看转移证明 #{x.proof_id}</button>
    {preview && <DocumentPreviewDialog document={{ title: "全额转仓证明", path: "/api/attachments/" + x.proof_id + "/file" }}
      onClose={() => setPreview(false)} />}
  </section>;
}
