/**
 * Runs a fixed list of tool calls through a real omp-t3 over ACP and returns each result as the
 * model received it. A local OpenAI-compatible endpoint plays the model: no credentials, no paid
 * requests. Each run gets its own home directory.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export interface ToolCall {
	name: string;
	arguments: object;
}

interface ChatMessage {
	role: string;
	content?: string | { text?: string }[];
}

interface RpcMessage {
	id?: number;
	method?: string;
	params?: { options?: { optionId: string; kind: string }[] };
	result?: { sessionId?: string; stopReason?: string };
	error?: unknown;
}

export async function runTools(
	launcher: string,
	cwd: string,
	plan: readonly ToolCall[] | ((sessionId: string) => readonly ToolCall[]),
	mcpServers: readonly object[] = [],
	/** End the process after this many calls and resume or fork in a new process for the rest. */
	restart?: number | { forkAfter: number },
): Promise<string[]> {
	const home = mkdtempSync(join(tmpdir(), "omp-t3-tools-"));
	const agentDir = join(home, ".omp/agent");
	mkdirSync(agentDir, { recursive: true });
	let calls: readonly ToolCall[] = [];
	let results: string[] = [];
	const endpoint = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 120,
		async fetch(request) {
			if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response(null, { status: 404 });
			const { messages } = (await request.json()) as { messages: ChatMessage[] };
			results = messages
				.filter(message => message.role === "tool")
				.map(({ content }) => (typeof content === "string" ? content : (content ?? []).map(part => part.text ?? "").join("")));
			const call = calls[results.length];
			const delta = call
				? {
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								type: "function",
								id: `call_${results.length}`,
								function: { name: call.name, arguments: JSON.stringify(call.arguments) },
							},
						],
					}
				: { role: "assistant", content: "DONE" };
			const frame = (d: object, finish: string | null) =>
				`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: d, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } } : {}) })}\n\n`;
			return new Response(`${frame(delta, null)}${frame({}, call ? "tool_calls" : "stop")}data: [DONE]\n\n`, {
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
	/** One prompt in its own agent process: a new session, or the one `sessionId` names loaded from disk. */
	const turn = async (upTo: number | undefined, sessionId?: string): Promise<string> => {
		const child = Bun.spawn([launcher, "acp", "--model", "local-test/fixture"], {
			cwd,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
			env: {
				...process.env,
				HOME: home,
				PI_CODING_AGENT_DIR: agentDir,
				OMP_TASK_BACKEND: "t3",
				// Commits a run makes use the Git settings of whoever runs it; the empty home has none.
				GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? join(homedir(), ".gitconfig"),
			},
		});
		const pending = new Map<number, (message: RpcMessage) => void>();
		const send = (message: object) => {
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
			child.stdin.flush();
		};
		const request = (method: string, params: object): Promise<RpcMessage> => {
			const { promise, resolve, reject } = Promise.withResolvers<RpcMessage>();
			const id = pending.size + 1;
			const timer = setTimeout(() => reject(new Error(`timed out: ${method}`)), 90_000);
			pending.set(id, message => {
				clearTimeout(timer);
				resolve(message);
			});
			send({ id, method, params });
			return promise;
		};
		(async () => {
			const decoder = new TextDecoder();
			let buffer = "";
			for await (const chunk of child.stdout) {
				const lines = (buffer + decoder.decode(chunk, { stream: true })).split("\n");
				buffer = lines.pop() ?? "";
				for (const line of lines) {
					if (!line.trim()) continue;
					const message = JSON.parse(line) as RpcMessage;
					if (message.id === undefined) continue;
					if (message.method === undefined) pending.get(message.id)?.(message);
					else if (message.method === "session/request_permission") {
						const options = message.params?.options ?? [];
						const allow = options.find(option => option.kind.startsWith("allow")) ?? options[0];
						send({ id: message.id, result: { outcome: { outcome: "selected", optionId: allow?.optionId } } });
					} else send({ id: message.id, error: { code: -32601, message: "not supported by harness" } });
				}
			}
		})();
		try {
			await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
			const method = !sessionId ? "session/new" : typeof restart === "object" ? "session/fork" : "session/load";
			const opened = await request(method, { cwd, mcpServers, sessionId });
			const id = method === "session/load" ? sessionId : opened.result?.sessionId;
			if (!id || opened.error) throw new Error(`opening the session failed: ${JSON.stringify(opened.error)}`);
			calls = (typeof plan === "function" ? plan(id) : plan).slice(0, upTo);
			const reply = await request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "Go." }] });
			if (reply.result?.stopReason !== "end_turn") throw new Error(`the prompt failed: ${JSON.stringify(reply.error ?? reply.result)}`);
			return id;
		} finally {
			child.kill();
			await child.exited;
		}
	};
	try {
		const sessionId = await turn(typeof restart === "object" ? restart.forkAfter : restart);
		if (restart !== undefined) await turn(undefined, sessionId);
		return results;
	} finally {
		endpoint.stop(true);
		rmSync(home, { recursive: true, force: true });
	}
}

/** Report named checks and exit: 0 when all pass, 1 when one fails. */
export function finish(checks: readonly (readonly [boolean, string])[]): never {
	for (const [ok, what] of checks) console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	process.exit(checks.every(([ok]) => ok) ? 0 : 1);
}
