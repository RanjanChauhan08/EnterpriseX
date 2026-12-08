"""EnterpriseX finance service (FastAPI). Stateless and deterministic: journal validation, configurable
GST, financial statements, consolidated (multi-branch) reporting, aging, bank reconciliation and
accounting export/import. PostgreSQL, owned by the API, stays the system of record; the API runs the
indexed aggregate queries and sends compact balances here, so no report scans raw rows twice."""

import json
import os
from contextlib import asynccontextmanager
from typing import Annotated, Literal

from fastapi import Depends, FastAPI
from prometheus_client import Counter
from pydantic import BaseModel, ConfigDict, Field

from . import finance
from .auth import require_service_token
from .config import get_settings
from .errors import ApiError
from .logging import configure
from .web import install

COMPUTATIONS = Counter("finance_computations_total", "Computations by endpoint", ["endpoint"])
logger = configure("INFO")
state = {"ready": False}
TAX_RULES = json.loads(os.environ["TAX_RULES_JSON"]) if os.environ.get("TAX_RULES_JSON") else finance.DEFAULT_TAX_RULES


@asynccontextmanager
async def lifespan(_: FastAPI):
    settings = get_settings()  # fail fast on bad configuration
    logger.setLevel(settings.log_level)
    state["ready"] = True
    yield
    state["ready"] = False


app = FastAPI(title="EnterpriseX Finance Service", version="1.0.0", lifespan=lifespan)
install(app, logger, state)
Caller = Annotated[str, Depends(require_service_token)]


class M(BaseModel):
    model_config = ConfigDict(extra="ignore")


class Line(M):
    account: str = Field(pattern=r"^\d{4}$")
    debit: int = Field(default=0, ge=0)
    credit: int = Field(default=0, ge=0)


class Account(M):
    code: str
    is_control: bool = False
    active: bool = True


class ValidateIn(M):
    lines: list[Line] = Field(max_length=200)
    accounts: list[Account]


class Balance(M):
    code: str
    name: str
    type: Literal["asset", "liability", "equity", "revenue", "expense"]
    debit: int = Field(ge=0)
    credit: int = Field(ge=0)


class BalancesIn(M):
    balances: list[Balance] = Field(max_length=5000)


def _count(name: str) -> None:
    COMPUTATIONS.labels(name).inc()


@app.post("/v1/journals/validate")
def validate(body: ValidateIn, _: Caller):
    _count("validate")
    errors = finance.validate_journal([x.model_dump() for x in body.lines], [a.model_dump() for a in body.accounts])
    return {"valid": not errors, "errors": errors}


class TaxLine(M):
    netCents: int = Field(ge=0)
    rateBps: int


class TaxIn(M):
    lines: list[TaxLine] = Field(min_length=1, max_length=500)
    supplierState: str = Field(pattern=r"^\d{2}$")
    placeOfSupply: str = Field(pattern=r"^\d{2}$")


@app.post("/v1/tax/compute")
def tax(body: TaxIn, _: Caller):
    _count("tax")
    try:
        return finance.compute_tax([x.model_dump() for x in body.lines], body.supplierState, body.placeOfSupply, TAX_RULES)
    except ValueError as exc:
        raise ApiError(422, "TAX_RATE_NOT_CONFIGURED", str(exc)) from exc


@app.post("/v1/reports/trial-balance")
def trial_balance(body: BalancesIn, _: Caller):
    _count("trial_balance")
    return finance.trial_balance([b.model_dump() for b in body.balances])


@app.post("/v1/reports/profit-and-loss")
def pnl(body: BalancesIn, _: Caller):
    _count("pnl")
    return finance.profit_and_loss([b.model_dump() for b in body.balances])


@app.post("/v1/reports/balance-sheet")
def balance_sheet(body: BalancesIn, _: Caller):
    _count("balance_sheet")
    return finance.balance_sheet([b.model_dump() for b in body.balances])


class ConsolidateIn(M):
    branches: dict[str, list[Balance]]


@app.post("/v1/reports/consolidated")
def consolidated(body: ConsolidateIn, _: Caller):
    _count("consolidated")
    return finance.consolidate({k: [b.model_dump() for b in v] for k, v in body.branches.items()})


class AgingItem(M):
    model_config = ConfigDict(extra="allow")
    due_date: str
    open_cents: int


class AgingIn(M):
    asOf: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    items: list[AgingItem] = Field(max_length=20000)


@app.post("/v1/reports/aging")
def aging(body: AgingIn, _: Caller):
    _count("aging")
    return finance.aging(body.asOf, [i.model_dump() for i in body.items])


class ExportLine(M):
    number: str
    date: str
    memo: str
    account: str
    debit: int
    credit: int


class ExportIn(M):
    format: Literal["csv", "json"]
    lines: list[ExportLine] = Field(max_length=200000)


@app.post("/v1/export")
def export(body: ExportIn, _: Caller):
    _count("export")
    return finance.export(body.format, [x.model_dump() for x in body.lines])


class ImportIn(M):
    format: Literal["csv", "json"]
    content: str = Field(max_length=500_000)
    accounts: list[Account]


@app.post("/v1/import/validate")
def import_validate(body: ImportIn, _: Caller):
    _count("import")
    entries, errors = finance.parse_import(body.format, body.content, [a.model_dump() for a in body.accounts])
    return {"valid": not errors, "errors": errors, "entries": entries if not errors else []}


class BankLine(M):
    id: str | None = None
    date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    amountCents: int
    reference: str | None = None


class ReconcileIn(M):
    statement: list[BankLine]
    ledger: list[BankLine]
    toleranceDays: int = Field(default=3, ge=0, le=15)


@app.post("/v1/reconcile/bank")
def reconcile(body: ReconcileIn, _: Caller):
    _count("reconcile")
    return finance.reconcile_bank([s.model_dump() for s in body.statement], [x.model_dump() for x in body.ledger], body.toleranceDays)
