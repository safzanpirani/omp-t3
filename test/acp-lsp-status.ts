/** Usage: bun test/acp-lsp-status.ts <omp-t3 launcher> */
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finish, runTools } from "./acp-tool-run";

const launcher = process.argv[2];
if (!launcher) throw new Error("Pass the omp-t3 launcher");
const root = realpathSync(mkdtempSync(join(tmpdir(), "omp-t3-lsp-")));
mkdirSync(join(root, "nested"));
const bash = (command: string) => ({ name: "bash", arguments: { command } });
const [status = "", symbols = "", explicit = ""] = await runTools(launcher, root, [
	bash("cd nested && lsp status && echo chained"),
	bash("cd nested && lsp symbols --file relative.ts"),
	bash('cd nested && lsp status --file "$PWD/other.ts"'),
]);
const namesRoot = (answer: string) => answer.split("\n").includes(`LSP session directory: ${root}`);
finish([
	[namesRoot(status) && status.includes("chained"), `status works after cd and identifies the session project (${status})`],
	[symbols.includes("--file relative.ts") && symbols.includes("pass an absolute path"), `file operations retain the cwd guard (${symbols})`],
	[namesRoot(explicit), `an absolute --file does not mislabel session status (${explicit})`],
]);
