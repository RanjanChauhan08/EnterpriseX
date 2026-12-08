"""Model-agnostic providers behind one interface: answer(question, sources, history) and plan(goal,
tools). "mock" is deterministic and offline (CI, demos, evals, outages of external models);
"openai_compatible" calls any Chat Completions-compatible endpoint configured by environment."""

from __future__ import annotations

import json
import re

import httpx
from pydantic import BaseModel, Field, ValidationError

from . import prompts
from .config import Settings
from .embed import tokens
from .errors import ApiError

ADVICE = re.compile(r"\b(should|recommend|suggest|advise|next step|what to do|reorder|improve)\b", re.I)


def count_tokens(text: str) -> int:
    return max(1, round(len(re.findall(r"\S+", text or "")) * 1.3))


class AnswerOut(BaseModel):
    answer: str = Field(max_length=4000)
    citations: list[str] = Field(default_factory=list, max_length=20)
    facts: list[dict] = Field(default_factory=list, max_length=20)
    suggestions: list[str] = Field(default_factory=list, max_length=10)


class PlanStep(BaseModel):
    tool: str
    args: dict
    reason: str = ""


class PlanOut(BaseModel):
    refused: bool = False
    message: str | None = None
    steps: list[PlanStep] = Field(default_factory=list, max_length=10)


# ------------------------------------------------------------------ deterministic mock
def mock_answer(question: str, sources: list[dict]) -> AnswerOut:
    q = set(tokens(question))
    scored = []
    for rank, s in enumerate(sources):
        title, *lines = s["text"].splitlines() or [s["title"]]
        tset = set(tokens(s["title"]))
        for line in lines or [title]:
            overlap = len(q & set(tokens(line))) * 2 + len(q & tset)
            if overlap:
                scored.append((overlap, -rank, line.strip(), s["id"], s["title"]))
    scored.sort(reverse=True)
    picked, seen = [], set()
    for _, _, line, sid, title in scored:
        if (sid, line) in seen or len(picked) >= 4:
            continue
        seen.add((sid, line))
        picked.append({"text": line, "sourceId": sid, "title": title})
    if not picked:
        return AnswerOut(answer="I could not find records you have access to that answer this question.", citations=[], facts=[], suggestions=[])
    order = list(dict.fromkeys(p["sourceId"] for p in picked))
    body = "\n".join(f"- {p['title']}: {p['text']} [{order.index(p['sourceId']) + 1}]" for p in picked)
    suggestions = []
    if ADVICE.search(question):
        suggestions.append("Suggestion (generated, not verified): review the cited records and, if a change is needed, make it through the normal ERP workflow so it goes through approval.")
    return AnswerOut(answer=f"Here is what the records show:\n{body}", citations=order, facts=[{"text": p["text"], "sourceId": p["sourceId"]} for p in picked], suggestions=suggestions)


def _num(pattern: str, text: str, default: int) -> int:
    m = re.search(pattern, text, re.I)
    return int(m.group(1)) if m else default


def mock_plan(goal: str, tools: list[dict], max_steps: int) -> PlanOut:
    have = {t["name"] for t in tools}
    g = goal.lower()
    steps: list[PlanStep] = []

    def need(name: str) -> bool:
        return name in have

    if re.search(r"\b(reorder|restock|low stock|running low|replenish)\b", g):
        if not need("low_stock_items"):
            return PlanOut(refused=True, message="You do not have access to stock levels.")
        wh = re.search(r"\b(w[a-z]{3}\d)\b", g)
        steps.append(PlanStep(tool="low_stock_items", args={"warehouseCode": wh.group(1).upper()} if wh else {}, reason="Find items at or below reorder level"))
        if re.search(r"\b(draft|order|po|purchase)\b", g) and need("draft_purchase_order"):
            dept = re.search(r"\b(it|ops)\b", g)
            steps.append(
                PlanStep(
                    tool="draft_purchase_order",
                    args={
                        "vendorCode": "$steps.0.0.last_vendor",
                        "warehouseCode": "$steps.0.0.warehouse",
                        "departmentCode": dept.group(1).upper() if dept else "IT",
                        "lines": [{"sku": "$steps.0.0.sku", "qty": _num(r"(\d+)\s*(units|pcs|qty|nos)", g, 10), "unitPriceCents": "$steps.0.0.last_price_cents"}],
                    },
                    reason="Draft a purchase order for the first low-stock item from its last vendor (needs your approval)",
                )
            )
            if re.search(r"\b(submit|send for approval)\b", g) and need("submit_purchase_order"):
                steps.append(PlanStep(tool="submit_purchase_order", args={"poId": "$steps.1.id"}, reason="Submit the draft for the normal approval chain (needs your approval)"))
    elif m := re.search(r"\bpo-\d{6}\b", g):
        if not need("get_purchase_order"):
            return PlanOut(refused=True, message="You do not have access to purchase orders.")
        steps.append(PlanStep(tool="get_purchase_order", args={"number": m.group(0).upper()}, reason="Look up the purchase order"))
    elif re.search(r"\b(invoice|invoices|payable|payables|due)\b", g):
        if not need("list_open_invoices"):
            return PlanOut(refused=True, message="You do not have access to vendor invoices.")
        steps.append(PlanStep(tool="list_open_invoices", args={}, reason="List open vendor invoices"))
    elif re.search(r"\b(vendor|supplier)s?\b", g):
        if not need("search_vendors"):
            return PlanOut(refused=True, message="You do not have access to vendors.")
        q = re.search(r"[\"']([^\"']{1,60})[\"']", goal)
        word = q.group(1) if q else (re.findall(r"[A-Za-z]{3,}", goal) or ["a"])[-1]
        steps.append(PlanStep(tool="search_vendors", args={"query": word}, reason="Search vendors"))
    else:
        return PlanOut(refused=True, message="I can look up vendors, purchase orders, open invoices and low stock, and draft or submit purchase orders.")
    return PlanOut(steps=steps[:max_steps])


# ------------------------------------------------------------------ OpenAI-compatible
def _chat(settings: Settings, system: str, user: str) -> tuple[str, dict]:
    try:
        r = httpx.post(
            f"{settings.base_url}/chat/completions",
            headers={"Authorization": f"Bearer {settings.api_key}"},
            json={"model": settings.model, "temperature": 0, "max_tokens": settings.max_output_tokens, "response_format": {"type": "json_object"}, "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]},
            timeout=settings.timeout_s,
        )
        r.raise_for_status()
        data = r.json()
        return data["choices"][0]["message"]["content"], data.get("usage", {})
    except (httpx.HTTPError, KeyError, ValueError) as exc:
        raise ApiError(502, "MODEL_UNAVAILABLE", "The language model did not answer.") from exc


def remote_answer(settings: Settings, question: str, sources: list[dict], history: list[dict]) -> tuple[AnswerOut, dict]:
    p = prompts.load("assistant")
    blocks = "\n".join(f'<source id="{s["id"]}" title="{s["title"]}">\n{s["text"]}\n</source>' for s in sources)
    hist = "\n".join(f"Earlier Q: {h.get('question', '')}\nEarlier A: {h.get('answer', '')}" for h in history[-4:])
    content, usage = _chat(settings, p["system"], f"{hist}\n\n{blocks}\n\nQuestion: {question}\nReturn JSON with answer, citations, facts, suggestions.")
    try:
        return AnswerOut.model_validate(json.loads(content)), usage
    except (ValueError, ValidationError) as exc:
        raise ApiError(502, "MODEL_OUTPUT_INVALID", "The language model returned an invalid answer.") from exc


def remote_plan(settings: Settings, goal: str, tools: list[dict], max_steps: int) -> tuple[PlanOut, dict]:
    p = prompts.load("planner")
    content, usage = _chat(settings, p["system"], json.dumps({"goal": goal, "maxSteps": max_steps, "tools": tools}))
    try:
        return PlanOut.model_validate(json.loads(content)), usage
    except (ValueError, ValidationError) as exc:
        raise ApiError(502, "MODEL_OUTPUT_INVALID", "The language model returned an invalid plan.") from exc
