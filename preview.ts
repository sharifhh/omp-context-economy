const LIMIT = 2000;
export const PREVIEW_THRESHOLD = LIMIT + 300;
const DIAGNOSTIC = /(?:^|\s)(?:error(?:\s+[A-Z]+\d+)?[: ]|fatal:|panic:|exception:|traceback |fail(?:ed)?[ :]|warning:|assertionerror|conflict |[✗✘])|^\[(?:exit code|cut:|Showing lines|took |truncated)|(?:local|proc):\/\/\d+/i;
const DECLARATION = /^\s*(?:\d+[|:]\s*)?(?:(?:export|default|public|private|static|async|pub|abstract|declare|unsafe)\s+)*(?:interface|class|function|def|fn|func|type|enum|struct|const|let|var|trait|impl|module|record)\s+/;
const WORD = /[\p{L}_$][\p{L}\p{N}_$]*/gu;
const METHOD = /^\s*(?:(?:private|public|static|async)\s+)*#?$/;
const NOISE = new Set("this from that with into they where when these what code file files reading checking finding looking showing getting inspect inspecting lines current results output verify verifying using command after before around about which would should there their".split(" "));

function terms(intent: string) {
	const weights = new Map<string, number>();
	for (const word of intent.match(WORD) ?? []) {
		const key = word.toLowerCase();
		if (key.length < 3 || NOISE.has(key)) continue;
		if (/[a-z][A-Z]|[_$]|^[A-Z]{2}/.test(word)) weights.set(key, 8);
		else if (!weights.has(key)) weights.set(key, 2);
	}
	return weights;
}

function render(lines: string[], keep: Uint8Array) {
	const out: string[] = [];
	for (let i = 0; i < lines.length;) {
		if (keep[i]) { out.push(lines[i++]); continue; }
		const start = ++i;
		while (i < lines.length && !keep[i]) i++;
		out.push(start === i ? `[… ${i}]` : `[… ${start}-${i}]`);
	}
	return out.join("\n");
}

// Line numbers refer to the saved result, never to an inferred source location.
export function preview(text: string, intent: string) {
	if (text.length <= PREVIEW_THRESHOLD) return;
	const lines = text.split("\n");
	if (lines.length < 4) return;
	const keep = new Uint8Array(lines.length);
	const weights = terms(intent);
	const ranked: { index: number; score: number }[] = [];
	let remaining = LIMIT - 120;
	function select(i: number) {
		if (i < 0 || i >= lines.length || keep[i]) return;
		keep[i] = 1;
		remaining -= lines[i].length + 1;
	}
	select(0);
	select(lines.length - 1);
	for (const [i, line] of lines.entries()) {
		if (DIAGNOSTIC.test(line)) select(i);
		if (remaining < 0) return;
		if (keep[i] || !line.trim()) continue;
		const declaration = DECLARATION.test(line);
		let score = declaration || /^#{1,4} /.test(line) ? 1 : 0;
		if (weights.size) {
			const matched = new Set<string>();
			for (const word of line.toLowerCase().match(WORD) ?? []) {
				const weight = weights.get(word);
				if (weight && !matched.has(word)) {
					score += weight * (declaration ? 2 : 1);
					matched.add(word);
				}
			}
		}
		if (score) ranked.push({ index: i, score });
	}
	ranked.sort((a, b) => b.score - a.score);
	// Keep contiguous neighborhoods, not a bag of unrelated matching lines.
	const add = (i: number) => {
		if (i >= 0 && i < lines.length && lines[i].length + 1 <= remaining) select(i);
	};
	for (const { index } of ranked.slice(0, 8)) {
		add(index);
		if (!keep[index]) continue;
		for (const distance of [1, 2]) { add(index - distance); add(index + distance); }
	}
	for (let i = 1; remaining > 0 && i < lines.length; i++) {
		add(i);
		add(lines.length - i - 1);
	}
	const excerpt = render(lines, keep);
	if (excerpt.length > LIMIT + 100 || excerpt.length + 240 >= text.length) return;
	// A budget must not hide the identifier that prompted this call.
	for (const word of intent.match(WORD) ?? []) {
		if (weights.get(word.toLowerCase()) === 8 && text.includes(word) && !excerpt.includes(word)) return;
	}
	return excerpt;
}

// A single replacement span is conservative: even two widely separated edits
// never disappear. If the span is large, use the ordinary evidence preview.
export function delta(before: string, after: string, base: string) {
	if (before === after) return `[Unchanged since ${base}]`;
	const a = before.split("\n"), b = after.split("\n");
	let first = 0, oldEnd = a.length, end = b.length;
	while (first < oldEnd && first < end && a[first] === b[first]) first++;
	while (oldEnd > first && end > first && a[oldEnd - 1] === b[end - 1]) { oldEnd--; end--; }
	const excerpt = b.slice(Math.max(0, first - 2), end + 2).join("\n");
	const header = `[Result delta vs ${base}: at line ${first + 1}, replace ${oldEnd - first} lines with ${end - first}; ±2 context]`;
	if (excerpt.length + header.length + 180 < after.length && excerpt.length <= LIMIT) return `${header}\n${excerpt}`;
}

// Literal identifiers only. Prefer declarations over mentions, even if a call
// or a test occurs earlier. This operates on a saved snapshot, never live disk.
export function symbolOffset(text: string, symbol: string) {
	let first = -1, start = 0;
	while (start < text.length) {
		const newline = text.indexOf("\n", start);
		const line = text.slice(start, newline < 0 ? text.length : newline);
		if (line.includes(symbol)) {
			const matches = line.matchAll(WORD);
			for (const match of matches) {
				if (match[0] !== symbol) continue;
				const at = start + match.index;
				const prefix = line.slice(0, match.index);
				const rest = line.slice(match.index + symbol.length);
				const declaration = prefix.match(DECLARATION);
				if (declaration && !prefix.slice(declaration[0].length).trim()) return at;
				if (METHOD.test(prefix) && /^\s*\([^;]*\)\s*(?::[^;{]*)?\s*\{/.test(rest)) return at;
				if (first === -1) first = at;
				break;
			}
		}
		if (newline < 0) break;
		start = newline + 1;
	}
	return first;
}
