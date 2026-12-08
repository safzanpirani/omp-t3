/**
 * ACP harness for the lost-turn bug: does omp send updates for an earlier prompt's tool call
 * while a later prompt runs?
 *
 * T3 keys a tool item by its tool call id and moves it onto whichever run attempt sends an
 * update for it. A background job keeps updating the tool call that started it, so after a
 * steer (session/cancel, then session/prompt) the old item jumps into the new attempt; T3 then
 * folds the superseded attempt at that item's old position, and the attempt's reply disappears.
 *
 * Steps, as T3 drives them:
 *   1. prompt 1 starts a background bash job that prints a line every 2 s, then replies;
 *   2. once the reply arrived, session/cancel plus prompt 2 (a T3 steer), which runs a
 *      foreground `sleep` so the job keeps ticking while prompt 2 is open;
 *   3. count tool_call_update notifications for prompt 1's tool calls while prompt 2 is open.
 *
 * Usage: bun test/acp-late-tool-updates.ts <omp-t3 launcher> [model]
 * Exit 0 when no update leaked into prompt 2, 1 when one did, 2 when the run went wrong.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const launcher = process.argv[2];
const model = process.argv[3] ?? "anthropic/claude-haiku-5-5";
if (!launcher) {
	console.error("usage: bun test/acp-late-tool-updates.ts <omp-t3 launcher> [model]");
	process.exit(2);
}

interface PermissionOption {
	optionId: string;
	kind?: string;
}
interface SessionUpdate {
	sessionUpdate: string;
	toolCallId?: string;
	status?: string;
	content?: { type?: string; text?: string };
}
interface Message {
	id?: number;
	method?: string;
	params?: { sessionId?: string; update?: SessionUpdate; options?: PermissionOption[]; [key: string]: unknown };
	result?: {
		stopReason?: string;
		sessionId?: string;
		agentInfo?: { name?: string; version?: string };
		outcome?: { outcome: string; optionId: string };
	};
	error?: unknown;
}
const cwd = mkdtempSync(join(tmpdir(), "omp-t3-harness-"));
const child = Bun.spawn([launcher, "acp", "--model", model], {
	cwd,
	stdin: "pipe",
	stdout: "pipe",
	stderr: "ignore",
	env: { ...process.env, OMP_TASK_BACKEND: "t3" },
});

let nextId = 1;
const pending = new Map<number, (message: Message) => void>();
const listeners: ((message: Message) => void)[] = [];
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
				// Client request from the agent: allow permissions, refuse anything else.
				const options = message.params?.options ?? [];
				const option = options.find(o => o.kind?.startsWith("allow")) ?? options[0];
				if (message.method === "session/request_permission" && option) {
					send({ id: message.id, result: { outcome: { outcome: "selected", optionId: option.optionId } } });
				} else {
					send({ id: message.id, error: { code: -32601, message: "not supported by harness" } });
				}
			} else {
				for (const listener of listeners) listener(message);
			}
		}
	}
})();

const timeout = <T>(promise: Promise<T>, ms: number, what: string) =>
	Promise.race([promise, Bun.sleep(ms).then(() => Promise.reject(new Error(`timed out: ${what}`)))]);

let phase: "p1" | "p2" | "after" = "p1";
const p1ToolCalls = new Set<string>();
const leaked: { toolCallId: string; status?: string }[] = [];
let p1Text = "";
listeners.push(message => {
	if (message.method !== "session/update") return;
	const update = message.params?.update;
	if (!update) return;
	if (phase === "p1") {
		if (update.sessionUpdate === "tool_call" && update.toolCallId) p1ToolCalls.add(update.toolCallId);
		if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") p1Text += update.content.text;
	} else if (phase === "p2" && update.sessionUpdate === "tool_call_update" && p1ToolCalls.has(update.toolCallId ?? "")) {
		leaked.push({ toolCallId: update.toolCallId ?? "", status: update.status });
	}
});

let code = 2;
try {
	const init = await timeout(request("initialize", { protocolVersion: 1, clientCapabilities: {} }), 60_000, "initialize");
	console.log(`agent: ${init.result?.agentInfo?.name} ${init.result?.agentInfo?.version}`);
	const created = await timeout(request("session/new", { cwd, mcpServers: [] }), 120_000, "session/new");
	const sessionId = created.result?.sessionId;
	if (!sessionId) throw new Error(`session/new failed: ${JSON.stringify(created.error)}`);

	const prompt1 = request("session/prompt", {
		sessionId,
		prompt: [
			{
				type: "text",
				text: "Use the bash tool with async: true to run `for i in $(seq 1 15); do echo tick $i; sleep 2; done` as a background job. Do not wait for it, do not poll it. Then reply with exactly the word STARTED and nothing else.",
			},
		],
	});
	// The reply is in when STARTED streamed; prompt 1 may stay open while the job runs (omp pauses
	// its run on outside work), which is when T3 shows "Waiting" and turns a message into a steer.
	const replied = (async () => {
		while (!p1Text.includes("STARTED")) await Bun.sleep(100);
	})();
	await timeout(Promise.race([replied, prompt1]), 120_000, "prompt 1 reply");
	await Bun.sleep(1000);
	console.log(`prompt 1 replied; tool calls: ${[...p1ToolCalls].join(", ") || "none"}`);
	if (p1ToolCalls.size === 0) throw new Error("prompt 1 started no tool call");

	phase = "p2";
	send({ method: "session/cancel", params: { sessionId } });
	const prompt2 = request("session/prompt", {
		sessionId,
		prompt: [
			{
				type: "text",
				text: "Run `sleep 8` with the bash tool in the foreground (not async), then reply with exactly the word PONG.",
			},
		],
	});
	const first = await timeout(prompt1, 60_000, "prompt 1 response");
	console.log(`prompt 1 stopReason: ${first.result?.stopReason ?? JSON.stringify(first.error)}`);
	const second = await timeout(prompt2, 180_000, "prompt 2 response");
	phase = "after";
	console.log(`prompt 2 stopReason: ${second.result?.stopReason ?? JSON.stringify(second.error)}`);
	if (leaked.length > 0) {
		console.log(`FAIL: ${leaked.length} update(s) for prompt 1's tool calls arrived during prompt 2:`);
		for (const entry of leaked.slice(0, 5)) console.log(`  ${entry.toolCallId} status=${entry.status}`);
		code = 1;
	} else {
		console.log("PASS: no update for prompt 1's tool calls arrived during prompt 2");
		code = 0;
	}
} catch (error) {
	console.error(`harness error: ${error instanceof Error ? error.message : String(error)}`);
} finally {
	child.kill();
}
process.exit(code);
