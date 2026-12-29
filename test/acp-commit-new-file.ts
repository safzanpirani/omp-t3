/** Usage: bun test/acp-commit-new-file.ts <omp-t3 launcher> */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finish, runTools } from "./acp-tool-run";

const launcher = process.argv[2];
if (!launcher) throw new Error("Pass the omp-t3 launcher");
const repo = mkdtempSync(join(tmpdir(), "omp-t3-new-file-"));
const git = (...args: string[]) => {
	const r = Bun.spawnSync(["git", ...args], { cwd: repo });
	if (r.exitCode) throw new Error(r.stderr.toString());
	return r.stdout.toString();
};
git("init", "-q");
const base = "export function n(){\n  return 7;\n}\n";
const complete = base + "console.log(n());\n";
writeFileSync(join(repo, "new.ts"), base);
const cell = (...lines: string[]) => ({ name: "eval", arguments: { language: "py", code: lines.join("\n") } });
const [, , preview = "", attempt = "", after = ""] = await runTools(launcher, repo, [
	{ name: "write", arguments: { path: "new.ts", content: complete } },
	{ name: "write", arguments: { path: "mine.txt", content: "mine\n" } },
	cell("d = await commit.draft()", "await d.diff()"),
	cell('await d.commit("Must not land")'),
	{ name: "bash", arguments: { command: "git rev-parse --verify HEAD >/dev/null 2>&1 || echo unborn; git ls-files --stage" } },
	cell('await d.drop("new.ts")', 'await d.commit("Only mine")'),
	cell('await d.take("new.ts", "1")', 'await d.commit("Reviewed whole file")'),
]);
const history = git("log", "--reverse", "--format=%s", "--name-only").trim().replace(/\s+/g, " ");
finish([
	[preview.includes("console.log(n());"), "the partial diff remains available for inspection"],
	[attempt.includes("partial new file: new.ts") && attempt.includes('await d.show("new.ts")') && attempt.includes("await d.take") && attempt.includes('await d.drop("new.ts")'), `refuses the fragment and explains recovery (${attempt.slice(-300)})`],
	[after.trim() === "unborn", `the rejected commit leaves HEAD and the index untouched (${after})`],
	[history === "Only mine mine.txt Reviewed whole file new.ts", `drop and explicit review work (${history})`],
	[git("show", "HEAD:new.ts") === complete && readFileSync(join(repo, "new.ts"), "utf8") === complete, "HEAD and disk both contain the complete file"],
]);
