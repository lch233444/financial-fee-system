import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import ClientsPage from "../src/pages/ClientsPage";
import SettlementsPage from "../src/pages/SettlementsPage";
import InvoicesPage from "../src/pages/InvoicesPage";
import PageBoundary from "../src/PageBoundary";
import { ErrorBanner } from "../src/components";

test("客户查询分页及状态筛选重置页码，与新增确认入口分开", async () => {
  vi.stubGlobal("fetch", vi.fn(async (path: string) => new Response(JSON.stringify(path === "/api/clients"
    ? Array.from({ length: 24 }, (_, i) => ({ id: i + 1, name: `客户${String(i + 1).padStart(2, "0")}`, status: i === 23 ? "CLOSED" : "ACTIVE" })) : path === "/api/accounts" ? Array.from({ length: 24 }, (_, i) => ({ id: i + 1, client_id: i + 1, status: "ACTIVE", start_date: "2026-01-01" })) : []))));
  render(<ClientsPage notify={vi.fn()} />);
  const directory = screen.getByRole("region", { name: "客户与账户清单" });
  await within(directory).findByText("客户01");
  expect(within(directory).queryByText("客户11")).toBeNull();
  expect(screen.queryByRole("textbox", { name: "客户姓名", exact: true })).toBeNull();
  fireEvent.click(within(directory).getByRole("button", { name: "下一页" }));
  expect(within(directory).getByText("客户11")).toBeTruthy();
  fireEvent.change(screen.getByRole("combobox", { name: "客户状态" }), { target: { value: "CLOSED" } });
  expect(within(directory).getByText("客户24")).toBeTruthy();
  expect(within(directory).queryByRole("button", { name: "下一页" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "新增客户", exact: true }));
    fireEvent.click(screen.getByRole("tab", { name: /手动导入/ }));
  expect(screen.queryByRole("region", { name: "客户与账户清单" })).toBeNull();
  expect(screen.getByRole("textbox", { name: "客户姓名", exact: true })).toBeTruthy();

});

test("结算选齐客户、平台和计划后才显示相应账户及可辨认的输入标签", async () => {
  const records: Record<string, unknown[]> = {
    "/api/clients": [{ id: 1, name: "测试客户", status: "ACTIVE" }],
    "/api/platforms": [{ id: 1, name: "测试平台" }],
    "/api/fee-plans": [{ id: 1, name: "测试计划" }],
    "/api/accounts": [{ id: 1, client_id: 1, platform_id: 1, fee_plan_id: 1, account_number: "QA-001", start_date: "2026-01-01", status: "ACTIVE" }],
  };
  vi.stubGlobal("fetch", vi.fn(async (path: string) => new Response(JSON.stringify(records[path] || []))));
  render(<SettlementsPage notify={vi.fn()} />);
  await waitFor(() => expect((screen.getByRole("combobox", { name: "结算客户" }) as HTMLInputElement).disabled).toBe(false));
  expect(screen.queryByRole("checkbox", { name: /QA-001/ })).toBeNull();
  fireEvent.focus(screen.getByRole("combobox", { name: "结算客户" }));
  fireEvent.click(await screen.findByRole("option", { name: "测试客户" }));
  fireEvent.click(screen.getByRole("button", { name: "建立此组合" }));
  fireEvent.change(screen.getByRole("combobox", { name: "投资平台", exact: true }), { target: { value: "1" } });
  expect(screen.queryByRole("checkbox", { name: /QA-001/ })).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: "收费计划", exact: true }), { target: { value: "1" } });
  expect(screen.getByRole("checkbox", { name: /QA-001/ })).toBeTruthy();
  expect(screen.getByLabelText("QA-001 期初高水位线")).toBeTruthy();
});

test("特殊期初与退出日逐户核对流水，修改理由后撤销旧确认", async () => {
  const records: Record<string, unknown[]> = {
    "/api/clients": [{ id: 1, name: "边界客户", status: "ACTIVE" }],
    "/api/platforms": [{ id: 1, name: "模拟平台" }],
    "/api/fee-plans": [{ id: 1, name: "模拟计划" }],
    "/api/accounts": [{ id: 1, client_id: 1, platform_id: 1, fee_plan_id: 1, account_number: "QA-002",
      start_date: "2025-01-01", end_date: "2026-03-20", status: "ACTIVE" }],
    "/api/balance-snapshots": [{ id: 2, account_id: 1, as_of_date: "2026-01-22", total_balance: "500.00" },
      { id: 3, account_id: 1, as_of_date: "2026-03-20", total_balance: "700.00" }],
    "/api/transactions?account_id=1": [
      { id: 1, transaction_date: "2026-01-22", transaction_type: "CONTRIBUTION", amount: "100.00" },
      { id: 2, transaction_date: "2026-01-05", transaction_type: "MONTHLY_CONTRIBUTION", amount: "100.00", void_reason: "已撤销" },
      { id: 3, transaction_date: "2026-03-21", transaction_type: "WITHDRAWAL", amount: "700.00" }],
  };
  vi.stubGlobal("fetch", vi.fn(async (path: string) => Response.json(records[path] || [])));
  render(<SettlementsPage notify={vi.fn()} />);
  const combo = screen.getByRole("combobox", { name: "结算客户" }) as HTMLInputElement;
  await waitFor(() => expect(combo.disabled).toBe(false));
  fireEvent.focus(combo);
  fireEvent.click(await screen.findByRole("option", { name: "边界客户" }));
  fireEvent.click(screen.getByRole("button", { name: "建立此组合" }));
  await screen.findByText(/退出后同额取款/);
  const date = screen.getByLabelText("QA-002 开始日期") as HTMLInputElement;
  expect(date.value).toBe("2026-01-01");
  fireEvent.change(date, { target: { value: "2026-01-22" } });
  expect(screen.getByText(/有 1 笔有效流水不另计/)).toBeTruthy();
  const reason = screen.getByLabelText("前段收益处理依据");
  fireEvent.change(reason, { target: { value: "逐户确认" } });
  const check = screen.getByRole("checkbox", { name: /已逐户确认/ }) as HTMLInputElement;
  fireEvent.click(check);
  expect(check.checked).toBe(true);
  fireEvent.change(reason, { target: { value: "重新确认" } });
  expect(check.checked).toBe(false);
});

test("建立Invoice草稿的重复点击只产生一个请求", async () => {
  let finish!: (value: Response) => void;
  const writes: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path.startsWith("/api/invoices/coverage?")) return Response.json({ source_ids: [1], rows: [], revision: "a".repeat(64) });
    if (init?.method === "POST") { writes.push(JSON.parse(init.body as string)); return new Promise<Response>((resolve) => { finish = resolve; }); }
    return new Response(JSON.stringify(path === "/api/settlements" ? [{ id: 1, client_id: 1, client_name: "测试客户", company_id: null, fc_id: 1, fee_plan_id: 1, fee_plan_name: "20%", year: 2026, quarter: 1, status: "FINALIZED", service_fee: "120.00", account_lines: [] }] : path === "/api/companies" ? [{ id: 5, name: "本次收款公司" }] : []));
  }));
  render(<InvoicesPage notify={vi.fn()} />);
  const combo = screen.getByRole("combobox", { name: "客户季度账单组合" });
  await waitFor(() => expect((combo as HTMLInputElement).disabled).toBe(false));
  fireEvent.focus(combo);
  fireEvent.click(screen.getByRole("option", { name: /测试客户/ }));
  const form = screen.getByRole("button", { name: "建立草稿" }).closest("form")!;
  fireEvent.submit(form);
  expect(writes).toHaveLength(0);
  fireEvent.change(screen.getByRole("combobox", { name: /^本次账单收款公司/ }), { target: { value: "5" } });
  await screen.findByText(/已锁定覆盖/);
  fireEvent.submit(form); fireEvent.submit(form);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ payee_company_id: 5 });
  expect((screen.getByRole("button", { name: "正在建立…" }) as HTMLButtonElement).disabled).toBe(true);
  finish(new Response(JSON.stringify({ id: 1 })));
  await waitFor(() => expect(screen.getByRole("tab", { name: /查询已有账单/ }).getAttribute("aria-selected")).toBe("true"));
  await waitFor(() => expect((screen.getByRole("tab", { name: /建立新账单/ }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("tab", { name: /建立新账单/ }));
  expect((screen.getByRole("combobox", { name: "客户季度账单组合" }) as HTMLInputElement).value).toBe("");
  expect(writes).toHaveLength(1);
});

test("页面异常提供明确恢复入口，避免整个工作台空白", () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  function Broken(): never { throw new Error("Synthetic render failure"); }
  render(<PageBoundary><Broken /></PageBoundary>);
  expect(screen.getByRole("alert").textContent).toContain("页面暂时无法显示");
  expect(screen.getByRole("button", { name: "刷新页面" })).toBeTruthy();
});

test("服务端错误以完整原因展示并聚焦，后续不同错误也能获得焦点", () => {
  const view = render(<ErrorBanner message="凭证未补齐，不能确认结算" />);
  const error = screen.getByRole("alert");
  expect(error.textContent).toContain("凭证未补齐，不能确认结算");
  expect(document.activeElement).toBe(error);
  view.rerender(<ErrorBanner message="已保存，但列表刷新失败；不要重复提交" />);
  expect(document.activeElement).toBe(error);
  expect(error.textContent).toContain("不要重复提交");
});
