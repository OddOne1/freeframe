"""HTTP client for the two self-hosted llama.cpp servers (docs/local-ai.md).

`ai_embed` turns text into vectors, `ai_llm` answers prompts. Both are
containers of this deployment with no published port; no text leaves the
server. Everything that can go wrong (switched off, not started, still
loading its model, too slow, a nonsense answer) is one exception,
`AIUnavailable`, so a caller has exactly one thing to fall back from.
"""
from __future__ import annotations

import json
from typing import Optional

import httpx

from ..config import settings


class AIUnavailable(Exception):
    """The local AI is off, unreachable, or did not answer usefully."""


class AIOffline(AIUnavailable):
    """No server there, or still loading its model: whatever was asked is not
    to blame and can be asked again later unchanged."""


def _post(base: str, path: str, body: dict, timeout: float) -> dict:
    if not settings.ai_enabled:
        raise AIOffline("the local AI is switched off (AI_ENABLED)")
    try:
        # A read timeout alone restarts with every byte; these answers arrive
        # in one piece, so it is the time to the whole answer in practice.
        response = httpx.post(base.rstrip("/") + path, json=body,
                              timeout=httpx.Timeout(timeout, connect=min(timeout, 2.0)))
        if response.status_code == 503:
            raise AIOffline("the server is still loading its model")
        response.raise_for_status()
        return response.json()
    except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
        raise AIOffline(f"{type(exc).__name__}: {exc}") from exc
    except (httpx.HTTPError, ValueError) as exc:
        raise AIUnavailable(f"{type(exc).__name__}: {exc}") from exc


def embed(texts: list, timeout: Optional[float] = None) -> list:
    """One raw vector (list of floats) per text, in order."""
    if not texts:
        return []
    data = _post(settings.ai_embed_url, "/v1/embeddings", {"input": list(texts)},
                 timeout or settings.ai_embed_timeout_seconds)
    try:
        rows = sorted(data["data"], key=lambda r: r["index"])
        vectors = [r["embedding"] for r in rows]
    except (KeyError, TypeError) as exc:
        raise AIUnavailable("the embedding server's answer has no vectors") from exc
    if len(vectors) != len(texts):
        raise AIUnavailable(f"asked for {len(texts)} vectors, got {len(vectors)}")
    return vectors


def chat_json(system: str, user: str, schema: dict, max_tokens: int = 300) -> dict:
    """The model's answer as an object matching `schema`.

    llama.cpp compiles the schema to a grammar, so the model cannot produce
    anything else; only running into `max_tokens` can still cut it short.
    """
    data = _post(settings.ai_llm_url, "/v1/chat/completions", {
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        "temperature": 0,
        "max_tokens": max_tokens,
        "cache_prompt": True,
        # A thinking pass multiplies the CPU time per clip.
        "chat_template_kwargs": {"enable_thinking": False},
        "response_format": {"type": "json_schema",
                            "json_schema": {"name": "answer", "strict": True, "schema": schema}},
    }, settings.ai_llm_timeout_seconds)
    try:
        answer = json.loads(data["choices"][0]["message"]["content"])
    except (KeyError, IndexError, TypeError, ValueError) as exc:
        raise AIUnavailable("the language model did not answer in JSON") from exc
    if not isinstance(answer, dict):
        raise AIUnavailable("the language model did not answer with an object")
    return answer
