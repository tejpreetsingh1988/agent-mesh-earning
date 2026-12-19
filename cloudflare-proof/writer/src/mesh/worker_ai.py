"""Workers AI as a story source for the Writer Worker — no key, no HTTP.

Why this module exists: the OpenRouter free-model chain is the
weakest link in the live app. On Nov 2, 2026, briefings kept
landing on the deterministic story because all three free models
failed in the same run — Nemotron returning 0 chars, Gemma HTTP
429, Cohere too short to pass validation — while the same code
produced real LLM stories on other runs. That is free-tier
variance, not a configuration problem: the key reaches the
Writer (the failure strings name the models), the models just
do not answer reliably.

Workers AI changes the failure mode. It is a binding, not an
API key: the Worker declares `"ai": {"binding": "AI"}` in its
wrangler config and calls `env.AI.run(model, payload)` — no
secret to store, no third-party rate limit, no key lottery.
The binding is read from the Worker env object the same way
mesh/worker_env.py reads secrets (see ai_binding there), so
locally — where the `workers` module does not exist — this
whole path is simply absent and the OpenRouter chain runs
unchanged.

Model choice (Nov 20, 2026 — reverted to Llama 3.3 after
gemma failed live): `@cf/meta/llama-3.3-70b-instruct-fp8-fast`,
verified against the current catalog
(developers.cloudflare.com/workers-ai/models/llama-3.3-70b-instruct-fp8-fast/;
context window 24,000 tokens). It is NOT one of the seven
frontier models that require a paid billing method (Kimi
K2.6/K2.7, GLM 5.2/5.3/5.3-flash, DeepSeek V4 Flash/Pro). At
$0.293/M input and $2.253/M output tokens it runs ~26,668 /
204,805 neurons per 1M tokens — roughly ~1,080 neurons per full
briefing (story + KPI + fine-print legs), so ~9 briefings/day
on the free 10,000-neuron allowance. Slow but PROVEN: on Nov 20
it returned a real Workers AI story (BROS, story leg 201.7s,
briefing emitted). Gemma-4-26b-a4b-it, tried the same day,
returned 0 chars on the story leg in two consecutive live GOOGL
runs (and the gateway Nemotron leg returned 0 chars too), the
Writer burned 278–288s on fallbacks, and no briefing was emitted
either time — so gemma is out until its empty replies are
explained. Open question for any future gemma retry: whether
gemma returns a response shape _extract_text does not handle
(e.g. {"result": "<string>"}); the extractor currently only
handles string / dict-"response" / result.response /
.response-attr shapes, which is what Llama returns. Same code,
only the model name changes.

Model-ID churn, learned Nov 2, 2026: the first choice,
`@cf/meta/llama-3.1-8b-instruct` (no -fp8 suffix), returned
AiError 5028 live — deprecated on 2026-05-30 — even though
older write-ups still cite it. The FP8-quantized variant is
the live catalog entry as of Nov 2, 2026. Model IDs are
therefore verified against the current catalog
(developers.cloudflare.com/workers-ai/models) and by a live
proof briefing, never from memory or older articles.

Failure contract, stated plainly: a Workers AI failure — a
missing binding, a raised exception, a validation failure —
never breaks the briefing. build_story_async records it and
falls through to the OpenRouter chain, then to the
deterministic story, exactly as an OpenRouter failure does
today. The story_model label says which source actually
wrote the story, so a briefing never pretends a Workers AI
story happened when it did not.
"""

import time

WORKERS_AI_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast"
# Central writer latency constants (staging-2210 A2/A3): one
# place for the per-leg model timeout and per-step budgets so
# story/KPI/fine-print cannot drift apart. agent_app health
# mirrors these as literals (this module is writer-only).
MODEL_LEG_TIMEOUT_S = 25
WORKERS_AI_TIMEOUT_S = MODEL_LEG_TIMEOUT_S
WRITER_STEP_BUDGETS_S = {"story": 45, "kpi": 40, "fineprint": 30}
WRITER_GLOBAL_DEADLINE_S = 120
# Per-step output caps (A6).
STORY_MAX_TOKENS = 400
KPI_MAX_TOKENS = 700
DIAGRAM_MAX_TOKENS = 500
FINEPRINT_MAX_TOKENS = 600


def _extract_text(raw) -> str:
    """Pull the generated text out of a Workers AI response,
    whatever shape it arrives in: a plain string, a dict with
    "response", a dict with result.response, or an object with
    a .response attribute. Anything else yields "" — and an
    empty story fails validation downstream, which is the
    correct outcome for an empty model reply."""
    if raw is None:
        return ""
    if isinstance(raw, str):
        return raw
    if isinstance(raw, dict):
        text = raw.get("response")
        if isinstance(text, str):
            return text
        result = raw.get("result")
        if isinstance(result, dict) and isinstance(result.get("response"), str):
            return result["response"]
        return ""
    text = getattr(raw, "response", None)
    return text if isinstance(text, str) else ""


def _extract_usage(raw):
    if isinstance(raw, dict):
        usage = raw.get("usage")
        if isinstance(usage, dict):
            return usage.get("prompt_tokens"), usage.get("completion_tokens")
    return None, None


async def call_workers_ai(ai, model: str, system: str, user: str,
                          max_tokens: int = STORY_MAX_TOKENS) -> dict:
    """One Workers AI chat call, in the same result shape as
    story_async._call_openrouter_async (text, model, tokens_in,
    tokens_out, latency_s) so build_story_async can try it first
    and fall through to OpenRouter unchanged on failure.

    `ai` is the Workers AI binding (env.AI): an object with an
    async .run(model, payload). Llama instruct models take a
    messages payload. Any exception propagates to the caller,
    which records it and moves on.
    """
    started = time.monotonic()
    payload = {
        "messages": [{"role": "system", "content": system},
                     {"role": "user", "content": user}],
        "temperature": 0.2,
        "max_tokens": max_tokens,
    }
    raw = await ai.run(model, payload)
    tokens_in, tokens_out = _extract_usage(raw)
    return {"text": _extract_text(raw), "model": model,
            "tokens_in": tokens_in, "tokens_out": tokens_out,
            "latency_s": round(time.monotonic() - started, 1)}
