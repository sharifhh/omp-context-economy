import type { ExtensionAPI, ExtensionContext, SessionMessageEntry, ToolResultEvent } from "@oh-my-pi/pi-coding-agent";
import { delta, PREVIEW_THRESHOLD, preview, symbolOffset } from "./preview";
import { difference } from "./windows";
import { trackSavings } from "./savings";
import { incomplete, measure, namedLookup, type ReadDetails, report, selectSymbol, tokenDifference } from "./symbols";

type Journal = ExtensionContext["sessionManager"];
const MIN_REPEAT = 512;
const MAX_RESULT = 64 * 1024;
const SOURCES = ["read", "grep", "glob", "find", "bash", "eval", "web_search"];

type Evidence = { artifact?: string; hash?: string; file?: string; keptOut?: number };
type Details = ReadDetails & {
	contextEvidence?: Evidence;
	exitCode?: number;
	timedOut?: boolean;
	outputIncomplete?: boolean;
	backgroundJobs?: unknown[];
	toolCommands?: { tool: string }[];
	service?: unknown;
	async?: { state: string };
	raw?: boolean;
	isDirectory?: boolean;
};

function metadata(entry: SessionMessageEntry) {
	return entry.message.role === "toolResult"
		? (entry.message.details as Details | undefined)?.contextEvidence
		: undefined;
}

function digest(text: string) {
	return Bun.CryptoHasher.hash("sha256", text, "hex");
}

// Only open a spill named by a visible journal entry. An edited or recycled
// local:// file is not the indexed snapshot, even when its number still exists.
async function snapshot(journal: Journal, ref: Evidence) {
	if (!ref.artifact || !/^\d+$/.test(ref.artifact) || !ref.hash) return;
	const file = await journal.getArtifactPath(ref.artifact).catch(() => null);
	if (!file) return;
	const data = Bun.file(file);
	if (data.size > MAX_RESULT * 4) return;
	const text = await data.text().catch(() => undefined);
	return text !== undefined && digest(text) === ref.hash ? text : undefined;
}

// Walk parent links, never the session-wide entry list. A /clear is a hard boundary,
// while a compaction is a boundary only for deduplication, not explicit recall.
function* branch(journal: Journal, recent = false) {
	let entry = journal.getLeafEntry();
	let remaining = recent ? 480 : Infinity;
	while (entry && remaining-- > 0) {
		if (entry.type === "reset_boundary" || (recent && entry.type === "compaction")) break;
		yield entry;
		entry = entry.parentId ? journal.getEntry(entry.parentId) : undefined;
	}
}

function* history(journal: Journal, recent = false) {
	for (const entry of branch(journal, recent)) if (entry.type === "message") yield entry;
}

type Resident = ReadonlyMap<string, string>;

// Shake can leave the full journal entry in place. Only the exact output in
// the latest provider request is evidence, never a journal spill or summary.
function residentText({ message }: SessionMessageEntry, resident: Resident, exclude: string) {
	if (message.role !== "toolResult" || message.toolCallId === exclude || message.isError ||
		!SOURCES.includes(message.toolName) || message.prunedAt || message.collapsedAt || message.collapsedStub ||
		message.content.length !== 1 || message.content[0].type !== "text") return;
	const wire = resident.get(message.toolCallId.split("|")[0]);
	if (wire === message.content[0].text) return wire;
}

function* originals(journal: Journal, resident: Resident, exclude: string) {
	if (!resident.size) return;
	let budget = 512 * 1024;
	for (const entry of history(journal, true)) {
		const text = residentText(entry, resident, exclude);
		if (!text) continue;
		if (text.length < MIN_REPEAT || text.length > MAX_RESULT) continue;
		yield text;
		budget -= text.length;
		if (budget <= 0) break;
	}
}

// Anchor on unique, substantial lines. Expand by exact line comparison, never a
// hash or fuzzy similarity. A one-character change splits the run and stays inline.
function repeats(text: string, prior: Iterable<string>) {
	const lines = text.split("\n");
	const anchors = new Map<string, number>();
	const covered = new Uint8Array(lines.length);
	for (let i = 1; i < lines.length - 1; i++) {
		const line = lines[i];
		if (line.length >= 16) anchors.set(line, anchors.has(line) ? -1 : i);
	}
	// A one-line JSON response has no interior anchor. Reuse an identical
	// model-visible result instead of appending it again to every later prompt.
	let savings = 0;
	for (const original of prior) {
		if (text === original) return (id: string) => `[Repeated output; identical to earlier result. Full: local://${id}.log:raw]`;
		if (!anchors.size) continue;
		const old = original.split("\n");
		for (let j = 0; j < old.length; j++) {
			const i = anchors.get(old[j]);
			if (i === undefined || i < 0 || covered[i]) continue;
			let first = i, end = i + 1, size = lines[i].length + 1;
			while (first > 1 && !covered[first - 1] && lines[first - 1] === old[j + first - i - 1]) {
				size += lines[--first].length + 1;
			}
			while (end < lines.length - 1 && !covered[end] && lines[end] === old[j + end - i]) {
				size += lines[end++].length + 1;
			}
			j += end - i - 1;
			if (size < MIN_REPEAT) continue;
			covered.fill(1, first, end);
			savings += size;
		}
		if (savings >= text.length - MIN_REPEAT) break;
	}
	if (!savings) return;
	return (id: string) => {
		const output: string[] = [];
		for (let i = 0; i < lines.length;) {
			if (!covered[i]) { output.push(lines[i++]); continue; }
			const start = i;
			while (covered[i]) i++;
			output.push(`[Repeated output; read local://${id}.log:raw:${start + 1}-${i}]`);
		}
		return output.join("\n");
	};
}

function intentFor(event: ToolResultEvent, journal: Journal) {
	if (typeof event.input.i === "string") return event.input.i;
	// OMP strips the tracing field from validated tool arguments.
	for (const { message } of history(journal, true)) {
		if (message.role !== "assistant") continue;
		for (const part of message.content) {
			if (part.type === "toolCall" && part.id === event.toolCallId) {
				return part.intent || (typeof part.arguments.i === "string" ? part.arguments.i : "");
			}
		}
		break;
	}
	return typeof event.input.title === "string" ? event.input.title : "";
}

function fileChange(journal: Journal, key: string, text: string, resident: Resident, exclude: string) {
	if (!resident.size) return;
	for (const entry of history(journal, true)) {
		const ref = metadata(entry);
		if (ref?.file !== key) continue;
		// An excerpt can prove a repeated visible run, not a whole-file revision.
		if (ref.artifact || entry.message.role !== "toolResult" || entry.message.toolName !== "read") return;
		const previous = residentText(entry, resident, exclude);
		if (previous) return delta(previous, text, entry.id);
		return;
	}
}

async function fold(event: ToolResultEvent, journal: Journal, pi: ExtensionAPI, resident: Resident) {
	if (event.isError || event.parentToolCallId || !SOURCES.includes(event.toolName) || event.content.length !== 1) return;
	const block = event.content[0];
	if (block.type !== "text" || block.text.length < MIN_REPEAT || block.text.length > MAX_RESULT) return;
	const details = event.details as Details | undefined;
	if (details?.exitCode || details?.timedOut || details?.outputIncomplete || details?.service ||
		details?.backgroundJobs?.length || (details?.async && details.async.state !== "completed") ||
		details?.toolCommands?.some(command => command.tool === "context_recall") ||
		details?.raw || incomplete(block.text, details)) return;
	const path = typeof event.input.path === "string" ? event.input.path : "";
	if (/(?:^|[;,])\s*(?!https?:)\w[\w+.-]*:\/\//i.test(path) ||
		/:raw(?:$|[:,;])|(?:^|\/)(?:AGENTS|SKILL|CLAUDE)\.md(?:$|:)/i.test(path)) return;
	if (!journal.getSessionFile() || !pi.getActiveTools().includes("read")) return;

	const session = journal.getSessionId();
	const text = block.text;
	// Include the selector: two different windows on one file are not revisions.
	const file = event.toolName === "read" && path && !details?.isDirectory && !path.includes("://")
		? digest(`${details?.resolvedPath ?? journal.getCwd()}\0${path}`) : undefined;
	const change = file ? fileChange(journal, file, text, resident, event.toolCallId) : undefined;
	const selection = change || (text.length > PREVIEW_THRESHOLD ? preview(text, intentFor(event, journal)) : undefined);
	const render = change ? undefined : repeats(text, originals(journal, resident, event.toolCallId));
	if (!selection && !render) {
		// A short first version already lives verbatim in the journal. Anchor it
		// without a second disk write or an extra byte in the prompt.
		if (file) return { content: event.content, details: { ...details, contextEvidence: { file } } };
		return;
	}
	if (journal.getSessionId() !== session) return;
	const artifact = await journal.saveArtifact(text).catch(() => undefined);
	if (!artifact || journal.getSessionId() !== session) return;
	const folded = render?.(artifact);
	const excerpt = selection ? `${selection}\n[${change ? "Snapshot" : "Preview"} e${artifact}; full: local://${artifact}.log:raw; ${text.split("\n").length} lines]` : undefined;
	const body = folded && (!excerpt || folded.length < excerpt.length) ? folded : excerpt;
	if (!body) return;
	const keptOut = tokenDifference(text, body);
	if (keptOut <= 0) return;
	return {
		content: [{ ...block, text: body }],
		details: { ...details, contextEvidence: { file, artifact, hash: digest(text), keptOut } },
	};
}

function visible(entry: SessionMessageEntry) {
	const m = entry.message;
	if (m.role === "user") {
		if (m.synthetic || m.parentIrc || m.attribution === "agent") return;
	} else if (m.role === "toolResult") {
		if (!SOURCES.includes(m.toolName) || m.collapsedAt || m.prunedAt || m.collapsedStub) return;
	} else if (m.role !== "assistant") return;
	const text = typeof m.content === "string" ? m.content : m.content.map(b => b.type === "text" ? b.text : "").filter(Boolean).join("\n");
	if (!text) return;
	const role = m.role === "toolResult" ? `${m.toolName}${m.isError ? " error" : ""}` : m.role;
	return { id: entry.id, role, text };
}

// Read on demand instead of injecting another summary on every provider request.
type RecallOptions = { id?: string; query?: string; symbol?: string; offset?: number; cursor?: string };

const SEARCH_ENTRIES = 200;
const SEARCH_SNAPSHOTS = 12;
const SEARCH_MS = 250;
const timedOut = Symbol("snapshot timeout");

async function readUntil(journal: Journal, ref: Evidence, ms: number) {
	const { promise, resolve } = Promise.withResolvers<typeof timedOut>();
	const timer = setTimeout(() => resolve(timedOut), ms);
	try {
		return await Promise.race([snapshot(journal, ref), promise]);
	} finally {
		clearTimeout(timer);
	}
}

// Native spills and extension evidence share local://. Only attribute a single
// targeted read of an intact snapshot on this branch, never a mixed path list.
async function recoveredArtifact(journal: Journal, path: string) {
	const id = /^local:\/\/(\d+)\.log(?::(?:raw|[\d,+-]+))*$/i.exec(path)?.[1];
	if (!id) return false;
	const session = journal.getSessionId();
	for (const entry of history(journal)) {
		const ref = metadata(entry);
		if (ref?.artifact !== id || ref.keptOut === undefined) continue;
		const original = await readUntil(journal, ref, SEARCH_MS);
		return typeof original === "string" && session === journal.getSessionId();
	}
	return false;
}

async function recall(journal: Journal, options: RecallOptions, signal?: AbortSignal) {
	const { id, query, symbol } = options;
	const session = journal.getSessionId();
	const leaf = journal.getLeafEntry()?.id;
	const rows: string[] = [];
	const deadline = performance.now() + SEARCH_MS;
	let started = !options.cursor || !!id;
	let scanned = 0, opened = 0, missing = 0;
	let nextCursor: string | undefined, slowSnapshot: string | undefined;
	for (const entry of branch(journal)) {
		signal?.throwIfAborted();
		// A caller-provided cursor is not authority to visit a sibling or pre-clear
		// branch. Walk parent links to it; this does not open any snapshots.
		if (!started) {
			if (entry.id !== options.cursor) continue;
			started = true;
		}
		if (!id && (slowSnapshot || rows.length === 6 || scanned >= SEARCH_ENTRIES || opened >= SEARCH_SNAPSHOTS ||
			(scanned > 0 && performance.now() >= deadline))) {
			nextCursor = entry.id;
			break;
		}
		scanned++;
		if (entry.type !== "message") continue;
		if (id && !/^e\d+$/.test(id) && id !== entry.id) continue;
		const ref = metadata(entry);
		const evidence = ref?.artifact ? `e${ref.artifact}` : undefined;
		if (id && entry.id !== id && evidence !== id) continue;
		const item = visible(entry);
		if (!item) continue;
		let text = item.text;
		if (ref?.artifact && (id || query || symbol)) {
			opened++;
			const saved = await readUntil(journal, ref, id ? 2000 : Math.max(1, deadline - performance.now()));
			signal?.throwIfAborted();
			if (session !== journal.getSessionId() || leaf !== journal.getLeafEntry()?.id) return "Branch changed; retry recall.";
			if (saved === timedOut) {
				if (id) return `Snapshot ${evidence} timed out; retry by id.`;
				// Search the excerpt and leave the slow snapshot for explicit lookup.
				// Reusing its ID as the cursor would strand every older result.
				slowSnapshot = evidence;
			} else if (saved === undefined) {
				if (id) return `Snapshot ${evidence} missing or changed; re-run the original tool.`;
				missing++;
			} else text = saved;
		}
		const match = symbol ? symbolOffset(text, symbol) : query ? text.indexOf(query) : 0;
		if (match < 0) {
			if (id) return `No match in ${id}.`;
			continue;
		}
		if (id) {
			const start = options.offset ?? (symbol || query ? Math.max(0, match - 200) : 0);
			const end = start + (symbol ? 2400 : 4000);
			return { id: item.id, evidence, role: item.role, offset: start, text: text.slice(start, end), nextOffset: end < text.length ? end : null };
		}
		const start = Math.max(0, match - 100);
		const row = JSON.stringify({ id: item.id, evidence, role: item.role, offset: start, excerpt: text.slice(start, start + 360) });
		rows.push(row);
	}
	if (!started) return "Cursor not on this branch since /clear; restart search.";
	rows.reverse();
	if (nextCursor || missing || slowSnapshot) {
		rows.push(JSON.stringify({ nextCursor, timedOut: slowSnapshot, unavailableSnapshots: missing || undefined }));
	}
	return rows.join("\n") || "No matching visible history on this branch since /clear.";
}

export default function contextEconomy(pi: ExtensionAPI) {
	trackSavings(pi);
	const pending = new Map<string, { path: string; symbol?: string }>();
	const resident = new Map<string, string>();
	const guide = "JS/TS: default to read file.ts#name for one declaration. For bare file reads name the exact symbol in i, or say overview. Use :10-80:delta for overlap; plain :raw for verbatim.";
	pi.registerCommand("symbol-stats", {
		description: "Show kept-out tokens, recovery calls, recorded cost and compactions on this branch",
		handler: async (_args, ctx) => ctx.ui.notify(report(branch(ctx.sessionManager), ctx.sessionManager.getCwd()), "info"),
	});
	pi.on("before_agent_start", event => {
		if (!event.systemPrompt.includes(guide)) return { systemPrompt: [...event.systemPrompt, guide] };
	});
	// Observe the final wire input rather than rebuilding or rewriting the prompt.
	// Unknown transports and compacted-away results never qualify as resident.
	pi.on("before_provider_request", event => {
		resident.clear();
		const payload = event.payload;
		if (!payload || typeof payload !== "object") return;
		// Chat Completions and Messages encode the same tool output differently.
		// Accept only an exact text block already present in the outbound prefix.
		if ("messages" in payload && Array.isArray(payload.messages)) for (const message of payload.messages) {
			if (message?.role === "tool" && typeof message.tool_call_id === "string" && typeof message.content === "string" && message.content.length <= MAX_RESULT) {
				resident.set(message.tool_call_id, message.content);
			} else if (message?.role === "user" && Array.isArray(message.content)) {
				for (const block of message.content) {
					if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string" || block.is_error) continue;
					const text = Array.isArray(block.content) && block.content.length === 1 && block.content[0]?.type === "text"
						? block.content[0].text : block.content;
					if (typeof text === "string" && text.length <= MAX_RESULT) resident.set(block.tool_use_id, text);
				}
			}
		}
		if (!("input" in payload) || !Array.isArray(payload.input)) return;
		for (const item of payload.input) {
			if (!item?.call_id || (item.type !== "function_call_output" && item.type !== "custom_tool_call_output")) continue;
			const output = Array.isArray(item.output) && item.output.length === 1 && item.output[0]?.type === "input_text"
				? item.output[0].text : item.output;
			if (typeof output === "string" && output.length <= MAX_RESULT) resident.set(item.call_id, output);
		}
	});
	pi.on("tool_call", event => {
		if (event.toolName !== "read" || event.parentToolCallId) return;
		const path = event.input.path;
		if (typeof path !== "string" || path.includes("://") || /(?:^|\/)(?:SKILL|AGENTS|CLAUDE)\.md:/i.test(path)) return;
		const symbol = /^(.+\.[cm]?[jt]sx?)#([\w$]+)(?::raw)?$/.exec(path);
		const range = /^(.+:\d+-\d+(?:,\d+-\d+)*):delta$/.exec(path);
		if (!symbol && !range) return;
		const raw = `${symbol?.[1] ?? range?.[1]}:raw`;
		pending.set(event.toolCallId, { path: raw, symbol: symbol?.[2] });
		return { input: { ...event.input, path: raw } };
	});
	function clearEvidence() {
		pending.clear();
		resident.clear();
	}
	pi.on("agent_end", clearEvidence);
	pi.on("session_switch", clearEvidence);
	pi.on("session_tree", clearEvidence);
	pi.on("session_compact", clearEvidence);
	pi.on("tool_result", async (event, ctx) => {
		const selection = pending.get(event.toolCallId);
		if (!selection) {
			const path = event.input.path;
			if (event.toolName === "read" && !event.isError && !event.parentToolCallId && typeof path === "string" &&
				path.startsWith("local://") && await recoveredArtifact(ctx.sessionManager, path)) {
				return { details: { ...event.details as Details, contextRecovery: true } };
			}
			const prior = await fold(event, ctx.sessionManager, pi, resident);
			const block = event.content[0];
			const details = event.details as Details | undefined;
			if (event.toolName !== "read" || event.isError || event.parentToolCallId || typeof path !== "string" ||
				details?.raw || details?.isDirectory || event.content.length !== 1 || block.type !== "text" ||
				block.text.length > MAX_RESULT || !/\.[cm]?[jt]sx?$/i.test(path)) return prior;
			const name = namedLookup(path, intentFor(event, ctx.sessionManager));
			if (!name) return prior;
			const body = selectSymbol(path, name, block.text, details);
			if (!body) return prior;
			const previous = prior?.content[0];
			const before = previous?.type === "text" ? previous.text : block.text;
			const text = `[Declaration: ${name}; use :raw for full source]\n${body}`;
			if (text.length >= before.length) return prior;
			const symbolRead = measure("auto", details?.resolvedPath ?? path, before, text);
			if (symbolRead.after >= symbolRead.before) return prior;
			// A declaration isn't a whole-file version. Never use it as a delta base.
			const evidence = prior?.details.contextEvidence;
			return {
				content: [{ ...block, text }],
				details: { ...details, symbolRead, contextEvidence: evidence && "artifact" in evidence
					? { ...evidence, file: undefined } : undefined },
			};
		}
		pending.delete(event.toolCallId);
		const block = event.content[0];
		if (event.isError || event.toolName !== "read" || event.input.path !== selection.path ||
			event.content.length !== 1 || block.type !== "text") return;
		const details = event.details as Details | undefined;
		if (selection.symbol) {
			const file = selection.path.slice(0, -4);
			// Only parse the approved, redacted read. A tool-result hook cannot
			// delegate further pages to the reader or trust an unredacted spill.
			const body = block.text.length <= 4 * MAX_RESULT && selectSymbol(file, selection.symbol, block.text, details);
			if (body) return {
				content: [{ ...block, text: body }],
				details: { ...details, symbolRead: measure("explicit", details?.resolvedPath ?? file, block.text, body) },
			};
			const note = `[Could not verify one complete declaration for ${selection.symbol}. Search ${file} with grep for ${selection.symbol}, then read ${file}:N-M:raw around its definition. Native read follows.]`;
			const text = `${note}\n${block.text}`;
			return {
				content: [{ ...block, text }],
				details: { ...details, symbolFallbackTokens: tokenDifference(`${note}\n`, "") },
			};
		}
		if (block.text.length > MAX_RESULT || incomplete(block.text, details)) return;
		const journal = ctx.sessionManager;
		if (!resident.size || !journal.getSessionFile()) return;
		function* visibleRanges() {
			const outputs = new Map<string, string>();
			for (const entry of history(journal, true)) {
				const { message } = entry;
				if (message.role === "toolResult" && message.toolName === "read") {
					const wire = residentText(entry, resident, event.toolCallId);
					if (wire) outputs.set(message.toolCallId, wire);
				}
				if (message.role !== "assistant") continue;
				for (const call of message.content) {
					if (call.type !== "toolCall" || call.name !== "read") continue;
					const path = call.arguments.path;
					const text = outputs.get(call.id);
					if (text && typeof path === "string" && /:raw(?:$|:)/.test(path)) yield { path, text };
				}
			}
		}
		const body = difference(selection.path, block.text, visibleRanges());
		if (!body) return;
		const session = journal.getSessionId();
		const artifact = await journal.saveArtifact(block.text).catch(() => undefined);
		if (!artifact || journal.getSessionId() !== session) return;
		const text = `${body}\n[Unchanged lines omitted; full: local://${artifact}.log:raw]`;
		return {
			content: [{ ...block, text }],
			details: { ...details, contextEvidence: { artifact, hash: digest(block.text), keptOut: tokenDifference(block.text, text) } },
		};
	});
	const { Type } = pi.typebox;
	pi.registerTool({
		name: "context_recall",
		label: "Context recall",
		description: "Search branch history by query or symbol. Repeat with cursor=nextCursor for older entries. Page originals by id (eN or journal ID) and offset, even after compaction.",
		loadMode: "discoverable",
		approval: "read",
		parameters: Type.Object({
			query: Type.Optional(Type.String({ minLength: 1 })),
			symbol: Type.Optional(Type.String({ minLength: 1 })),
			id: Type.Optional(Type.String({ minLength: 1 })),
			offset: Type.Optional(Type.Integer({ minimum: 0 })),
			cursor: Type.Optional(Type.String({ minLength: 1 })),
		}),
		async execute(_call, options, signal, _update, ctx) {
			const result = await recall(ctx.sessionManager, options, signal);
			const recovered = typeof result !== "string" && result.evidence && result.text.length > 0;
			return {
				content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }],
				details: recovered ? { contextRecovery: true } : {},
			};
		},
	});
}
