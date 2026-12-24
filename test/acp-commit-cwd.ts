/**
 * ACP harness for `commit.draft()` in a Python eval cell that moved to another repository with
 * `os.chdir`. Asserted:
 *   1. the draft and the commit land in the repository the cell moved to;
 *   2. the next cell, which starts in the session directory again, drafts the session's repository;
 *   3. an explicit `repo=` still wins over the directory of the cell.
 *
 * No credentials, no paid requests. A few seconds.
 * Usage: bun test/acp-commit-cwd.ts <omp-t3 launcher>
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finish, runTools } from "./acp-tool-run";

const launcher = process.argv[2];
if (!launcher) {
	console.error("usage: bun test/acp-commit-cwd.ts <omp-t3 launcher>");
	process.exit(2);
}

const root = mkdtempSync(join(tmpdir(), "omp-t3-commit-cwd-"));
const git = (cwd: string, ...args: string[]) => {
	const run = Bun.spawnSync(["git", ...args], { cwd });
	if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
	return run.stdout.toString().trim();
};
const [session, other] = ["session", "other"].map(name => {
	const dir = join(root, name);
	mkdirSync(dir);
	git(dir, "init", "-q", "-b", name);
	git(dir, "-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", "start");
	return dir;
}) as [string, string];

const write = (path: string) => ({ name: "write", arguments: { path, content: "text\n" } });
const cell = (...lines: string[]) => ({ name: "eval", arguments: { language: "py", code: lines.join("\n") } });
writeFileSync(join(other, "someone-else.txt"), "keep staged\n");
git(other, "add", "someone-else.txt");
const [, , moved = "", back = "", explicit = "", outside = "", invalid = ""] = await runTools(launcher, session, [
	write(join(session, "here.txt")),
	write(join(other, "there.txt")),
	cell("import os", `os.chdir(${JSON.stringify(other)})`, "d = await commit.draft()", 'r = await d.commit("Add there")'),
	cell("d = await commit.draft()"),
	cell("import os", `os.chdir(${JSON.stringify(other)})`, `d = await commit.draft(repo=${JSON.stringify(session)})`),
	cell(`os.chdir(${JSON.stringify(root)})`, "d = await commit.draft()"),
	cell('d = await commit.draft(repo="")'),
]);

const landed = git(other, "log", "-1", "--format=%s", "--name-only").replace(/\s+/g, " ");
finish([
	[landed === "Add there there.txt", `the commit lands in the repository the cell moved to (${landed}; ${moved.split("\n")[0]})`],
	[/ on session\b/.test(back) && back.includes("here.txt"), `the next cell drafts the session's repository (${back.split("\n")[0]})`],
	[/ on session\b/.test(explicit) && explicit.includes("here.txt"), `repo= wins over the cell's directory (${explicit.split("\n")[0]})`],
	[/Not inside a git repository/.test(outside), `a non-repository never falls back to the session (${outside.split("\n")[0]})`],
	[/invalid arguments/.test(invalid), `an explicit empty repo stays invalid (${invalid.split("\n")[0]})`],
	[git(other, "diff", "--cached", "--name-only") === "someone-else.txt", "the other writer's staged file stays staged"],
	[git(session, "log", "-1", "--format=%s") === "start", "the session's HEAD never moved"],
]);
