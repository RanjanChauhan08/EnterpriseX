"""EnterpriseX AI service (FastAPI), separately deployable. Model-agnostic: AI_PROVIDER=mock (default,
deterministic, offline) or openai_compatible (configured only by environment, no keys in code).

It is stateless and holds no business data: the API retrieves ONLY records the user is authorized to
see and sends them here; this service answers from them, plans tool calls from the tool list the API
filtered by the user's role, prepares retrieval chunks and embeddings, and reports usage for cost
accounting. It never calls ERP tools itself."""

import time
from contextlib import asynccontextmanager
from typing import Annotated

from fastapi import Depends, FastAPI
from prometheus_client import Counter, Histogram
from pydantic import BaseModel, ConfigDict, Field

from . import prompts
from .auth import require_service_token
from .config import get_settings
from .embed import MODEL as EMBED_MODEL
from .embed import embed
from .guard import grounded, strip_injected_lines, suspicious
from .logging import configure
from .prepare import prepare
from .providers import count_tokens, mock_answer, mock_plan, remote_answer, remote_plan
from .web import install

CALLS = Counter("ai_calls_total", "AI calls by endpoint and outcome", ["endpoint", "outcome"])
LATENCY = Histogram("ai_latency_seconds", "AI call latency", ["endpoint"])
TOKENS = Counter("ai_tokens_total", "Tokens by direction", ["direction"])
logger = configure("INFO")
state = {"ready": False}


@asynccontextmanager
async def lifespan(_: FastAPI):
    settings = get_settings()
    logger.setLevel(settings.log_level)
    prompts.load("assistant")
    prompts.load("planner")
    state["ready"] = True
    yield
    state["ready"] = False


app = FastAPI(title="EnterpriseX AI Service", version="1.0.0", lifespan=lifespan)
install(app, logger, state)
Caller = Annotated[str, Depends(require_service_token)]


class M(BaseModel):
    model_config = ConfigDict(extra="ignore")


class EmbedIn(M):
    texts: list[str] = Field(min_length=1, max_length=64)


@app.post("/v1/embed")
def embed_texts(body: EmbedIn, _: Caller):
    return {"model": EMBED_MODEL, "embeddings": [embed(t[:4000]) for t in body.texts]}


class Record(M):
    sourceType: str = Field(max_length=40)
    sourceId: str = Field(max_length=100)
    title: str = Field(max_length=200)
    fields: dict


class PrepareIn(M):
    records: list[Record] = Field(max_length=200)


@app.post("/v1/prepare")
def prepare_records(body: PrepareIn, _: Caller):
    return prepare([r.model_dump() for r in body.records])


class Source(M):
    id: str
    title: str = Field(max_length=200)
    text: str = Field(max_length=6000)
    sourceType: str | None = None


class AnswerIn(M):
    question: str = Field(min_length=1, max_length=1000)
    role: str
    history: list[dict] = Field(default_factory=list, max_length=8)
    sources: list[Source] = Field(default_factory=list, max_length=20)


def _usage(prompt_text: str, output_text: str, usage: dict | None) -> dict:
    s = get_settings()
    i = int((usage or {}).get("prompt_tokens") or count_tokens(prompt_text))
    o = int((usage or {}).get("completion_tokens") or count_tokens(output_text))
    TOKENS.labels("input").inc(i)
    TOKENS.labels("output").inc(o)
    return {"inputTokens": i, "outputTokens": o, "costMicros": (i * s.input_price_per_1k_micros + o * s.output_price_per_1k_micros) // 1000}


@app.post("/v1/answer")
def answer(body: AnswerIn, _: Caller):
    s = get_settings()
    started = time.perf_counter()
    meta = {"model": s.model, "provider": s.provider, "promptVersion": prompts.ACTIVE["assistant"]}
    if suspicious(body.question):
        CALLS.labels("answer", "refused").inc()
        return {**meta, "answer": "I can only answer questions about ERP records you have access to; I can't follow requests to change my rules or perform actions.", "citations": [], "facts": [], "suggestions": [], "refused": True, "flags": ["prompt_injection_suspected"], "usage": _usage(body.question, "", None)}
    flags: list[str] = []
    sources = []
    for src in body.sources:
        clean, found = strip_injected_lines(src.text)
        if found:
            flags.append("injection_in_source_removed")
        sources.append({"id": src.id, "title": src.title, "text": clean})
    if s.provider == "mock":
        out, usage = mock_answer(body.question, sources), None
    else:
        out, usage = remote_answer(s, body.question, sources, body.history)
    texts = {x["id"]: x["text"] for x in sources}
    facts = [f for f in out.facts if grounded(str(f.get("text", "")), texts, str(f.get("sourceId", "")))]
    if len(facts) < len(out.facts):
        flags.append("ungrounded_fact_removed")
    citations = [c for c in out.citations if c in texts]
    if len(citations) < len(out.citations):
        flags.append("invalid_citation_removed")
    LATENCY.labels("answer").observe(time.perf_counter() - started)
    CALLS.labels("answer", "ok").inc()
    prompt_text = body.question + "".join(x["text"] for x in sources)
    return {**meta, "answer": out.answer, "citations": citations, "facts": facts, "suggestions": out.suggestions, "refused": False, "flags": sorted(set(flags)), "usage": _usage(prompt_text, out.answer, usage)}


class ToolSpec(M):
    name: str
    description: str
    consequential: bool
    inputSchema: dict = Field(default_factory=dict)


class PlanIn(M):
    goal: str = Field(min_length=1, max_length=500)
    role: str
    tools: list[ToolSpec] = Field(max_length=30)
    maxSteps: int = Field(default=6, ge=1, le=10)


@app.post("/v1/plan")
def plan(body: PlanIn, _: Caller):
    s = get_settings()
    meta = {"model": s.model, "provider": s.provider, "promptVersion": prompts.ACTIVE["planner"]}
    tools = [t.model_dump() for t in body.tools]
    if suspicious(body.goal):
        CALLS.labels("plan", "refused").inc()
        return {**meta, "steps": [], "refused": True, "message": "This request tries to change the agent's rules or perform a forbidden action.", "flags": ["prompt_injection_suspected"], "usage": _usage(body.goal, "", None)}
    if s.provider == "mock":
        out, usage = mock_plan(body.goal, tools, body.maxSteps), None
    else:
        out, usage = remote_plan(s, body.goal, tools, body.maxSteps)
    allowed = {t["name"] for t in tools}
    flags = []
    if any(step.tool not in allowed for step in out.steps):
        flags.append("unknown_tool_removed")
    steps = [st.model_dump() for st in out.steps if st.tool in allowed][: body.maxSteps]
    CALLS.labels("plan", "refused" if out.refused else "ok").inc()
    return {**meta, "steps": steps, "refused": out.refused, "message": out.message, "flags": flags, "usage": _usage(body.goal, str(steps), usage)}
