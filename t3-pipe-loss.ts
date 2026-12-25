/**
 * Notice for commands whose piped data omp's embedded bash can lose without an error.
 *
 * Two faults of the prebuilt native shell (`pi_natives.<platform>.node`, seen on omp 19.8.14):
 *
 * - `gen | cmp - <(prog)` and `gen | while read -r f; do prog "$f" & done`: `prog` inherits the pipe on its
 *   stdin, the shell copies the pipe ahead for it, and a builtin reading the same pipe skips those bytes
 *   (can1357/oh-my-pi#23555; its fix, in the release after 19.8.14, is for Linux only). `prog </dev/null`
 *   avoids it.
 * - `gen | tee >(wc -c >n)`, `tee >(…) | …` and `tee >(…) &`: a builtin in the substitution is ended
 *   with the pipeline stage, before it has read its input.
 *
 * Copied into omp as `src/tools/t3-pipe-loss.ts`. Drop it when a release has both fixes.
 */

export const PIPE_LOSS_NOTICE =
	"[unreliable result: this shell can silently lose piped data shared with <(…), >(…) or a background `&`; rerun with temp files, or `</dev/null` on the program in <(…) or before `&`]";

/** A list the scanner is in. */
interface List {
	kind: "script" | "( )" | "{ }" | "loop" | "substitution";
	/** Its commands' stdin is a pipe of the list around it. */
	base: boolean;
	/** The current command's stdin is a pipe. */
	piped: boolean;
	/** The current pipeline has a `>( )`. */
	output: boolean;
	/** So had one before it in this list. */
	before: boolean;
	/** A `<( )` whose programs inherit a pipe, unless they are given another stdin. */
	shares: boolean;
	/** A redirection on this command, not text in one of its arguments. */
	nullStdin: boolean;
	quoted?: boolean;
}

const NULL_STDIN = /^<\s*\/dev\/null(?=$|[\s;&|()<>])/;

/** Whether `command` has one of the shapes above. A scan, not a parse: a rare odd script may be misjudged. */
export function mayLosePipedData(command: string): boolean {
	if (!command.includes("<(") && !command.includes(">(") && !command.includes("|")) return false;
	const lists: List[] = [];
	const open = (kind: List["kind"], base: boolean, shares = false) => {
		lists.push({ kind, base, piped: base, output: false, before: false, shares, nullStdin: false });
	};
	open("script", false);
	const heredocs: { word: string; tabs: boolean }[] = [];
	// Whether a word here would be a command's name (or a keyword).
	let naming = true;
	for (let i = 0; i < command.length; i++) {
		const list = lists.at(-1)!;
		const ch = command[i]!;
		const next = command[i + 1];
		if (list.quoted) {
			if (ch === "\\") i++;
			else if (ch === '"') list.quoted = false;
			else if (ch === "$" && next === "(") {
				open("substitution", list.piped && command[i + 2] !== "(");
				naming = true;
				i++;
			}
			continue;
		}
		if (ch === "\\" && next === "\n") {
			i++;
			continue;
		}
		const wordStart = i === 0 || /[\s;&|(){}]/.test(command[i - 1]!);
		const keyword = naming && wordStart ? /^[a-z{}!]+(?=[\s;&|)]|$)/.exec(command.slice(i, i + 8))?.[0] : undefined;
		if (/\s/.test(ch) && ch !== "\n") continue;
		if (ch === "#" && wordStart) {
			i = end(command.indexOf("\n", i), command) - 1;
			continue;
		}
		if (keyword && /^(?:do|then|else|elif|time|!)$/.test(keyword)) {
			i += keyword.length - 1;
			list.nullStdin = false;
			continue;
		}
		if (keyword && /^(?:\{|while|until|for|select|if|case)$/.test(keyword)) {
			i += keyword.length - 1;
			open(keyword === "{" ? "{ }" : "loop", list.piped);
			// The words after `for`, `select` and `case` are no commands.
			naming = !/^(?:for|select|case)$/.test(keyword);
			continue;
		}
		const closes =
			list.kind === "{ }"
				? keyword === "}"
				: list.kind === "loop"
					? keyword !== undefined && /^(?:done|fi|esac)$/.test(keyword)
					: ch === ")" && list.kind !== "script";
		// A newline after `|` continues the pipeline, even across a comment.
		if (ch === "\n" && list.piped && naming && !heredocs.length) continue;
		naming = false;
		if (closes) {
			if (list.shares && !list.nullStdin) return true;
			lists.pop();
			if (list.kind !== "substitution") lists.at(-1)!.output ||= list.output || list.before;
			i += (keyword?.length ?? 1) - 1;
		} else if (ch === "\\") {
			i++;
		} else if (ch === "'") {
			i = end(command.indexOf("'", i + 1), command);
		} else if (ch === '"') {
			list.quoted = true;
		} else if (ch === "<" && next === "<" && command[i + 2] === "<") {
			i += 2;
		} else if (ch === "<" && next === "<") {
			const [text, dash, word] = /^<<(-?)\s*(\S*?)(?=[\s;&|()<>]|$)/.exec(command.slice(i))!;
			if (word) heredocs.push({ word: word.replace(/['"\\]/g, ""), tabs: dash === "-" });
			i += text.length - 1;
		} else if ((ch === "<" || ch === ">") && next === "(") {
			if (ch === ">" && list.piped) return true;
			if (ch === ">") list.output = true;
			// Its own stdin is not the shape: `<(a | b)` is judged by what is in it.
			open("substitution", false, list.piped);
			naming = true;
			i++;
		} else if (ch === "<" && NULL_STDIN.test(command.slice(i))) {
			list.nullStdin = true;
		} else if (ch === "(") {
			// An arithmetic expression's `&` is bitwise, not a background job.
			open(command[i - 1] === "$" ? "substitution" : "( )", list.piped && next !== "(");
			naming = true;
		} else if (ch === "|" && next !== "|" && command[i - 1] !== ">") {
			if (list.output) return true;
			list.piped = true;
			naming = true;
			if (next === "&") i++;
		} else if (ch === "&" && next !== "&" && (next === ">" || /[<>]/.test(command[i - 1] ?? ""))) {
			// `&>`, `>&`, `<&`
		} else if (ch === ")") {
			naming = true; // A `case` pattern's.
		} else if (ch === ";" || ch === "&" || ch === "|" || ch === "\n") {
			if (ch === "&" && next !== "&") {
				if (list.output || (list.base && !list.nullStdin)) return true;
			}
			if (ch === next && ch !== "\n") i++;
			list.piped = list.base;
			list.before ||= list.output;
			list.output = false;
			if (ch === "\n") {
				for (const { word, tabs } of heredocs.splice(0)) {
					for (let line: string | undefined; line !== word && i < command.length; ) {
						const stop = end(command.indexOf("\n", i + 1), command);
						line = command.slice(i + 1, stop);
						if (tabs) line = line.replace(/^\t+/, "");
						i = stop;
					}
				}
			}
			if (list.kind !== "substitution") list.nullStdin = false;
			naming = true;
		}
	}
	return false;
}

function end(index: number, command: string): number {
	return index < 0 ? command.length : index;
}
