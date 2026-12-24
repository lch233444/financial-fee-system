"""Transient worklist, separate from the locked financial template and export ledger."""
from io import BytesIO

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

LEVELS = {"missing": "待补件", "future": "未到期", "block": "需处理", "review": "待复核", "excluded": "未启用"}


def precheck_workbook(report: dict, accounts: dict[int, str]) -> bytes:
    book = Workbook()
    sheet = book.active
    sheet.title = "结算前检查"
    sheet.merge_cells("A1:J1")
    sheet["A1"] = f"结算前检查  ·  {report['package']}  /  {report['period']}  /  {report['today']}    仅供内部复核"
    sheet["A1"].font = Font(size=14, color="FFFFFF", bold=True)
    sheet["A1"].fill = PatternFill("solid", fgColor="183456")
    sheet.row_dimensions[1].height = 30
    sheet.append(["来源组（临时）", "客户", "平台", "完整户口号", "收费计划", "期初结余日", "期末结余日", "结算", "分类", "核对事项"])
    for cell in sheet[2]:
        cell.fill = PatternFill("solid", fgColor="DCEAFB")
        cell.font = Font(bold=True, color="183456")
    for index, width in enumerate([19, 28, 24, 24, 21, 16, 16, 15, 20, 68], 1):
        sheet.column_dimensions[get_column_letter(index)].width = width
    for row in report["rows"]:
        if row["id"] not in accounts:
            continue
        status = {"FINALIZED": "已锁定", "DRAFT": "待锁定"}.get(row["settlement"], "未结算")
        if row.get("transfer"):
            status += "\n" + row["transfer"]
        for problem in row["issues"] or [None]:
            sheet.append([accounts[row["id"]], row["client"], row["platform"], row["number"], row["plan"],
                          row["opening"], row["closing"], status,
                          LEVELS[problem["level"]] + " · " + problem["kind"] if problem else "检查通过",
                          "\n".join(filter(None, [problem["message"] if problem else "", row.get("exit_review")]))])
            for cell in sheet[sheet.max_row]:
                if isinstance(cell.value, str):
                    cell.data_type = "s"  # Never interpret names, numbers or group labels as formulas.
                cell.alignment = Alignment(vertical="center", wrap_text=True)
            sheet.row_dimensions[sheet.max_row].height = max(44, min(405, 18 * (2 + len(sheet.cell(sheet.max_row, 10).value) // 30)))
    sheet.freeze_panes = "E3"
    sheet.auto_filter.ref = f"A2:J{sheet.max_row}"
    out = BytesIO()
    book.save(out)
    return out.getvalue()
