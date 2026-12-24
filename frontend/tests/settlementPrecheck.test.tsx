import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { setDatasetState } from "../src/datasetSession";
import SettlementsPage from "../src/pages/SettlementsPage";
import SettlementPrecheck from "../src/SettlementPrecheck";

const session = { active_id: "annual", token: "test-generation", settlement_cycle: "ANNUAL" as const,
  datasets: [{ id: "annual", name: "测试包" }] };
const row = { id: 1, client_id: 2, client: "测试甲", number: "00012345", platform: "模拟平台", plan: "计划甲", rate: "0.00",
  start: "2026-01-01", end: "2026-12-31", profile: "ACTIVE", account_files: [],
  issues: [{ kind: "期初", level: "missing", message: "缺少期初结余", request: "请提供期初结余" }],
  records: [{ id: 8, label: "期末", date: "2026-12-31", amount: "1200.00", files: ["/api/attachments/1/file"] }] };
const report = { package: "测试包", period: "2026年度", today: "2026-12-22", revision: "a".repeat(64),
  rows: [row, { ...row, id: 3, number: "00899992", client: "测试乙", issues: [...row.issues,
    { kind: "转仓", level: "review", message: "请核实是否内部转仓", request: "" }] }] };
afterEach(() => setDatasetState({ ...session, settlement_cycle: "QUARTERLY" }));

test("检查仅在进入任务后执行，按年度和当前包读取，分开显示问题与可复制的补件", async () => {
  setDatasetState(session);
  const fetcher = vi.fn(async (path: string, _options: RequestInit) =>
    Response.json(path.includes("/precheck") ? report : []));
  vi.stubGlobal("fetch", fetcher);
  render(<SettlementsPage notify={vi.fn()} />);
  expect(fetcher.mock.calls.some(([path]) => path.includes("precheck"))).toBe(false);
  fireEvent.click(screen.getByRole("tab", { name: "结算前检查" }));
  await screen.findByText("测试甲");
  const call = fetcher.mock.calls.find(([path]) => path.includes("precheck"))!;
  expect(call[0]).toContain("quarter=0");
  expect(new Headers(call[1].headers).get("X-Financial-Dataset")).toBe(session.token);
  expect(screen.queryByLabelText("检查季度")).toBeNull();
  expect(screen.queryByText(/00012345/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /生成补件文字/ }));
  const text = (screen.getByRole("textbox", { name: /微信补件/ }) as HTMLTextAreaElement).value;
  expect(text).toContain("测试甲");
  expect(text).not.toContain("测试乙");
  expect(text).not.toContain("00012345");
  fireEvent.change(screen.getByLabelText("问题类型"), { target: { value: "转仓" } });
  expect(screen.queryByText("测试甲")).toBeNull();
  expect(screen.queryByRole("textbox", { name: /微信补件/ })).toBeNull();
  expect(fetcher.mock.calls.every(([, options]) => !options.method || options.method === "GET")).toBe(true);
});

test("明细按户展开，临时分组筛选后仅导出已选账户及本次检查版本", async () => {
  setDatasetState(session);
  const fetcher = vi.fn(async (path: string, _options: RequestInit) =>
    path.endsWith("excel") ? Response.json({ detail: "资料已变化" }, { status: 409 }) : Response.json(report));
  vi.stubGlobal("fetch", fetcher);
  render(<SettlementPrecheck initialYear={2026} initialQuarter={0} />);
  await screen.findByText("测试甲");
  fireEvent.click(screen.getAllByText("查看账户与凭证")[0]);
  expect(screen.getByText(/00012345/)).toBeTruthy();
  expect(screen.getByText(/查看凭证（1）/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText("临时来源组"), { target: { value: "A组" } });
  fireEvent.click(screen.getByText("应用组别"));
  fireEvent.change(screen.getByLabelText("来源组别"), { target: { value: "A组" } });
  expect(screen.queryByText("测试乙")).toBeNull();
  fireEvent.click(screen.getByText(/导出检查清单/));
  await screen.findByText("资料已变化");
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1].body))).toEqual({
    year: 2026, quarter: 0, revision: report.revision, accounts: { "1": "A组" },
  });
});

test("季度切换不会沿用上期结果，请求失败可重试", async () => {
  setDatasetState({ ...session, settlement_cycle: "QUARTERLY" });
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(report))
    .mockResolvedValueOnce(Response.json({ detail: "读取异常" }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ ...report, rows: [] }));
  vi.stubGlobal("fetch", fetcher);
  render(<SettlementPrecheck initialYear={2026} initialQuarter={1} />);
  await screen.findByText("测试甲");
  fireEvent.change(screen.getByLabelText("检查季度"), { target: { value: "3" } });
  await screen.findByText("读取异常");
  expect(screen.queryByText("测试甲")).toBeNull();
  expect(fetcher.mock.calls[1][0]).toContain("quarter=3");
  fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
  await waitFor(() => expect(screen.getByText("本期没有可检查的账户")).toBeTruthy());
});
