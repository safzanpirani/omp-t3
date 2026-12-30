/**
 * ACP harness for compaction on return: a session whose prompt cache expired before the idle timer could
 * compact it is compacted when its next prompt arrives, before that prompt is answered.
 *
 * Three sessions run side by side with a five-minute cache tier and a tiny threshold. Each one's process ends
 * right after its first turn, as when T3 releases it, and a new process loads the session again:
 *   soft    after the cache expired, with `compaction.idleMethodOrder: [soft]`;
 *   remote  the same with `[remote]`, the provider's own compaction;
 *   warm    while the cache is live, so nothing may be compacted.
 *
 * Usage: bun test/acp-cold-return.ts <omp-t3 launcher> [model]
 * Takes about six minutes and a few cents. Exit 0 when every check passes, 1 when one fails, 2 when the run went wrong.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const launcher = process.argv[2];
const model = process.argv[3] ?? "anthropic/claude-haiku-5-5";
if (!launcher) {
	console.error("usage: bun test/acp-cold-return.ts <omp-t3 launcher> [model]");
	process.exit(2);
}

interface CompactionEvent {
	method: string;
	params: Message["params"];
}

interface Message {
	id?: number;
	method?: string;
	params?: { [key: string]: unknown };
	result?: { stopReason?: string; sessionId?: string };
	error?: unknown;
}

const EXPIRED_MS = 320_000;
const WARM_MS = 90_000;
const cwd = mkdtempSync(join(tmpdir(), "omp-t3-cold-return-"));
const overlayFor = (method: string) => {
	const file = join(cwd, `${method}.yml`);
	writeFileSync(
		file,
		"providers:\n  cacheRetention: short\ncompaction:\n  keepRecentTokens: 50\n  idleThresholdTokens: 1000\n" +
			`  idleTimeoutSeconds: 60\n  idleMethodOrder: [${method}]\n`,
	);
	return file;
};

const children = new Set<Bun.Subprocess>();
const within = <T>(promise: Promise<T>, ms: number, what: string) =>
	Promise.race([promise, Bun.sleep(ms).then(() => Promise.reject(new Error(`timed out: ${what}`)))]);

/** One omp process; `events` keeps its compaction notifications in arrival order. */
function connect(name: string, method: string) {
	const child = Bun.spawn([launcher as string, "acp", "--model", model, "--config", overlayFor(method)], {
		cwd,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
		env: { ...process.env, OMP_TASK_BACKEND: "t3", OMP_T3_KEEP_WARM: "0" },
	});
	children.add(child);
	let nextId = 1;
	const pending = new Map<number, (message: Message) => void>();
	const events: CompactionEvent[] = [];
	const send = (message: object) => {
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
		child.stdin.flush();
	};
	void (async () => {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const chunk of child.stdout) {
			buffer += decoder.decode(chunk, { stream: true });
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.trim()) continue;
				const message = JSON.parse(line) as Message;
				if (message.method === undefined) {
					pending.get(message.id as number)?.(message);
				} else if (message.method === "session/request_permission") {
					const options = message.params?.options as { optionId: string; kind: string }[];
					const optionId = (options.find(option => option.kind === "allow_once") ?? options[0])?.optionId;
					send({ id: message.id, result: { outcome: { outcome: "selected", optionId } } });
				} else if (message.id !== undefined) {
					send({ id: message.id, error: { code: -32601, message: "not supported by harness" } });
				} else if (message.method.startsWith("_omp/compaction/")) {
					events.push({ method: message.method, params: message.params });
					if (process.env.HARNESS_TRACE) console.error(name, message.method, JSON.stringify(message.params));
				}
			}
		}
	})();
	const request = async (method: string, params: object, ms = 180_000): Promise<Message> => {
		const { promise, resolve } = Promise.withResolvers<Message>();
		const id = nextId++;
		pending.set(id, resolve);
		send({ id, method, params });
		const reply = await within(promise, ms, `${name} ${method}`);
		if (reply.error) throw new Error(`${name} ${method}: ${JSON.stringify(reply.error)}`);
		return reply;
	};
	return {
		events,
		request,
		start: () => request("initialize", { protocolVersion: 1, clientCapabilities: {} }),
		prompt: (sessionId: string, text: string, ms?: number) =>
			request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, ms),
		async close() {
			child.stdin.end();
			await within(child.exited, 30_000, `${name} exit`).catch(() => child.kill());
			children.delete(child);
		},
	};
}

const ESSAY = "Without using tools, write two short paragraphs on why release checklists matter.";
const failures: string[] = [];
const check = (ok: boolean, what: string) => {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failures.push(what);
};
/** What started each compaction in the session's journal: `idle-timer`, or `cold-resume` for one on return. */
async function triggers(sessionId: string): Promise<string[]> {
	const found: string[] = [];
	const sessions = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".omp/agent"), "sessions");
	for await (const file of new Bun.Glob(`*/*${sessionId}.jsonl`).scan({ cwd: sessions, absolute: true })) {
		for (const line of (await Bun.file(file).text()).split("\n")) {
			if (!line.includes('"type":"compaction"')) continue;
			const entry = JSON.parse(line) as { type?: string; idle?: { trigger?: string } };
			if (entry.type === "compaction") found.push(entry.idle?.trigger ?? "other");
		}
	}
	return found;
}

async function reopened(name: string, method: string, pauseMs: number) {
	const first = connect(name, method);
	await first.start();
	const sessionId = (await first.request("session/new", { cwd, mcpServers: [] })).result?.sessionId as string;
	await first.prompt(sessionId, ESSAY);
	await first.close();
	await Bun.sleep(pauseMs);
	const second = connect(name, method);
	await second.start();
	await second.request("session/load", { sessionId, cwd, mcpServers: [] });
	const reply = await second.prompt(sessionId, "Reply with only the word done.");
	const events = [...second.events];
	await second.close();
	return { events, triggers: await triggers(sessionId), stopReason: reply.result?.stopReason };
}

let code = 2;
try {
	const [soft, remote, warm] = await Promise.all([
		reopened("soft", "soft", EXPIRED_MS),
		reopened("remote", "remote", EXPIRED_MS),
		reopened("warm", "soft", WARM_MS),
	]);
	for (const [name, run] of Object.entries({ soft, remote })) {
		const started = run.events.some(event => event.method === "_omp/compaction/start" && event.params?.reason === "idle");
		check(started && `${run.triggers}` === "cold-resume", `${name}: compacted once when it returns after its cache expired`);
		check(run.stopReason === "end_turn", `${name}: the prompt is answered`);
	}
	check(warm.events.length === 0 && warm.triggers.length === 0, "warm: not compacted while its cache is live");
	code = failures.length === 0 ? 0 : 1;
} catch (error) {
	console.error(`run failed: ${error instanceof Error ? error.message : String(error)}`);
} finally {
	for (const child of children) child.kill();
}
process.exit(code);
