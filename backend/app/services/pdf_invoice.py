from __future__ import annotations

from datetime import datetime
from pathlib import Path
from xml.sax.saxutils import escape

from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_LEFT, TA_RIGHT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFError, TTFont
from reportlab.platypus import (
    CondPageBreak,
    HRFlowable,
    KeepTogether,
    Paragraph,
    SimpleDocTemplate,
    Spacer,
    Table,
    TableStyle,
)

from ..models import Invoice, QuarterlySettlement
from ..money import from_cents
from ..config import application_root
from ..platform_paths import is_macos


BRAND = colors.HexColor("#173B57")
ACCENT = colors.HexColor("#E6A33A")
PALE = colors.HexColor("#F3F7FA")
TEXT = colors.HexColor("#1D2935")
MUTED = colors.HexColor("#657786")

INVOICE_TEXT = colors.HexColor("#25282B")
INVOICE_MUTED = colors.HexColor("#686D72")
INVOICE_RULE = colors.HexColor("#B4B8BB")
INVOICE_INK = colors.HexColor("#193D52")
INVOICE_TINT = colors.HexColor("#F1F5F7")


def _register_chinese_font() -> str:
    if is_macos():
        return _macos_fonts()[0]
    candidates = [
        ("MicrosoftYaHei", Path(r"C:\Windows\Fonts\msyh.ttc")),
        ("MicrosoftYaHei", Path(r"C:\Windows\Fonts\msyh.ttf")),
        ("SimSun", Path(r"C:\Windows\Fonts\simsun.ttc")),
        ("SimHei", Path(r"C:\Windows\Fonts\simhei.ttf")),
    ]
    for name, path in candidates:
        if path.exists():
            try:
                if name not in pdfmetrics.getRegisteredFontNames():
                    pdfmetrics.registerFont(TTFont(name, str(path)))
                return name
            except (OSError, TTFError):
                continue
    return "Helvetica"


def _money(cents: int) -> str:
    return f"HKD {from_cents(int(cents)):,.2f}"


def _invoice_fonts(needs_chinese: bool) -> tuple[str, str]:
    if not needs_chinese:
        return "Helvetica", "Helvetica-Bold"
    if is_macos():
        return _macos_fonts()
    # Prefer the Windows Traditional Chinese family for customer notices.
    # Register real bold glyphs instead of rendering every level at one weight.
    for family, regular_file, bold_file in (
        ("MicrosoftJhengHei", "msjh.ttc", "msjhbd.ttc"),
        ("MicrosoftYaHei", "msyh.ttc", "msyhbd.ttc"),
    ):
        try:
            for name, filename in ((family, regular_file), (f"{family}-Bold", bold_file)):
                if name not in pdfmetrics.getRegisteredFontNames():
                    pdfmetrics.registerFont(TTFont(name, str(Path(r"C:\Windows\Fonts") / filename)))
            return family, f"{family}-Bold"
        except (OSError, TTFError):
            continue
    font = _register_chinese_font()
    return font, "Helvetica-Bold" if font == "Helvetica" else font


def _macos_fonts() -> tuple[str, str]:
    # Embed licensed fonts instead of depending on fonts installed by the user.
    names = ("NotoSansSC", "NotoSansSC-Bold")
    for name, filename in zip(names, ("NotoSansSC-Regular.ttf", "NotoSansSC-Bold.ttf")):
        if name not in pdfmetrics.getRegisteredFontNames():
            pdfmetrics.registerFont(TTFont(name, str(application_root() / "fonts" / filename)))
    return names


def _labels(language: str) -> dict[str, str]:
    if language == "en":
        return {
            "title_invoice": "Quarterly Settlement & Service Fee Invoice",
            "title_statement": "Quarterly Settlement Statement",
            "invoice_no": "Invoice No.",
            "issue_date": "Issue Date",
            "due_date": "Payment Due Date",
            "client": "Client",
            "platform": "Platform",
            "fee_plan": "Fee Plan",
            "accounts": "Account(s)",
            "period": "Settlement Period",
            "quarter": "Billing Quarter",
            "calculation": "Settlement Calculation",
            "account_breakdown": "Account-level Service Fee Breakdown",
            "account_period": "Period",
            "closing_short": "Closing",
            "item": "Item",
            "amount": "Amount (HKD)",
            "beginning": "Beginning Balance",
            "contribution": "Contribution",
            "withdrawal": "Withdrawal",
            "net_contribution": "Net Contribution",
            "closing": "Closing Balance",
            "gain_loss": "Gain / Loss",
            "period_rate": "Period Rate of Return",
            "days": "Days (display only)",
            "original_hwm": "Original High Water Mark",
            "adjusted_hwm": "Adjusted High Water Mark",
            "above_hwm": "Chargeable Above Watermark",
            "fee_rate": "Service Fee Rate",
            "service_fee": "Service Fee Due",
            "next_hwm": "High Water Mark in Next Period",
            "net_short": "Net Contribution",
            "above_short": "Above HWM",
            "service_fee_short": "Service Fee",
            "total": "Total Service Fee Due",
            "payment": "Payment Information",
            "bank": "Bank Transfer",
            "cheque": "Cheque",
            "note": "This document is generated from the finalized quarterly settlement record.",
            "invoice_note": "This invoice is generated from frozen finalized settlement lines.",
            "page": "Page",
        }
    return {
        "title_invoice": "季度结算及服务费账单",
        "title_statement": "季度结算单",
        "invoice_no": "账单编号 Invoice No.",
        "issue_date": "出具日期 Issue Date",
        "due_date": "付款到期日 Due Date",
        "client": "客户 Client",
        "platform": "平台 Platform",
        "fee_plan": "收费计划 Fee Plan",
        "accounts": "账户 A/C",
        "period": "结算期间 Settlement Period",
        "quarter": "账单季度 Billing Quarter",
        "calculation": "结算计算 Settlement Calculation",
        "account_breakdown": "账户级收费明细 Account-level Breakdown",
        "account_period": "期间 Period",
        "closing_short": "期末 Closing",
        "item": "项目 Item",
        "amount": "金额 Amount (HKD)",
        "beginning": "期初余额 Beginning",
        "contribution": "追加资金 Contribution",
        "withdrawal": "提款 Withdrawal",
        "net_contribution": "净资金变动 Net Contribution",
        "closing": "期末余额 Closing",
        "gain_loss": "本期盈亏 Gain / Loss",
        "period_rate": "期间收益率 Period Rate",
        "days": "天数 Days（仅展示）",
        "original_hwm": "原始高水位 Original HWM",
        "adjusted_hwm": "调整后高水位 Adjusted HWM",
        "above_hwm": "可收费超额 Above Watermark",
        "fee_rate": "服务费率 Fee Rate",
        "service_fee": "应付服务费 Service Fee",
        "next_hwm": "下期高水位 Next HWM",
        "net_short": "净资金 Net",
        "above_short": "超额 Above HWM",
        "service_fee_short": "服务费 Service Fee",
        "total": "应付服务费合计 Total",
        "payment": "付款信息 Payment Information",
        "bank": "银行转账 Bank Transfer",
        "cheque": "支票 Cheque",
        "note": "本文件根据已最终确认的季度结算记录自动生成。",
        "invoice_note": "本账单根据已冻结的Finalized Settlement账户明细生成。",
        "page": "页 Page",
    }


def generate_invoice_pdf(
    *,
    invoice: Invoice,
    output_path: Path,
    language: str = "zh",
) -> Path:
    """Render a customer payment notice; keep calculation detail in internal exports."""

    output_path.parent.mkdir(parents=True, exist_ok=True)
    company = getattr(invoice, "payee_company", None) or invoice.company
    client = invoice.client
    is_english = language == "en"
    dynamic_text = "\n".join(
        str(value or "")
        for value in (
            company.name,
            company.address,
            company.contact,
            company.bank_information,
            company.cheque_information,
            client.name,
            invoice.invoice_number,
        )
    )
    font, bold_font = _invoice_fonts(not is_english or not dynamic_text.isascii())
    body = ParagraphStyle(
        "notice-body",
        fontName=font,
        fontSize=9.5,
        leading=16,
        textColor=INVOICE_TEXT,
        wordWrap="CJK",
        splitLongWords=True,
    )
    small = ParagraphStyle(
        "notice-small", parent=body, fontSize=8.5, leading=13, textColor=INVOICE_MUTED,
    )
    heading = ParagraphStyle(
        "notice-heading", parent=body, fontName=bold_font,
        fontSize=10, leading=16, textColor=INVOICE_INK, keepWithNext=True,
    )
    payment_heading = ParagraphStyle(
        "notice-payment-heading", parent=heading, fontSize=12, spaceAfter=3.5 * mm,
    )
    method_heading = ParagraphStyle(
        "notice-method-heading", parent=heading, keepWithNext=False, spaceAfter=2.5 * mm,
    )
    payment_label = ParagraphStyle("notice-payment-label", parent=body, textColor=INVOICE_MUTED)
    payment_prose = ParagraphStyle(
        "notice-payment-prose", parent=body, leading=17, spaceBefore=2 * mm, spaceAfter=1 * mm,
    )
    company_style = ParagraphStyle(
        "notice-company", parent=heading, fontSize=16, leading=23, spaceAfter=2 * mm,
    )
    title_style = ParagraphStyle(
        "notice-title", parent=heading, fontSize=21, leading=29,
        alignment=TA_CENTER, spaceAfter=2 * mm,
    )
    subtitle_style = ParagraphStyle(
        "notice-subtitle", parent=small, fontName="Helvetica", fontSize=8,
        alignment=TA_CENTER, spaceAfter=10 * mm,
    )
    value = ParagraphStyle(
        "notice-value", parent=body, fontSize=11.5, leading=18,
    )
    right_small = ParagraphStyle("notice-small-right", parent=small, alignment=TA_RIGHT)
    right_value = ParagraphStyle("notice-value-right", parent=value, alignment=TA_RIGHT)
    reference_value = ParagraphStyle(
        "notice-reference", parent=body, fontName=bold_font,
        fontSize=10, leading=15, alignment=TA_RIGHT, textColor=INVOICE_INK,
    )
    amount = ParagraphStyle(
        "notice-amount", parent=value, fontName=bold_font,
        fontSize=20, leading=27, alignment=TA_RIGHT, textColor=INVOICE_INK,
    )
    copy = {
        "title": "Service Fee Payment Notice" if is_english else "服務費繳款通知書",
        "subtitle": "" if is_english else "SERVICE FEE PAYMENT NOTICE",
        "client": "CLIENT NAME" if is_english else "客戶名稱",
        "invoice_no": "INVOICE NO." if is_english else "賬單編號 Invoice No.",
        "issue": "ISSUE DATE" if is_english else "出具日期 Issue Date",
        "due": "PAYMENT DUE DATE" if is_english else "付款期限",
        "fee": "SERVICE FEE PAYABLE" if is_english else "應繳服務費",
        "payment": "Payment methods" if is_english else "付款方式",
        "bank": "Bank transfer" if is_english else "銀行轉賬",
        "cheque": "Cheque" if is_english else "支票",
        "contact": (
            "Please contact the company to confirm payment instructions."
            if is_english else "請聯絡公司確認付款方式。"
        ),
        "page": "Page" if is_english else "頁",
    }

    def p(text: object, style: ParagraphStyle = body) -> Paragraph:
        return Paragraph(escape(str(text or "-")).replace("\n", "<br/>"), style)

    due_date = (
        invoice.due_date.strftime("%d %b %Y" if is_english else "%d/%m/%Y")
        if invoice.due_date else "-"
    )
    no_payment = invoice.amount_cents == 0
    if no_payment:
        due_date = "No payment required" if is_english else "無需付款"
    doc = SimpleDocTemplate(
        str(output_path), pagesize=A4,
        leftMargin=22 * mm, rightMargin=22 * mm,
        topMargin=22 * mm, bottomMargin=24 * mm,
        title=copy["title"], author=company.name,
    )
    # SimpleDocTemplate's frame adds 6 pt of inner padding on each side.
    content_width = doc.width - 12
    story: list = [p(company.name, company_style)]
    for text in (company.address, company.contact):
        if text and text.strip():
            story.append(p(text, small))
    story.extend([
        Spacer(1, 6 * mm),
        HRFlowable(width="100%", thickness=1.8, color=INVOICE_INK),
        Spacer(1, 1 * mm),
        HRFlowable(width="100%", thickness=0.4, color=INVOICE_RULE),
        Spacer(1, 9 * mm),
        p(copy["title"], title_style),
        p(copy["subtitle"], subtitle_style) if copy["subtitle"]
        else Spacer(1, subtitle_style.leading + subtitle_style.spaceAfter),
    ])

    reference = Table(
        [[p(copy["invoice_no"], small), p(invoice.invoice_number, reference_value)],
         [p(copy["issue"], small), p(f"{invoice.issue_date:%d/%m/%Y}" if invoice.issue_date else "", reference_value)]],
        colWidths=[content_width * 0.27, content_width * 0.73],
    )
    reference.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("RIGHTPADDING", (0, 0), (-1, -1), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 0),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 0),
    ]))
    story.extend([reference, Spacer(1, 4 * mm)])

    customer = Table(
        [[p(copy["client"], small), p(copy["due"], right_small)],
         [p(client.name, value), p(due_date, right_value)]],
        colWidths=[content_width * 0.65, content_width * 0.35],
    )
    customer.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("BOX", (0, 0), (-1, -1), 0.5, INVOICE_RULE),
        ("LINEAFTER", (0, 0), (0, -1), 0.5, INVOICE_RULE),
        ("LEFTPADDING", (0, 0), (-1, -1), 6 * mm),
        ("RIGHTPADDING", (0, 0), (-1, -1), 6 * mm),
        ("TOPPADDING", (0, 0), (-1, 0), 4 * mm),
        ("TOPPADDING", (0, 1), (-1, 1), 1.5 * mm),
        ("BOTTOMPADDING", (0, 0), (-1, 0), 0),
        ("BOTTOMPADDING", (0, 1), (-1, 1), 5 * mm),
    ]))
    story.extend([customer, Spacer(1, 7 * mm)])

    # One total, taken from the Invoice amount. Do not re-sum live settlements,
    # subtract later payments or display per-account financial calculations.
    fee_row = Table(
        [[p(copy["fee"], heading), p(_money(invoice.amount_cents), amount)]],
        colWidths=[content_width * 0.45, content_width * 0.55],
    )
    fee_row.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("BACKGROUND", (0, 0), (-1, -1), INVOICE_TINT),
        ("LINEABOVE", (0, 0), (-1, -1), 1, INVOICE_INK),
        ("LINEBELOW", (0, 0), (-1, -1), 0.5, INVOICE_RULE),
        ("LEFTPADDING", (0, 0), (-1, -1), 6 * mm),
        ("RIGHTPADDING", (0, 0), (-1, -1), 6 * mm),
        ("TOPPADDING", (0, 0), (-1, -1), 6 * mm),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 6 * mm),
    ]))
    method_min_height = method_heading.leading + method_heading.spaceAfter + 2 * body.leading + 4 * mm
    story.extend([fee_row, Spacer(1, 11 * mm)])
    if no_payment:
        story.append(p(
            "The service fee for this period is zero. No payment is required."
            if is_english else "本期服務費為零，無需付款。", heading,
        ))
    else:
        story.extend([
        CondPageBreak(payment_heading.leading + payment_heading.spaceAfter + 5 * mm + method_min_height),
        p(copy["payment"], payment_heading),
        HRFlowable(width="100%", thickness=0.5, color=INVOICE_RULE),
        Spacer(1, 5 * mm),
        ])
    # Company payment instructions remain free text. Align only explicitly
    # labelled bank fields; never infer missing bank data or alter prose/URLs.
    bank_labels = {
        "銀行", "银行", "銀行名稱", "银行名称", "收款銀行", "收款银行",
        "收款戶名", "收款户名", "戶名", "户名", "賬戶名稱", "账户名称",
        "銀行賬號", "银行账号", "賬號", "账号", "帳號", "帳戶名稱",
        "戶口號碼", "户口号码", "戶口號", "户口号", "帳戶號碼", "账户号码",
        "帳戶號", "账户号", "賬戶號碼", "賬戶號",
        "bank", "bank name", "account", "account name", "account number", "account no.",
        "account no", "swift", "swift code",
    }

    def payment_line(line: str) -> Paragraph | Table:
        for separator in ("：", ":"):
            label, found, detail = line.partition(separator)
            if found and label.strip().lower() in bank_labels and detail.strip():
                row = Table(
                    [[p(label.strip() + separator, payment_label), p(detail.strip())]],
                    colWidths=[34 * mm, content_width - 34 * mm],
                    splitInRow=1,
                )
                row.setStyle(TableStyle([
                    ("VALIGN", (0, 0), (-1, -1), "TOP"),
                    ("LEFTPADDING", (0, 0), (-1, -1), 0),
                    ("RIGHTPADDING", (0, 0), (0, 0), 3 * mm),
                    ("RIGHTPADDING", (1, 0), (1, 0), 0),
                    ("TOPPADDING", (0, 0), (-1, -1), 1 * mm),
                    ("BOTTOMPADDING", (0, 0), (-1, -1), 1 * mm),
                ]))
                return row
        return p(line, payment_prose)

    has_payment_method = False
    for label, text in (() if no_payment else (
        (copy["bank"], company.bank_information),
        (copy["cheque"], company.cheque_information),
    )):
        if text and text.strip():
            if has_payment_method:
                story.extend([
                    Spacer(1, 5 * mm),
                    HRFlowable(width="100%", thickness=0.4, color=INVOICE_RULE),
                    Spacer(1, 4 * mm),
                ])
            has_payment_method = True
            # Reserve room for the label and first lines without binding an
            # entire long table to the heading (which strands the first page).
            story.extend([CondPageBreak(method_min_height), p(label, method_heading)])
            for line in text.splitlines():
                story.append(payment_line(line) if line.strip() else Spacer(1, body.leading))
    if not no_payment and not has_payment_method:
        story.append(p(copy["contact"]))

    def page_furniture(canvas, document) -> None:
        canvas.saveState()
        left = doc.leftMargin + 6
        right = A4[0] - doc.rightMargin - 6
        canvas.setStrokeColor(INVOICE_RULE)
        canvas.setLineWidth(0.4)
        canvas.line(left, 18 * mm, right, 18 * mm)
        canvas.setFont(font, 8)
        canvas.setFillColor(INVOICE_MUTED)
        if document.page > 1:
            canvas.drawRightString(right, 12 * mm, f"{copy['page']} {document.page}")
        canvas.restoreState()

    doc.build(story, onFirstPage=page_furniture, onLaterPages=page_furniture)
    return output_path


def generate_settlement_pdf(
    *,
    settlement: QuarterlySettlement,
    output_path: Path,
    language: str = "zh",
    invoice: Invoice | None = None,
) -> Path:
    if invoice is not None:
        return generate_invoice_pdf(invoice=invoice, output_path=output_path, language=language)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    labels = _labels(language)
    if settlement.period_type == "ANNUAL":
        labels = {key: value.replace("Quarterly", "Annual").replace("quarterly", "annual").replace("Quarter", "Year").replace("季度", "年度") for key, value in labels.items()}
    font = "Helvetica" if language == "en" else _register_chinese_font()
    bold_font = "Helvetica-Bold" if font == "Helvetica" else font
    styles = getSampleStyleSheet()
    title_style = ParagraphStyle(
        "title",
        parent=styles["Title"],
        fontName=bold_font,
        fontSize=18,
        leading=24,
        textColor=BRAND,
        alignment=TA_LEFT,
        spaceAfter=5 * mm,
    )
    heading_style = ParagraphStyle(
        "heading",
        parent=styles["Heading2"],
        fontName=bold_font,
        fontSize=11,
        leading=15,
        textColor=BRAND,
        spaceBefore=4 * mm,
        spaceAfter=2 * mm,
    )
    normal_style = ParagraphStyle(
        "normal-custom",
        parent=styles["BodyText"],
        fontName=font,
        fontSize=9,
        leading=13,
        textColor=TEXT,
    )
    small_style = ParagraphStyle(
        "small",
        parent=normal_style,
        fontSize=7.5,
        leading=10,
        textColor=MUTED,
    )

    company = settlement.company
    account_numbers = ", ".join(
        (f"{line.transfer.source_number} -> " if line.transfer else "") + line.account.account_number
        for line in settlement.account_lines)
    is_invoice = invoice is not None and settlement.service_fee_cents > 0

    def footer(canvas, doc) -> None:
        canvas.saveState()
        canvas.setStrokeColor(colors.HexColor("#D8E1E8"))
        canvas.line(18 * mm, 14 * mm, 192 * mm, 14 * mm)
        canvas.setFont(font, 7)
        canvas.setFillColor(MUTED)
        canvas.drawString(18 * mm, 9 * mm, labels["note"])
        canvas.drawRightString(192 * mm, 9 * mm, f"{labels['page']} {doc.page}")
        canvas.restoreState()

    doc = SimpleDocTemplate(
        str(output_path),
        pagesize=A4,
        leftMargin=18 * mm,
        rightMargin=18 * mm,
        topMargin=16 * mm,
        bottomMargin=20 * mm,
        title=labels["title_invoice"] if is_invoice else labels["title_statement"],
        author=company.name if company else "Financial Fee System",
    )
    story: list = []

    header = Table(
        [
            [
                Paragraph(escape(company.name) if company else "Company", title_style),
                Paragraph(labels["title_invoice"] if is_invoice else labels["title_statement"], title_style),
            ]
        ],
        colWidths=[75 * mm, 99 * mm],
    )
    header.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("ALIGN", (1, 0), (1, 0), "RIGHT")]))
    story.extend([header, Spacer(1, 1.5 * mm)])
    if company and (company.address or company.contact):
        story.append(
            Paragraph(escape(" | ".join(filter(None, [company.address, company.contact]))), small_style)
        )
    story.append(Spacer(1, 4 * mm))

    meta_rows = [
        [labels["client"], settlement.client.name, labels["platform"], settlement.platform.name],
        [labels["fee_plan"], settlement.fee_plan.name, labels["accounts"], account_numbers],
        [
            labels["period"],
            f"{settlement.start_date:%d/%m/%Y} - {settlement.closing_date:%d/%m/%Y}",
            labels["invoice_no"] if is_invoice else "",
            invoice.invoice_number if is_invoice else "",
        ],
    ]
    if is_invoice:
        meta_rows.append(
            [labels["issue_date"], f"{invoice.issue_date:%d/%m/%Y}", labels["due_date"], f"{invoice.due_date:%d/%m/%Y}"]
        )
    meta = Table(meta_rows, colWidths=[39 * mm, 48 * mm, 39 * mm, 48 * mm])
    meta.setStyle(
        TableStyle(
            [
                ("FONTNAME", (0, 0), (-1, -1), font),
                ("FONTSIZE", (0, 0), (-1, -1), 8.5),
                ("BACKGROUND", (0, 0), (0, -1), PALE),
                ("BACKGROUND", (2, 0), (2, -1), PALE),
                ("TEXTCOLOR", (0, 0), (0, -1), MUTED),
                ("TEXTCOLOR", (2, 0), (2, -1), MUTED),
                ("GRID", (0, 0), (-1, -1), 0.35, colors.HexColor("#D8E1E8")),
                ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
                ("LEFTPADDING", (0, 0), (-1, -1), 6),
                ("RIGHTPADDING", (0, 0), (-1, -1), 6),
                ("TOPPADDING", (0, 0), (-1, -1), 6),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
            ]
        )
    )
    story.append(meta)

    if settlement.calculation_mode == "ACCOUNT_HWM":
        account_rows = [[labels["accounts"], labels["account_period"], labels["closing_short"], labels["net_short"], labels["above_short"], labels["service_fee_short"]]]
        for line in settlement.account_lines:
            account_rows.append(
                [
                    (f"{line.transfer.source_number}\n-> " if line.transfer else "") + line.account.account_number,
                    f"{line.start_date:%d/%m/%Y} - {line.closing_date:%d/%m/%Y}",
                    _money(line.closing_cents),
                    _money(line.net_contribution_cents or 0),
                    _money(line.chargeable_above_hwm_cents or 0),
                    _money(line.service_fee_cents or 0),
                ]
            )
        account_table = Table(
            account_rows,
            colWidths=[29 * mm, 42 * mm, 25 * mm, 24 * mm, 27 * mm, 27 * mm],
            repeatRows=1,
        )
        account_table.setStyle(
            TableStyle(
                [
                    ("FONTNAME", (0, 0), (-1, -1), font),
                    ("FONTSIZE", (0, 0), (-1, -1), 7.5),
                    ("FONTSIZE", (0, 0), (-1, 0), 6.5),
                    ("BACKGROUND", (0, 0), (-1, 0), BRAND),
                    ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
                    ("ALIGN", (1, 1), (-1, -1), "RIGHT"),
                    ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, PALE]),
                    ("BOX", (0, 0), (-1, -1), 0.5, colors.HexColor("#CCD8E0")),
                    ("INNERGRID", (0, 0), (-1, -1), 0.25, colors.HexColor("#E2E8ED")),
                    ("TOPPADDING", (0, 0), (-1, -1), 4.5),
                    ("BOTTOMPADDING", (0, 0), (-1, -1), 4.5),
                ]
            )
        )
        story.extend([Paragraph(labels["account_breakdown"], heading_style), account_table])

    story.append(Paragraph(labels["calculation"], heading_style))
    rate = "N/A" if settlement.period_rate_ppm is None else f"{settlement.period_rate_ppm / 10_000:.2f}%"
    fee_rate = f"{settlement.fee_rate_bps / 100:.2f}%"
    calculation_rows = [
        [labels["item"], labels["amount"]],
        [labels["beginning"], _money(settlement.beginning_cents)],
        [labels["contribution"], _money(settlement.contribution_cents)],
        [labels["withdrawal"], _money(settlement.withdrawal_cents)],
        [labels["net_contribution"], _money(settlement.net_contribution_cents)],
        [labels["closing"], _money(settlement.closing_cents)],
        [labels["gain_loss"], _money(settlement.gain_loss_cents)],
        [labels["period_rate"], rate],
        [labels["days"], str(settlement.days)],
        [labels["original_hwm"], _money(settlement.original_hwm_cents)],
        [labels["adjusted_hwm"], _money(settlement.adjusted_hwm_cents)],
        [labels["above_hwm"], _money(settlement.chargeable_above_hwm_cents)],
        [labels["fee_rate"], fee_rate],
        [labels["service_fee"], _money(settlement.service_fee_cents)],
        [labels["next_hwm"], _money(settlement.next_hwm_cents)],
    ]
    calculations = Table(calculation_rows, colWidths=[105 * mm, 69 * mm], repeatRows=1)
    calculations.setStyle(
        TableStyle(
            [
                ("FONTNAME", (0, 0), (-1, -1), font),
                ("FONTSIZE", (0, 0), (-1, -1), 9),
                ("BACKGROUND", (0, 0), (-1, 0), BRAND),
                ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
                ("ALIGN", (1, 1), (1, -1), "RIGHT"),
                ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, PALE]),
                ("LINEBELOW", (0, -2), (-1, -2), 0.8, ACCENT),
                ("FONTNAME", (0, -2), (-1, -2), bold_font),
                ("FONTNAME", (0, -1), (-1, -1), bold_font),
                ("BOX", (0, 0), (-1, -1), 0.5, colors.HexColor("#CCD8E0")),
                ("INNERGRID", (0, 0), (-1, -1), 0.25, colors.HexColor("#E2E8ED")),
                ("TOPPADDING", (0, 0), (-1, -1), 5.5),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 5.5),
                ("LEFTPADDING", (0, 0), (-1, -1), 7),
                ("RIGHTPADDING", (0, 0), (-1, -1), 7),
            ]
        )
    )
    story.append(calculations)

    if is_invoice:
        payment_blocks = [Paragraph(labels["payment"], heading_style)]
        payment_rows = []
        if company.bank_information:
            payment_rows.append(
                [labels["bank"], Paragraph(escape(company.bank_information).replace("\n", "<br/>"), normal_style)]
            )
        if company.cheque_information:
            payment_rows.append(
                [labels["cheque"], Paragraph(escape(company.cheque_information).replace("\n", "<br/>"), normal_style)]
            )
        if not payment_rows:
            payment_rows.append([labels["payment"], Paragraph("-", normal_style)])
        payment_table = Table(payment_rows, colWidths=[43 * mm, 131 * mm])
        payment_table.setStyle(
            TableStyle(
                [
                    ("FONTNAME", (0, 0), (-1, -1), font),
                    ("BACKGROUND", (0, 0), (0, -1), PALE),
                    ("GRID", (0, 0), (-1, -1), 0.35, colors.HexColor("#D8E1E8")),
                    ("VALIGN", (0, 0), (-1, -1), "TOP"),
                    ("TOPPADDING", (0, 0), (-1, -1), 7),
                    ("BOTTOMPADDING", (0, 0), (-1, -1), 7),
                    ("LEFTPADDING", (0, 0), (-1, -1), 7),
                    ("RIGHTPADDING", (0, 0), (-1, -1), 7),
                ]
            )
        )
        payment_blocks.append(payment_table)
        story.append(KeepTogether(payment_blocks))

    doc.build(story, onFirstPage=footer, onLaterPages=footer)
    return output_path
