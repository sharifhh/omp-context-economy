import type TypeScript from "typescript";

// Loaded on the first symbol read: the compiler costs every process tens of MB.
let ts: typeof TypeScript;
export function parseWindow(path: string, text: string) {
	const match = /^(.+?):(\d+-\d+(?:,\d+-\d+)*)$/.exec(path.replace(/:raw(?=:|$)/, ""));
	if (!match) return;
	const lines = text.split("\n");
	if (!lines.at(-1)) lines.pop();
	const numbers: number[] = [];
	for (const part of match[2].split(",")) {
		const [start, end] = part.split("-").map(Number);
		if (!Number.isSafeInteger(end) || start < 1 || end < start || end - start >= lines.length) return;
		for (let n = start; n <= end; n++) numbers.push(n);
	}
	if (lines.length === numbers.length) return { file: match[1], lines, numbers };
}

export function difference(path: string, text: string, resident: Iterable<{ path: string; text: string }>) {
	const next = parseWindow(path, text);
	if (!next) return;
	const seen = new Map<number, string>();
	for (const previous of resident) {
		const old = parseWindow(previous.path, previous.text);
		if (old?.file !== next.file) continue;
		for (const [i, n] of old.numbers.entries()) if (!seen.has(n)) seen.set(n, old.lines[i]);
	}
	if (!seen.size) return;
	const out: string[] = [];
	let last = -1;
	for (const [i, n] of next.numbers.entries()) {
		if (seen.get(n) === next.lines[i]) continue;
		if (last + 1 !== n) out.push(`[L${n}]`);
		out.push(next.lines[i]);
		last = n;
	}
	const body = out.length ? out.join("\n") : "[All requested lines unchanged]";
	if (body.length + 120 < text.length) return body;
}

export function declaration(file: string, text: string, symbol: string) {
	ts ??= require("typescript");
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
	if ("parseDiagnostics" in source && (source.parseDiagnostics as unknown[]).length) return;
	const matches: string[] = [];
	function visit(node: TypeScript.Node) {
		if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) ||
			ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isMethodDeclaration(node) || ts.isVariableDeclaration(node)) {
			if (node.name?.getText(source) === symbol) {
				const target = ts.isVariableDeclaration(node) && ts.isVariableStatement(node.parent.parent) ? node.parent.parent : node;
				matches.push(target.getText(source));
			}
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
	if (matches.length === 1) return matches[0];
}
