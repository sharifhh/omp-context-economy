import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { ExtensionAPI, SessionEntry } from "@oh-my-pi/pi-coding-agent";
import contextEconomy from "./index";
import { report } from "./symbols";

const lines = (n: number) => Array.from({ length: n }, (_, i) => `item ${i}: completed a routine operation`).join("\n");
const content = (text: string) => [{ type: "text", text }];
const result = (toolCallId: string, text: string, details = {}, toolName = "read") => ({
	role: "toolResult", toolName, toolCallId, content: content(text), details,
});

function extension() {
	type Response = { content: { text: string }[]; details: { symbolRead?: object; contextRecovery?: boolean } };
	type Handler = (event: object, ctx: object) => object | undefined;
	const hooks = new Map<string, Handler>();
	let execute: (...args: unknown[]) => Promise<Response>;
	const schema = (value: unknown) => value;
	contextEconomy({
		on(name: string, handler: Handler) { hooks.set(name, handler); },
		events: { on: () => () => {} },
		getActiveTools: () => ["read"],
		registerCommand() {},
		typebox: { Type: { Object: schema, Optional: schema, String: schema, Integer: schema } },
		registerTool(tool: { execute: typeof execute }) { execute = tool.execute; },
	} as unknown as ExtensionAPI);
	const entries = new Map<string, object>();
	let leaf: string | null = null;
	const saved: string[] = [], opened: string[] = [];
	const sessionManager = {
		getSessionId: () => "session", getSessionFile: () => "journal", getCwd: () => "/project",
		getEntry: (id: string) => entries.get(id), getLeafEntry: () => leaf && entries.get(leaf),
		saveArtifact: async (text: string) => String(saved.push(text)),
		getArtifactPath: async (id: string): Promise<string | null> => { opened.push(id); return null; },
	};
	const ctx = { sessionManager };
	const emit = (name: string, event: object) => hooks.get(name)!(event, ctx);
	return {
		sessionManager, opened, saved,
		append(id: string, message: object, type = "message") {
			entries.set(id, { id, parentId: leaf, type, message });
			leaf = id;
		},
		branch(id: string) { leaf = id; },
		messages(messages: object[]) { emit("before_provider_request", { payload: { messages } }); },
		wire(id: string, output: string) {
			emit("before_provider_request", { payload: { input: [{ type: "function_call_output", call_id: id, output }] } });
		},
		async read(text: string, details = {}, path = "x.ts", i = "overview") {
			const args = { toolName: "read", toolCallId: "current", input: { path, i } };
			const rewrite = emit("tool_call", args);
			return emit("tool_result", { ...args, ...rewrite, content: content(text), details }) as Promise<Response | undefined>;
		},
		recallResult: (options: object) => execute("id", options, undefined, undefined, ctx),
		async recall(options: object) {
			const page = await execute("id", options, undefined, undefined, ctx);
			return page.content[0].text as string;
		},
	};
}

test("a hidden or shaken journal result proves neither a file version nor repeated output", async () => {
	const app = extension(), text = lines(45);
	const first = await app.read(text);
	app.append("base", result("old|item", text, first?.details));
	for (const output of ["[shaken]", text.slice(0, -1)]) {
		app.wire("old", output);
		expect((await app.read(text))?.content[0].text).toBe(text);
		expect((await app.read(text, {}, "other.ts"))?.content[0].text).toBe(text);
	}
	expect(app.saved).toEqual([]);
	app.wire("old", text);
	expect((await app.read(text))?.content[0].text).toContain("Unchanged since base");
	expect((await app.read(text, {}, "other.ts"))?.content[0].text).toContain("Repeated output");
	app.append("compacted", {}, "compaction");
	expect((await app.read(text))?.content[0].text).toBe(text);
});

test("single-line results reuse exact cached prefix text, not hidden, changed or mixed content", async () => {
	const text = JSON.stringify({ ids: Array.from({ length: 400 }, (_, i) => i) });
	for (const message of [
		{ role: "tool", tool_call_id: "old", content: text },
		{ role: "user", content: [{ type: "tool_result", tool_use_id: "old", content: [{ type: "text", text }] }] },
	]) {
		const app = extension();
		app.append("base", result("old", text, {}, "bash"));
		app.messages([message]);
		expect((await app.read(text, {}, "data.json"))?.content[0].text).toContain("Repeated output");
		expect(app.saved).toEqual([text]);
		expect((await app.read(text.replace("399", "401"), {}, "data.json"))?.content[0].text).toContain("401");
		app.messages([{ role: "user", content: [{ type: "tool_result", tool_use_id: "old",
			content: [{ type: "text", text }, { type: "text", text: "changed" }] }] }]);
		expect((await app.read(text, {}, "data.json"))?.content[0].text).toBe(text);
	}
});

test("an exact wire preview never authorizes a delta against its unseen snapshot", async () => {
	const app = extension(), text = lines(120);
	const first = await app.read(text);
	if (!first) throw new Error("Expected a preview");
	app.append("base", result("old", first.content[0].text, first.details));
	app.wire("old", first.content[0].text);
	const second = await app.read(text.replace("item 58", "edited 58"));
	expect(second?.content[0].text).not.toContain("Result delta");
	expect(app.opened).toEqual([]);
});

test("native shaped, partial, spilled, and plain raw results are not folded or re-saved", async () => {
	const app = extension(), text = `function wantedName() {}\n/*${lines(100)}*/`;
	for (const details of [{ spotlight: { steps: ["window"] } }, { meta: { truncation: { artifactId: "2" } } },
		{ meta: { limits: { columnMax: 400 } } }, { truncation: {} }, { summary: {} }, { artifactId: "8" }]) {
		expect(await app.read(text, details, "x.ts", "Inspect wantedName")).toBeUndefined();
	}
	for (const tail of ["[cut: local://3.log]", "… [20-150]", "↺ :1-60", "[More lines in file (big)]", "[:raw truncated at 12000 chars]"]) {
		expect(await app.read(`${text}\n${tail}`)).toBeUndefined();
	}
	expect(await app.read(text, { raw: true }, "x.ts:raw")).toBeUndefined();
	expect(app.saved).toEqual([]);
	const automatic = await app.read(text, { spotlight: { steps: ["none"] } }, "x.ts", "Inspect wantedName");
	expect(automatic?.content[0].text).toContain("[Declaration: wantedName");
});

test("explicit late declarations work on intact large native reads, not parseable capped pages", async () => {
	const app = extension();
	const body = "export function wantedName() { return 42; }";
	const full = `/*${lines(1900)}*/\n${body}`;
	const selected = await app.read(full, { raw: true, fileSize: full.length }, "x.ts#wantedName");
	expect(selected?.content[0].text).toBe(body);
	for (const page of [body, "function other() {}\n[:raw truncated at 12000 chars: Read on with x.ts:90-180:raw.]"]) {
		const response = await app.read(page, { raw: true, fileSize: full.length }, "x.ts#wantedName");
		if (!response) throw new Error("Expected declaration recovery instructions");
		expect(response.content[0].text).toContain("grep for wantedName");
		expect(response.content[0].text).toContain("x.ts:N-M:raw");
		expect(response.content[0].text.endsWith(page)).toBe(true);
		expect(response.details.symbolRead).toBeUndefined();
	}
	expect(app.opened).toEqual([]);
});

test("recall bounds misses, pages omitted history and checks hashes, selected branch and clear boundaries", async () => {
	const app = extension();
	const dir = mkdtempSync(`${import.meta.dir}/.recall-`);
	try {
		const original = `declaration in omitted lines\n${lines(150)}`;
		await Bun.write(`${dir}/1.log`, original);
		app.sessionManager.getArtifactPath = async id => { app.opened.push(id); return `${dir}/${id}.log`; };
		function add(n: number) {
			const ref = { artifact: String(n), hash: Bun.CryptoHasher.hash("sha256", original, "hex"), keptOut: 100 };
			app.append(`entry-${n}`, result(`call-${n}`, "preview", { contextEvidence: ref }));
		}
		add(100);
		app.append("clear", {}, "reset_boundary");
		add(1);
		app.append("compact", {}, "compaction");
		add(99);
		app.branch("compact");
		for (let i = 2; i <= 14; i++) add(i);
		const query = "declaration in omitted lines";
		const page = JSON.parse(await app.recall({ query }));
		expect(app.opened.length).toBeLessThan(14);
		expect(page.nextCursor).toBeTruthy();
		expect(await app.recall({ query, cursor: page.nextCursor })).toContain(query);
		const recent = (await app.recall({})).split("\n").map(line => JSON.parse(line));
		expect(await app.recall({ cursor: recent.at(-1).nextCursor })).toContain('"entry-8"');
		app.opened.length = 0;
		const found = JSON.parse(await app.recall({ id: "e1" }));
		expect(found.text).toBe(original.slice(0, 4000));
		expect(app.opened).toEqual(["1"]);
		expect(JSON.parse(await app.recall({ id: found.id, offset: found.nextOffset })).text).toBe(original.slice(4000));
		expect((await app.recallResult({ id: found.id })).details.contextRecovery).toBe(true);
		expect((await app.recallResult({ query })).details.contextRecovery).toBeUndefined();
		expect((await app.recallResult({ id: "e1", offset: original.length })).details.contextRecovery).toBeUndefined();
		const read = (path: string) => app.read(original, { raw: true }, path);
		expect((await read("local://1.log:5-10:raw"))?.details.contextRecovery).toBe(true);
		for (const id of [99, 100, 999]) expect((await read(`local://${id}.log:raw`))?.details.contextRecovery).toBeUndefined();
		expect((await read("local://1.log;other.ts"))?.details.contextRecovery).toBeUndefined();
		await Bun.write(`${dir}/1.log`, "recycled");
		expect(await app.recall({ id: "e1" })).toContain("missing or changed");
		expect((await read("local://1.log:raw"))?.details.contextRecovery).toBeUndefined();
		expect((await app.recallResult({ id: "e1" })).details.contextRecovery).toBeUndefined();
		for (const id of [99, 100]) {
			expect(await app.recall({ id: `e${id}` })).toContain("No matching");
			expect(await app.recall({ cursor: `entry-${id}` })).toContain("not on this branch");
			expect(app.opened).not.toContain(String(id));
		}
	} finally {
		rmSync(dir, { recursive: true });
	}
});

test("a stalled snapshot cannot trap older search results behind the same cursor", async () => {
	const app = extension();
	app.append("older", result("old", "needle"));
	app.append("slow", result("slow", "preview", { contextEvidence: { artifact: "2", hash: "hash" } }));
	const stalled = Promise.withResolvers<null>();
	app.sessionManager.getArtifactPath = () => stalled.promise;
	try {
		const page = JSON.parse(await app.recall({ query: "needle" }));
		expect(page.timedOut).toBe("e2");
		expect(page.nextCursor).toBe("older");
		expect(await app.recall({ query: "needle", cursor: page.nextCursor })).toContain("needle");
	} finally {
		stalled.resolve(null);
	}
});

test("report deducts only direct recovery, not duplicate reads, unrelated artifacts or searches", () => {
	const entries: object[] = [];
	function call(id: string, path: string, details = {}, name = "read") {
		const part = { type: "toolCall", name, id, arguments: { path } };
		entries.push({ role: "assistant", content: [part], usage: { cost: { total: 0.01 } } }, result(id, "hello world", details, name));
	}
	call("a", "x.ts", { symbolRead: { mode: "auto", path: "x.ts", before: 20, after: 2 }, contextEvidence: { keptOut: 40 } });
	call("b", "./x.ts:40-90:raw");
	call("c", "x.ts:40-90:raw");
	call("compact", "x.ts#retry", { symbolRead: { mode: "explicit", path: "x.ts", before: 100, after: 2 } });
	call("d", "local://42.log:raw");
	call("e", "", {}, "context_recall");
	call("direct", "", { contextRecovery: true }, "context_recall");
	entries.push({ role: "user" });
	call("f", "x.ts:40-90:raw");
	const branch = entries.map(message => ({ type: "message", message })).reverse() as SessionEntry[];
	branch.push({ type: "compaction" } as SessionEntry);
	const output = report(branch, "/project");
	expect(output).toContain("gross: 156");
	expect(output).toContain("duplicate read: 1 call, 2 tokens");
	expect(output).toContain("Possible follow-ups (not deducted): 5 calls, 10 tokens");
	expect(output).toContain("Direct recovery: 1 call, 2 tokens · estimated net: 154");
	expect(output).toContain("Observed compactions: 1 · $0.080000 recorded cost");
});
