import { expect, test } from "bun:test";
import { preview, delta, symbolOffset } from "./preview";
import { declaration, difference } from "./windows";
import { measure, namedLookup, selectSymbol } from "./symbols";

const lines = Array.from({length: 280}, (_, i) => `worker ${i}: completed a routine operation`);

test("only bare JS/TS reads with one precise name qualify for automatic selection", () => {
	expect(namedLookup("src/http.ts", "Inspect retryRequest behavior")).toBe("retryRequest");
	expect(namedLookup("view.jsx", "Reading `render`")).toBe("render");
	expect(namedLookup("worker.mjs", "Check timeout()")).toBe("timeout");
	for (const path of ["x.ts:raw", "x.ts:2-10", "x.py", "local://x.ts", "x.ts,y.ts"]) {
		expect(namedLookup(path, "Checking retryRequest")).toBeUndefined();
	}
	for (const intent of ["Checking retryRequest and retryPolicy", "Checking retryRequest callers", "Module overview", "Read entire retryRequest implementation"]) {
		expect(namedLookup("x.ts", intent)).toBeUndefined();
	}
});

test("select a complete numbered declaration only when native source is intact", () => {
	const code = "function retryRequest() {\n  return 4;\n}";
	const source = "[x.ts#A4BC]\n1:const before = 0;\n2:function retryRequest() {\n3:  return 4;\n4:}";
	const pick = (text: string) => selectSymbol("x.ts", "retryRequest", text, { rowPrefixes: true });
	expect(pick(source)).toBe(code);
	expect(pick(source.replace("3:", "5:"))).toBeUndefined();
	expect(selectSymbol("x.ts", "retryRequest", code, { fileSize: 12000 })).toBeUndefined();
	expect(selectSymbol("x.ts", "retryRequest", code, { summary: {} })).toBeUndefined();
	expect(selectSymbol("x.ts", "retryRequest", code, { conflictCount: 1 })).toBeUndefined();
});

test("read accounting treats special token spellings as literal source", () => {
	const result = measure("auto", "x.ts", "hello world", "hello");
	expect([result.before, result.after]).toEqual([2, 1]);
	expect(measure("auto", "x.ts", "<|endoftext|>", "hello").before).toBeGreaterThan(1);
});

test("delta uses exact source coordinates, retains edits and refuses absent context", () => {
	const prior = [{path: "a.ts:1-80:raw", text: lines.slice(0,80).join("\n")}];
	const current = lines.slice(20,90);
	current[20] = "changed";
	const text = current.join("\n");
	const result = difference("a.ts:21-90:raw", text, prior);
	expect(result).toContain("[L41]\nchanged");
	expect(result).toContain("[L81]\n" + lines[80]);
	expect(result).not.toContain(lines[38]);
	expect(difference("b.ts:21-90:raw", text, prior)).toBeUndefined();
	expect(difference("a.ts:21-90:raw", text, [])).toBeUndefined();
	expect(difference("a.ts:21-91:raw", text, prior)).toBeUndefined();
});

test("AST selects the complete nested body and rejects ambiguous or incomplete matches", () => {
	const code = "export function work() { if (ok) { return '}'; } }";
	expect(declaration("test.ts", `work();\n${code}\nfunction other() {}`, "work")).toBe(code);
	expect(declaration("test.ts", code + "\n" + code, "work")).toBeUndefined();
	expect(declaration("test.ts", code.slice(0,-1), "work")).toBeUndefined();
});

test("a named declaration and distant diagnostics survive without a head-only cut", () => {
	const input = [...lines];
	input[150] = "export function recordHit() {";
	input[151] = "  return cache.increment();";
	input[180] = "index.ts:18:2: error TS1000: missing argument";
	input[208] = "[cut: local://11.log]";
	const result = preview(input.join("\n"), "Checking recordHit in the cache");
	expect(result).toContain(input[150] + "\n" + input[151]);
	expect(result).toContain(input[180]);
	expect(result).toContain(input[208]);
	expect(result).not.toContain(input[70]);
	expect(result).toContain("[… ");
});

test("an identifier in an oversized line prevents an unrelated preview", () => {
	const input = [...lines];
	input[100] = `const requestedValue = '${"a".repeat(3500)}';`;
	expect(preview(input.join("\n"), "Inspect requestedValue")).toBeUndefined();
});

test("never truncate a long single record or a result dominated by diagnostic lines", () => {
	expect(preview(lines.join(""), "")).toBeUndefined();
	expect(preview(lines.map(line => `error: ${line}`).join("\n"), "")).toBeUndefined();
});

test("changed and deleted lines use the saved version as their coordinate system", () => {
	const before = lines.join("\n");
	const changed = [...lines];
	changed.splice(120, 2, "changed line");
	const diff = delta(before, changed.join("\n"), "e12");
	expect(diff).toContain("e12: at line 121, replace 2 lines with 1");
	expect(diff).toContain(`${lines[119]}\nchanged line\n${lines[122]}`);
	expect(delta(before, lines.slice(1).join("\n"), "e13")).toContain("at line 1, replace 1 lines with 0");
	expect(delta(before, before, "e14")).toBe("[Unchanged since e14]");
});

test("symbol reads prefer definitions rather than a call, named substring, or initializer", () => {
	const src = "recordHit();\nconst seen = recordHit();\nfunction recordHit2() {}\nexport function recordHit() {}";
	expect(symbolOffset(src, "recordHit")).toBe(src.lastIndexOf("recordHit"));
	expect(symbolOffset(src, "record")).toBe(-1);
});
