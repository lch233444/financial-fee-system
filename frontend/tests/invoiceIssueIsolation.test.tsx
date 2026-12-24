import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import InvoicesPage from "../src/pages/InvoicesPage";
import { todayIso } from "../src/hooks";

test("切换Draft重置签发日期、到期日期和语言，仅向当前账单提交当前表单", async () => {
  const draft = {
    id: 1, invoice_number: null, client_id: 1, client_name: "合成客户A",
    company_id: 1, company_name: "合成公司A", payee_company_id: 1, fc_id: 1, fc_name: "合成FC",
    year: 2026, quarter: 1, fee_plan_id: 1, fee_plan_name: "合成计划", language: "en",
    settlement_id: 1, settlement_ids: [1], source_count: 1, account_lines: [],
    amount: "120.00", paid_amount: "0.00", outstanding_amount: "120.00", adjustment_amount: "0.00",
    lifecycle_status: "DRAFT", payment_status: "UNPAID", payments: [], allocations: [], adjustments: [],
    issue_date: null, due_date: null,
  };
  const drafts = [draft, { ...draft, id: 2, client_id: 2, client_name: "合成客户B", company_name: "合成公司B", payee_company_id: 2 }];
  const posts: Array<{ path: string; body: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path.startsWith("/api/invoices/coverage?")) return Response.json({ source_ids: [1], rows: [], revision: "a".repeat(64) });
    if (init?.method === "POST") {
      posts.push({ path, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(drafts[1]));
    }
    return new Response(JSON.stringify(path === "/api/invoices" ? drafts : []));
  }));
  render(<InvoicesPage notify={vi.fn()} />);
  fireEvent.click(screen.getByRole("tab", { name: /查询已有账单/ }));
  fireEvent.click(await screen.findByRole("button", { name: "查看草稿 #1" }));
  const formA = within(screen.getByRole("region", { name: "正式出具" }));
  fireEvent.change(formA.getByLabelText("出具日期"), { target: { value: "2026-01-15" } });
  fireEvent.change(formA.getByLabelText(/^到期日期/), { target: { value: "2026-01-30" } });
  fireEvent.change(formA.getByLabelText("账单语言"), { target: { value: "zh" } });

  expect((formA.getByLabelText("出具日期") as HTMLInputElement).value).toBe("2026-01-15");
  expect((formA.getByLabelText(/^到期日期/) as HTMLInputElement).value).toBe("2026-01-30");
  expect((formA.getByLabelText("账单语言") as HTMLSelectElement).value).toBe("zh");
  expect(posts).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: "返回列表" }));
  fireEvent.click(screen.getByRole("button", { name: "查看草稿 #2" }));
  const formB = within(screen.getByRole("region", { name: "正式出具" }));
  expect.soft((formB.getByLabelText("出具日期") as HTMLInputElement).value).toBe(todayIso());
  expect.soft((formB.getByLabelText(/^到期日期/) as HTMLInputElement).value).toBe("");
  expect.soft((formB.getByLabelText("账单语言") as HTMLSelectElement).value).toBe("en");
  await formB.findByText(/已锁定覆盖/);
  fireEvent.click(formB.getByRole("button", { name: "确认出具并分配编号" }));
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts).toEqual([{ path: "/api/invoices/2/issue", body: { issue_date: todayIso(), due_date: null, language: "en", coverage_revision: "a".repeat(64), coverage_confirmed: false } }]);
  await waitFor(() => expect((formB.getByRole("button", { name: "确认出具并分配编号" }) as HTMLButtonElement).disabled).toBe(false));
});
