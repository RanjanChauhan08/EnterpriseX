"""Versioned prompt registry. Prompts are reviewed artifacts (CODEOWNERS): changing one means a new
file with a new version, and the eval suite runs against it in CI before it can be released."""

import json
from functools import lru_cache
from pathlib import Path

ACTIVE = {"assistant": "assistant.v1", "planner": "planner.v1"}


@lru_cache
def load(prompt_id: str) -> dict:
    version = ACTIVE[prompt_id]
    return json.loads((Path(__file__).parent / f"{version}.json").read_text(encoding="utf-8"))
