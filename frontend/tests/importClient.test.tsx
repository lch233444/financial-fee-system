import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { completeProfile, profileRecords } from "./importProfileFixtures";
import ImportsPage from "../src/pages/ImportsPage";

function setup({ success = false, clientsFail = false, noAccounts = false, aiAssistantEnabled = true } = {}) {
  const extracted = { document_type: "empf_account_page", client_name: "SYNTHETIC CLIENT",
    account_number: "NEW-ACCOUNT", scheme_name: "SYNTHETIC SCHEME", as_of_date: "2026-06-30",
    total_balance: "1000.00", holdings: [] };
  const records = [1, 2].map((id) => ({ id, original_name: `客户归属测试${id}.png`, mime_type: "image/png",
    status: "NEEDS_REVIEW", extracted, confidence: {}, warnings: [] }));
  const clients = [11, 12].map((id) => ({ id, name: "SYNTHETIC CLIENT", status: "ACTIVE",
    company_name: `示例公司${id}`, fc_name: "示例FC" }));
  const accounts = [11, 12].map((id) => ({ id: id + 10, client_id: id, client_name: "SYNTHETIC CLIENT",
    account_number: `EXISTING-${id}`, platform_id: 1, platform_name: "示例平台", status: "ACTIVE" }));
  const submitted: Record<string, unknown>[] = [];
  let clientLoads = 0;
  const notify = vi.fn();
  const fetcher = vi.fn(async (url: string, options?: RequestInit) => {
    if (url.endsWith("/confirm")) {
      submitted.push(JSON.parse(options?.body as string));
      return success ? new Response(JSON.stringify({ statement_import: { ...records[0], status: "CONFIRMED" },
        account_id: 99, client_id: 11, created_client: false, created_draft: true,
        snapshot: { id: 99, as_of_date: "2026-06-30", total_balance: "1000.00" } }))
        : new Response(JSON.stringify({ detail: "测试停在提交边界" }), { status: 409 });
    }
    if (url === "/api/clients") {
      clientLoads += 1;
      if (clientsFail) return new Response(JSON.stringify({ detail: "客户清单暂不可用" }), { status: 503 });
    }
    return new Response(JSON.stringify(url === "/api/statement-imports" ? records
      : url === "/api/clients" ? clients : url === "/api/accounts" ? noAccounts ? [] : accounts
      : url === "/api/ai-assistant/status" ? { status: "unavailable" } : profileRecords[url] ?? []));
  });
  vi.stubGlobal("fetch", fetcher);
  const onConfirmed = vi.fn();
  render(<ImportsPage notify={notify} embedded aiAssistantEnabled={aiAssistantEnabled} onConfirmed={onConfirmed} />);
  return { submitted, notify, onConfirmed, fetcher, clientLoads: () => clientLoads };
}

async function openFirst() {
  fireEvent.click(await screen.findByRole("button", { name: /客户归属测试1/ }));
  return screen.getByRole("button", { name: /生成历史结余/ }) as HTMLButtonElement;
}

function chooseCustomer(id: number) {
  const input = screen.getByRole("combobox", { name: "选择已有客户" });
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: `EXISTING-${id}` } });
  fireEvent.click(screen.getByRole("option", { name: new RegExp(`EXISTING-${id}`) }));
  completeProfile();
}

test("关闭自动建档中的智能辅助入口时不检查登录，仍可确认本地识别", async () => {
  const { fetcher, submitted } = setup({ success: true, aiAssistantEnabled: false });
  const save = await openFirst();
  expect(screen.queryByRole("region", { name: "智能辅助识别" })).toBeNull();
  expect(screen.queryByText(/尚未运行智能辅助/)).toBeNull();
  expect(screen.getByRole("button", { name: "重新执行本地文字识别" })).toBeTruthy();
  chooseCustomer(11);
  fireEvent.click(save);
  await waitFor(() => expect(submitted).toHaveLength(1));
  expect(fetcher.mock.calls.some(([url]) => url.startsWith("/api/ai-assistant") || url.endsWith("/ai-recognize"))).toBe(false);
});

test("新账户遇同名档案必须明确客户归属，提交客户ID并刷新清单", async () => {
  const { submitted, notify, onConfirmed, clientLoads } = setup({ success: true });
  const save = await openFirst();
  expect(save.disabled).toBe(true);
  expect(screen.getByText(/发现2个同名客户档案/)).toBeTruthy();
  fireEvent.submit(save.closest("form")!);
  expect(submitted).toHaveLength(0);
  chooseCustomer(11);
  expect(save.disabled).toBe(false);
  fireEvent.click(save);
  await waitFor(() => expect(notify).toHaveBeenCalledWith("客户与账户已确认，历史结余已入账"));
  expect(submitted[0]).toMatchObject({ client_id: 11, account_id: null, account_number: "NEW-ACCOUNT" });
  expect(clientLoads()).toBe(2);
  expect(onConfirmed).toHaveBeenCalledOnce();
});

test("切换原件清空客户选择，手工改名保留所选客户但姓名不一致时阻止确认", async () => {
  setup();
  await openFirst();
  chooseCustomer(11);
  fireEvent.click(screen.getByRole("button", { name: "返回导入记录" }));
  fireEvent.click(screen.getByRole("button", { name: /客户归属测试2/ }));
  expect((screen.getByRole("combobox", { name: "选择已有客户" }) as HTMLInputElement).value).toBe("");
  chooseCustomer(12);
  fireEvent.change(screen.getByRole("textbox", { name: /^客户姓名/ }), { target: { value: "ANOTHER PERSON" } });
  expect((screen.getByRole("combobox", { name: "选择已有客户" }) as HTMLInputElement).value).toContain("EXISTING-12");
  expect(screen.getByRole("alert").textContent).toContain("复核姓名");
  expect((screen.getByRole("button", { name: /生成历史结余/ }) as HTMLButtonElement).disabled).toBe(true);
});

test("先选客户才可匹配已有账户，切换客户清空账户并只显示其账户", async () => {
  setup();
  await openFirst();
  const input = screen.getByRole("combobox", { name: "匹配已有账户" }) as HTMLInputElement;
  expect(input.disabled).toBe(true);
  chooseCustomer(11);
  fireEvent.focus(input);
  fireEvent.click(screen.getByRole("option", { name: /EXISTING-11/ }));
  expect((screen.getByRole("combobox", { name: "选择已有客户" }) as HTMLInputElement).value).toContain("EXISTING-11");
  expect(screen.getByText(/本次账户归属：/).textContent).toContain("EXISTING-11");
  expect(screen.getByText(/本次账户归属：/).textContent).not.toContain("客户#");
  chooseCustomer(12);
  expect(input.value).toBe("");
  fireEvent.focus(input);
  expect(screen.queryByRole("option", { name: /EXISTING-11/ })).toBeNull();
  expect(screen.getByRole("option", { name: /EXISTING-12/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("option", { name: /EXISTING-12/ }));
  fireEvent.change(screen.getByRole("textbox", { name: /^账户号码/ }), { target: { value: "CHANGED" } });
  expect(input.value).toBe("");
});

test("客户清单加载失败时提示错误并阻止确认", async () => {
  const { submitted } = setup({ clientsFail: true });
  const save = await openFirst();
  await screen.findByText("客户清单暂不可用");
  expect(save.disabled).toBe(true);
  fireEvent.click(save);
  expect(submitted).toHaveLength(0);
  fireEvent.submit(save.closest("form")!);
  expect(submitted).toHaveLength(0);
});

test("同名同FC且无实际账户时保留必要档案编号，确认仍提交选中的客户ID", async () => {
  const { submitted } = setup({ noAccounts: true });
  const save = await openFirst();
  fireEvent.focus(screen.getByRole("combobox", { name: "选择已有客户" }));
  expect(screen.getByRole("option", { name: /档案 #11$/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("option", { name: /档案 #12$/ }));
  completeProfile();
  expect(screen.getByText(/本次账户归属：/).textContent).toContain("档案 #12");
  fireEvent.click(save);
  await waitFor(() => expect(submitted).toHaveLength(1));
  expect(submitted[0]).toMatchObject({ client_id: 12, account_id: null });
});
