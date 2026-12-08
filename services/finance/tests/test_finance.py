from app import finance

ACCOUNTS = [{"code": "1100", "is_control": False, "active": True}, {"code": "3000"}, {"code": "1300", "is_control": True}, {"code": "5100", "active": False}]


def test_balanced_journal_is_valid():
    assert finance.validate_journal([{"account": "1100", "debit": 500}, {"account": "3000", "credit": 500}], ACCOUNTS) == []


def test_unbalanced_control_inactive_and_two_sided_lines_are_reported():
    errs = finance.validate_journal([{"account": "1300", "debit": 500}, {"account": "5100", "credit": 400}, {"account": "9999", "debit": 1, "credit": 1}], ACCOUNTS)
    text = " ".join(errs)
    assert "differ" in text and "control account" in text and "inactive" in text and "does not exist" in text and "exactly one" in text


def test_gst_intra_state_splits_and_inter_state_is_igst():
    intra = finance.compute_tax([{"netCents": 10_001, "rateBps": 1800}], "29", "29")
    assert intra["taxCents"] == 1800 and intra["cgstCents"] + intra["sgstCents"] == 1800 and intra["igstCents"] == 0
    inter = finance.compute_tax([{"netCents": 10_001, "rateBps": 1800}], "29", "07")
    assert inter["igstCents"] == 1800 and inter["supply"] == "inter_state"


def test_half_up_rounding_matches_the_api():
    # API: Math.round(net * rate / 10000); 250 * 1800 / 10000 = 45.0, 125 * 1800 / 10000 = 22.5 -> 23
    assert finance.compute_tax([{"netCents": 125, "rateBps": 1800}], "29", "29")["taxCents"] == 23


def test_unconfigured_rate_is_rejected():
    try:
        finance.compute_tax([{"netCents": 100, "rateBps": 700}], "29", "29")
    except ValueError:
        return
    raise AssertionError("expected ValueError")


BAL = [
    {"code": "1100", "name": "Bank", "type": "asset", "debit": 1000, "credit": 300},
    {"code": "3000", "name": "Capital", "type": "equity", "debit": 0, "credit": 500},
    {"code": "4000", "name": "Sales", "type": "revenue", "debit": 0, "credit": 400},
    {"code": "5000", "name": "COGS", "type": "expense", "debit": 200, "credit": 0},
]


def test_statements_are_deterministic_and_balance():
    tb = finance.trial_balance(BAL)
    assert tb["balanced"] and tb["totalDebitCents"] == 900
    assert finance.profit_and_loss(BAL)["netProfitCents"] == 200
    bs = finance.balance_sheet(BAL)
    assert bs["balanced"] and bs["totalAssetsCents"] == 700
    assert finance.trial_balance(list(reversed(BAL))) == tb


def test_consolidation_sums_branches():
    out = finance.consolidate({"BLR": BAL, "DEL": BAL})
    assert out["group"]["netProfitCents"] == 400 and list(out["branches"]) == ["BLR", "DEL"]


def test_aging_buckets():
    out = finance.aging("2026-03-31", [{"due_date": "2026-04-10", "open_cents": 1}, {"due_date": "2026-03-15", "open_cents": 2}, {"due_date": "2025-12-01", "open_cents": 4}])
    assert out["buckets"] == {"current": 1, "1-30": 2, "31-60": 0, "61-90": 0, "90+": 4}


def test_export_checksum_is_stable_and_import_roundtrips():
    lines = [{"number": "JE-1", "date": "2026-01-02", "memo": "x", "account": "1100", "debit": 5, "credit": 0}, {"number": "JE-1", "date": "2026-01-02", "memo": "x", "account": "3000", "debit": 0, "credit": 5}]
    a, b = finance.export("csv", lines), finance.export("csv", lines)
    assert a["checksum"] == b["checksum"] and a["rows"] == 2
    csv_in = "ref,date,memo,account,debit,credit\nA1,2026-01-02,opening,1100,5,0\nA1,2026-01-02,opening,3000,0,5\n"
    entries, errors = finance.parse_import("csv", csv_in, ACCOUNTS)
    assert errors == [] and entries[0]["lines"][1]["credit"] == 5


def test_import_reports_bad_rows_and_unbalanced_entries():
    _, errors = finance.parse_import("csv", "ref,date,memo,account,debit,credit\nA1,bad,x,1100,5,0\nB1,2026-01-01,x,1100,5,0\nB1,2026-01-01,x,3000,0,4\n", ACCOUNTS)
    assert any("Row 2" in e for e in errors) and any("Entry B1" in e for e in errors)


def test_bank_reconciliation_prefers_reference_then_date():
    out = finance.reconcile_bank(
        [{"date": "2026-01-05", "amountCents": 100, "reference": "R2"}, {"date": "2026-01-09", "amountCents": 999, "reference": "X"}],
        [{"id": "p1", "date": "2026-01-04", "amountCents": 100, "reference": "R1"}, {"id": "p2", "date": "2026-01-06", "amountCents": 100, "reference": "R2"}],
    )
    assert out["matched"][0]["ledgerId"] == "p2" and out["matched"][0]["byReference"]
    assert len(out["unmatchedStatement"]) == 1 and out["unmatchedLedger"][0]["id"] == "p1" and not out["reconciled"]
