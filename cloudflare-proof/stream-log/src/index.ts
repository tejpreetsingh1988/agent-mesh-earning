/**
 * Stream resume log for the Agent Mesh Earnings site (Batch 31).
 *
 * The Orchestrator Worker's SSE stream is not resumable by itself:
 * when the browser's connection breaks, the pipeline task is
 * cancelled and the run dies. So the Orchestrator stores, per
 * run_id, (a) a stage checkpoint — the Scout pack, Analyst
 * analysis, Critic PASS critique, or final briefing, whichever
 * stage finished last — and (b) every stream event in order.
 * A later ?resume_run_id= request replays the stored events,
 * then runs only the unfinished stages under the same run_id.
 *
 * POST /checkpoint {run_id, ticker, quarter, stage, pack?,
 *   analysis?, critique?, briefing?} upserts the run row; only
 *   the fields present in the body overwrite stored ones, so a
 *   later stage never wipes an earlier stage's output. stage is
 *   one of started/scout/analyst/critic/done.
 * POST /event {run_id, seq, event} appends one event; (run_id,
 *   seq) is the primary key, so a replayed or retried POST is a
 *   no-op instead of a duplicate.
 * GET /resume?run_id=X returns {run, events} or 404 when the
 *   run never started (no checkpoint row). run carries the
 *   stored stage outputs parsed back to JSON.
 * GET /stats counts runs and events.
 * POST /briefing-cache {key, ticker, quarter, briefing,
 *   stored_at} upserts a completed briefing (20261219c server
 *   cache); GET /briefing-cache?key=X returns {briefing,
 *   stored_at} or 404. Freshness/TTL is the Orchestrator's call
 *   (mesh/run_cache.py); rows older than 31 days are pruned.
 *
 * Retention: every checkpoint POST also deletes runs (and
 * their events) not updated in 7 days. A resume happens minutes
 * after a break; a week of history is generous, and the tables
 * must not grow unbounded on the free D1 tier.
 *
 * Privacy, deliberate: rows store ONLY the briefing pipeline's
 * own outputs (packs, analyses, critiques, briefings, events).
 * No IP, no user agent, no fingerprint. The endpoints are
 * public by design (the Orchestrator Worker calls them
 * server-side), so validation caps shape, not intent: run_id
 * is a random uuid, unguessable, and the data is public
 * briefing data anyway.
 */

interface D1Statement {
	bind(...args: unknown[]): D1Statement;
	run(): Promise<unknown>;
	all(): Promise<{ results: Record<string, unknown>[] }>;
}

interface D1Database {
	prepare(sql: string): D1Statement;
}

interface Env {
	DB: D1Database;
}

const BUILD = "20261219c";
const MAX_RUN_ID = 64;
const MAX_SEQ = 10000;
const MAX_TICKER = 12;
const MAX_QUARTER = 40;
const STAGES = ["started", "scout", "analyst", "critic", "done"];
const MAX_EVENT_CHARS = 500000;
const MAX_FIELD_CHARS = 2000000;

const CORS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "POST, GET, OPTIONS",
	"Access-Control-Allow-Headers": "Content-Type",
};

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json", ...CORS },
	});
}

async function ensureTables(env: Env): Promise<void> {
	await env.DB.prepare(
		`CREATE TABLE IF NOT EXISTS stream_runs (
			run_id TEXT PRIMARY KEY, ticker TEXT, quarter TEXT,
			stage TEXT, pack TEXT, analysis TEXT, critique TEXT,
			briefing TEXT, updated_at TEXT DEFAULT (datetime('now')))`
	).run();
	await env.DB.prepare(
		`CREATE TABLE IF NOT EXISTS stream_events (
			run_id TEXT, seq INTEGER, event TEXT,
			PRIMARY KEY (run_id, seq))`
	).run();
	// P1-7 run telemetry: one row per finished run, whitelisted
	// fields only (no IP, no query text, no briefing content).
	await env.DB.prepare(
		`CREATE TABLE IF NOT EXISTS run_telemetry (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			run_id TEXT, ticker TEXT, stage TEXT,
			durations_ms TEXT, withheld_count INTEGER,
			story_model_class TEXT, error_code TEXT, build TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')))`
	).run();
	// 20261219c: durable server briefing cache, keyed
	// ticker|canonical-quarter by the Orchestrator.
	await env.DB.prepare(
		`CREATE TABLE IF NOT EXISTS briefing_cache (
			cache_key TEXT PRIMARY KEY, ticker TEXT, quarter TEXT,
			briefing TEXT, stored_at REAL,
			updated_at TEXT DEFAULT (datetime('now')))`
	).run();
	// P2-17: prune/resume lookups by age must not table-scan.
	await env.DB.prepare(
		`CREATE INDEX IF NOT EXISTS idx_stream_runs_updated
			ON stream_runs (updated_at)`
	).run();
	await env.DB.prepare(
		`CREATE INDEX IF NOT EXISTS idx_run_telemetry_created
			ON run_telemetry (created_at)`
	).run();
}

async function pruneOld(env: Env): Promise<void> {
	// Telemetry retention: 90 days is plenty for run stats.
	// Briefing cache: longest TTL is 30d (explicit quarter).
	await env.DB.prepare(
		`DELETE FROM briefing_cache
			WHERE updated_at < datetime('now', '-31 days')`
	).run();
	await env.DB.prepare(
		`DELETE FROM run_telemetry
			WHERE created_at < datetime('now', '-90 days')`
	).run();
	await env.DB.prepare(
		`DELETE FROM stream_events WHERE run_id IN (
			SELECT run_id FROM stream_runs
			WHERE updated_at < datetime('now', '-7 days'))`
	).run();
	await env.DB.prepare(
		`DELETE FROM stream_runs
			WHERE updated_at < datetime('now', '-7 days')`
	).run();
}

function asText(value: unknown, max: number): string | null {
	if (typeof value !== "string" || value.length === 0 || value.length > max) return null;
	return value;
}

function asJsonText(value: unknown, max: number): string | null {
	// Checkpoint fields arrive as objects; store them stringified.
	// A string is accepted as-is (the Orchestrator sends objects).
	if (value === undefined || value === null) return null;
	const text = typeof value === "string" ? value : JSON.stringify(value);
	if (text.length > max) return null;
	return text;
}

function parseJson(text: unknown): unknown {
	if (typeof text !== "string") return null;
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		if (request.method === "OPTIONS") {
			return new Response(null, { headers: CORS });
		}
		try {
			if (request.method === "POST" && url.pathname === "/checkpoint") {
				const body = (await request.json()) as Record<string, unknown>;
				const runId = asText(body.run_id, MAX_RUN_ID);
				const ticker = asText(body.ticker, MAX_TICKER);
				const quarter = body.quarter === "" ? "" : asText(body.quarter, MAX_QUARTER);
				const stage = typeof body.stage === "string" && STAGES.includes(body.stage)
					? body.stage : null;
				if (!runId || !ticker || quarter === null || !stage) {
					return json({ error: "run_id, ticker, quarter, and a valid stage are required" }, 400);
				}
				const pack = asJsonText(body.pack, MAX_FIELD_CHARS);
				const analysis = asJsonText(body.analysis, MAX_FIELD_CHARS);
				const critique = asJsonText(body.critique, MAX_FIELD_CHARS);
				const briefing = asJsonText(body.briefing, MAX_FIELD_CHARS);
				if ((body.pack !== undefined && pack === null)
					|| (body.analysis !== undefined && analysis === null)
					|| (body.critique !== undefined && critique === null)
					|| (body.briefing !== undefined && briefing === null)) {
					return json({ error: "a checkpoint field exceeds the size cap" }, 400);
				}
				await ensureTables(env);
				// COALESCE keeps the stored value when the body
				// omits that field, so stages accumulate.
				// Monotonic stage guard (P0-4a): a late/retried
				// checkpoint from an earlier stage must never
				// regress the stored stage (done stays done).
				// Rank: started<scout<analyst<critic<done; unknown
				// stored stage ranks -1 so any valid stage wins.
				await env.DB.prepare(
					`INSERT INTO stream_runs
						(run_id, ticker, quarter, stage, pack, analysis, critique, briefing)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?)
						ON CONFLICT(run_id) DO UPDATE SET
						ticker = excluded.ticker, quarter = excluded.quarter,
						stage = CASE
							WHEN (CASE excluded.stage
								WHEN 'started' THEN 0 WHEN 'scout' THEN 1
								WHEN 'analyst' THEN 2 WHEN 'critic' THEN 3
								WHEN 'done' THEN 4 ELSE -1 END)
							>= (CASE stream_runs.stage
								WHEN 'started' THEN 0 WHEN 'scout' THEN 1
								WHEN 'analyst' THEN 2 WHEN 'critic' THEN 3
								WHEN 'done' THEN 4 ELSE -1 END)
							THEN excluded.stage ELSE stream_runs.stage END,
						pack = COALESCE(excluded.pack, stream_runs.pack),
						analysis = COALESCE(excluded.analysis, stream_runs.analysis),
						critique = COALESCE(excluded.critique, stream_runs.critique),
						briefing = COALESCE(excluded.briefing, stream_runs.briefing),
						updated_at = datetime('now')`
				).bind(runId, ticker, quarter, stage, pack, analysis, critique, briefing).run();
				// Probabilistic prune (P2-17): retention still
				// happens regularly, but most checkpoints skip
				// the two DELETE scans.
				if (Math.random() < 0.1) {
					try { await pruneOld(env); } catch { /* retention is best-effort */ }
				}
				return json({ ok: true });
			}
			if (request.method === "POST" && url.pathname === "/event") {
				const body = (await request.json()) as Record<string, unknown>;
				const runId = asText(body.run_id, MAX_RUN_ID);
				const seq = typeof body.seq === "number" && Number.isInteger(body.seq)
					&& body.seq >= 0 && body.seq <= MAX_SEQ
					? body.seq : null;
				const event = asJsonText(body.event, MAX_EVENT_CHARS);
				if (!runId || seq === null || event === null) {
					return json({ error: "run_id, integer seq, and event are required" }, 400);
				}
				await ensureTables(env);
				await env.DB.prepare(
					`INSERT OR IGNORE INTO stream_events (run_id, seq, event)
						VALUES (?, ?, ?)`
				).bind(runId, seq, event).run();
				return json({ ok: true });
			}
			if (request.method === "GET" && url.pathname === "/health") {
				return json({ status: "ok", service: "stream-log", build: BUILD });
			}
			if (request.method === "POST" && url.pathname === "/telemetry") {
				// P1-7: whitelist-only insert. Unknown fields are
				// dropped, never stored; every value is capped.
				const body = (await request.json()) as Record<string, unknown>;
				const runId = asText(body.run_id, MAX_RUN_ID);
				const ticker = asText(body.ticker, MAX_TICKER);
				const stage = body.stage === "done" || body.stage === "error"
					? body.stage : null;
				if (!runId || !ticker || !stage) {
					return json({ error: "run_id, ticker, and stage done|error are required" }, 400);
				}
				const durations = (body.durations_ms && typeof body.durations_ms === "object"
					&& !Array.isArray(body.durations_ms))
					? JSON.stringify(Object.fromEntries(
						Object.entries(body.durations_ms as Record<string, unknown>)
							.filter(([, v]) => typeof v === "number" && Number.isFinite(v))
							.slice(0, 16)
							.map(([k, v]) => [k.slice(0, 32), Math.round(v as number)])))
					: null;
				const withheld = typeof body.withheld_count === "number"
					&& Number.isInteger(body.withheld_count)
					&& body.withheld_count >= 0 && body.withheld_count <= 1000
					? body.withheld_count : null;
				const modelClass = asText(body.story_model_class, 32);
				const errorCode = asText(body.error_code, 64);
				const build = asText(body.build, 32);
				await ensureTables(env);
				await env.DB.prepare(
					`INSERT INTO run_telemetry
						(run_id, ticker, stage, durations_ms, withheld_count,
						 story_model_class, error_code, build)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
				).bind(runId, ticker, stage, durations, withheld,
					modelClass, errorCode, build).run();
				return json({ ok: true });
			}
			if (request.method === "GET" && url.pathname === "/telemetry/stats") {
				await ensureTables(env);
				const byStage = await env.DB.prepare(
					`SELECT stage, error_code, COUNT(*) AS n FROM run_telemetry
						WHERE created_at >= datetime('now', '-7 days')
						GROUP BY stage, error_code ORDER BY n DESC LIMIT 50`
				).all();
				const total = await env.DB.prepare(
					`SELECT COUNT(*) AS n, AVG(withheld_count) AS avg_withheld
						FROM run_telemetry
						WHERE created_at >= datetime('now', '-7 days')`
				).all();
				return json({ build: BUILD, last_7d: total.results[0] ?? null,
					by_stage: byStage.results });
			}
			if (request.method === "GET" && url.pathname === "/resume") {
				const runId = url.searchParams.get("run_id") || "";
				if (!runId || runId.length > MAX_RUN_ID) {
					return json({ error: "run_id is required" }, 400);
				}
				await ensureTables(env);
				const runs = await env.DB.prepare(
					`SELECT run_id, ticker, quarter, stage, pack, analysis,
						critique, briefing, updated_at FROM stream_runs
						WHERE run_id = ? LIMIT 1`
				).bind(runId).all();
				const row = runs.results[0];
				if (!row) return json({ error: "unknown run_id" }, 404);
				const events = await env.DB.prepare(
					`SELECT seq, event FROM stream_events
						WHERE run_id = ? ORDER BY seq ASC`
				).bind(runId).all();
				return json({
					run: {
						run_id: row.run_id, ticker: row.ticker,
						quarter: row.quarter, stage: row.stage,
						pack: parseJson(row.pack),
						analysis: parseJson(row.analysis),
						critique: parseJson(row.critique),
						briefing: parseJson(row.briefing),
						updated_at: row.updated_at,
					},
					events: events.results.map((r) => ({
						seq: r.seq, event: parseJson(r.event),
					})),
				});
			}
			if (request.method === "POST" && url.pathname === "/briefing-cache") {
				const body = (await request.json()) as Record<string, unknown>;
				const key = asText(body.key, 80);
				const ticker = asText(body.ticker, MAX_TICKER);
				const quarter = body.quarter === "" ? "" : asText(body.quarter, MAX_QUARTER);
				const briefing = asJsonText(body.briefing, MAX_FIELD_CHARS);
				const storedAt = typeof body.stored_at === "number"
					&& Number.isFinite(body.stored_at) ? body.stored_at : null;
				if (!key || !ticker || quarter === null || !briefing || storedAt === null) {
					return json({ error: "key, ticker, quarter, briefing, and stored_at are required" }, 400);
				}
				await ensureTables(env);
				await env.DB.prepare(
					`INSERT INTO briefing_cache
						(cache_key, ticker, quarter, briefing, stored_at)
						VALUES (?, ?, ?, ?, ?)
						ON CONFLICT(cache_key) DO UPDATE SET
						ticker = excluded.ticker, quarter = excluded.quarter,
						briefing = excluded.briefing,
						stored_at = excluded.stored_at,
						updated_at = datetime('now')`
				).bind(key, ticker, quarter, briefing, storedAt).run();
				return json({ ok: true });
			}
			if (request.method === "GET" && url.pathname === "/briefing-cache") {
				const key = url.searchParams.get("key") || "";
				if (!key || key.length > 80) {
					return json({ error: "key is required" }, 400);
				}
				await ensureTables(env);
				const rows = await env.DB.prepare(
					`SELECT briefing, stored_at FROM briefing_cache
						WHERE cache_key = ? LIMIT 1`
				).bind(key).all();
				const row = rows.results[0];
				if (!row) return json({ error: "not cached" }, 404);
				return json({
					briefing: parseJson(row.briefing),
					stored_at: row.stored_at,
				});
			}
			if (request.method === "GET" && url.pathname === "/stats") {
				await ensureTables(env);
				const runs = await env.DB.prepare(
					`SELECT COUNT(*) AS n FROM stream_runs`
				).all();
				const events = await env.DB.prepare(
					`SELECT COUNT(*) AS n FROM stream_events`
				).all();
				return json({
					build: BUILD,
					runs: runs.results[0]?.n ?? 0,
					events: events.results[0]?.n ?? 0,
				});
			}
			return json({ error: "not found" }, 404);
		} catch (e) {
			// Generic public error (P1-12); detail to Worker logs.
			console.error("stream-log failed", e);
			return json({ error: "internal error" }, 500);
		}
	},
};
