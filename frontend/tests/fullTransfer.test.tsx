import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { setDatasetState } from "../src/datasetSession";
import SettlementsPage from "../src/pages/SettlementsPage";
import { pairAmount } from "../src/FullTransfer";
import type { BalanceSnapshot } from "../src/types";

const state = { active_id: "sample", token: "test-only", settlement_cycle: "ANNUAL" as const,
  datasets: [{ id: "sample", name: "样本" }] };
afterEach(() => setDatasetState({ ...state, settlement_cycle: "QUARTERLY" }));
const opening = { id: 11, account_id: 1, as_of_date: "2026-02-02", total_balance: "450.05", evidence_complete: true };
const other = { ...opening, account_id: 2, id: 12, total_balance: "300.07" };

test("合并期初按分加总，日期不同或一方缺失时不填金额", () => {
  expect(pairAmount(opening as BalanceSnapshot, other as BalanceSnapshot)).toBe("750.12");
  expect(pairAmount(opening as BalanceSnapshot)).toBe("");
  expect(pairAmount(opening as BalanceSnapshot, { ...other, as_of_date: "2026-02-03" } as BalanceSnapshot)).toBe("");
});

test("全额转仓要明确选择和确认，改动后重新确认，只提交承接户计费明细", async () => {
  setDatasetState(state);
  const account = { client_id: 7, client_name: "测试客户", platform_id: 2, platform_name: "平台甲",
    fee_plan_id: 3, fee_plan_name: "收费甲", start_date: opening.as_of_date, status: "ACTIVE" };
  const records: Record<string, unknown[]> = {
    "/api/clients": [{ id: 7, name: "测试客户", status: "ACTIVE" }],
    "/api/platforms": [{ id: 2, name: "平台甲" }],
    "/api/fee-plans": [{ id: 3, name: "收费甲", fee_rate_percent: 20 }],
    "/api/accounts": [{ ...account, id: 1, account_number: "SRC", end_date: "2026-06-18" },
      { ...account, id: 2, account_number: "DEST", end_date: null }],
    "/api/balance-snapshots": [opening, other, { ...other, id: 13, as_of_date: "2026-12-31", total_balance: "910.00" }],
    "/api/attachments?entity_type=ACCOUNT&entity_id=1": [{ id: 43, original_name: "transfer.pdf" }],
  };
  const fetcher = vi.fn(async (path: string, _options: RequestInit) => path.endsWith("/calculate")
    ? Response.json({ detail: "模拟提交" }, { status: 409 }) : Response.json(records[path] ?? []));
  vi.stubGlobal("fetch", fetcher);
  render(<SettlementsPage notify={vi.fn()} />);
  const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  change("结算年份", "2026");
  fireEvent.focus(screen.getByRole("combobox", { name: "结算客户" }));
  fireEvent.click(await screen.findByRole("option", { name: "测试客户" }));
  fireEvent.click(screen.getByText("建立此组合"));
  expect(screen.getByLabelText("SRC 期末结余")).toBeTruthy();
  change("承接账户", "2");
  expect(screen.queryByLabelText("SRC 期末结余")).toBeNull();
  expect(screen.queryByLabelText("DEST 期初高水位线")).toBeNull();
  await screen.findByText(/transfer.pdf/);
  change("转出户转移证明", "43");
  change("转仓金额（港币）", "490");
  change("DEST 期末结余", "13");
  const confirm = screen.getByRole("checkbox", { name: /我已核对原件/ }) as HTMLInputElement;
  fireEvent.click(confirm);
  expect(confirm.checked).toBe(true);
  change("转仓金额（港币）", "500");
  expect(confirm.checked).toBe(false);
  fireEvent.click(screen.getByText("计算并保存草稿"));
  expect(fetcher.mock.calls.some(([path]) => path.endsWith("/calculate"))).toBe(false);
  fireEvent.click(confirm);
  fireEvent.click(screen.getByText("计算并保存草稿"));
  await waitFor(() => expect(fetcher.mock.calls.some(([path]) => path.endsWith("/calculate"))).toBe(true));
  const submitted = JSON.parse(String(fetcher.mock.calls.find(([path]) => path.endsWith("/calculate"))![1].body));
  expect(submitted.account_lines).toEqual([expect.objectContaining({
    account_id: 2, beginning_snapshot_id: 12, closing_snapshot_id: 13, original_hwm: null,
    transfer: { source_id: 1, transfer_date: "2026-06-18", amount: "500", opening_id: 11, proof_id: 43, confirmed: true },
  })]);
});
