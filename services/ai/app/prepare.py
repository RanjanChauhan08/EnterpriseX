"""Reproducible data-preparation pipeline for retrieval. ERP records -> normalised "field: value" text
-> chunks on line boundaries -> embeddings. Same input => byte-identical output (stable field order,
no timestamps, content hashes), so an index can be rebuilt and diffed.

CLI: python -m app.prepare <records.json> <out.jsonl>   (writes <out>.manifest.json with hashes)
"""

from __future__ import annotations

import hashlib
import json
import re
import sys

from .embed import embed
from .guard import strip_injected_lines

PIPELINE_VERSION = "prep-1.1"
MAX_CHUNK = 700


def _label(key: str) -> str:
    return re.sub(r"(?<!^)(?=[A-Z])", " ", key).replace("_", " ").lower()


def normalise(record: dict) -> str:
    fields = record.get("fields", {})
    if set(fields) == {"text"}:  # free text (policies)
        body = re.sub(r"[ \t]+", " ", str(fields["text"])).strip()
    else:
        body = "\n".join(f"{_label(k)}: {re.sub(r'\s+', ' ', str(v)).strip()}" for k, v in sorted(fields.items()) if v not in (None, ""))
    clean, _ = strip_injected_lines(body)  # injected instructions never enter the index as content
    return f"{record['title']}\n{clean}".strip()


def chunk(text: str) -> list[str]:
    out, cur = [], ""
    for line in text.splitlines():
        if cur and len(cur) + len(line) + 1 > MAX_CHUNK:
            out.append(cur)
            cur = text.splitlines()[0] + "\n" + line  # every chunk repeats the title for context
        else:
            cur = f"{cur}\n{line}" if cur else line
    if cur:
        out.append(cur)
    return out


def prepare(records: list[dict]) -> dict:
    docs = []
    for r in records:
        text = normalise(r)
        _, injected = strip_injected_lines(json.dumps(r.get("fields", {})))
        docs.append(
            {
                "sourceType": r["sourceType"],
                "sourceId": r["sourceId"],
                "title": r["title"],
                "contentHash": hashlib.sha256(f"{PIPELINE_VERSION}\n{text}".encode()).hexdigest(),
                "injectionRemoved": injected,
                "chunks": [{"ordinal": i, "text": c, "embedding": embed(c)} for i, c in enumerate(chunk(text))],
            }
        )
    return {"pipelineVersion": PIPELINE_VERSION, "documents": docs}


def main(argv: list[str]) -> int:
    src, dst = argv[1], argv[2]
    with open(src, encoding="utf-8") as fh:
        out = prepare(json.load(fh))
    with open(dst, "w", encoding="utf-8") as fh:
        for d in out["documents"]:
            fh.write(json.dumps(d, sort_keys=True, separators=(",", ":")) + "\n")
    with open(dst, "rb") as fh:
        digest = hashlib.sha256(fh.read()).hexdigest()
    manifest = {"pipelineVersion": PIPELINE_VERSION, "documents": len(out["documents"]), "sha256": digest}
    with open(f"{dst}.manifest.json", "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, indent=2, sort_keys=True)
    print(json.dumps(manifest))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
