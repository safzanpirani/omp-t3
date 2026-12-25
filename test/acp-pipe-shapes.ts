/**
 * ACP harness for piped data in omp's embedded bash: every shape below runs three times on 4 KB, 64 KB and
 * 1 MB in one bash call each, and is compared with what bash gives. Asserted:
 *   1. a wrong result never comes back without the notice of t3-pipe-loss.ts;
 *   2. Deno and yt-dlp's flags work under the file tracking of a bash call, when Deno is installed.
 *
 * It prints which shapes the native shell gets right. When all of them are, t3-pipe-loss.ts can go.
 * `SIZES=4096,10485760` sets other sizes. No credentials, no paid requests. Half a minute.
 * Usage: bun test/acp-pipe-shapes.ts <omp-t3 launcher>
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PIPE_LOSS_NOTICE } from "../t3-pipe-loss";
import { finish, runTools } from "./acp-tool-run";

const launcher = process.argv[2];
if (!launcher) {
	console.error("usage: bun test/acp-pipe-shapes.ts <omp-t3 launcher>");
	process.exit(2);
}

const SLOW = `slow() { perl -e '$|=1; open F,"<",shift; while(read F,$b,3000){print $b; select undef,undef,undef,$n++<20?0.01:0}' "$1"; }; `;
// Each prints one line: 0, or the byte count where the pipe should deliver all of the file.
const SHAPES: [command: string, prints: "0" | "size"][] = [
	["git show HEAD:big | diff - <(git show HEAD:big) >/dev/null; echo $?", "0"],
	["/bin/cat big | diff - <(/bin/cat big) >/dev/null; echo $?", "0"],
	["cat big | cmp - <(cat big); echo $?", "0"],
	["cat big | cmp - <(/bin/cat big); echo $?", "0"],
	["cat big | /usr/bin/cmp - <(/bin/cat big); echo $?", "0"],
	["cat big | cmp - <(/bin/cat big </dev/null); echo $?", "0"],
	["gzip -dc big.gz | cmp - <(gzip -dc big.gz); echo $?", "0"],
	["diff <(/bin/cat big) <(cat big) >/dev/null; echo $?", "0"],
	["paste <(/bin/cat big) <(/bin/cat big) | cut -f2 | wc -c", "size"],
	["cat big | paste - <(/bin/cat big) | cut -f1 | wc -c", "size"],
	["comm -3 <(LC_ALL=C /usr/bin/sort big) <(LC_ALL=C sort big) | wc -c", "0"],
	["LC_ALL=C sort big | LC_ALL=C comm -3 - <(LC_ALL=C /usr/bin/sort big) | wc -c", "0"],
	[`${SLOW}slow big | cmp - <(/bin/cat big); echo $?`, "0"],
	[`${SLOW}cat big | cmp - <(slow big); echo $?`, "0"],
	["cat big | tee >(/usr/bin/wc -c >n) >/dev/null; sleep 0.3; cat n", "size"],
	["cat big | tee >(wc -c >n) | cat >/dev/null; sleep 0.3; cat n", "size"],
	["tee >(wc -c >n) <big >/dev/null; sleep 0.3; cat n", "size"],
	["cat big | { /bin/sleep 0.05; cat; } | wc -c", "size"],
	["cat big | { /bin/sleep 0.2 & cat; } | wc -c", "size"],
	['/bin/cat big | while read -r x; do if [ $((n++ % 500)) = 0 ]; then /bin/sleep 0.1 & fi; echo "$x"; done | wc -c', "size"],
	["cmp - <(/bin/cat big) <big; echo $?", "0"],
];
const REPEAT = 3;

const root = realpathSync(mkdtempSync(join(tmpdir(), "omp-t3-pipes-")));
const deno = Bun.which("deno");
const sizes = (process.env.SIZES ?? "4096,65536,1048576").split(",").map(Number);
const verdicts = SHAPES.map(() => [] as string[]);
let silent = 0;
for (const size of sizes) {
	let text = "";
	for (let i = 0; text.length < size; i++) text += `line ${String((i * 7919) % 1000003).padStart(8, "0")} ${i} abcdefghijklmnop\n`;
	writeFileSync(join(root, "big"), `${text.slice(0, size - 1)}\n`);
	const setup = Bun.spawnSync(["/bin/sh", "-c", "git init -q . && git add big && git -c core.hooksPath=/dev/null commit -qm big && gzip -kf big"], { cwd: root });
	if (setup.exitCode !== 0) throw new Error(setup.stderr.toString());
	const results = await runTools(launcher, root, SHAPES.map(([command]) => ({
		name: "bash",
		arguments: { command: `rm -f n; for _ in ${Array.from({ length: REPEAT }, (_, n) => n).join(" ")}; do ${command}; done` },
	})));
	for (const [n, [, prints]] of SHAPES.entries()) {
		const want = prints === "0" ? "0" : String(size);
		const result = results[n] ?? "";
		const lines = result.split("\n").map(line => line.trim());
		const right = lines.filter(line => line === want).length === REPEAT;
		const noticed = result.includes(PIPE_LOSS_NOTICE);
		if (!right && !noticed) silent++;
		verdicts[n]!.push(`${right ? "ok" : "WRONG"}${noticed ? "+notice" : ""}`.padEnd(13));
	}
}
console.log(`${sizes.map(size => `${size} B`.padEnd(13)).join("")} command`);
for (const [n, [command]] of SHAPES.entries()) console.log(`${verdicts[n]!.join("")} ${command.replace(SLOW, "")}`);

const checks: [boolean, string][] = [[silent === 0, `no wrong result comes back without the notice (${silent} did)`]];
if (deno) {
	const flags = "--ext=js --no-prompt --no-remote --no-lock --node-modules-dir=none --no-config --no-npm --cached-only";
	const [ran = ""] = await runTools(launcher, root, [{ name: "bash", arguments: { command: `echo 'console.log(6*7)' | deno run ${flags} -` } }]);
	checks.push([ran.trim().startsWith("42"), `Deno without permissions runs in a bash call (${ran.trim().split("\n")[0]})`]);
}
rmSync(root, { recursive: true, force: true });
finish(checks);
