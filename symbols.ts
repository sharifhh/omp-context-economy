import { resolve } from "node:path";
import type { SessionEntry, SessionMessageEntry } from "@oh-my-pi/pi-coding-agent";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { declaration } from "./windows";

const ordinary = { disallowedSpecial: new Set<string>() };
const codePath = /\.[cm]?[jt]sx?$/i;
const broad = /\b(?:whole|full file|entire|all|compare|versus|vs|callers?|callsites?|references?|usages?|dependencies|overview|surrounding|imports?|exports?|tests?|verbatim|raw|outline|related|across|both)\b/i;

// Require a spelling the model actually supplied. Never guess from a filename,
// natural-language similarity, or the first declaration in the file.
export function namedLookup(path: string, intent: string) {
	if (!codePath.test(path) || /[:#,;\n]/.test(path) || broad.test(intent)) return;
	const names = new Set<string>();
	for (const match of intent.matchAll(/[A-Za-z_$][\w$]*/g)) {
		const word = match[0];
		const before = intent.slice(0, match.index);
		const after = intent.slice(match.index + word.length);
		if (/[a-z][A-Z]|^[A-Z][A-Z\d]*_|[a-z]_\w|^[$_]/.test(word) ||
			(before.endsWith("`") && after.startsWith("`")) || /^\(\)/.test(after) ||
			/\b(?:function|class|interface|method|symbol|enum|type|const)\s+$/.test(before)) names.add(word);
		if (names.size > 1) return;
	}
	return names.values().next().value;
}

export type ReadDetails = {
	spotlight?: { steps?: string[]; original?: unknown };
	meta?: { truncation?: unknown; limits?: unknown; artifactId?: string };
	artifactId?: string;
	truncated?: boolean;
	resolvedPath?: string;
	rowPrefixes?: boolean;
	truncation?: unknown;
	summary?: unknown;
	conflictCount?: number;
	notes?: string[];
	fileSize?: number;
	displayReadTargets?: string[];
	symbolRead?: Measurement;
	contextEvidence?: { keptOut?: number };
	contextRecovery?: boolean;
	symbolFallbackTokens?: number;
};

type Measurement = { mode: "auto" | "explicit"; path: string; before: number; after: number };

// Spotlight traces passthroughs too. Only an explicit "none" is a plain result.
export function incomplete(text: string, details?: ReadDetails) {
	const trace = details?.spotlight;
	return !!(trace && (trace.original || trace.steps?.length !== 1 || trace.steps[0] !== "none") ||
		details?.truncated || details?.truncation || details?.summary || details?.conflictCount || details?.notes?.length ||
		details?.displayReadTargets || details?.artifactId || details?.meta?.artifactId || details?.meta?.truncation ||
		details?.meta?.limits || Array.isArray(details) ||
		/^\s*(?:↺ :\d+-\d+|…\s*\[|\[(?::raw truncated|cut:|Showing (?:line|row|byte)|(?:\d+ )?more lines in |File not scanned|Range .* stopped before|Line \d+ .*exceeds|truncated|outline|display only))|local:\/\/\d+\.log\b/im.test(text));
}

export function selectSymbol(path: string, name: string, text: string, details: ReadDetails | undefined) {
	if (incomplete(text, details)) return;
	let source = text;
	if (details?.rowPrefixes) {
		const rows = text.replace(/^\[.*#[\dA-F]{4}\]\n/i, "").split("\n");
		if (rows.at(-1) === "") rows.pop();
		for (let i = 0; i < rows.length; i++) {
			const match = /^\s*(\d+)[:|]/.exec(rows[i]);
			if (!match || Number(match[1]) !== i + 1) return;
			rows[i] = rows[i].slice(match[0].length);
		}
		source = rows.join("\n");
	}
	// A complete-looking page may still lack an overload further down the file.
	if (details?.fileSize !== undefined && details.fileSize > Buffer.byteLength(source) + 1) return;
	return declaration(path, source, name);
}

export function measure(mode: Measurement["mode"], path: string, before: string, after: string): Measurement {
	return { mode, path, before: countTokens(before, ordinary), after: countTokens(after, ordinary) };
}

export function tokenDifference(before: string, after: string) {
	return countTokens(before, ordinary) - countTokens(after, ordinary);
}

type Result = Extract<SessionMessageEntry["message"], { role: "toolResult" }>;
type Tally = { calls: number; tokens: number };

export function charge(group: Tally, result: Result) {
	group.calls++;
	for (const part of result.content) if (part.type === "text") group.tokens += countTokens(part.text, ordinary);
	// If this call only happened to recover evidence, its hypothetical uncompressed
	// result is not a saving. Its actual result already includes any fallback note.
	if (result.isError) return 0;
	const details = result.details as ReadDetails | undefined;
	const symbol = details?.symbolRead;
	return (details?.contextEvidence?.keptOut ?? 0) + (symbol ? symbol.before - symbol.after : 0)
		- (details?.symbolFallbackTokens ?? 0);
}

export function readRecovery(path: string, result: Result, cwd: string, requested: Set<string>, reduced: Set<string>) {
	if (!["read", "grep", "find", "glob"].includes(result.toolName)) return;
	if (/(?:^|[,;])\s*local:\/\//i.test(path)) return "local://";
	if (result.toolName !== "read" || path.includes("://")) return;
	const details = result.details as ReadDetails | undefined;
	const base = path.replace(/#[\w$]+(?=:raw$|$)|(?::(?:raw|delta|[\d,+-]+))+$/g, "");
	const file = resolve(cwd, details?.resolvedPath ?? base);
	const key = file + "\0" + path.slice(base.length);
	const reason = requested.has(key) ? "duplicate read" : reduced.has(file) ? "same file after reduction" : undefined;
	if (!result.isError) {
		requested.add(key);
		if (details?.symbolRead || details?.contextEvidence?.keptOut) reduced.add(file);
	}
	return reason;
}

// Join by call ID, not result order. Accumulate one real user turn newest-first,
// then classify in call order so A → B → B flags each later read only once.
export function report(entries: Iterable<SessionEntry>, cwd: string) {
	const totals = {
		auto: { hits: 0, before: 0, after: 0 },
		explicit: { hits: 0, before: 0, after: 0 },
	};
	const direct = { calls: 0, tokens: 0 };
	const recovery = {
		context_recall: { calls: 0, tokens: 0 },
		"local://": { calls: 0, tokens: 0 },
		"duplicate read": { calls: 0, tokens: 0 },
		"same file after reduction": { calls: 0, tokens: 0 },
	};
	let reads = 0, folds = 0, folded = 0, fallback = 0;
	let recoveryCredit = 0;
	let cost = 0, observed = 0, compactions = 0;
	const pending = new Map<string, Result>();
	const turn: { path: string; result: Result }[] = [];
	function finishTurn() {
		pending.clear();
		if (!turn.length) return;
		const requested = new Set<string>(), reduced = new Set<string>();
		for (let i = turn.length - 1; i >= 0; i--) {
			const { path, result } = turn[i];
			const reason = readRecovery(path, result, cwd, requested, reduced);
			if (reason) charge(recovery[reason], result);
		}
		turn.length = 0;
	}
	for (const entry of entries) {
		if (entry.type === "compaction") compactions++;
		const m = entry.type === "message" ? entry.message : undefined;
		const usage = entry.type === "model_usage" ? entry.usage : m?.role === "assistant" ? m.usage : undefined;
		const amount = usage?.cost?.total;
		if (amount !== undefined && Number.isFinite(amount)) { cost += amount; observed++; }
		if (m?.role === "user" && !m.synthetic) finishTurn();
		if (m?.role === "assistant" && pending.size) {
			for (let i = m.content.length - 1; i >= 0; i--) {
				const part = m.content[i];
				if (part.type !== "toolCall") continue;
				const result = pending.get(part.id);
				if (!result) continue;
				pending.delete(part.id);
				const path = part.arguments.path;
				if (typeof path !== "string") continue;
				turn.push({ path, result });
			}
		}
		if (m?.role !== "toolResult") continue;
		const details = m.details as ReadDetails | undefined;
		if (!m.isError && details?.contextRecovery) recoveryCredit += charge(direct, m);
		else if (m.toolName === "context_recall") charge(recovery.context_recall, m);
		else if (["read", "grep", "find", "glob"].includes(m.toolName)) pending.set(m.toolCallId, m);
		if (m.isError) continue;
		const kept = details?.contextEvidence?.keptOut;
		if (kept !== undefined) { folds++; folded += kept; }
		if (m.toolName !== "read") continue;
		reads++;
		fallback += details?.symbolFallbackTokens ?? 0;
		const stat = details?.symbolRead;
		if (!stat) continue;
		const group = totals[stat.mode];
		group.hits++;
		group.before += stat.before;
		group.after += stat.after;
	}
	finishTurn();
	const lines = [`Symbol reads: ${totals.auto.hits + totals.explicit.hits}/${reads} · branch since /clear · O200k result text`];
	let gross = folded - fallback;
	for (const mode of ["auto", "explicit"] as const) {
		const { hits, before, after } = totals[mode];
		if (!hits) continue;
		const label = mode === "auto" ? "Automatic vs prior preview" : "Explicit vs native raw";
		lines.push(`${label} (${hits}): ${before} → ${after}, ${before - after} kept out`);
		gross += before - after;
	}
	lines.push(`Previews/deltas/repeats (${folds}): ${folded} kept out · fallback overhead: ${fallback} · gross: ${gross}`);
	let calls = 0, tokens = 0;
	for (const [label, group] of Object.entries(recovery)) {
		if (group.calls) lines.push(`${label}: ${group.calls} call${group.calls === 1 ? "" : "s"}, ${group.tokens} tokens`);
		calls += group.calls;
		tokens += group.tokens;
	}
	lines.push(`Possible follow-ups (not deducted): ${calls} call${calls === 1 ? "" : "s"}, ${tokens} tokens`);
	if (recoveryCredit) lines.push(`Excluded compression credit on direct retrievals: ${recoveryCredit}`);
	lines.push(`Direct recovery: ${direct.calls} call${direct.calls === 1 ? "" : "s"}, ${direct.tokens} tokens · estimated net: ${gross - direct.tokens - recoveryCredit}`);
	lines.push(`Observed compactions: ${compactions} · ${observed ? `$${cost.toFixed(6)} recorded cost (model records: ${observed})` : "cost unavailable"}`);
	lines.push("Result estimates, not billed savings. Same-turn rereads may be unrelated; no causal cost or compaction estimate.");
	return lines.join("\n");
}
