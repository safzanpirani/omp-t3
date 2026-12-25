/**
 * The touch hook's preload in the programs omp starts: Node and Bun report their writes, and a program
 * that cannot load or run the preload still starts (Deno without `--allow-env`, as yt-dlp runs it;
 * executables `bun compile` makes).
 *
 *   OMP_PKG=<patched @oh-my-pi/pi-coding-agent> bun test test/touch-preload.test.ts
 *
 * `OMP_PKG` defaults to the installed build. The ahead-of-time case needs Bun 1.5 or newer: the `bun` on
 * PATH, or `BUN_AOT=<path>`. Cases whose program is missing are skipped.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

const pkg = process.env.OMP_PKG ?? `${os.homedir()}/.local/opt/omp-t3/current/node_modules/@oh-my-pi/pi-coding-agent`;
const source = path.join(pkg, "src/eval/touch-hook");
// The package under test is chosen at run time.
const { touchHookEnv } = await import(path.join(source, "env.ts"));

// A real path: Deno and `node --permission` refuse a preload behind a symlink such as macOS's /tmp.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "touch-preload-")));
const hook = path.join(root, "cache/touch-hook/abc123");
const repo = path.join(root, "repo");
const sock = path.join(root, "s");
let reported: string[] = [];
let server: net.Server;

beforeAll(async () => {
	fs.mkdirSync(hook, { recursive: true });
	for (const name of fs.readdirSync(source)) if (/\.(cjs|py)$/.test(name)) fs.copyFileSync(path.join(source, name), path.join(hook, name));
	fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, "app.ts"),
		`import * as fs from "node:fs"; fs.writeFileSync("written", "x"); console.log("ran", process.argv[2]);`,
	);
	server = net.createServer(conn => {
		let pending = Buffer.alloc(0);
		conn.on("data", chunk => {
			pending = Buffer.concat([pending, chunk as Buffer]);
			while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32LE()) {
				const body = pending.subarray(4, 4 + pending.readUInt32LE());
				pending = pending.subarray(4 + body.length);
				reported.push(path.basename(body.subarray(3 + body[2]!).toString()));
				conn.write(Buffer.from([0]));
			}
		});
	});
	const listening = once(server, "listening");
	server.listen(sock);
	await listening;
});
afterAll(() => {
	server.close();
	fs.rmSync(root, { recursive: true, force: true });
});

/** What a child started from a bash call under the hook printed, and the files it reported. */
async function run(argv: string[], extra: Record<string, string> = {}, stdin = "") {
	reported = [];
	// Not this test run's own hook, which omp's bash gave it.
	const { NODE_OPTIONS, BUN_OPTIONS, BUN_INSPECT_PRELOAD, ...clean } = process.env;
	const base = { ...clean, ...extra };
	const child = Bun.spawn(argv, {
		cwd: repo,
		env: { ...base, ...touchHookEnv(hook, base), PI_TOUCH_SOCK: sock, PI_TOUCH_ID: "h", PI_TOUCH_SYNC: "0" },
		stdin: new Blob([stdin]),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
	return { output: (out + err).trim(), code: child.exitCode, reported };
}

const WRITE = `require("node:fs").writeFileSync("written", "x"); console.log("ran")`;
const TRACKED = { output: "ran", code: 0, reported: ["written"] };

test.skipIf(!Bun.which("node"))("node reports its writes", async () => {
	expect(await run(["node", "-e", WRITE])).toEqual(TRACKED);
});

test("bun reports its writes", async () => {
	expect(await run(["bun", "-e", WRITE])).toEqual(TRACKED);
	expect((await run(["bun", "app.ts"])).reported).toEqual(["written"]);
});

test("bun reports its writes beside a user's preloads", async () => {
	const user = path.join(root, "user.cjs");
	fs.writeFileSync(user, "process.stdout.write('user ')");
	const tracked = { ...TRACKED, output: "user ran" };
	expect(await run(["bun", "-e", WRITE], { BUN_OPTIONS: `--preload=${user}` })).toEqual(tracked);
	expect(await run(["bun", "-e", WRITE], { BUN_INSPECT_PRELOAD: user })).toEqual(tracked);
});

test("the preload an older omp left in BUN_OPTIONS goes", () => {
	const stale = "--preload=/home/u/.omp/agent/cache/touch-hook/oldhash1/_omp_preload.cjs";
	const env = touchHookEnv(hook, { BUN_OPTIONS: `--smol ${stale}` });
	expect(env.BUN_OPTIONS).toBe("--smol");
	expect(touchHookEnv(hook, { ...env, PYTHONPATH: env.PYTHONPATH })).toEqual({});
});

// yt-dlp's challenge solver: `deno run` with these flags and the script on stdin.
const YT_DLP = ["--ext=js", "--no-prompt", "--no-remote", "--no-lock", "--node-modules-dir=none", "--no-config", "--no-npm", "--cached-only"];
test.skipIf(!Bun.which("deno"))("deno without permissions runs", async () => {
	expect(await run(["deno", "run", ...YT_DLP, "-"], {}, `console.log("ran")`)).toMatchObject({ output: "ran", code: 0 });
});

const aotBun = process.env.BUN_AOT ?? (Bun.semver.order(Bun.version, "1.5.0") >= 0 ? process.execPath : undefined);
test.skipIf(!aotBun)("an ahead-of-time compiled executable runs", async () => {
	const app = path.join(root, "app-aot");
	const { BUN_OPTIONS, BUN_INSPECT_PRELOAD, ...clean } = process.env;
	const built = Bun.spawnSync([aotBun!, "compile", "app.ts", "--outfile", app], { cwd: repo, env: clean });
	expect(built.stderr.toString() + built.exitCode).toEndWith("0");
	expect(await run([app, "argument"])).toMatchObject({ output: "ran argument", code: 0 });
}, 60_000);
