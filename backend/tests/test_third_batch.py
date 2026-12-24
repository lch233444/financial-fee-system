"""Period boundaries and coverage checks use synthetic independent annual packages."""
from test_datasets import workspace
from test_annual_settlement import annual, calculate, finalize
from test_invoice_aggregation import _snapshot
from test_full_transfer import cash, pair, calc
from test_settlement_precheck import check


def coverage(c, data):
    result = c.get("/api/invoices/coverage", params=dict(client_id=data["client"]["id"], year=2026, quarter=0))
    assert result.status_code == 200 and result.headers["cache-control"] == "no-store"
    return result.json()


def test_reference_balances_do_not_fill_missing_opening(annual):
    c, _, _, data = annual
    aid = data["accounts"][0]["id"]
    _snapshot(c, aid, "2025-07-18", "800", closing=False)
    _snapshot(c, aid, "2026-01-22", "950", closing=False)
    cash(c, aid, "2026-01-22", "CONTRIBUTION", "150")
    other = cash(c, aid, "2026-01-02", "MONTHLY_CONTRIBUTION", "50")
    assert c.post(f"/api/transactions/{other['id']}/void", json={"reason": "模拟误录"}).status_code == 200
    row = check(c)["rows"][0]
    assert row["opening"] is None and row["start"] == "2026-01-01"
    refs = [r for r in row["records"] if "参考" in r["label"]]
    assert [r["date"] for r in refs] == ["2025-07-18", "2026-01-22"] and all(r["files"] for r in refs)
    assert "1 笔有效流水" in row["issues"][0]["message"]
    assert c.get("/api/settlements").json() == []


def test_late_start_approval_separate_from_hwm_and_carries_forward(annual):
    c, _, _, data = annual
    aid = data["accounts"][0]["id"]
    cash(c, aid, "2026-01-05", "CONTRIBUTION", "150")
    cash(c, aid, "2026-01-22", "CONTRIBUTION", "10")
    res, p = calculate(c, data, start="2026-01-22")
    assert res.status_code == 400 and "逐户确认" in res.text
    line = p["account_lines"][0]
    line.update(start_confirmed=True, start_reason="  ")
    assert c.post("/api/settlements/calculate", json=p).status_code == 422
    line.update(start_confirmed=False, start_reason="模拟逐户决定，前段收益暂不计入")
    assert c.post("/api/settlements/calculate", json=p).status_code == 400
    line["start_confirmed"] = True
    current = finalize(c, calc(c, p))["account_lines"][0]
    assert line["start_reason"] in current["remark"] and "2026-01-01" in current["remark"]
    assert current["net_contribution"] == "0.00" and current["service_fee"] == "120.00"
    assert "2 笔有效流水" in check(c)["rows"][0]["issues"][0]["message"]
    assert "特殊期初" in coverage(c, data)["rows"][0]["reason"]
    nxt, p = calculate(c, data, year=2027, initial=False, start="2027-01-02")
    assert nxt.status_code == 409 and "承接" in nxt.text
    p["account_lines"][0]["start_date"] = "2027-01-01"
    assert finalize(c, calc(c, p))["account_lines"][0]["original_hwm"] == "1600.00"


def test_late_start_new_excluded_cash_requires_recalculation(annual):
    c, _, _, data = annual
    _, p = calculate(c, data, start="2026-01-22")
    p["account_lines"][0].update(start_confirmed=True, start_reason="模拟前段无流水，收益不计入")
    draft = calc(c, p).json()
    cash(c, data["accounts"][0]["id"], "2026-01-10", "CONTRIBUTION", "120")
    response = c.post(f"/api/settlements/{draft['id']}/finalize")
    assert response.status_code == 409 and "流水已变化" in response.text
    p["account_lines"][0].update(start_reason="已核对模拟加款，包含在所选期初内")
    assert finalize(c, calc(c, p))["service_fee"] == "120.00"


def test_exit_duplicate_review_without_auto_offset(annual):
    c, _, _, data = annual
    aid = data["accounts"][0]["id"]
    day = "2026-09-17"
    t = cash(c, aid, day, "WITHDRAWAL", "500")
    cash(c, aid, "2026-09-24", "WITHDRAWAL", "500")
    assert c.patch(f"/api/accounts/{aid}", json={"end_date": day}).status_code == 200
    row = check(c)["rows"][0]
    assert row["closing"] is None and "剩余资产" in row["exit_review"]
    _snapshot(c, aid, day, "500", closing=True)
    def warnings():
        return [i for i in check(c)["rows"][0]["issues"] if i["kind"] == "退出日"]
    assert len(warnings()) == 2
    assert "退出后" in warnings()[1]["message"] and f"#{t['id']}" in warnings()[0]["message"]
    assert c.post(f"/api/transactions/{t['id']}/void", json={"reason": "模拟重复"}).status_code == 409
    assert len(warnings()) == 2


def test_coverage_counts_transfer_both_sides_and_excludes_inactive(annual):
    c, _, _, data = annual
    p = pair(c, data)
    result = finalize(c, calc(c, p))
    cid = data["client"]["id"]
    assert c.post("/api/accounts", json=dict(client_id=cid, account_number="001199")).status_code == 201
    rows = coverage(c, data)["rows"]
    assert len(rows) == 3 and rows[0]["exit"]
    assert rows[1]["reason"] == "尚未结算"
    assert [r["settlement_id"] for r in rows if r["transfer"]] == [result["id"]] * 2
    assert not check(c)["rows"][0].get("exit_review")
    assert c.post(f"/api/settlements/{result['id']}/void", json=dict(reason="模拟作废")).status_code == 200
    assert "作废" in coverage(c, data)["rows"][0]["reason"]


def test_partial_draft_and_issue_review_separate_reject_stale(annual):
    c, _, _, data = annual
    locked = finalize(c, calculate(c, data)[0])
    info = coverage(c, data)
    assert info["source_ids"] == [locked["id"]]
    payload = dict(client_id=data["client"]["id"], year=2026, quarter=0, payee_company_id=data["company"]["id"],
                   coverage_revision=info["revision"])
    assert c.post("/api/invoices", json=payload).status_code == 409
    payload["coverage_confirmed"] = True
    draft = c.post("/api/invoices", json=payload)
    assert draft.status_code == 201 and draft.json()["amount"] == "120.00"
    url = f"/api/invoices/{draft.json()['id']}"
    assert calculate(c, data, index=1)[0].status_code == 200
    review = dict(coverage_revision=info["revision"], coverage_confirmed=True)
    assert c.post(url + "/issue", json=review).status_code == 409
    updated = coverage(c, data)
    assert "未锁定" in updated["rows"][1]["reason"]
    review.update(coverage_revision=updated["revision"], coverage_confirmed=False)
    assert c.post(url + "/issue", json=review).status_code == 409
    assert c.get(url).json()["invoice_number"] is None
    review["coverage_confirmed"] = True
    issued = c.post(url + "/issue", json=review)
    assert issued.status_code == 200 and issued.json()["amount"] == "120.00", issued.text
    assert issued.json()["coverage_review"]["confirmed"] is True


def test_free_exits_and_uncovered_sibling_have_separate_reasons(annual):
    c, _, _, data = annual
    finalize(c, calculate(c, data)[0])
    group = dict(client_id=data["client"]["id"], platform_id=data["platforms"][0]["id"],
                 status="ACTIVE", start_date="2026-01-01")
    plan = c.post("/api/fee-plans", json=dict(company_id=data["company"]["id"], name="Synthetic Free",
                  code="SYNFREE", fee_rate_percent="0.00"))
    assert plan.status_code == 201, plan.text
    for number, plan_id in (("FREE01", plan.json()["id"]), ("GAP01", data["plan"]["id"])):
        response = c.post("/api/accounts", json=dict(**group, account_number=number, fee_plan_id=plan_id,
                                                    end_date="2026-02-01"))
        assert response.status_code == 201, response.text
    free, gap = coverage(c, data)["rows"][-2:]
    assert free["exit"] and free["free"] and free["reason"] == "尚未结算"
    assert gap["exit"] and not gap["free"] and "同组" in gap["reason"]


def test_change_during_render_returns_to_draft_without_reusing_number(annual, monkeypatch):
    from app.routes import invoices
    c, _, settings, data = annual
    finalize(c, calculate(c, data)[0])
    scope = dict(client_id=data["client"]["id"], year=2026, quarter=0, payee_company_id=data["company"]["id"])
    draft = c.post("/api/invoices", json=scope).json()
    assert draft["coverage_review"]["gaps"] and not draft["coverage_review"]["reviewed"]
    url = f"/api/invoices/{draft['id']}"
    numbers = []
    def render(invoice, language, output_path):
        if not numbers:
            response = c.post("/api/accounts", json=dict(client_id=scope["client_id"],
                platform_id=data["platforms"][1]["id"], fee_plan_id=data["plan"]["id"],
                status="ACTIVE", start_date="2026-01-01", account_number="LATE01"))
            assert response.status_code == 201
        numbers.append(invoice.invoice_number)
        output_path.write_bytes(b"%PDF-1.4 synthetic coverage test")
    monkeypatch.setattr(invoices, "generate_invoice_pdf", render)
    def issue():
        return c.post(url + "/issue", json=dict(coverage_revision=coverage(c, data)["revision"],
                                                coverage_confirmed=True))
    res = issue()
    assert res.status_code == 409 and "范围" in res.text, res.text
    assert c.get(url).json()["lifecycle_status"] == "DRAFT"
    assert not list((settings.data_root / "output" / "pdf").rglob("*.pdf"))
    assert issue().status_code == 200
    assert len(numbers) == 4 and numbers[0] != numbers[-1]
