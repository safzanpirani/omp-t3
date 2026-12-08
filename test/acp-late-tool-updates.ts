/**
 * ACP harness for a background job that finishes during the prompt a T3 steer started.
 *
 * T3 keys a tool row by its tool-call id and moves the row into whichever run attempt sends an
 * update for that id. After a steer (session/cancel, then session/prompt) a background job of
 * the cancelled prompt must therefore not update its own row; its final status has to show up
 * on a row of the open prompt instead.
 *
 * The overlap is forced with gate files in the scratch workspace:
 *   1. prompt 1 starts an async bash job (job.sh) that ticks every second until the file GO
 *      exists, then prints JOBDONE-<nonce>; the model replies STARTED;
 *   2. the harness steers: session/cancel plus prompt 2, whose foreground bash call (fg.sh) waits
 *      for the file RELEASE and prints FG-<nonce>;
 *   3. once prompt 2's call has started, the harness creates GO, so the job finishes while that
 *      call runs; once the job's final frame arrived (or after 20 s), it creates RELEASE.
 *
 * Asserted: prompt 1 ends cancelled and prompt 2 ends end_turn; every prompt-1 update names a row
 * prompt 1 opened; prompt 2's call gets its own row and its own completed frame; no frame during prompt 2 names a prompt-1 row; the job's final
 * frame (completed, with JOBDONE-<nonce>) arrives on a new row during prompt 2, before RELEASE.
 *
 * Usage: bun test/acp-late-tool-updates.ts <omp-t3 launcher> [model]
 * Exit 0 when every check passes, 1 when one fails, 2 when the run itself went wrong.
 */
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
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
const nonce = crypto.randomUUID().slice(0, 8);
const GO = join(cwd, "GO");
const RELEASE = join(cwd, "RELEASE");
const JOB_DONE = `JOBDONE-${nonce}`;
const FG_DONE = `FG-${nonce}`;
// Scripts, so the commands the model runs are short and no command hook rewrites a wait loop.
const JOB_SCRIPT = join(cwd, "job.sh");
const FG_SCRIPT = join(cwd, "fg.sh");
writeFileSync(JOB_SCRIPT, `while [ ! -f "${GO}" ]; do echo tick; sleep 1; done\necho ${JOB_DONE}\n`);
writeFileSync(FG_SCRIPT, `while [ ! -f "${RELEASE}" ]; do sleep 1; done\necho ${FG_DONE}\n`);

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
const until = async (check: () => boolean, ms: number, what: string) => {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
		await Bun.sleep(100);
	}
};

let phase: "p1" | "p2" | "after" = "p1";
const p1Ids = new Set<string>();
let jobCallId: string | undefined;
let p1Text = "";
/** Prompt-1 updates naming no row prompt 1 opened. */
const p1Strays: string[] = [];
/** Every tool frame of prompt 2, in order. */
const p2Frames: { update: SessionUpdate; raw: string; beforeRelease: boolean }[] = [];
let p2CallId: string | undefined;
listeners.push(message => {
	if (message.method !== "session/update") return;
	const update = message.params?.update;
	if (!update) return;
	const raw = JSON.stringify(update);
	if (process.env.HARNESS_TRACE) console.error(`[${phase}] ${raw.slice(0, 300)}`);
	if (phase === "p1") {
		if (update.sessionUpdate === "tool_call" && update.toolCallId) {
			p1Ids.add(update.toolCallId);
			if (raw.includes("job.sh")) jobCallId = update.toolCallId;
		}
		if (update.sessionUpdate === "tool_call_update" && !p1Ids.has(update.toolCallId ?? "")) p1Strays.push(update.toolCallId ?? "");
		if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") p1Text += update.content.text;
	} else if (phase === "p2" && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
		p2Frames.push({ update, raw, beforeRelease: !existsSync(RELEASE) });
		if (update.sessionUpdate === "tool_call" && raw.includes("fg.sh")) {
			p2CallId = update.toolCallId;
			writeFileSync(GO, "");
		}
	}
});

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

	const prompt1 = request("session/prompt", {
		sessionId,
		prompt: [
			{
				type: "text",
				text: `Call the bash tool once, with async: true, on exactly this command:\nsh ${JOB_SCRIPT}\nDo not wait for the job and do not poll it. Then reply with exactly the word STARTED and nothing else.`,
			},
		],
	});
	await timeout(
		Promise.race([until(() => p1Text.includes("STARTED"), 120_000, "STARTED"), prompt1]),
		120_000,
		"prompt 1 reply",
	);
	await Bun.sleep(1500);
	if (!jobCallId) throw new Error(`prompt 1 started no bash call on the gated command (tool calls: ${[...p1Ids].join(", ") || "none"})`);
	console.log(`prompt 1 replied; job call ${jobCallId}`);

	// The T3 steer: cancel the open prompt, then send the next one.
	phase = "p2";
	send({ method: "session/cancel", params: { sessionId } });
	const prompt2 = request("session/prompt", {
		sessionId,
		prompt: [
			{
				type: "text",
				text: `Call the bash tool once, in the foreground (no async), with timeout 120, on exactly this command:\nsh ${FG_SCRIPT}\nThen reply with exactly the word PONG.`,
			},
		],
	});
	const first = await timeout(prompt1, 60_000, "prompt 1 response");
	// Release prompt 2's call once the job's final frame arrived, or after 20 s without it.
	await until(() => p2CallId !== undefined, 120_000, "prompt 2's bash call");
	const releaseAt = Date.now() + 20_000;
	await until(
		() => Date.now() > releaseAt || p2Frames.some(frame => frame.update.status === "completed" && frame.raw.includes(JOB_DONE)),
		25_000,
		"release",
	);
	writeFileSync(RELEASE, "");
	const second = await timeout(prompt2, 180_000, "prompt 2 response");
	phase = "after";

	check(first.result?.stopReason === "cancelled", `prompt 1 ends cancelled (got ${first.result?.stopReason ?? JSON.stringify(first.error)})`);
	check(second.result?.stopReason === "end_turn", `prompt 2 ends end_turn (got ${second.result?.stopReason ?? JSON.stringify(second.error)})`);
	check(p1Strays.length === 0, `every prompt-1 update names a row prompt 1 opened (${p1Strays.length} did not)`);
	check(p2CallId !== undefined && !p1Ids.has(p2CallId), `prompt 2's call has its own row (${p2CallId})`);
	check(
		p2Frames.some(f => f.update.toolCallId === p2CallId && f.update.status === "completed" && f.raw.includes(FG_DONE)),
		"prompt 2's call gets its completed frame",
	);
	const moved = p2Frames.filter(f => f.update.toolCallId !== undefined && p1Ids.has(f.update.toolCallId));
	check(moved.length === 0, `no frame during prompt 2 names a prompt-1 row (${moved.length} did)`);
	const result = p2Frames.find(
		f =>
			f.update.toolCallId !== p2CallId &&
			!p1Ids.has(f.update.toolCallId ?? "") &&
			f.update.status === "completed" &&
			f.raw.includes(JOB_DONE),
	);
	check(result !== undefined, `the job's final status shows on a row of prompt 2 (${result?.update.toolCallId})`);
	check(
		result !== undefined &&
			result.beforeRelease &&
			p2Frames.some(f => f.update.toolCallId === result.update.toolCallId && f.update.sessionUpdate === "tool_call"),
		"that row opens with a tool_call, while prompt 2's call still runs",
	);
	code = failures.length === 0 ? 0 : 1;
	console.log(code === 0 ? "PASS" : `FAIL: ${failures.length} check(s)`);
} catch (error) {
	console.error(`harness error: ${error instanceof Error ? error.message : String(error)}`);
} finally {
	child.kill();
}
process.exit(code);
