/**
 * ACP harness for a steer that arrives while a prompt's run is paused on background work.
 *
 * The model starts a bash command that blocks on a local gate; omp moves it to the background after
 * its 60 s foreground window, the model answers, and the run pauses until the job ends. The prompt
 * stays open the whole time, so a host cannot submit another one. Asserted, in order:
 *   1. `_session/steering` during the pause answers `injected` (not `promptRequired`);
 *   2. the steer and a follow-up sent during its response reach the model while the job still blocks;
 *   3. after the gate opens, the job result reaches the model and the original prompt ends with `end_turn`;
 *   4. the completed prompt, which now holds three user messages, asks T3 to keep the session warm for 30 minutes;
 *   5. in fresh sessions, a person's first prompt gets 15 minutes, their second 30, and a finished
 *      one-off sent by another agent (`_meta.t3.origin: "agent"`) gets no hold.
 *
 * Uses a local OpenAI-compatible endpoint: no credentials, no paid requests. About 75 s.
 * Usage: bun test/acp-steer-paused-run.ts <omp-t3 launcher>
 * Exit 0 when every check passes, 1 when one fails, 2 when the run itself went wrong.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const launcher = process.argv[2];
if (!launcher) {
	console.error("usage: bun test/acp-steer-paused-run.ts <omp-t3 launcher>");
	process.exit(2);
}

interface Message {
	id?: number;
	method?: string;
	params?: { [key: string]: unknown };
	result?: { stopReason?: string; sessionId?: string; outcome?: string; queue?: string };
	error?: unknown;
}

const home = mkdtempSync(join(tmpdir(), "omp-t3-steer-paused-"));
const cwd = join(home, "project");
const agentDir = join(home, ".omp/agent");
mkdirSync(cwd, { recursive: true });
mkdirSync(agentDir, { recursive: true });

const late = `LATE-${crypto.randomUUID()}`;
const next = `NEXT-${crypto.randomUUID()}`;
const result = `RESULT-${crypto.randomUUID()}`;
const resume = Promise.withResolvers<void>();
const gate = Promise.withResolvers<void>();
const calls: { at: number; hasLate: boolean; hasNext: boolean; hasResult: boolean }[] = [];
const endpoint = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	idleTimeout: 120,
	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname === "/gate") {
			await gate.promise;
			return new Response(result);
		}
		if (!url.pathname.endsWith("/chat/completions")) return new Response(null, { status: 404 });
		const body = (await request.json()) as { messages: unknown[] };
		const messages = JSON.stringify(body.messages);
		const call = { at: Date.now(), hasLate: messages.includes(late), hasNext: messages.includes(next), hasResult: messages.includes(result) };
		calls.push(call);
		if (call.hasLate && !call.hasNext) await resume.promise;
		const first = calls.length === 1;
		const delta = first
			? {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							type: "function",
							id: "call_gate",
							function: { name: "bash", arguments: JSON.stringify({ command: `curl -fsS ${url.origin}/gate` }) },
						},
					],
				}
			: { role: "assistant", content: calls.at(-1)?.hasLate ? "LATE-SEEN" : "DONE" };
		const usage = { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 };
		const frame = (d: object, finish: string | null) =>
			`data: ${JSON.stringify({ id: `c${calls.length}`, object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: d, finish_reason: finish }], ...(finish ? { usage } : {}) })}\n\n`;
		return new Response(`${frame(delta, null)}${frame({}, first ? "tool_calls" : "stop")}data: [DONE]\n\n`, {
			headers: { "Content-Type": "text/event-stream" },
		});
	},
});
writeFileSync(
	join(agentDir, "models.yml"),
	JSON.stringify({
		providers: {
			"local-test": {
				baseUrl: `http://127.0.0.1:${endpoint.port}/v1`,
				apiKey: "fixture",
				api: "openai-completions",
				models: [{ id: "fixture", name: "Fixture", contextWindow: 128000, maxTokens: 4096, input: ["text"], reasoning: false }],
			},
		},
	}),
);
writeFileSync(join(agentDir, "config.yml"), JSON.stringify({ interruptMode: "immediate" }));

const child = Bun.spawn([launcher, "acp", "--model", "local-test/fixture"], {
	cwd,
	stdin: "pipe",
	stdout: "pipe",
	stderr: "ignore",
	env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir, OMP_TASK_BACKEND: "t3" },
});

let nextId = 1;
const holds: { sessionId: unknown; until: unknown; remainingMs: number }[] = [];
const pending = new Map<number, (message: Message) => void>();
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
			if (message.method === "_omp/idle_hold") {
				const deadline = message.params?.until;
				holds.push({ sessionId: message.params?.sessionId, until: deadline, remainingMs: Number(deadline) - Date.now() });
			} else if (message.id !== undefined && message.method === undefined) {
				pending.get(message.id)?.(message);
				pending.delete(message.id);
			} else if (message.id !== undefined && message.method === "session/request_permission") {
				const options = (message.params?.options as { optionId: string; kind: string }[] | undefined) ?? [];
				const allow = options.find(option => option.kind.startsWith("allow")) ?? options[0];
				send({ id: message.id, result: { outcome: { outcome: "selected", optionId: allow?.optionId } } } as Message);
			} else if (message.id !== undefined && message.method !== undefined) {
				send({ id: message.id, error: { code: -32601, message: "not supported by harness" } });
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
		await Bun.sleep(100);
	}
};

const failures: string[] = [];
const check = (ok: boolean, what: string) => {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failures.push(what);
};

let code = 2;
try {
	await timeout(request("initialize", { protocolVersion: 1, clientCapabilities: {} }), 60_000, "initialize");
	const created = await timeout(request("session/new", { cwd, mcpServers: [] }), 120_000, "session/new");
	const sessionId = created.result?.sessionId;
	if (!sessionId) throw new Error(`session/new failed: ${JSON.stringify(created.error)}`);

	let reply: Message | undefined;
	void request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Run the gate." }] }).then(m => {
		reply = m;
	});
	// Call 2 is the model's answer after the command moved to the background.
	await until(() => calls.length >= 2, 100_000, "the model to answer after the command was backgrounded");
	await Bun.sleep(2000);
	check(reply === undefined, "the prompt stays open while its background job runs");
	check(holds.length === 0, "the paused prompt has not started the follow-up window");

	const sentAt = Date.now();
	const steer = await timeout(
		request("_session/steering", { sessionId, prompt: [{ type: "text", text: late }] }),
		10_000,
		"_session/steering",
	);
	check(steer.result?.outcome === "injected", `the steer is injected into the paused run (${steer.result?.outcome ?? JSON.stringify(steer.error)})`);
	await until(() => calls.some(call => call.hasLate), 10_000, "the steered message to reach the model").catch(() => undefined);
	const seen = calls.find(call => call.hasLate);
	check(seen !== undefined && seen.at - sentAt < 5000, `the steered message reaches the model while the job blocks (${seen ? seen.at - sentAt : "never"} ms)`);

	if (seen) {
		const follow = await timeout(request("_session/steering", {
			sessionId, prompt: [{ type: "text", text: next }], _meta: { steering: { queue: "followUp" } },
		}), 10_000, "follow-up during the resumed turn");
		check(follow.result?.outcome === "injected" && follow.result.queue === "followUp", "the resumed turn accepts another message on the follow-up queue");
		resume.resolve();
		await until(() => calls.some(call => call.hasNext), 10_000, "the follow-up to reach the model").catch(() => undefined);
		check(calls.some(call => call.hasNext), "the follow-up reaches the model before the job ends");
	}
	const before = calls.length;
	gate.resolve();
	await until(() => reply !== undefined, 30_000, "the prompt to end after the job");
	check(calls.slice(before).some(call => call.hasResult), "the job result reaches the model after the gate opens");
	check(reply?.result?.stopReason === "end_turn", `the original prompt ends with end_turn (${reply?.result?.stopReason ?? JSON.stringify(reply?.error)})`);
	await until(() => holds.length > 0, 2000, "the follow-up hold");
	const hold = holds.at(-1);
	check(hold?.sessionId === sessionId && Math.abs(hold.remainingMs - 1_800_000) < 5000,
		`T3 receives a 30-minute hold once the conversation has steers (${hold?.remainingMs} ms)`);

	const holdAfterPrompt = async (session: string, meta: object | undefined, what: string) => {
		const seen = holds.length;
		const done = await timeout(
			request("session/prompt", { sessionId: session, prompt: [{ type: "text", text: "Say done." }], ...(meta ? { _meta: meta } : {}) }),
			60_000,
			what,
		);
		if (done.result?.stopReason !== "end_turn") throw new Error(`${what}: ${JSON.stringify(done.error ?? done.result)}`);
		await until(() => holds.slice(seen).some(entry => entry.sessionId === session), 2000, `the hold after ${what}`);
		return holds.slice(seen).filter(entry => entry.sessionId === session).at(-1)!;
	};
	const newSession = async () => {
		const made = await timeout(request("session/new", { cwd, mcpServers: [] }), 60_000, "session/new");
		if (!made.result?.sessionId) throw new Error(`session/new failed: ${JSON.stringify(made.error)}`);
		return made.result.sessionId;
	};
	const person = await newSession();
	const first = await holdAfterPrompt(person, { t3: { origin: "user" } }, "a person's first prompt");
	check(Math.abs(first.remainingMs - 900_000) < 5000, `a new conversation is held 15 minutes (${first.remainingMs} ms)`);
	const second = await holdAfterPrompt(person, { t3: { origin: "user" } }, "a person's second prompt");
	check(Math.abs(second.remainingMs - 1_800_000) < 5000, `an established conversation is held 30 minutes (${second.remainingMs} ms)`);
	const oneOff = await holdAfterPrompt(await newSession(), { t3: { origin: "agent" } }, "an agent's one-off prompt");
	check(oneOff.until === null, `a finished one-off from another agent gets no hold (until ${oneOff.until})`);
	code = failures.length === 0 ? 0 : 1;
} catch (error) {
	console.error(`run failed: ${error instanceof Error ? error.message : String(error)}`);
} finally {
	resume.resolve();
	gate.resolve();
	child.kill();
	endpoint.stop(true);
}
process.exit(code);
