"""EnterpriseX integration SANDBOX: a vendor portal (purchase-order transmission with signed, asynchronous
acknowledgement webhooks, retries, duplicate deliveries and outages) and document storage for invoices.
It imitates how real integrations behave so the ERP's integration code can be exercised safely. No real
vendor is ever contacted.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import threading
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Annotated, Any, Literal

import httpx
from fastapi import Depends, FastAPI, Header, Request
from fastapi.responses import Response
from prometheus_client import Counter
from pydantic import BaseModel, ConfigDict, Field

from .errors import ApiError
from .logging import configure
from .store import Store, loads
from .web import install

WEBHOOKS = Counter("sandbox_webhook_attempts_total", "Webhook delivery attempts", ["provider", "outcome"])
logger = configure("INFO")
state: dict = {"ready": False}


@dataclass
class Config:
    api_key: str
    vendor_secret: str
    allowed_webhook_prefixes: list[str]
    data_dir: str
    webhook_delay_ms: int = 300
    max_attempts: int = 6
    base_delay_ms: int = 1000
    faults: dict = field(default_factory=lambda: {"vendor_down": False, "vendor_rejects": False, "webhooks_drop": False, "storage_down": False})


def _secret(name: str) -> str:
    value = os.environ.get(name, "")
    if not value and os.environ.get(f"{name}_FILE"):
        with open(os.environ[f"{name}_FILE"], encoding="utf-8") as fh:
            value = fh.read().strip()
    if len(value) < 32:
        raise RuntimeError(f"{name} must be set and at least 32 characters long")
    return value


def load_config() -> Config:
    data_dir = os.environ.get("DATA_DIR", "./data")
    os.makedirs(os.path.join(data_dir, "objects"), exist_ok=True)
    return Config(
        api_key=_secret("SANDBOX_API_KEY"),
        vendor_secret=_secret("VENDOR_WEBHOOK_SECRET"),
        allowed_webhook_prefixes=[
            p.strip() for p in os.environ.get("ALLOWED_WEBHOOK_PREFIXES", "http://localhost,http://127.0.0.1").split(",") if p.strip()
        ],
        data_dir=data_dir,
        webhook_delay_ms=int(os.environ.get("WEBHOOK_DELAY_MS", "300")),
        max_attempts=int(os.environ.get("WEBHOOK_MAX_ATTEMPTS", "6")),
        base_delay_ms=int(os.environ.get("WEBHOOK_BASE_DELAY_MS", "1000")),
    )


cfg: Config | None = None
store: Store | None = None


@asynccontextmanager
async def lifespan(_: FastAPI):
    global cfg, store
    cfg = load_config()
    store = Store(os.path.join(cfg.data_dir, "sandbox.db"))
    logger.setLevel(os.environ.get("LOG_LEVEL", "INFO").upper())
    state["ready"] = True
    yield
    state["ready"] = False


app = FastAPI(title="EnterpriseX Integration Sandbox (vendor portal, document storage)", version="1.0.0", lifespan=lifespan)
install(app, logger, state)


def require_key(x_sandbox_key: Annotated[str | None, Header()] = None) -> None:
    if not x_sandbox_key or not hmac.compare_digest(x_sandbox_key, cfg.api_key):
        raise ApiError(401, "INVALID_API_KEY", "A valid X-Sandbox-Key is required.")


Key = Annotated[None, Depends(require_key)]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


def _check_webhook_url(url: str) -> str:
    """Only callback URLs on the configured prefixes are accepted (no SSRF through the sandbox)."""
    if not any(url.startswith(p) for p in cfg.allowed_webhook_prefixes):
        raise ApiError(400, "WEBHOOK_URL_NOT_ALLOWED", "The webhook URL is not on the allowed list.")
    return url


def _idempotent(scope: str, key: str | None, body: Any, run) -> Any:
    """Same key + same body => same stored response; same key + different body => 422."""
    if not key or not re.fullmatch(r"[A-Za-z0-9_-]{8,100}", key):
        raise ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Send an Idempotency-Key header (8-100 characters).")
    request_hash = hashlib.sha256(json.dumps(body, sort_keys=True, default=str).encode()).hexdigest()
    with store.tx() as db:
        row = db.execute("SELECT request_hash, status, body FROM idempotency WHERE scope = ? AND key = ?", (scope, key)).fetchone()
        if row:
            if row["request_hash"] != request_hash:
                raise ApiError(422, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was used with a different request.")
            return json.loads(row["body"])
        result, after = run(db)
        db.execute(
            "INSERT INTO idempotency (scope, key, request_hash, status, body) VALUES (?, ?, ?, 200, ?)",
            (scope, key, request_hash, json.dumps(result)),
        )
    for fn in after:  # side effects (webhooks) only after the state change is committed
        fn()
    return result


# ------------------------------------------------------------------ webhook delivery
def _sign(secret: str, body: bytes, ts: int) -> str:
    return f"t={ts},v1={hmac.new(secret.encode(), f'{ts}.'.encode() + body, hashlib.sha256).hexdigest()}"


def _event(event_type: str, data: dict) -> dict:
    return {"id": f"evt_{secrets.token_hex(10)}", "type": event_type, "created": int(time.time()), "data": data}


def emit(provider: Literal["vendor"], url: str, event: dict, copies: int = 1) -> None:
    payload = json.dumps(event)
    for _ in range(max(1, min(copies, 5))):
        store.execute(
            "INSERT INTO deliveries (provider, event_id, event_type, url, payload) VALUES (?, ?, ?, ?, ?)",
            provider,
            event["id"],
            event["type"],
            url,
            payload,
        )
        row = store.one("SELECT max(id) AS id FROM deliveries")
        threading.Thread(target=_deliver, args=(row["id"],), daemon=True).start()


def _deliver(delivery_id: int) -> None:
    """At-least-once delivery with exponential back-off, like real providers. The receiver must dedupe."""
    time.sleep(cfg.webhook_delay_ms / 1000)
    d = store.one("SELECT * FROM deliveries WHERE id = ?", delivery_id)
    if not d:
        return
    secret = cfg.vendor_secret
    for attempt in range(1, cfg.max_attempts + 1):
        dropped = cfg.faults["webhooks_drop"]
        status = None
        if not dropped:
            body = d["payload"].encode()
            try:
                r = httpx.post(
                    d["url"],
                    content=body,
                    timeout=5,
                    headers={
                        "Content-Type": "application/json",
                        f"X-{d['provider'].capitalize()}-Signature": _sign(secret, body, int(time.time())),
                    },
                )
                status = r.status_code
            except httpx.HTTPError:
                status = 0
        store.execute(
            "UPDATE deliveries SET attempts = ?, last_status = ?, delivered = ? WHERE id = ?",
            attempt,
            status,
            1 if status and 200 <= status < 300 else 0,
            delivery_id,
        )
        if status and 200 <= status < 300:
            WEBHOOKS.labels(d["provider"], "delivered").inc()
            return
        WEBHOOKS.labels(d["provider"], "dropped" if dropped else "failed").inc()
        if attempt < cfg.max_attempts:
            time.sleep(cfg.base_delay_ms / 1000 * 2 ** (attempt - 1))
    logger.warning(f"webhook {d['event_id']} gave up after {cfg.max_attempts} attempts")


# ------------------------------------------------------------------ vendor portal
class PoLine(Strict):
    sku: str | None = None
    itemId: str | None = None
    qty: float = Field(gt=0)
    unitPriceCents: int | None = Field(default=None, gt=0)


class PurchaseOrderIn(Strict):
    id: str = Field(min_length=8, max_length=64)
    number: str = Field(pattern=r"^PO-\d{6,}$")
    vendorCode: str = Field(pattern=r"^V\d{3,6}$")
    totalCents: int = Field(gt=0)
    lines: list[dict] = Field(min_length=1, max_length=200)
    callbackUrl: str


@app.post("/vendor/v1/purchase-orders")
def receive_po(body: PurchaseOrderIn, _: Key, idempotency_key: Annotated[str | None, Header()] = None):
    """Accepts a PO; the vendor acknowledges asynchronously (po.acknowledged / po.rejected webhook)."""
    if cfg.faults["vendor_down"]:
        raise ApiError(503, "VENDOR_PORTAL_DOWN", "The vendor portal is unavailable.")
    _check_webhook_url(body.callbackUrl)

    def run(db):
        ref = f"VP-{secrets.token_hex(5).upper()}"
        db.execute("INSERT INTO vendor_orders (id, po_id, number, vendor_code, total, status) VALUES (?, ?, ?, ?, ?, 'received')",
                   (ref, body.id, body.number, body.vendorCode, body.totalCents))
        kind = "po.rejected" if cfg.faults["vendor_rejects"] else "po.acknowledged"
        event = _event(kind, {"id": ref, "poId": body.id, "poNumber": body.number, "vendorReference": ref,
                              "reason": "vendor cannot supply" if kind == "po.rejected" else None})
        return {"id": ref, "status": "received"}, [lambda: emit("vendor", body.callbackUrl, event, copies=2)]

    return _idempotent("vendor_po", idempotency_key, body.model_dump(), run)


@app.get("/vendor/v1/purchase-orders/{ref}")
def get_vendor_order(ref: str, _: Key):
    row = store.one("SELECT * FROM vendor_orders WHERE id = ?", ref)
    if not row:
        raise ApiError(404, "NOT_FOUND", "No such order.")
    return row


# ------------------------------------------------------------------ document storage
OBJECT_KEY = re.compile(r"^[a-f0-9-]{36}/invoices/\d{10,16}-[\w.-]{1,100}$")
MAX_OBJECT_BYTES = 6 * 1024 * 1024


def _object_path(key: str) -> str:
    if not OBJECT_KEY.fullmatch(key):
        raise ApiError(400, "INVALID_KEY", "Object keys must be generated by the API.")
    return os.path.join(cfg.data_dir, "objects", hashlib.sha256(key.encode()).hexdigest())


@app.put("/storage/v1/objects/{key:path}")
async def put_object(key: str, request: Request, _: Key):
    if cfg.faults["storage_down"]:
        raise ApiError(503, "STORAGE_DOWN", "Document storage is unavailable.")
    path = _object_path(key)
    body = await request.body()
    if not body or len(body) > MAX_OBJECT_BYTES:
        raise ApiError(413, "OBJECT_TOO_LARGE", "Objects must be 1 byte to 6 MB.")
    tmp = f"{path}.tmp"
    with open(tmp, "wb") as fh:
        fh.write(body)
    with open(f"{path}.meta", "w", encoding="utf-8") as fh:
        json.dump({"contentType": request.headers.get("content-type", "application/octet-stream"), "size": len(body)}, fh)
    os.replace(tmp, path)  # atomic: a reader never sees half a file
    return {"key": key, "size": len(body), "sha256": hashlib.sha256(body).hexdigest()}


@app.get("/storage/v1/objects/{key:path}")
def get_object(key: str, _: Key):
    path = _object_path(key)
    if not os.path.exists(path):
        raise ApiError(404, "NOT_FOUND", "No such object.")
    with open(f"{path}.meta", encoding="utf-8") as fh:
        meta = json.load(fh)
    with open(path, "rb") as fh:
        return Response(content=fh.read(), media_type=meta["contentType"])


# ------------------------------------------------------------------ sandbox controls (tests, drills, demos)
class FaultsIn(Strict):
    vendor_down: bool | None = None
    vendor_rejects: bool | None = None
    webhooks_drop: bool | None = None
    storage_down: bool | None = None


@app.get("/_sandbox/faults")
def get_faults(_: Key):
    return cfg.faults


@app.post("/_sandbox/faults")
def set_faults(body: FaultsIn, _: Key):
    for k, v in body.model_dump().items():
        if v is not None:
            cfg.faults[k] = v
    logger.warning(f"fault injection: {cfg.faults}")
    return cfg.faults


@app.get("/_sandbox/deliveries")
def deliveries(_: Key, event_type: str | None = None, object_id: str | None = None, limit: int = 50):
    """Webhook delivery log. object_id filters by the vendor order id the event is about."""
    rows = store.all(
        "SELECT id, provider, event_id, event_type, url, attempts, last_status, delivered, created_at FROM deliveries"
        " WHERE (? IS NULL OR event_type = ?) AND (? IS NULL OR json_extract(payload, '$.data.id') = ?) ORDER BY id DESC LIMIT ?",
        event_type,
        event_type,
        object_id,
        object_id,
        min(limit, 500),
    )
    return {"data": rows}


@app.post("/_sandbox/deliveries/{delivery_id}/redeliver")
def redeliver(delivery_id: int, _: Key):
    d = store.one("SELECT * FROM deliveries WHERE id = ?", delivery_id)
    if not d:
        raise ApiError(404, "NOT_FOUND", "No such delivery.")
    emit(d["provider"], d["url"], json.loads(d["payload"]))
    return {"redelivered": d["event_id"]}
