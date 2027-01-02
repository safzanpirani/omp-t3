/**
 * The native addon a compiled omp embeds: the one from npm, or our build of it where npm's has a fault.
 *
 * Since omp 19.8.15 the shell in `pi_natives.darwin-*.node` hands programs a named FIFO as piped input. macOS never
 * reports the end of a FIFO to kqueue, so `echo x | bun script` and `echo x | node script` hang
 * (can1357/oh-my-pi#24802). BUILDS holds addons with the fix of can1357/oh-my-pi#24806. A version without an entry
 * keeps npm's addon and is probed, so that an omp update cannot bring the hang back unnoticed.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Local builds use a pre-seeded cache. Published builds can also fetch a zstd frame. */
const BUILDS: Record<string, { url?: string; sha256: string }> = {
	"19.9.2 darwin-arm64": {
		// v19.9.2 plus the shell fix from c214793338. The native shell API changed since 19.9.0.
		sha256: "9992bfb95e32eaa23e13fda6a2d3f8cdca16e949dcb881e064ed4c9bbfb208b0",
	},
	"19.9.0 darwin-arm64": {
		url: "https://github.com/safzanpirani/oh-my-pi/releases/download/natives-19.9.0-stdin/pi_natives.darwin-arm64.node.zst",
		sha256: "8dfdfa666a00f770d1e9a26280064f1a6032b0dc4e8340934a7464541598c6c9",
	},
};

const PROBE = `
const addon = { exports: {} };
process.dlopen(addon, process.argv[1]);
const command = "echo x | '" + process.execPath + "' -e 'await Bun.stdin.text()'";
const result = await new addon.exports.Shell().run({ command, timeoutMs: 5000 }, () => {});
if (!result.timedOut && result.exitCode !== 0) throw new Error("the command ended with " + JSON.stringify(result));
process.exit(result.timedOut ? 3 : 0);`;

/** What is wrong with piped input in this addon's shell, or null: it hangs, or the addon did not load or run at all. */
export function pipedInputFault(addon: string): string | null {
	const probe = Bun.spawnSync([process.execPath, "-e", PROBE, addon], { stdin: "ignore", timeout: 20_000 });
	if (probe.exitCode === 0) return null;
	if (probe.exitCode === 3 || probe.exitedDueToTimeout) return "`echo x | bun …` hangs on macOS";
	return `the piped input probe failed: ${probe.stderr.toString().trim().slice(-400) || (probe.signalCode ?? `exit ${probe.exitCode}`)}`;
}

/** Puts our build in the place of npm's addon where there is one, and returns the addon to embed. */
export async function nativeAddon(file: string, version: string, platformTag: string): Promise<Buffer> {
	const build = BUILDS[`${version} ${platformTag}`];
	const cache = build && path.join(os.homedir(), ".cache/omp-t3", `${build.sha256}.node`);
	if (!build || !cache || (!build.url && !fs.existsSync(cache))) {
		const fault = process.platform === "darwin" ? pipedInputFault(file) : null;
		if (fault) console.error(`WARNING: omp ${version}: ${fault}, and t3-natives.ts has no fixed addon for it`);
		return fs.readFileSync(file);
	}
	const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
	if (!fs.existsSync(cache) || sha256(fs.readFileSync(cache)) !== build.sha256) {
		if (!build.url) throw new Error(`Wrong SHA-256 for ${cache}`);
		const response = await fetch(build.url);
		if (!response.ok) throw new Error(`${build.url}: HTTP ${response.status}`);
		const bytes = await Bun.zstdDecompress(await response.arrayBuffer());
		if (sha256(bytes) !== build.sha256) throw new Error(`${build.url} is not the addon t3-natives.ts names`);
		fs.mkdirSync(path.dirname(cache), { recursive: true });
		fs.writeFileSync(`${cache}.${process.pid}`, bytes);
		fs.renameSync(`${cache}.${process.pid}`, cache);
	}
	// A new file, not new contents: a running omp may have the old one mapped.
	fs.copyFileSync(cache, `${file}.new`);
	fs.renameSync(`${file}.new`, file);
	const fault = pipedInputFault(file);
	if (fault) throw new Error(`the fixed addon for omp ${version}: ${fault}`);
	return fs.readFileSync(file);
}
