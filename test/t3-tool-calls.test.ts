import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { T3ToolCalls, type T3ToolRoute, t3ToolCallBridge, t3ToolCalls } from "../t3-tool-calls";

const start = (toolCallId: string, args: unknown = { command: "x" }) =>
	({ type: "tool_execution_start", toolCallId, toolName: "bash", args }) as const;
const update = (toolCallId: string, async?: { jobId: string; state: string }) =>
	({
		type: "tool_execution_update",
		toolCallId,
		toolName: "bash",
		args: { command: "x" },
		partialResult: { content: [], details: async ? { async: { ...async, type: "bash" } } : {} },
	}) as const;
const end = (toolCallId: string, async?: { jobId: string; state: string }) =>
	({
		type: "tool_execution_end",
		toolCallId,
		toolName: "bash",
		result: { content: [], details: async ? { async: { ...async, type: "bash" } } : {} },
	}) as const;
const ids = (routed: T3ToolRoute | undefined) =>
	routed?.events.map(event => `${event.type}:${"toolCallId" in event ? event.toolCallId : ""}`) ?? [];

describe("T3ToolCalls", () => {
	test("a call's frames reach the client only during the prompt that started it", () => {
		const router = new T3ToolCalls();
		const promptA = {};
		const promptB = {};
		expect(ids(router.route(promptA, start("call_1")))).toEqual(["tool_execution_start:call_1"]);
		const job = { jobId: "bash-1", state: "running" };
		expect(ids(router.route(promptA, end("call_1", job)))).toEqual(["tool_execution_end:call_1"]);
		expect(ids(router.route(promptA, update("call_1", job)))).toEqual(["tool_execution_update:call_1"]);
		// A steer opened prompt B: the job's progress stays off the wire.
		expect(router.route(promptB, update("call_1", job))).toEqual({ events: [], late: true });
		// Its final frame opens a result row in prompt B and never names call_1.
		const done = router.route(promptB, update("call_1", { jobId: "bash-1", state: "completed" }));
		expect(done?.late).toBe(true);
		expect(ids(done)).toEqual(["tool_execution_start:call_1:result", "tool_execution_update:call_1:result"]);
		const startEvent = done?.events[0];
		expect(startEvent?.type === "tool_execution_start" && startEvent.args).toEqual({ command: "x" });
	});

	test("a failed or cancelled job is terminal too, and a second final frame reuses the result row", () => {
		const router = new T3ToolCalls();
		const promptA = {};
		const promptB = {};
		router.route(promptA, start("call_1"));
		router.route(promptA, end("call_1", { jobId: "j", state: "running" }));
		expect(ids(router.route(promptB, update("call_1", { jobId: "j", state: "failed" })))).toEqual([
			"tool_execution_start:call_1:result",
			"tool_execution_update:call_1:result",
		]);
		expect(ids(router.route(promptB, update("call_1", { jobId: "j", state: "cancelled" })))).toEqual([
			"tool_execution_update:call_1:result",
		]);
	});

	test("a reused omp id gets its own ACP id, and the old job's frames stay with the old call", () => {
		const router = new T3ToolCalls();
		const promptA = {};
		const promptB = {};
		router.route(promptA, start("functions.bash:0"));
		router.route(promptA, end("functions.bash:0", { jobId: "j1", state: "running" }));
		// Prompt B's provider numbers its first call the same way.
		expect(ids(router.route(promptB, start("functions.bash:0")))).toEqual(["tool_execution_start:functions.bash:0~1"]);
		expect(ids(router.route(promptB, update("functions.bash:0")))).toEqual([
			"tool_execution_update:functions.bash:0~1",
		]);
		// The old job ticks while the new call runs: dropped, not sent as either row.
		expect(router.route(promptB, update("functions.bash:0", { jobId: "j1", state: "running" }))).toEqual({
			events: [],
			late: true,
		});
		expect(ids(router.route(promptB, end("functions.bash:0")))).toEqual(["tool_execution_end:functions.bash:0~1"]);
		expect(ids(router.route(promptB, update("functions.bash:0", { jobId: "j1", state: "completed" })))).toEqual([
			"tool_execution_start:functions.bash:0:result",
			"tool_execution_update:functions.bash:0:result",
		]);
	});

	test("ids from the session's history count as used", () => {
		const router = new T3ToolCalls(["functions.bash:0"]);
		expect(ids(router.route({}, start("functions.bash:0")))).toEqual(["tool_execution_start:functions.bash:0~1"]);
	});

	test("a permission request and the call's start name the same row, in either order", () => {
		const router = new T3ToolCalls(["call_1"]);
		const prompt = {};
		expect(router.claim(prompt, "call_1")).toBe("call_1~1");
		expect(ids(router.route(prompt, start("call_1")))).toEqual(["tool_execution_start:call_1~1"]);
		expect(ids(router.route(prompt, start("call_2")))).toEqual(["tool_execution_start:call_2"]);
		expect(router.claim(prompt, "call_2")).toBe("call_2");
		expect(ids(router.route(prompt, update("call_2")))).toEqual(["tool_execution_update:call_2"]);
		// The same id started again in the same prompt is a new instance.
		expect(ids(router.route(prompt, start("call_1")))).toEqual(["tool_execution_start:call_1~2"]);
	});

	test("non-tool events pass untouched", () => {
		expect(new T3ToolCalls().route({}, { type: "turn_start" })).toBeUndefined();
	});
});

describe("t3ToolCallBridge", () => {
	const saved = process.env.OMP_TASK_BACKEND;
	beforeAll(() => {
		process.env.OMP_TASK_BACKEND = "t3";
	});
	afterAll(() => {
		process.env.OMP_TASK_BACKEND = saved;
	});

	test("seeds the router from history and renames permission requests", async () => {
		const record = {};
		const seen: string[] = [];
		const prompt = {};
		const bridge = t3ToolCallBridge(
			record,
			{
				capabilities: {},
				requestPermission: async toolCall => {
					seen.push(toolCall.toolCallId);
					return { outcome: "cancelled" };
				},
			} as never,
			[{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "functions.bash:0" }] } }] as never,
			() => prompt,
		);
		await bridge.requestPermission?.({ toolCallId: "functions.bash:0", title: "bash" } as never, [], undefined, undefined);
		expect(seen).toEqual(["functions.bash:0~1"]);
		expect(ids(t3ToolCalls(record)?.route(prompt, start("functions.bash:0")))).toEqual([
			"tool_execution_start:functions.bash:0~1",
		]);
	});

	test("does nothing outside T3", () => {
		process.env.OMP_TASK_BACKEND = "";
		const record = {};
		expect(t3ToolCallBridge(record, { capabilities: {} } as never, [], () => undefined)).toEqual({});
		expect(t3ToolCalls(record)).toBeUndefined();
		process.env.OMP_TASK_BACKEND = "t3";
	});
});
