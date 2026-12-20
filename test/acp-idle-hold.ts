/**
 * ACP harness for the idle hold: omp asks T3 to keep a quiet session open until its idle
 * compaction has run, while the prompt cache is still warm.
 *
 * The run uses a config overlay that makes the idle timer as short as omp allows (60 s, five-minute cache tier) and
 * the threshold tiny, then sends one prompt and stays quiet. Asserted, in order:
 *   1. after the prompt ends, `_omp/idle_hold` arrives with `until` near the timer's due time;
 *   2. the timer starts idle compaction (`_omp/compaction/start`) and the hold is extended while it runs;
 *   3. `_omp/compaction/end` reports success and a final `_omp/idle_hold` ends the hold (`until: null`).
 *
 * Usage: bun test/acp-idle-hold.ts <omp-t3 launcher> [model]
 * Exit 0 when every check passes, 1 when one fails, 2 when the run itself went wrong.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const launcher = process.argv[2];
const model = process.argv[3] ?? "anthropic/claude-haiku-5-5";
if (!launcher) {
	console.error("usage: bun test/acp-idle-hold.ts <omp-t3 launcher> [model]");
	process.exit(2);
}

interface Message {
	id?: number;
	method?: string;
	params?: { [key: string]: unknown };
	result?: { stopReason?: string; sessionId?: string; agentInfo?: { name?: string; version?: string } };
	error?: unknown;
}

const IDLE_SECONDS = 60;
const cwd = mkdtempSync(join(tmpdir(), "omp-t3-idle-hold-"));
const overlay = join(cwd, "overlay.yml");
// `soft` compacts a small test session; the hold does not depend on the method.
writeFileSync(
	overlay,
	`providers:\n  cacheRetention: short\ncompaction:\n  keepRecentTokens: 50\n  idleThresholdTokens: 1000\n  idleTimeoutSeconds: ${IDLE_SECONDS}\n  idleMethodOrder: [soft]\n`,
);

const child = Bun.spawn([launcher, "acp", "--model", model, "--config", overlay], {
	cwd,
	stdin: "pipe",
	stdout: "pipe",
	stderr: "ignore",
	// Isolate compaction deadlines from the longer follow-up window.
	env: { ...process.env, OMP_TASK_BACKEND: "t3", OMP_T3_KEEP_WARM: "0" },
});

let nextId = 1;
const pending = new Map<number, (message: Message) => void>();
const events: { at: number; method: string; params: Message["params"] }[] = [];
const send = (message: Message) => {
	child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	child.stdin.flush();
};
const request = (method: string, params: Message["params"]): Promise<Message> => {
	const { promise, resolve } = Promise.withResolvers<Message>();
	const id = nextId++;
	pending.set(id, resolve);
	send({ id, method, params });
	return promise;
};

(async () => {
	const decoder = new TextDecoder();
	let buffer = "";
	for await (const chunk of child.stdout) {
		buffer += decoder.decode(chunk, { stream: true });
		let newline = buffer.indexOf("\n");
		while (newline >= 0) {
			const line = buffer.slice(0, newline).trim();
			buffer = buffer.slice(newline + 1);
			newline = buffer.indexOf("\n");
			if (!line) continue;
			const message = JSON.parse(line) as Message;
			if (message.id !== undefined && message.method === undefined) {
				pending.get(message.id)?.(message);
				pending.delete(message.id);
			} else if (message.id !== undefined && message.method !== undefined) {
				send({ id: message.id, error: { code: -32601, message: "not supported by harness" } });
			} else if (message.method?.startsWith("_omp/")) {
				events.push({ at: Date.now(), method: message.method, params: message.params });
				if (process.env.HARNESS_TRACE) console.error(`${message.method} ${JSON.stringify(message.params)}`);
			}
		}
	}
})();

const timeout = <T>(promise: Promise<T>, ms: number, what: string) =>
	Promise.race([promise, Bun.sleep(ms).then(() => Promise.reject(new Error(`timed out: ${what}`)))]);
const until = async (check: () => boolean, ms: number, what: string) => {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
		await Bun.sleep(200);
	}
};

const failures: string[] = [];
const check = (ok: boolean, what: string) => {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failures.push(what);
};

let code = 2;
try {
	const init = await timeout(request("initialize", { protocolVersion: 1, clientCapabilities: {} }), 60_000, "initialize");
	console.log(`agent: ${init.result?.agentInfo?.name} ${init.result?.agentInfo?.version}, workspace ${cwd}`);
	const created = await timeout(request("session/new", { cwd, mcpServers: [] }), 120_000, "session/new");
	const sessionId = created.result?.sessionId;
	if (!sessionId) throw new Error(`session/new failed: ${JSON.stringify(created.error)}`);

	const reply = await timeout(
		request("session/prompt", {
			sessionId,
			prompt: [{ type: "text", text: "Without using tools, write two short paragraphs on why release checklists matter." }],
		}),
		180_000,
		"prompt",
	);
	const promptEnded = Date.now();
	console.log(`prompt ended: ${reply.result?.stopReason ?? JSON.stringify(reply.error)}`);

	const holds = () => events.filter(event => event.method === "_omp/idle_hold");
	await until(
		() => holds().some(event => event.params?.until === null && event.at > promptEnded + 1000),
		(IDLE_SECONDS + 150) * 1000,
		"the hold to end",
	);

	const armed = holds().find(event => typeof event.params?.until === "number");
	const start = events.find(event => event.method === "_omp/compaction/start");
	const end = events.find(event => event.method === "_omp/compaction/end");
	const released = holds().findLast(event => event.params?.until === null);
	check(armed !== undefined && armed.params?.sessionId === sessionId, "a hold names the session");
	const due = armed ? (armed.params?.until as number) - promptEnded : Number.NaN;
	check(due > (IDLE_SECONDS - 5) * 1000 && due < (IDLE_SECONDS + 10) * 1000, `the first hold ends near the idle timer (${Math.round(due / 1000)} s)`);
	check(start !== undefined && start.params?.reason === "idle", "the timer started idle compaction");
	check(
		start !== undefined && holds().some(event => event.at >= start.at && typeof event.params?.until === "number"),
		"the hold is extended while the compaction runs",
	);
	check(end !== undefined && end.params?.aborted !== true && !end.params?.errorMessage, "the compaction finished without an error");
	check(released !== undefined && end !== undefined && released.at >= end.at, "the hold ends after the compaction");
	code = failures.length === 0 ? 0 : 1;
} catch (error) {
	console.error(`run failed: ${error instanceof Error ? error.message : String(error)}`);
	for (const event of events) console.error(`  ${event.method} ${JSON.stringify(event.params)}`);
} finally {
	child.kill();
}
process.exit(code);
