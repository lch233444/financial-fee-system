import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import SetupPage from "../src/pages/SetupPage";
import ClientsPage from "../src/pages/ClientsPage";
import TransactionsPage from "../src/pages/TransactionsPage";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function mockDatabase() {
  const records: Record<string, Record<string, unknown>[]> = {
    "/api/companies": [{ id: 1, name: "原公司", code: "OLD", payment_terms_days: 14 }],
    "/api/fcs": [{ id: 1, company_id: 1, company_name: "原公司", name: "原FC", code: "FC" }],
    "/api/platforms": [{ id: 1, name: "原平台", code: "PL" }],
    "/api/fee-plans": [{ id: 1, company_id: 1, name: "20%计划", code: "PS20", fee_rate_percent: "20.00" }],
    "/api/clients": [{ id: 1, name: "原客户", company_id: 1, fc_id: 1, status: "ACTIVE", management_start_date: "2026-01-01" }],
    "/api/accounts": [],
  };
  const pending = deferred<void>();
  const requests: string[] = [];
  const fetcher = vi.fn(async (input: string, options?: RequestInit) => {
    if (options?.method === "POST") {
      requests.push(input);
      await pending.promise;
      const saved = { id: 2, ...JSON.parse(options.body as string) };
      records[input].push(saved);
      return new Response(JSON.stringify(saved), { status: 201 });
    }
    return new Response(JSON.stringify(records[input] ?? []));
  });
  vi.stubGlobal("fetch", fetcher);
  return { pending, requests, fetcher, records };
}

function fill(form: HTMLElement, values: Record<string, string>) {
  for (const [name, value] of Object.entries(values)) {
    if (name === "client_id") {
      fireEvent.focus(within(form).getByRole("combobox", { name: "新增账户客户" }));
      fireEvent.click(screen.getByRole("option", { name: "原客户" }));
      continue;
    }
    const input = form.querySelector(`[name="${name}"]`)!;
    expect(input).not.toBeNull();
    fireEvent.change(input, { target: { value } });
  }
}

describe("保存成功后立即更新页面", () => {
  test.each([
    { tab: "收款公司", button: "保存收款公司", path: "/api/companies", title: "现有收款公司", values: { name: "新公司", code: "NEW" }, text: "新公司" },
    { tab: "中介人", button: "保存中介人", path: "/api/fcs", title: "现有中介人", values: { name: "新FC" }, text: "新FC" },
    { tab: "投资平台", button: "保存投资平台", path: "/api/platforms", title: "现有投资平台", values: { name: "新平台", code: "NEWPL" }, text: "新平台" },
    { tab: "收费计划", button: "保存收费计划", path: "/api/fee-plans", title: "现有收费计划", values: { name: "新计划", rate: "20" }, text: "新计划" },
  ])("$tab：异步完成后重置表单并显示新记录", async ({ tab, button, path, title, values, text }) => {
    const db = mockDatabase();
    const notify = vi.fn();
    render(<SetupPage notify={notify} />);
    await screen.findByText("原公司");
    fireEvent.click(screen.getByRole("button", { name: tab, exact: true }));
    if (path.startsWith("/api/") && !["/api/clients", "/api/accounts"].includes(path)) fireEvent.click(screen.getByRole("button", { name: `新增${tab}`, exact: true }));
    const form = screen.getByRole("button", { name: button }).closest("form")!;
    fill(form, values);
    expect((form.querySelector('[name="name"]') as HTMLInputElement).value).toBe(values.name);
    expect(db.requests).toHaveLength(0);
    fireEvent.submit(form);
    await act(async () => db.pending.resolve());
    const panel = screen.getByRole("heading", { name: title }).closest("section")!;
    await waitFor(() => expect(within(panel).getByText(text)).toBeTruthy());
    expect((form.querySelector('[name="name"]') as HTMLInputElement).value).toBe("");
    expect(db.requests).toEqual([path]);
    if (tab === "FC" || tab === "收费计划") {
      expect(form.querySelector('[name="code"]')).toBeNull();
      expect(db.records[path][1]).not.toHaveProperty("code");
    }
    expect(notify).toHaveBeenCalledOnce();
    expect(screen.queryByText(/Cannot read properties/)).toBeNull();
  });

  test.each([
    { button: "保存客户", path: "/api/clients", values: { fc_id: "1", name: "新客户", start_date: "2026-01-01" }, text: "新客户" },
    { button: "保存子账户", path: "/api/accounts", values: { client_id: "1", platform_id: "1", fee_plan_id: "1", account_number: "NEW-ACCOUNT", start_date: "2026-01-01" }, text: "NEW-ACCOUNT" },
  ])("$button：列表和依赖选项同时更新", async ({ button, path, values, text }) => {
    const db = mockDatabase();
    render(<ClientsPage notify={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "新增客户", exact: true }));
    fireEvent.click(screen.getByRole("tab", { name: /手动导入/ }));
    await screen.findByRole("option", { name: "原FC" });
    if (path === "/api/accounts") fireEvent.click(screen.getByRole("tab", { name: "2 · 建立账户" }));

    const form = screen.getByRole("button", { name: button }).closest("form")!;
    fill(form, values);
    fireEvent.submit(form);
    await act(async () => db.pending.resolve());
    fireEvent.click(screen.getByRole("button", { name: "查询信息" }));
    fireEvent.change(screen.getByLabelText("查询范围"), { target: { value: "all" } });
    const panel = screen.getByRole("region", { name: "客户与账户清单" });
    fireEvent.focus(screen.getByRole("combobox", { name: "查询客户账户" }));
    fireEvent.click(screen.getByRole("option", { name: path === "/api/accounts" ? "原客户" : "新客户", exact: true }));
    if (path === "/api/accounts") {
      fireEvent.click(within(panel).getByRole("button", { name: "查看账户" }));
      expect(within(screen.getByRole("region", { name: "账户资料" })).getByText(text)).toBeTruthy();
    } else await waitFor(() => expect(within(panel).getByText(text)).toBeTruthy());
    expect(db.requests).toEqual([path]);
  });

  test("手动先存客户与账户，未填写的收费和日期字段保持为空", async () => {
    const db = mockDatabase();
    db.pending.resolve();
    render(<ClientsPage notify={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "新增客户", exact: true }));
    fireEvent.click(screen.getByRole("tab", { name: /手动导入/ }));
    const saveClient = screen.getByRole("button", { name: "保存客户" });
    fill(saveClient.closest("form")!, { name: "草稿客户" });
    fireEvent.click(saveClient);
    const chooser = await screen.findByRole("combobox", { name: "新增账户客户" });
    await waitFor(() => expect((chooser as HTMLInputElement).disabled).toBe(false));
    fireEvent.focus(chooser);
    fireEvent.click(await screen.findByRole("option", { name: /草稿客户/ }));
    const saveAccount = screen.getByRole("button", { name: "保存子账户" });
    fill(saveAccount.closest("form")!, { account_number: "001230" });
    fireEvent.click(saveAccount);
    await waitFor(() => expect(db.records["/api/accounts"]).toHaveLength(1));
    expect(db.records["/api/clients"][1]).toMatchObject({ status: "DRAFT", fc_id: null, management_start_date: null });
    expect(db.records["/api/accounts"][0]).toMatchObject({ client_id: 2, status: "DRAFT", platform_id: null,
      account_number: "001230", fee_plan_id: null, start_date: null });
  });

  test("保存中的同一表单不重复发送请求", async () => {
    const db = mockDatabase();
    render(<SetupPage notify={vi.fn()} />);
    await screen.findByText("原公司");
    fireEvent.click(screen.getByRole("button", { name: "新增收款公司", exact: true }));
    const form = screen.getByRole("button", { name: "保存收款公司" }).closest("form")!;
    fill(form, { name: "新公司", code: "NEW" });
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(db.requests).toEqual(["/api/companies"]);
    await act(async () => db.pending.resolve());
  });

  test("保存失败时保留输入并显示服务端原因", async () => {
    const db = mockDatabase();
    const originalFetch = db.fetcher.getMockImplementation()!;
    db.fetcher.mockImplementation(async (input, options) => options?.method === "POST"
      ? new Response(JSON.stringify({ detail: "Company名称或Code已存在" }), { status: 409 })
      : originalFetch(input, options));
    render(<SetupPage notify={vi.fn()} />);
    await screen.findByText("原公司");
    fireEvent.click(screen.getByRole("button", { name: "新增收款公司", exact: true }));
    const form = screen.getByRole("button", { name: "保存收款公司" }).closest("form")!;
    fill(form, { name: "重复公司", code: "OLD" });
    fireEvent.submit(form);
    await screen.findByText("收款公司名称或编码已存在");
    expect((form.querySelector('[name="name"]') as HTMLInputElement).value).toBe("重复公司");
  });

  test("写入成功但刷新失败时明确告知已保存，避免重复录入", async () => {
    const db = mockDatabase();
    const originalFetch = db.fetcher.getMockImplementation()!;
    db.fetcher.mockImplementation(async (input, options) => input === "/api/companies" && !options?.method && db.records[input].length > 1
      ? new Response(JSON.stringify({ detail: "暂时无法读取列表" }), { status: 503 })
      : originalFetch(input, options));
    render(<SetupPage notify={vi.fn()} />);
    await screen.findByText("原公司");
    fireEvent.click(screen.getByRole("button", { name: "新增收款公司", exact: true }));
    const form = screen.getByRole("button", { name: "保存收款公司" }).closest("form")!;
    fill(form, { name: "新公司", code: "NEW" });
    fireEvent.submit(form);
    await act(async () => db.pending.resolve());
    await screen.findByText(/已保存，但列表刷新失败/);
    expect(db.requests).toEqual(["/api/companies"]);
    expect(db.records["/api/companies"]).toHaveLength(2);
  });

  test("历史结余按行补存图片后关闭表单并更新查看凭证入口", async () => {
    const db = mockDatabase();
    db.records["/api/accounts"] = [{ id: 1, client_id: 1, client_name: "原客户", platform_id: 1, platform_name: "原平台", account_number: "A1" }];
    db.records["/api/balance-snapshots"] = [{ id: 7, account_id: 1, account_number: "A1", as_of_date: "2026-03-31", total_balance: "1000.00", holdings: [], evidence_complete: false }];
    db.records["/api/attachments"] = [];
    const originalFetch = db.fetcher.getMockImplementation()!;
    let submitted: FormData | undefined;
    db.fetcher.mockImplementation(async (input, options) => {
      if (input !== "/api/attachments" || options?.method !== "POST") return originalFetch(input, options);
      submitted = options.body as FormData;
      await db.pending.promise;
      const saved = { id: 3, entity_type: submitted.get("entity_type"), entity_id: Number(submitted.get("entity_id")), original_name: "凭证.png", created_at: "2026-09-07T00:00:00Z" };
      db.records[input].push(saved);
      Object.assign(db.records["/api/balance-snapshots"][0], { evidence_complete: true, evidence_count: 1 });
      return new Response(JSON.stringify(saved), { status: 201 });
    });
    const notify = vi.fn();
    render(<TransactionsPage notify={notify} />);
    fireEvent.focus(screen.getByRole("combobox", { name: "资金与余额客户" }));
    fireEvent.click(await screen.findByRole("option", { name: "原客户" }));
    fireEvent.click(screen.getByRole("tab", { name: "历史结余" }));
    fireEvent.click(within(await screen.findByRole("region", { name: "历史结余表" })).getByRole("button", { name: "补存凭证" }));
    const form = screen.getByRole("button", { name: "上传到本条记录" }).closest("form")!;
    const file = new File(["synthetic"], "凭证.png", { type: "image/png" });
    fireEvent.change(form.querySelector('[name="file"]')!, { target: { files: [file] } });
    const originalGet = FormData.prototype.get;
    vi.spyOn(FormData.prototype, "get").mockImplementation(function(this: FormData, name: string) {
      return name === "file" ? file : originalGet.call(this, name);
    });
    fireEvent.submit(form);
    await act(async () => db.pending.resolve());
    await screen.findByRole("button", { name: "查看原始凭证" });
    expect(submitted?.get("entity_type")).toBe("SNAPSHOT");
    expect(submitted?.get("entity_id")).toBe("7");
    expect(screen.queryByRole("button", { name: "上传到本条记录" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "关联记录" })).toBeNull();
    expect(notify).toHaveBeenCalledOnce();
    expect(screen.queryByText(/Cannot read properties/)).toBeNull();
  });
});
