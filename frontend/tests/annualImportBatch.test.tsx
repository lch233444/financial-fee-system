import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import ImportsPage from "../src/pages/ImportsPage";

const extracted = {
  document_type: "empf_account_page", client_name: "Synthetic Client", account_number: "A-123",
  scheme_name: "Synthetic Plan", as_of_date: "2025-12-31", total_balance: "200.00",
};
const record = (id: number, original_name: string, fields = extracted) => ({
  id, original_name, status: "NEEDS_REVIEW", extracted: fields, confidence: {}, warnings: [],
});
const account = {
  id: 22, client_id: 33, client_name: "Synthetic Client", status: "ACTIVE",
  account_number: "A-123", platform_name: "Synthetic Plan", scheme_name: "Synthetic Plan",
};
const client = { id: 33, name: "Synthetic Client", status: "ACTIVE" };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

test("批量导入显示待复核、重复和失败，仅重试失败文件", async () => {
  const uploads: string[] = [];
  const records = [record(1, "first.jpg"), record(2, "same.jpg"), record(3, "retry.jpg")];
  vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
    if (url === "/api/statement-imports" && options?.method === "POST") {
      const name = ((options.body as FormData).get("file") as File).name;
      uploads.push(name);
      if (name === "retry.jpg" && uploads.filter((file) => file === name).length === 1) return response({ detail: "临时上传失败" }, 409);
      return response({ ...records.find((item) => item.original_name === name), duplicate: name === "same.jpg" });
    }
    return response(url === "/api/statement-imports" ? records : []);
  }));
  render(<ImportsPage notify={vi.fn()} embedded />);
  fireEvent.change(screen.getByLabelText("选择账单文件"), { target: {
    files: [new File(["a"], "first.jpg"), new File(["b"], "same.jpg"), new File(["c"], "retry.jpg")],
  } });
  fireEvent.submit(screen.getByRole("button", { name: "上传并本地识别" }).closest("form")!);
  const retry = await screen.findByRole("button", { name: "仅重试失败文件" });
  expect(screen.getByText(/重复文件，保留原记录/)).toBeTruthy();
  expect(screen.getByText(/临时上传失败/)).toBeTruthy();
  await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(retry);
  await waitFor(() => expect(screen.queryByRole("button", { name: "仅重试失败文件" })).toBeNull());
  expect(uploads).toEqual(["first.jpg", "same.jpg", "retry.jpg", "retry.jpg"]);
});

test("连续复核仅从原件身份完全匹配的页面继承客户和账户", async () => {
  const records = [record(1, "first.jpg"), record(2, "second.jpg"), record(3, "third.jpg", { ...extracted, scheme_name: "Other Plan" })];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => response(url === "/api/statement-imports" ? records
    : url === "/api/accounts" ? [account] : url === "/api/clients" ? [client] : [])));
  render(<ImportsPage notify={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: /first.jpg/ }));
  fireEvent.focus(screen.getByRole("combobox", { name: "选择已有客户" }));
  fireEvent.click(screen.getByRole("option", { name: /Synthetic Client/ }));
  fireEvent.focus(screen.getByRole("combobox", { name: "匹配已有账户" }));
  fireEvent.click(screen.getByRole("option", { name: /A-123/ }));
  fireEvent.click(screen.getByRole("button", { name: "下一份" }));
  expect((screen.getByRole("combobox", { name: "匹配已有账户" }) as HTMLInputElement).value).toContain("A-123");
  fireEvent.click(screen.getByRole("button", { name: "下一份" }));
  expect((screen.getByRole("combobox", { name: "匹配已有账户" }) as HTMLInputElement).value).toBe("");
});
