/**
 * ACP harness for `commit.draft()` after the client loaded the session again, which gives the
 * session's agent a new `acp:` id, and for draft calls that lack their `await`. Asserted:
 *   1. the draft selects what the agent wrote before the reload, and lists no other agent;
 *   2. `take` without `await` makes the following commit fail and name the call;
 *   3. nothing is committed by then, and the awaited calls commit both files.
 *
 * No credentials, no paid requests. A few seconds.
 * Usage: bun test/acp-commit-reload.ts <omp-t3 launcher>
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finish, runTools } from "./acp-tool-run";

const launcher = process.argv[2];
if (!launcher) {
	console.error("usage: bun test/acp-commit-reload.ts <omp-t3 launcher>");
	process.exit(2);
}

const repo = mkdtempSync(join(tmpdir(), "omp-t3-commit-reload-"));
const git = (...args: string[]) => {
	const run = Bun.spawnSync(["git", ...args], { cwd: repo });
	if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
	return run.stdout.toString().trim();
};
git("init", "-q");
git("-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", "start");
// Nobody's change: a draft leaves it out until `take`.
writeFileSync(join(repo, "taken.txt"), "text\n");

const cell = (...lines: string[]) => ({ name: "eval", arguments: { language: "py", code: lines.join("\n") } });
const [, draft = "", refused = "", count = "", committed = ""] = await runTools(
	launcher,
	repo,
	[
		{ name: "write", arguments: { path: join(repo, "own.txt"), content: "text\n" } },
		cell("d = await commit.draft()"),
		cell('d.take("taken.txt")', 'await d.commit("Too early")'),
		{ name: "bash", arguments: { command: "git rev-list --count HEAD" } },
		cell('await d.take("taken.txt")', 'r = await d.commit("Add both")'),
	],
	[],
	1,
);

const landed = git("log", "-1", "--format=%s", "--name-only").replace(/\s+/g, " ");
const [, , forkPatch = ""] = await runTools(
	launcher,
	repo,
	[
		{ name: "write", arguments: { path: join(repo, "source.txt"), content: "source only\n" } },
		{ name: "write", arguments: { path: join(repo, "fork.txt"), content: "fork only\n" } },
		cell("d = await commit.draft(silent=True)", "print(await d.diff(silent=True))"),
	],
	[],
	{ forkAfter: 1 },
);
finish([
	[/✓ own\.txt/.test(draft) && !draft.includes("Other agents"), `a reloaded session selects its earlier write (${JSON.stringify(draft)})`],
	[/Not awaited, so it did nothing: take\('taken\.txt'\)/.test(refused), `a missing await fails the commit (${refused.split("\n").findLast(line => line.includes("Error")) ?? refused})`],
	[count.trim().startsWith("1"), `the refused commit made none (${count.trim().split("\n")[0]} commit)`],
	[landed === "Add both own.txt taken.txt", `the awaited calls commit both files (${landed}; ${committed.split("\n")[0]})`],
	[forkPatch.includes("fork.txt") && !forkPatch.includes("source.txt"), `a fork selects only its own edits (${forkPatch})`],
]);
