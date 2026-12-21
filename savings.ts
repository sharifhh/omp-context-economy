import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { charge, type ReadDetails, readRecovery, tokenDifference } from "./symbols";

// One additive write per tool-bearing turn across all local OMP processes.
// No session identifiers, file names or tool content leave the process.
export function savingsLedger(file: string) {
	const db = new Database(file, { create: true, readwrite: true });
	try {
		// Existing processes still INSERT positional rows into savings. Never mix
		// those unclassified counters with direct recoveries, even in one minute.
		db.exec(`PRAGMA busy_timeout=100; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
			CREATE TABLE IF NOT EXISTS savings_v2 (
				minute INTEGER PRIMARY KEY, results INTEGER, jsonCalls INTEGER, jsonTokens INTEGER,
				symbolCalls INTEGER, symbolTokens INTEGER, folds INTEGER, foldTokens INTEGER,
				fallback INTEGER, directCalls INTEGER, directTokens INTEGER, excluded INTEGER,
				possibleCalls INTEGER, possibleTokens INTEGER
			)`);
		const add = db.prepare(`INSERT INTO savings_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(minute) DO UPDATE SET results=results+excluded.results,
			jsonCalls=jsonCalls+excluded.jsonCalls, jsonTokens=jsonTokens+excluded.jsonTokens,
			symbolCalls=symbolCalls+excluded.symbolCalls, symbolTokens=symbolTokens+excluded.symbolTokens,
			folds=folds+excluded.folds, foldTokens=foldTokens+excluded.foldTokens, fallback=fallback+excluded.fallback,
			directCalls=directCalls+excluded.directCalls, directTokens=directTokens+excluded.directTokens,
			excluded=excluded+excluded.excluded, possibleCalls=possibleCalls+excluded.possibleCalls,
			possibleTokens=possibleTokens+excluded.possibleTokens`);
		let cleaned = -1;
		return {
			close: () => db.close(),
			write(now: number, data: Counters) {
				const minute = Math.floor(now / 60000) * 60000;
				add.run(minute, data.results, data.jsonCalls, data.jsonTokens, data.symbolCalls, data.symbolTokens,
					data.folds, data.foldTokens, data.fallback, data.direct.calls, data.direct.tokens, data.excluded,
					data.possible.calls, data.possible.tokens);
				const day = Math.floor(now / 86400000);
				if (day !== cleaned) {
					db.query("DELETE FROM savings_v2 WHERE minute < ?").run(minute - 31 * 86400000);
					cleaned = day;
				}
			},
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

class Counters {
	results = 0;
	jsonCalls = 0;
	jsonTokens = 0;
	symbolCalls = 0;
	symbolTokens = 0;
	folds = 0;
	foldTokens = 0;
	fallback = 0;
	direct = { calls: 0, tokens: 0 };
	possible = { calls: 0, tokens: 0 };
	excluded = 0;
}

export function trackSavings(pi: ExtensionAPI, file = join(homedir(), ".omp", "tool-savings.sqlite")) {
	let ledger: ReturnType<typeof savingsLedger> | undefined;
	const json = new Map<string, number>();
	const requested = new Set<string>(), reduced = new Set<string>();
	const clear = () => { requested.clear(); reduced.clear(); json.clear(); };
	// Synchronous extension bus: keep only the signed token delta until turn_end.
	const off = pi.events.on("context-economy:json", data => {
		const { id, before, after } = data as { id: string; before: string; after: string };
		json.set(id, tokenDifference(before, after));
	});
	pi.on("message_start", ({ message }) => {
		if (message.role === "user" && !message.synthetic) clear();
	});
	pi.on("session_switch", clear);
	pi.on("session_tree", clear);
	pi.on("session_shutdown", () => { off(); ledger?.close(); ledger = undefined; });
	pi.on("turn_end", ({ message, toolResults }, ctx) => {
		if (message.role !== "assistant" || !toolResults.length) return;
		const totals = new Counters();
		const results = new Map(toolResults.map(result => [result.toolCallId, result]));
		for (const part of message.content) {
			if (part.type !== "toolCall") continue;
			const result = results.get(part.id);
			if (!result) continue;
			totals.results++;
			const delta = json.get(part.id);
			if (delta !== undefined) {
				totals.jsonCalls++;
				totals.jsonTokens += delta;
				json.delete(part.id);
			}
			const path = part.arguments.path;
			const details = result.details as ReadDetails | undefined;
			if (!result.isError && details?.contextRecovery) {
				totals.excluded += charge(totals.direct, result) + (delta ?? 0);
			} else if (result.toolName === "context_recall" || (typeof path === "string" &&
				readRecovery(path, result, ctx.sessionManager.getCwd(), requested, reduced))) {
				charge(totals.possible, result);
			}
			if (result.isError) continue;
			const kept = details?.contextEvidence?.keptOut;
			if (kept !== undefined) { totals.folds++; totals.foldTokens += kept; }
			if (result.toolName !== "read") continue;
			totals.fallback += details?.symbolFallbackTokens ?? 0;
			const stat = details?.symbolRead;
			if (stat) { totals.symbolCalls++; totals.symbolTokens += stat.before - stat.after; }
		}
		json.clear();
		if (!totals.results) return;
		try {
			(ledger ??= savingsLedger(file)).write(Date.now(), totals);
		} catch (error) {
			// Telemetry must never fail a tool call or block an agent on a busy database.
			console.warn("Tool savings unavailable:", (error as NodeJS.ErrnoException).code);
		}
	});
}
