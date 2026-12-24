import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { useCoverage, reviewReplacement } from "../src/InvoiceCoverage";

const scope = { client_id: 8, year: 2026, quarter: 0 };
const result = { ...scope, revision: "b".repeat(64), source_ids: [7],
  rows: [
    { account_id: 1, number: "S01", transfer: true, settlement_id: 7 },
    { account_id: 2, number: "S02", transfer: true, settlement_id: 7 },
    { account_id: 3, number: "S03", free: true, exit: true, end: "2026-10-28", reason: "结算草稿未锁定" },
  ],
};
function Review({ id = 7 }: { id?: number }) {
  const { report, panel } = useCoverage(scope, [id], "draft");
  return <>{panel}<button disabled={!report}>继续</button></>;
}

test("覆盖核对区分全额转仓和未锁定的免费退出户，来源不一致时停用提交", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(result)));
  const view = render(<Review />);
  await screen.findByText(/已锁定覆盖 2 \/ 3/);
  expect(screen.getByText(/全额内部转仓两端/)).toBeTruthy();
  expect(screen.getByText(/S03.*免费管理.*退出.*未锁定/)).toBeTruthy();
  view.rerender(<Review id={9} />);
  await screen.findByText(/锁定来源与当前账单不一致/);
  expect((screen.getByText("继续") as HTMLButtonElement).disabled).toBe(true);
});

test("核对失败只可重试，不放行空白结果", async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ detail: "核对失败" }, { status: 409 }))
    .mockResolvedValueOnce(Response.json(result));
  vi.stubGlobal("fetch", request);
  render(<Review />);
  await screen.findByText("核对失败");
  expect((screen.getByText("继续") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByText("重新核对"));
  await waitFor(() => expect((screen.getByText("继续") as HTMLButtonElement).disabled).toBe(false));
});

test("替代账单需要重新核对，取消时不取得部分开票确认", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(result)));
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  try {
    expect(await reviewReplacement(scope)).toBeNull();
    expect(await reviewReplacement(scope)).toEqual({ coverage_revision: result.revision, coverage_confirmed: true });
    expect(confirm).toHaveBeenCalledTimes(2);
  } finally { confirm.mockRestore(); }
});
