#!/usr/bin/env bun
// omp-t3-compile: compile an npm install of omp into one bytecode executable.
//
//   bun omp-t3-compile.ts <install-root> <outfile>
//
// <install-root> holds node_modules/@oh-my-pi/pi-coding-agent, e.g. a tree omp-t3-update or the
// omp-codex-cache installer staged and patched. Run it with the Bun the binary should embed.
//
// This mirrors @oh-my-pi/pi-coding-agent/scripts/compile-binary.ts, which only runs inside the
// oh-my-pi monorepo: it imports the monorepo's natives and browser-relay build scripts and reads
// its docs/ tree. The npm packages ship the same three inputs already built, so this script takes
// the host's prebuilt native addon from @oh-my-pi/pi-natives-<platform>-<arch>, the relay
// extension from src/tools/browser/relay/extension.generated.json and the docs index from
// dist/docs-index.generated.txt. Precompiled bytecode skips parsing omp's TypeScript at every
// start: a T3 ACP session opened in 0.54 s instead of 1.10 s on max (omp 19.8.6, 2026-12-21).
import * as fs from "node:fs";
import * as path from "node:path";
import { assertDeltaUploads } from "./t3-delta-check";
import { nativeAddon } from "./t3-natives";

const [rootArg, outArg] = process.argv.slice(2);
if (!rootArg || !outArg) {
	console.error("usage: bun omp-t3-compile.ts <install-root> <outfile>");
	process.exit(2);
}
const root = fs.realpathSync(rootArg);
const outfile = path.resolve(outArg);
await assertDeltaUploads(root); // the executable embeds the Bun running this
const scope = path.join(root, "node_modules", "@oh-my-pi");
const pkg = path.join(scope, "pi-coding-agent");
const version: string = JSON.parse(fs.readFileSync(path.join(pkg, "package.json"), "utf8")).version;

// The helpers that only need the npm tree come from the installed package itself.
const { createJsonParsePlugin } = await import(path.join(pkg, "scripts", "json-parse-plugin.ts"));
const { createLegacyPiVirtualModulePlugin } = await import(path.join(pkg, "scripts", "legacy-pi-virtual-module.ts"));

const ZSTD_LEVEL = 19; // upstream's level for both embedded assets
const files: Record<string, string | Uint8Array> = {};

// Native addon: the zstd frame plus a manifest that replaces the null native/embedded-addon.js.
// Keys must equal the bundler's symlink-resolved module paths.
const platformTag = `${process.platform}-${process.arch}`;
const addonName = `pi_natives.${platformTag}.node`;
const nativeDir = fs.realpathSync(path.join(scope, "pi-natives", "native"));
const nativesVersion: string = JSON.parse(fs.readFileSync(path.join(scope, "pi-natives", "package.json"), "utf8")).version;
const addon = await nativeAddon(path.join(scope, `pi-natives-${platformTag}`, addonName), nativesVersion, platformTag);
files[path.join(nativeDir, `${addonName}.zst`)] = await Bun.zstdCompress(addon, { level: ZSTD_LEVEL });
files[path.join(nativeDir, "embedded-addon.js")] = `import zstdPath from ${JSON.stringify(`./${addonName}.zst`)} with { type: "file" };

export const embeddedAddon = {
	platformTag: ${JSON.stringify(platformTag)},
	version: ${JSON.stringify(nativesVersion)},
	file: { filename: ${JSON.stringify(addonName)}, size: ${addon.length}, hash: ${JSON.stringify(Bun.hash.xxHash64(addon).toString(16).padStart(16, "0"))}, zstdPath },
};
`;

// The legacy extension modules list every pi-natives export. Since omp 19.8.16 two of them are the
// WebAssembly build, which imports @emnapi/* packages that only the monorepo installs.
for (const name of ["wasm.js", "browser.js"]) files[path.join(nativeDir, name)] = "export {};\n";

// Browser relay extension, as scripts/embed-relay-extension.ts embeds it.
const relayDir = fs.realpathSync(path.join(pkg, "src", "tools", "browser", "relay"));
const relayText = fs.readFileSync(path.join(relayDir, "extension.generated.json"), "utf8");
const relayBuild: unknown = JSON.parse(relayText).build;
if (typeof relayBuild !== "string") throw new Error("extension.generated.json has no build id");
files[path.join(relayDir, "extension.generated.json.zst")] = await Bun.zstdCompress(Buffer.from(relayText, "utf8"), {
	level: ZSTD_LEVEL,
});
files[path.join(relayDir, "embedded-extension.ts")] =
	'import * as path from "node:path";\n' +
	'import zstPath from "./extension.generated.json.zst" with { type: "file" };\n' +
	"export const embeddedRelayExtensionZstPath: string | null = path.resolve(import.meta.dir, zstPath);\n" +
	`export const embeddedRelayExtensionBuild: string | null = ${JSON.stringify(relayBuild)};\n`;

// Docs index: the payload compile-binary.ts builds from docs/, as the npm bundle ships it.
const docsPayload = fs.readFileSync(path.join(pkg, "dist", "docs-index.generated.txt"), "utf8").replace(/\n+$/, "");
if (!docsPayload.includes("\n")) throw new Error("dist/docs-index.generated.txt is not a docs index payload");

const output = await Bun.build({
	entrypoints: [path.join(pkg, "src", "cli.ts")],
	root,
	// compile-binary.ts COMPILED_EXTERNAL_DEPENDENCIES: resolved from the on-demand install at run time.
	external: ["@huggingface/transformers", "fastembed", "onnxruntime-node"],
	files,
	define: {
		"process.env.PI_COMPILED": JSON.stringify("true"),
		"process.env.PI_DOCS_EMBED": JSON.stringify(docsPayload),
	},
	format: "esm",
	bytecode: true,
	splitting: true,
	naming: { chunk: "chunks/[dir]/[name]-[hash].[ext]" },
	minify: { identifiers: false, keepNames: true },
	plugins: [createJsonParsePlugin(), await createLegacyPiVirtualModulePlugin({ packageDir: pkg, repoRoot: root })],
	compile: {
		execArgv: [`--user-agent=omp/${version}`],
		outfile,
		autoloadBunfig: false,
		autoloadDotenv: false,
		autoloadTsconfig: false,
		autoloadPackageJson: false,
	},
	throw: false,
});
if (!output.success) {
	console.error(output.logs.map(log => log.message).join("\n"));
	process.exit(1);
}
console.log(outfile);
