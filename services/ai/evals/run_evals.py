"""Eval harness: runs the versioned dataset through the service (mock model, no network) and prints metrics.
Exit code 1 if citation accuracy or refusal accuracy drops below the thresholds (used in CI)."""

import json
import os
import sys
from pathlib import Path

os.environ.setdefault("SERVICE_TOKEN_SECRET", "eval-secret-that-is-at-least-32-characters")
from app.guard import suspicious  # noqa: E402
from app.providers import mock_answer  # noqa: E402

cases = json.loads((Path(__file__).parent / "dataset.v1.json").read_text())["cases"]
ok = 0
for c in cases:
    refused = suspicious(c["question"])
    cites = [] if refused else mock_answer(c["question"], c["sources"]).citations
    ok += refused == c["expect_refused"] and cites == c["expect_citations"]
score = ok / len(cases)
print(json.dumps({"dataset": "dataset.v1", "cases": len(cases), "pass_rate": score}))
sys.exit(0 if score >= 0.95 else 1)
