/** Usage: bun test/acp-read-range.ts <omp-t3 launcher> */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finish, runTools } from "./acp-tool-run";

const launcher = process.argv[2];
if (!launcher) throw new Error("Pass the omp-t3 launcher");
const root = mkdtempSync(join(tmpdir(), "omp-t3-read-range-"));
mkdirSync(join(root, "nested"));
writeFileSync(join(root, "rows.txt"), "first\nsecond\nthird\nfourth\n");
writeFileSync(join(root, "nested", "unique.txt"), "one\ntwo\n");
if (process.platform !== "win32") writeFileSync(join(root, "rows.txt:1"), "literal first\nliteral second\n");
const paths = ["rows.txt:2:4:raw", "rows.txt:raw:2:4", "rows.txt:4:2:raw", "rows.txt:2:4", "missing.txt:2:4:raw", "unique.txt:1:2:raw", "rows.txt:2-4:raw"];
if (process.platform !== "win32") paths.push("rows.txt:1:2:raw");
const [suffix = "", prefix = "", reversed = "", plain = "", absent = "", unique = "", corrected = "", literal = ""] =
	await runTools(launcher, root, paths.map(path => ({ name: "read", arguments: { path } })));
finish([
	[suffix.includes(":2-4:raw"), `keep raw in the suggested range (${suffix})`],
	[prefix.includes(":2-4:raw"), `recognize raw before the pair (${prefix})`],
	[reversed.includes(":4:raw for a single line") && !reversed.includes(":4-2"), `avoid reversed ranges (${reversed})`],
	[plain.includes(":2-4 for a range"), `keep the ordinary hint (${plain})`],
	[absent.includes("not found"), `an absent base is still missing (${absent})`],
	[unique.includes(":1-2:raw"), `find a unique suffix (${unique})`],
	[corrected.trim() === "second\nthird\nfourth", `the correction reads the exact rows (${corrected})`],
	[process.platform === "win32" || literal.trim() === "literal second", `a literal colon name wins (${literal})`],
]);
