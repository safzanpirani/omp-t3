#!/usr/bin/env bun
// t3-delta-check: refuse a Bun on which omp would upload the whole conversation with every request.
//
//   bun t3-delta-check.ts <install-root>
//
// omp sends omp pass and auth-gateway requests through its delta tunnel, which uploads only what
// changed since the previous request. It needs a zstd feature of newer Bun releases, and on an older
// one it falls back to whole requests without a log line: omp 19.9.2 on Bun 1.4.4 cost about 500 KB
// for each request of a long conversation. Run this with the Bun that omp will run on. It asks the
// installed omp itself, so it follows whatever a later release requires.
import * as path from "node:path";

export async function assertDeltaUploads(root: string): Promise<void> {
	const frame = path.join(root, "node_modules", "@oh-my-pi", "pi-ai", "src", "providers", "delta-tunnel-frame.ts");
	let supported: unknown;
	try {
		supported = (await import(frame)).tunnelZstdSupported();
	} catch (error) {
		throw new Error(`cannot tell whether omp uploads only changes (did upstream move tunnelZstdSupported?): ${error}`);
	}
	if (supported !== true) {
		throw new Error(`on Bun ${Bun.version} this omp uploads the whole conversation with every request; use the Bun in upstream's .bun-version`);
	}
}

if (import.meta.main) {
	const root = process.argv[2];
	if (!root) {
		console.error("usage: bun t3-delta-check.ts <install-root>");
		process.exit(2);
	}
	try {
		await assertDeltaUploads(path.resolve(root));
	} catch (error) {
		console.error(`t3-delta-check: ${error instanceof Error ? error.message : error}`);
		process.exit(1);
	}
}
