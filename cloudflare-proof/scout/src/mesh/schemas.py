"""Pydantic contracts between agents — see ARCHITECTURE.md Section 8.
If validation fails, the A2A task fails. Agents never pass free-form
LLM text as their contract.
"""
from datetime import date, datetime
from typing import Literal
from pydantic import BaseModel, Field

# Single build stamp for every Python Worker (P2-15): agent_app
# /health and the orchestrator deep-health read this, never a
# literal. Bump here only.
BUILD = "20261219a"
SCHEMA_VERSION = 1

class SourceRef(BaseModel):
    url: str
    publisher: str
    retrieved_at: datetime
    excerpt: str | None = None

class Fact(BaseModel):
    id: str
    metric: str
    value: float
    unit: str = "USD_B"
    period: str
    source: SourceRef
    verified: bool = False

class EvidencePack(BaseModel):
    ticker: str
    company_name: str
    quarter_label: str
    quarter_end: date
    report_date: datetime
    status: Literal["REPORTED", "NOT_REPORTED_YET", "UPSTREAM_ERROR"]
    facts: list[Fact] = []
    guidance_verbatim: list[str] = []
    consensus: dict | None = None
    price_reaction: dict | None = None
    transcript: dict | None = None
    missing: list[str] = []

class Claim(BaseModel):
    text: str
    value: float | None = None
    derivation: str
    evidence_ids: list[str]
    # Additive structured identity (staging-2210 A15): all
    # optional, default None, so existing producers/consumers
    # are unaffected. basis e.g. "GAAP"/"adjusted"; direction
    # e.g. "up"/"down"/"flat".
    metric_id: str | None = None
    kind: str | None = None
    unit: str | None = None
    period: str | None = None
    basis: str | None = None
    direction: str | None = None

class Analysis(BaseModel):
    ticker: str
    quarter_label: str
    verdict_draft: str
    claims: list[Claim] = []
    beat_miss: list[dict] = []
    drivers: list[str] = []
    risks_and_watch: list[str] = []

class Critique(BaseModel):
    verdict: Literal["PASS", "FAIL"]
    issues: list[dict] = []
    rechecked_facts: list[str] = []

class Briefing(BaseModel):
    ticker: str
    quarter_label: str
    verdict: str
    table: list[dict] = []
    drivers: list[str] = []
    market_reaction: str = ""
    guidance_and_watch: list[str] = []
    sources: list[SourceRef] = []
    story: str = ""
    story_model: str = ""
    story_tokens_in: int | None = None
    story_tokens_out: int | None = None
    story_latency_s: float | None = None
    transcript_url: str = ""
    transcript_excerpt: str = ""
    quarter_end: str = ""
    fine_print: list[dict] = []
    kpis: list[dict] = []
    kpi_source_url: str = ""
    diagram: dict | None = None
    # Batch 42: the KPI chain's debug dict (fetched_chars,
    # settled_on, replies, errors, diagram) rides the briefing
    # so a full run's KPI outcome is diagnosable from the stream
    # event alone — no dashboard log read needed. Not rendered.
    kpi_debug: dict = {}
    # Additive (staging-2210 A15): claims withheld by Critic
    # prune-repair; 0 when nothing was withheld. Previously
    # only injected as an extra key by _emit_withheld.
    withheld_count: int = 0
    # Additive (staging-2235): structured withheld disclosure
    # [{text, reasons}] from Critic prune-repair; [] when none.
    withheld: list[dict] = []
    # Additive (staging-2235): publish-after-Critic partial
    # briefings carry partial=True + pending step names; the
    # final briefing is partial=False, pending=[].
    partial: bool = False
    pending: list[str] = []
    disclaimer: str = "Informational only. Not investment advice."
    trace_id: str
    # Additive provenance (P2-16): optional so briefings stored
    # by older builds still validate on resume/replay.
    schema_version: int | None = None
    generated_at: str | None = None
    build: str | None = None
