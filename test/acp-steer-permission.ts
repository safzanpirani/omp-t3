/**
 * ACP harness for a steer that is queued while the model streams a tool call that needs ACP permission.
 *
 * omp asks the ACP client to approve every bash call. T3 approves them itself within milliseconds when the
 * thread is full access, so a steer already queued when the call reaches the permission gate must not cancel
 * it ("Permission request superseded by user steering"). Three scenarios, each in its own session:
 *   1. auto-approved: the client answers at once. The bash call still runs, the steer reaches the model on the
 *      next request, and the prompt ends with end_turn;
 *   2. a card a person must answer: the client holds the answer for 6 s. The queued steer still supersedes
 *      that wait after the grace (2 s), so the command does not run;
 *   3. a file command (`/wrap-up`): `available_commands_update` marks it steerable, unlike the built-in
 *      `/compact`, and the running turn gets its expanded text.
 *
 * Uses a local OpenAI-compatible endpoint: no credentials, no paid requests. About 30 s.
 * Usage: bun test/acp-steer-permission.ts <omp-t3 launcher>
 * Exit 0 when every check passes, 1 when one fails, 2 when the run itself went wrong.
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const launcher = process.argv[2];
if (!launcher) {
	console.error("usage: bun test/acp-steer-permission.ts <omp-t3 launcher>");
	process.exit(2);
}

type Message = {
	id?: number;
	method?: string;
	params?: Record<string, unknown>;
	result?: Record<string, unknown>;
	error?: unknown;
};

const home = mkdtempSync(join(tmpdir(), "omp-t3-steer-permission-"));
const agentDir = join(home, ".omp", "agent");
const cwd = join(home, "work");
mkdirSync(agentDir, { recursive: true });
mkdirSync(cwd, { recursive: true });

type Scenario = { name: string; marker: string; steer: string; holdPermissionMs: number };
const scenarios: Scenario[] = [
	{ name: "auto", marker: join(cwd, "auto-ran"), steer: `STEER-AUTO-${crypto.randomUUID()}`, holdPermissionMs: 0 },
	{ name: "card", marker: join(cwd, "card-ran"), steer: `STEER-CARD-${crypto.randomUUID()}`, holdPermissionMs: 6000 },
	{ name: "command", marker: join(cwd, "command-ran"), steer: "/wrap-up now", holdPermissionMs: 0 },
];
const expanded = `EXPANDED-${crypto.randomUUID()}`;
mkdirSync(join(agentDir, "commands"), { recursive: true });
writeFileSync(join(agentDir, "commands", "wrap-up.md"), `---\ndescription: Wrap up\n---\n\n${expanded} $ARGUMENTS\n`);
let advertised: { name: string; _meta?: { steerable?: boolean } }[] = [];

// The model's first reply in a scenario waits until the harness has queued its steer.
const steerQueued = new Map(scenarios.map(s => [s.name, Promise.withResolvers<void>()]));
const firstCallSeen = new Map(scenarios.map(s => [s.name, Promise.withResolvers<void>()]));
const calls: { scenario: string; messages: string }[] = [];
const endpoint = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	idleTimeout: 60,
	async fetch(request) {
		const url = new URL(request.url);
		if (!url.pathname.endsWith("/chat/completions")) return new Response(null, { status: 404 });
		const body = (await request.json()) as { messages: unknown[] };
		const messages = JSON.stringify(body.messages);
		const scenario = scenarios.find(s => messages.includes(`SCENARIO-${s.name}`));
		if (!scenario) return new Response("unknown scenario", { status: 400 });
		const first = !calls.some(call => call.scenario === scenario.name);
		calls.push({ scenario: scenario.name, messages });
		if (first) {
			firstCallSeen.get(scenario.name)?.resolve();
			await steerQueued.get(scenario.name)?.promise;
		}
		const delta = first
			? {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							type: "function",
							id: `call_${scenario.name}`,
							function: { name: "bash", arguments: JSON.stringify({ command: `printf ran > ${scenario.marker}` }) },
						},
					],
				}
			: { role: "assistant", content: "DONE" };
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
const pending = new Map<number, (message: Message) => void>();
const sessionScenario = new Map<string, Scenario>();
const permissionRequests: { scenario: string; at: number }[] = [];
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
			} else if (message.id !== undefined && message.method === "session/request_permission") {
				const scenario = sessionScenario.get(String(message.params?.sessionId));
				permissionRequests.push({ scenario: scenario?.name ?? "?", at: Date.now() });
				const options = (message.params?.options as { optionId: string; kind: string }[] | undefined) ?? [];
				const allow = options.find(option => option.kind.startsWith("allow")) ?? options[0];
				const id = message.id;
				const answer = () => send({ id, result: { outcome: { outcome: "selected", optionId: allow?.optionId } } } as Message);
				if (scenario?.holdPermissionMs) setTimeout(answer, scenario.holdPermissionMs);
				else answer();
			} else if (message.method === "session/update") {
				const update = message.params?.update as { sessionUpdate?: string; availableCommands?: typeof advertised };
				if (update?.sessionUpdate === "available_commands_update") advertised = update.availableCommands ?? [];
			} else if (message.id !== undefined && message.method !== undefined) {
				send({ id: message.id, error: { code: -32601, message: "not supported by harness" } });
			}
		}
	}
})();

const timeout = <T>(promise: Promise<T>, ms: number, what: string) =>
	Promise.race([promise, Bun.sleep(ms).then(() => Promise.reject(new Error(`timed out: ${what}`)))]);

const failures: string[] = [];
const check = (ok: boolean, what: string) => {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failures.push(what);
};

async function run(scenario: Scenario): Promise<Message> {
	const created = await timeout(request("session/new", { cwd, mcpServers: [] }), 120_000, "session/new");
	const sessionId = created.result?.sessionId;
	if (typeof sessionId !== "string") throw new Error(`session/new failed: ${JSON.stringify(created.error)}`);
	sessionScenario.set(sessionId, scenario);
	const reply = request("session/prompt", {
		sessionId,
		prompt: [{ type: "text", text: `SCENARIO-${scenario.name}: run the command.` }],
	});
	await timeout(firstCallSeen.get(scenario.name)!.promise, 60_000, `${scenario.name}: first model request`);
	const steer = await timeout(
		request("_session/steering", { sessionId, prompt: [{ type: "text", text: scenario.steer }] }),
		10_000,
		`${scenario.name}: _session/steering`,
	);
	check(
		steer.result?.outcome === "injected",
		`${scenario.name}: the steer is queued while the model streams (${steer.result?.outcome ?? JSON.stringify(steer.error)})`,
	);
	steerQueued.get(scenario.name)!.resolve();
	return await timeout(reply, 60_000, `${scenario.name}: prompt end`);
}

let code = 2;
try {
	await timeout(request("initialize", { protocolVersion: 1, clientCapabilities: {} }), 60_000, "initialize");

	const auto = scenarios[0]!;
	const autoReply = await run(auto);
	const autoLater = calls.filter(call => call.scenario === auto.name).slice(1);
	check(permissionRequests.some(p => p.scenario === auto.name), "auto: omp asked the client to approve the bash call");
	check(existsSync(auto.marker), "auto: the auto-approved bash call runs although a steer was queued");
	check(!autoLater.some(call => call.messages.includes("superseded by user steering")), "auto: no tool result says the call was superseded");
	check(autoLater.some(call => call.messages.includes(auto.steer)), "auto: the steer reaches the model after the call");
	check(autoReply.result?.stopReason === "end_turn", `auto: the prompt ends with end_turn (${autoReply.result?.stopReason ?? JSON.stringify(autoReply.error)})`);

	const card = scenarios[1]!;
	const cardReply = await run(card);
	const cardLater = calls.filter(call => call.scenario === card.name).slice(1);
	check(!existsSync(card.marker), "card: a permission card still unanswered after the grace is superseded by the queued steer");
	check(cardLater.some(call => call.messages.includes("superseded by user steering")), "card: the tool result says it was superseded");
	check(cardLater.some(call => call.messages.includes(card.steer)), "card: the steer reaches the model");
	check(cardReply.result?.stopReason === "end_turn", `card: the prompt ends with end_turn (${cardReply.result?.stopReason ?? JSON.stringify(cardReply.error)})`);

	const command = scenarios[2]!;
	const commandReply = await run(command);
	const commandLater = calls.filter(call => call.scenario === command.name).slice(1);
	check(advertised.find(c => c.name === "wrap-up")?._meta?.steerable === true, "command: the file command is advertised as steerable");
	const compact = advertised.find(c => c.name === "compact");
	check(compact !== undefined && compact._meta?.steerable === undefined, "command: the built-in /compact is not");
	check(existsSync(command.marker), "command: the running bash call still runs");
	check(commandLater.some(call => call.messages.includes(`${expanded} now`)), "command: the running turn gets the expanded command with its argument");
	check(!commandLater.some(call => call.messages.includes("/wrap-up")), "command: the model never sees the literal command");
	check(commandReply.result?.stopReason === "end_turn", `command: the prompt ends with end_turn (${commandReply.result?.stopReason ?? JSON.stringify(commandReply.error)})`);
	code = failures.length === 0 ? 0 : 1;
} catch (error) {
	console.error(`run failed: ${error instanceof Error ? error.message : String(error)}`);
} finally {
	for (const resolver of steerQueued.values()) resolver.resolve();
	child.kill();
	endpoint.stop(true);
}
console.log(failures.length === 0 && code === 0 ? "PASS" : `FAIL ${failures.length}`);
process.exit(code);
