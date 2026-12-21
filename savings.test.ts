import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { trackSavings } from "./savings";

test("turn metrics count chained reductions, exclude recovered credit and isolate new user requests", () => {
	const dir = mkdtempSync(join(tmpdir(), "tool-savings-"));
	const file = join(dir, "test.sqlite");
	function session() {
		const handlers = new Map<string, (event: object, ctx: object) => void>();
		const on = (key: string, fn: (event: object, ctx: object) => void) => {
			handlers.set(key, fn);
			return () => handlers.delete(key);
		};
		trackSavings({ on, events: { on } } as unknown as ExtensionAPI, file);
		const emit = (name: string, event = {}) => handlers.get(name)!(event, { sessionManager: { getCwd: () => dir } });
		function read(id: string, details: object, path = "private.json") {
			emit("turn_end", {
				message: { role: "assistant", content: [{ type: "toolCall", id, arguments: { path } }] },
				toolResults: [{ role: "toolResult", toolCallId: id, toolName: "read", details, content: [{ type: "text", text: "hello world" }] }],
			});
		}
		return { emit, read };
	}
	const a = session(), b = session();
	try {
		a.emit("context-economy:json", { id: "1", before: "[1, 2]", after: "[1,2]" });
		a.read("1", { contextEvidence: { keptOut: 12 } });
		b.read("1", {});
		a.emit("context-economy:json", { id: "2", before: "[1, 2]", after: "[1,2]" });
		a.read("2", { contextEvidence: { keptOut: 15 } });
		a.emit("message_start", { message: { role: "user" } });
		a.read("3", { symbolRead: { before: 30, after: 5 } });
		a.read("4", {}, "private.json:20-40");
		a.read("5", {}, "local://7.log:raw");
		a.read("6", { contextRecovery: true }, "local://8.log:raw");
		const db = new Database(file, { readonly: true });
		try {
			expect(db.query(`SELECT sum(results) AS n, sum(jsonTokens) AS json, sum(foldTokens) AS fold,
				sum(symbolTokens) AS symbols, sum(directCalls) AS calls, sum(directTokens) AS tokens,
				sum(possibleCalls) AS possible, sum(possibleTokens) AS ambiguous, sum(excluded) AS credit FROM savings_v2`).get())
				.toEqual({ n: 7, json: 2, fold: 27, symbols: 25, calls: 1, tokens: 2, possible: 3, ambiguous: 6, credit: 0 });
		} finally { db.close(); }
	} finally {
		a.emit("session_shutdown");
		b.emit("session_shutdown");
		rmSync(dir, { recursive: true, force: true });
	}
});
