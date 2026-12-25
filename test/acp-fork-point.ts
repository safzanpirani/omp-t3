/**
 * ACP harness for forks at a step inside a turn, and for predicted prompts.
 *
 * The model answers the first prompt with one text and two parallel bash calls, `call_good` and
 * `call_bad`, and then a closing reply. A second omp process forks that session, as T3 does. Asserted:
 *   1. a fork at `call_good` sends the model that call and its result, and nothing of `call_bad` or later;
 *   2. it still does after the fork's process ended and another one loaded it;
 *   3. a fork at the text before the calls sends neither call; a step the session lacks is skipped;
 *   4. a fork at a step works while the source runs a prompt, and a whole fork then sees no cut;
 *   5. a fork that finds none of its steps fails, and no fork writes to the source's file;
 *   6. a client that declares `session.promptSuggestions` gets the prediction after a turn; others cost no request.
 *
 * Uses a local OpenAI-compatible endpoint: no credentials, no paid requests. About 15 s.
 * Usage: bun test/acp-fork-point.ts <omp-t3 launcher>
 * Exit 0 when every check passes, 1 when one fails, 2 when the run itself went wrong.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const launcher = process.argv.slice(2);
if (launcher.length === 0) {
	console.error("usage: bun test/acp-fork-point.ts <omp-t3 launcher>");
	process.exit(2);
}

interface Message {
	id?: number;
	method?: string;
	params?: { sessionId?: string; update?: { sessionUpdate?: string; toolCallId?: string; suggestions?: { prompt: { text?: string }[] }[] } } & Record<string, unknown>;
	result?: { stopReason?: string; sessionId?: string; agentCapabilities?: { sessionCapabilities?: { fork?: { _meta?: { omp?: { forkAt?: boolean } } } } } };
	error?: { message?: string; data?: unknown };
}

const home = mkdtempSync(join(tmpdir(), "omp-t3-cut-"));
const cwd = join(home, "project");
const agentDir = join(home, ".omp/agent");
mkdirSync(cwd, { recursive: true });
mkdirSync(agentDir, { recursive: true });

const PREDICTED = "Now fix the second one";
const gate = Promise.withResolvers<void>();
/** Conversation of every request, and whether it asked for a prediction. */
const calls: { text: string; prediction: boolean }[] = [];
const endpoint = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	idleTimeout: 120,
	async fetch(request) {
		const url = new URL(request.url);
		if (!url.pathname.endsWith("/chat/completions")) return new Response(null, { status: 404 });
		const body = (await request.json()) as { messages: { role: string; content: unknown; tool_calls?: unknown }[] };
		const text = JSON.stringify(body.messages.filter(message => message.role !== "system" && message.role !== "developer"));
		const last = JSON.stringify(body.messages.at(-1));
		const prediction = /next message/i.test(last) && !last.includes("FORKED") && !last.includes("HOLD");
		calls.push({ text, prediction });
		let delta: object = { role: "assistant", content: "Both looked at." };
		let finish = "stop";
		if (prediction) delta = { role: "assistant", content: PREDICTED };
		else if (last.includes("HOLD")) {
			await gate.promise;
			delta = { role: "assistant", content: "Held." };
		} else if (last.includes("FIRST-PROMPT")) {
			finish = "tool_calls";
			const call = (index: number, id: string, word: string) => ({
				index,
				type: "function",
				id,
				function: { name: "bash", arguments: JSON.stringify({ command: `echo ${word}-$((40+2))` }) },
			});
			delta = { role: "assistant", content: "Looking at both.", tool_calls: [call(0, "call_good", "good"), call(1, "call_bad", "bad")] };
		} else if (last.includes("FORKED")) delta = { role: "assistant", content: "Went on." };
		const usage = { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 };
		const frame = (d: object, reason: string | null) =>
			`data: ${JSON.stringify({ id: `c${calls.length}`, object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: d, finish_reason: reason }], ...(reason ? { usage } : {}) })}\n\n`;
		return new Response(`${frame(delta, null)}${frame({}, finish)}data: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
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
writeFileSync(join(agentDir, "config.yml"), JSON.stringify({ tools: { approvalMode: "yolo" } }));

const timeout = <T>(promise: Promise<T>, ms: number, what: string) =>
	Promise.race([promise, Bun.sleep(ms).then(() => Promise.reject(new Error(`timed out: ${what}`)))]);
const until = async (check: () => boolean, ms: number, what: string) => {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
		await Bun.sleep(50);
	}
};

/** One `omp acp` process. */
async function start(capabilities: object) {
	const child = Bun.spawn([...launcher, "acp", "--model", "local-test/fixture"], {
		cwd,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
		env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir, OMP_TASK_BACKEND: "t3" },
	});
	let nextId = 1;
	const pending = new Map<number, (message: Message) => void>();
	const updates: NonNullable<Message["params"]>[] = [];
	const send = (message: object) => {
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
		child.stdin.flush();
	};
	const request = (method: string, params: object, ms = 60_000): Promise<Message> => {
		const { promise, resolve } = Promise.withResolvers<Message>();
		const id = nextId++;
		pending.set(id, resolve);
		send({ id, method, params });
		return timeout(promise, ms, method);
	};
	void (async () => {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const chunk of child.stdout) {
			buffer += decoder.decode(chunk, { stream: true });
			for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (!line) continue;
				const message = JSON.parse(line) as Message;
				if (message.method === "session/update" && message.params) updates.push(message.params);
				else if (message.id !== undefined && message.method === undefined) {
					pending.get(message.id)?.(message);
					pending.delete(message.id);
				} else if (message.id !== undefined && message.method === "session/request_permission") {
					const options = (message.params?.options as { optionId: string; kind: string }[] | undefined) ?? [];
					const allow = options.find(option => option.kind.startsWith("allow")) ?? options[0];
					send({ id: message.id, result: { outcome: { outcome: "selected", optionId: allow?.optionId } } });
				} else if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: "not supported by harness" } });
			}
		}
	})();
	const initialized = await request("initialize", { protocolVersion: 1, clientCapabilities: capabilities });
	return {
		updates,
		request,
		canForkAt: initialized.result?.agentCapabilities?.sessionCapabilities?.fork?._meta?.omp?.forkAt === true,
		async prompt(sessionId: string, text: string) {
			const seen = calls.length;
			const done = await request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
			if (done.result?.stopReason !== "end_turn") throw new Error(`prompt: ${JSON.stringify(done.error ?? done.result)}`);
			return calls.slice(seen).filter(call => !call.prediction);
		},
		async stop() {
			child.kill();
			await child.exited;
		},
	};
}

const failures: string[] = [];
const check = (ok: boolean, what: string) => {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failures.push(what);
};
const sessionFile = (id: string) => {
	const files = readdirSync(agentDir, { recursive: true, encoding: "utf8" }).filter(file => file.endsWith(`${id}.jsonl`));
	if (files.length !== 1) throw new Error(`${files.length} files of session ${id}`);
	return join(agentDir, files[0]!);
};

let code = 2;
const running: { stop(): Promise<void> }[] = [];
try {
	const source = await start({ session: { promptSuggestions: {} } });
	running.push(source);
	check(source.canForkAt, "session/fork advertises steps");
	const sourceId = (await source.request("session/new", { cwd, mcpServers: [] }, 120_000)).result?.sessionId;
	if (!sourceId) throw new Error("session/new failed");
	await source.prompt(sourceId, "FIRST-PROMPT look at both");
	const sent = source.updates.flatMap(({ update }) => (update?.sessionUpdate === "tool_call" ? [update.toolCallId] : []));
	check(sent.includes("call_good") && sent.includes("call_bad"), `T3 gets omp's own call ids (${[...new Set(sent)].join(", ")})`);

	const suggested = () => source.updates.find(({ update }) => update?.sessionUpdate === "prompt_suggestions_update");
	await until(() => suggested() !== undefined, 10_000, "the prediction").catch(() => undefined);
	const suggestion = suggested()?.update?.suggestions?.[0]?.prompt[0]?.text;
	check(suggestion === PREDICTED && suggested()?.sessionId === sourceId, `the prediction reaches the client (${suggestion})`);
	check(calls.filter(call => call.prediction).length === 1, "one completed turn asks for one prediction");

	const file = sessionFile(sourceId);
	const before = readFileSync(file, "utf8");
	const other = await start({});
	running.push(other);
	const fork = async (forkAt?: object[]) => {
		const made = await other.request("session/fork", { sessionId: sourceId, cwd, mcpServers: [], ...(forkAt ? { _meta: { omp: { forkAt } } } : {}) });
		return made.result?.sessionId ?? `failed: ${made.error?.message} ${JSON.stringify(made.error?.data ?? "")}`;
	};
	const has = (call: { text: string } | undefined, word: string) => call?.text.includes(word) === true;

	const good = await fork([{ type: "tool", id: "call_good", at: Date.now() }]);
	const [first] = await other.prompt(good, "FORKED go on");
	check(has(first, "call_good") && has(first, "good-42") && has(first, "Looking at both."), "a fork at a call keeps that call and its result");
	check(first !== undefined && !has(first, "call_bad") && !has(first, "bad-42") && !has(first, "Both looked at."), "a fork at a call drops its neighbour and everything later");
	check(calls.filter(call => call.prediction).length === 1, "a client without the capability costs no prediction");

	const idle = await fork([{ type: "tool", id: "call_good" }]);
	await other.stop();
	const third = await start({});
	running.push(third);
	await third.request("session/load", { sessionId: idle, cwd, mcpServers: [] });
	const [reloaded] = await third.prompt(idle, "FORKED after a restart");
	check(has(reloaded, "good-42") && !has(reloaded, "bad-42") && !has(reloaded, "Both looked at."), "the cut outlives the process that made it");

	const fourth = await start({});
	running.push(fourth);
	const forkIn = async (forkAt?: object[]) =>
		await fourth.request("session/fork", { sessionId: sourceId, cwd, mcpServers: [], ...(forkAt ? { _meta: { omp: { forkAt } } } : {}) });
	const text = await forkIn([{ type: "tool", id: "call_good:result" }, { type: "message", text: "  Looking at\nboth. " }]);
	const [spoken] = await fourth.prompt(text.result?.sessionId ?? "", "FORKED from the text");
	check(has(spoken, "Looking at both.") && !has(spoken, "good-42") && !has(spoken, "bad-42"), "a fork at a text drops the calls after it, past a step the session lacks");

	const held = source.prompt(sourceId, "HOLD this one");
	await until(() => calls.some(call => call.text.includes("HOLD")), 10_000, "the held prompt");
	const midTurn = await forkIn([{ type: "tool", id: "call_good" }]);
	const [during] = await fourth.prompt(midTurn.result?.sessionId ?? "", "FORKED while it runs");
	check(has(during, "good-42") && !has(during, "bad-42") && !has(during, "HOLD"), "a fork at a call works while the source is mid-turn");
	gate.resolve();
	await held;
	const whole = await forkIn();
	const [all] = await fourth.prompt(whole.result?.sessionId ?? "", "FORKED whole");
	check(has(all, "good-42") && has(all, "bad-42") && has(all, "Held."), "a fork without a step keeps everything");

	const files = readdirSync(join(file, ".."));
	const missing = await forkIn([{ type: "tool", id: "call_unknown" }]);
	check(missing.error !== undefined, "a fork that finds none of its steps fails");
	check(readdirSync(join(file, "..")).filter(name => name.endsWith(".jsonl")).length === files.filter(name => name.endsWith(".jsonl")).length, "a failed fork leaves no session behind");
	check(readFileSync(file, "utf8").startsWith(before) && statSync(file).size > before.length, "the source only grew by its own turn");
	const owners = readFileSync(file, "utf8").includes("t3-fork-point") || readFileSync(file, "utf8").includes("FORKED");
	check(!owners, "no fork wrote to the source");
	code = failures.length === 0 ? 0 : 1;
} catch (error) {
	console.error(`run failed: ${error instanceof Error ? error.message : String(error)}`);
} finally {
	gate.resolve();
	for (const child of running) await child.stop();
	endpoint.stop(true);
}
process.exit(code);
