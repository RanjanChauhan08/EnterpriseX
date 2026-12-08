"""Deterministic finance rules. Pure functions over integer paise: the same input always gives the same
output (reports are reproducible and diffable), and no floating point touches money."""

from __future__ import annotations

import csv
import hashlib
import io
import json
from datetime import date

CONTROL_MESSAGE = "is a control account (posted only by the system)"


def validate_journal(lines: list[dict], accounts: list[dict]) -> list[str]:
    """Manual journal rules: balanced, >= 2 lines, one side per line, known active non-control accounts."""
    errors: list[str] = []
    known = {a["code"]: a for a in accounts}
    debit = sum(int(line.get("debit", 0)) for line in lines)
    credit = sum(int(line.get("credit", 0)) for line in lines)
    if len(lines) < 2:
        errors.append("A journal needs at least two lines.")
    if debit != credit:
        errors.append(f"Debits ({debit}) and credits ({credit}) differ by {abs(debit - credit)}.")
    if debit == 0:
        errors.append("The journal has no amount.")
    for i, line in enumerate(lines, 1):
        d, c = int(line.get("debit", 0)), int(line.get("credit", 0))
        if d < 0 or c < 0 or (d > 0) == (c > 0):
            errors.append(f"Line {i}: exactly one of debit or credit must be positive.")
        acc = known.get(line.get("account"))
        if not acc:
            errors.append(f"Line {i}: account {line.get('account')} does not exist.")
        elif not acc.get("active", True):
            errors.append(f"Line {i}: account {acc['code']} is inactive.")
        elif acc.get("is_control"):
            errors.append(f"Line {i}: account {acc['code']} {CONTROL_MESSAGE}.")
    return errors


# ------------------------------------------------------------------ tax (configurable)
DEFAULT_TAX_RULES = {"regime": "GST", "rates_bps": [0, 500, 1200, 1800, 2800], "rounding": "half_up_per_line"}


def _round_half_up(numerator: int, denominator: int) -> int:
    return (2 * numerator + denominator) // (2 * denominator)


def compute_tax(lines: list[dict], supplier_state: str, place_of_supply: str, rules: dict | None = None) -> dict:
    """GST: intra-state supply splits into CGST + SGST (half each); inter-state is IGST."""
    rules = {**DEFAULT_TAX_RULES, **(rules or {})}
    out = {"netCents": 0, "cgstCents": 0, "sgstCents": 0, "igstCents": 0, "lines": []}
    intra = supplier_state == place_of_supply
    for line in lines:
        rate = int(line["rateBps"])
        if rate not in rules["rates_bps"]:
            raise ValueError(f"Rate {rate} bps is not configured.")
        net = int(line["netCents"])
        tax = _round_half_up(net * rate, 10_000)
        cg = tax // 2 if intra else 0
        sg = tax - cg if intra else 0
        ig = 0 if intra else tax
        out["lines"].append({"netCents": net, "taxCents": tax, "cgstCents": cg, "sgstCents": sg, "igstCents": ig})
        out["netCents"] += net
        out["cgstCents"] += cg
        out["sgstCents"] += sg
        out["igstCents"] += ig
    out["taxCents"] = out["cgstCents"] + out["sgstCents"] + out["igstCents"]
    out["totalCents"] = out["netCents"] + out["taxCents"]
    out["supply"] = "intra_state" if intra else "inter_state"
    return out


# ------------------------------------------------------------------ reports
def _net(b: dict) -> int:
    return int(b["debit"]) - int(b["credit"])


def trial_balance(balances: list[dict]) -> dict:
    rows = [{"code": b["code"], "name": b["name"], "type": b["type"], "debitCents": max(_net(b), 0), "creditCents": max(-_net(b), 0)} for b in sorted(balances, key=lambda b: b["code"]) if _net(b) != 0]
    td, tc = sum(r["debitCents"] for r in rows), sum(r["creditCents"] for r in rows)
    return {"rows": rows, "totalDebitCents": td, "totalCreditCents": tc, "balanced": td == tc}


def profit_and_loss(balances: list[dict]) -> dict:
    revenue = [{"code": b["code"], "name": b["name"], "amountCents": -_net(b)} for b in balances if b["type"] == "revenue" and _net(b)]
    expenses = [{"code": b["code"], "name": b["name"], "amountCents": _net(b)} for b in balances if b["type"] == "expense" and _net(b)]
    tr, te = sum(r["amountCents"] for r in revenue), sum(e["amountCents"] for e in expenses)
    return {"revenue": revenue, "expenses": expenses, "totalRevenueCents": tr, "totalExpensesCents": te, "netProfitCents": tr - te}


def balance_sheet(balances: list[dict]) -> dict:
    pnl = profit_and_loss(balances)["netProfitCents"]
    sect = {t: [{"code": b["code"], "name": b["name"], "amountCents": _net(b) if t == "asset" else -_net(b)} for b in balances if b["type"] == t and _net(b)] for t in ("asset", "liability", "equity")}
    sect["equity"].append({"code": "RE", "name": "Current period result", "amountCents": pnl})
    totals = {t: sum(x["amountCents"] for x in sect[t]) for t in sect}
    return {"assets": sect["asset"], "liabilities": sect["liability"], "equity": sect["equity"], "totalAssetsCents": totals["asset"], "totalLiabilitiesAndEquityCents": totals["liability"] + totals["equity"], "balanced": totals["asset"] == totals["liability"] + totals["equity"]}


BUCKETS = [("current", None, 0), ("1-30", 1, 30), ("31-60", 31, 60), ("61-90", 61, 90), ("90+", 91, None)]


def aging(as_of: str, items: list[dict]) -> dict:
    ref = date.fromisoformat(as_of)
    totals = {name: 0 for name, _, _ in BUCKETS}
    rows = []
    for it in items:
        overdue = (ref - date.fromisoformat(str(it["due_date"])[:10])).days
        bucket = next(name for name, lo, hi in BUCKETS if (lo is None and overdue <= 0) or (lo is not None and overdue >= lo and (hi is None or overdue <= hi)))
        totals[bucket] += int(it["open_cents"])
        rows.append({**it, "daysOverdue": max(overdue, 0), "bucket": bucket})
    return {"asOf": as_of, "buckets": totals, "totalCents": sum(totals.values()), "rows": sorted(rows, key=lambda r: (-r["daysOverdue"], r.get("invoice_number", "")))}


def consolidate(by_branch: dict[str, list[dict]]) -> dict:
    """Consolidated P&L: one column per branch plus the group total."""
    branches = {code: profit_and_loss(bal) for code, bal in sorted(by_branch.items())}
    total = {k: sum(b[k] for b in branches.values()) for k in ("totalRevenueCents", "totalExpensesCents", "netProfitCents")}
    return {"branches": branches, "group": total}


# ------------------------------------------------------------------ export / import
EXPORT_COLUMNS = ["number", "date", "memo", "account", "debit", "credit"]


def export(fmt: str, lines: list[dict]) -> dict:
    rows = [{k: line[k] for k in EXPORT_COLUMNS} for line in lines]
    if fmt == "csv":
        buf = io.StringIO()
        w = csv.DictWriter(buf, fieldnames=EXPORT_COLUMNS, lineterminator="\n")
        w.writeheader()
        w.writerows(rows)
        content = buf.getvalue()
    else:
        content = json.dumps(rows, sort_keys=True, separators=(",", ":"))
    return {"content": content, "rows": len(rows), "checksum": hashlib.sha256(content.encode()).hexdigest()}


def parse_import(fmt: str, content: str, accounts: list[dict]) -> tuple[list[dict], list[str]]:
    """Rows (ref,date,memo,account,debit,credit) grouped by ref into entries; every entry validated."""
    errors: list[str] = []
    try:
        rows = list(csv.DictReader(io.StringIO(content))) if fmt == "csv" else json.loads(content)
    except (ValueError, csv.Error) as exc:
        return [], [f"The file cannot be read: {exc}"]
    if not rows:
        return [], ["The file has no rows."]
    entries: dict[str, dict] = {}
    for i, r in enumerate(rows, 2):
        try:
            ref, d = str(r["ref"]).strip(), str(r["date"]).strip()
            date.fromisoformat(d)
            debit, credit = int(str(r.get("debit") or 0)), int(str(r.get("credit") or 0))
        except (KeyError, ValueError):
            errors.append(f"Row {i}: needs ref, date (YYYY-MM-DD), account, debit, credit in whole paise.")
            continue
        e = entries.setdefault(ref, {"ref": ref, "date": d, "memo": str(r.get("memo") or "").strip()[:150], "lines": []})
        if e["date"] != d:
            errors.append(f"Row {i}: entry {ref} has more than one date.")
        e["lines"].append({"account": str(r.get("account", "")).strip(), "debit": debit, "credit": credit})
    for e in entries.values():
        errors += [f"Entry {e['ref']}: {msg}" for msg in validate_journal(e["lines"], accounts)]
    return list(entries.values()), errors


# ------------------------------------------------------------------ reconciliation
def reconcile_bank(statement: list[dict], ledger: list[dict], tolerance_days: int = 3) -> dict:
    """Matches statement lines to ledger payments: same amount, then reference, then nearest date."""
    open_ledger = sorted(ledger, key=lambda x: (x["date"], x["id"]))
    matched, unmatched = [], []
    for s in sorted(statement, key=lambda x: (x["date"], x.get("reference", ""))):
        sd = date.fromisoformat(s["date"])
        candidates = [ln for ln in open_ledger if int(ln["amountCents"]) == int(s["amountCents"]) and abs((date.fromisoformat(ln["date"]) - sd).days) <= tolerance_days]
        candidates.sort(key=lambda ln: (ln.get("reference") != s.get("reference"), abs((date.fromisoformat(ln["date"]) - sd).days)))
        if candidates:
            hit = candidates[0]
            open_ledger.remove(hit)
            matched.append({"statement": s, "ledgerId": hit["id"], "byReference": hit.get("reference") == s.get("reference")})
        else:
            unmatched.append(s)
    return {"matched": matched, "unmatchedStatement": unmatched, "unmatchedLedger": open_ledger, "reconciled": not unmatched and not open_ledger}
