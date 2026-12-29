/**
 * ACP harness for `write agent://<name>` to a T3 child thread, against a local stand-in for T3's MCP
 * server that declares only its core tools, as T3 does. Asserted:
 *   1. the message reaches the newest child of this thread with that name, under T3's own thread id;
 *   2. a thread of the same name under another parent, and a longer name containing it, get nothing;
 *   3. a send that T3 refuses comes back as an error with T3's reason;
 *   4. a missing local or child name explains how to reach a parent or sibling without sending.
 *
 * No credentials, no paid requests. A few seconds.
 * Usage: bun test/acp-child-message.ts <omp-t3 launcher>
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finish, runTools } from "./acp-tool-run";

const launcher = process.argv[2];
if (!launcher) {
	console.error("usage: bun test/acp-child-message.ts <omp-t3 launcher>");
	process.exit(2);
}

const thread = (threadId: string, title: string, parentThreadId: string, minute = 0) => ({
	threadId,
	title,
	link: `[${title}](t3-thread://v2/env/${threadId})`,
	parentThreadId,
	relationshipToParent: "subagent",
	createdAt: `2026-12-25T00:0${minute}:00.000Z`,
});
// T3 lists the most recently active thread first, which need not be the newest.
const threads = [
	thread("foreign", "PortFix", "someone-else", 3),
	thread("sibling", "HandsApp", "other-parent"),
	thread("longer", "PortFixReview", "me"),
	thread("case", "portfix", "me", 4),
	thread("thread:command%3Aold", "PortFix", "me", 1),
	{ ...thread("thread:command%3Anew", "PortFix", "me", 2), status: "completed" },
	{ ...thread("refused", "Stuck", "me"), status: "cancelled" },
	thread("same-time-1", "Twin", "me"),
	thread("same-time-2", "Twin", "me"),
	thread("broadcast", "all", "me"),
	thread("waiting", "Waiting", "me"),
];
const sends: { threadId: string; message: string; mode: string; clientRequestId: string }[] = [];

function callTool(name: string, args: Record<string, never>): { text: string; isError?: boolean } {
	if (name === "t3_thread_list") {
		const wanted = String(args.titleContains).toLowerCase();
		const found = args.includeSubagents ? threads.filter(({ title }) => title.toLowerCase().includes(wanted)) : [];
		const start = Number(args.cursor ?? 0);
		const nextCursor = start + 4 < found.length ? start + 4 : null;
		return { text: JSON.stringify({ currentThreadId: "me", threads: found.slice(start, start + 4), nextCursor }) };
	}
	if (name === "t3_thread_send") {
		sends.push(args as never);
		if (args.threadId === "refused") return { text: '{"code":"thread_not_sendable","message":"Thread is read-only."}', isError: true };
		if (args.threadId === "waiting") return { text: JSON.stringify({ threadId: args.threadId, delivery: "queued" }) };
		return { text: JSON.stringify({ threadId: args.threadId, delivery: "started", taskId: "task-2" }) };
	}
	return { text: `unexpected tool ${name}`, isError: true };
}

const t3 = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request) {
		if (request.method !== "POST") return new Response(null, { status: 405 });
		const { id, method, params } = (await request.json()) as {
			id?: number;
			method: string;
			params?: { protocolVersion?: string; arguments?: { name: string; arguments: Record<string, never> } };
		};
		if (id === undefined) return new Response(null, { status: 202 });
		const reply = (result: object) => Response.json({ jsonrpc: "2.0", id, result });
		if (method === "initialize") {
			return reply({
				protocolVersion: params?.protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: "t3-code", version: "0" },
			});
		}
		if (method === "tools/list") {
			const inputSchema = { type: "object", properties: {} };
			const call = { type: "object", properties: { name: { type: "string" }, arguments: { type: "object" } }, required: ["name"] };
			return reply({
				tools: [
					{ name: "delegate_task", description: "Start a child.", inputSchema },
					{ name: "tool_call", description: "Call a tool.", inputSchema: call },
				],
			});
		}
		if (method === "tools/call" && params?.arguments) {
			const { text, isError } = callTool(params.arguments.name, params.arguments.arguments);
			return reply({ content: [{ type: "text", text }], isError });
		}
		return reply({});
	},
});

const write = (name: string, content: string) => ({ name: "write", arguments: { path: `agent://${name}`, content } });
const [sent = "", refused = "", unknown = "", twin = "", local = "", broadcast = "", queued = "", parent = "", sibling = ""] = await runTools(
	launcher,
	mkdtempSync(join(tmpdir(), "omp-t3-child-message-")),
	sessionId => {
		const local = `acp:${sessionId}`;
		threads.push(thread("local", local, "me"));
		const targets = ["Stuck", "Nobody", "Twin", encodeURIComponent(local), "all", "Waiting", "Main", "HandsApp"];
		return [write("PortFix", "Port the rest."), ...targets.map(name => write(name, "Hello?"))];
	},
	[{ type: "http", name: "t3-code", url: `http://127.0.0.1:${t3.port}/mcp`, headers: [] }],
);
t3.stop(true);

finish([
	[
		sends.map(s => s.threadId).join(",") === "thread:command%3Anew,refused,waiting" &&
			sends[0]?.message === "Port the rest." && sends[0].mode === "auto" && sends.every(s => Boolean(s.clientRequestId)),
		`only this thread's newest PortFix gets the message (${JSON.stringify(sends)})`,
	],
	[/Delivered/.test(sent) && sent.includes("task-2"), `the answer confirms the delivery and names the new task (${sent})`],
	[/Thread is read-only/.test(refused) && !/Unknown agent/.test(refused), `a refused send reports T3's reason (${refused})`],
	[/Unknown agent "Nobody"/.test(unknown), `an unknown name keeps omp's answer (${unknown})`],
	...[parent, sibling].map(answer => [
		answer.includes("own T3 children") && answer.includes("t3_thread_list") && answer.includes("t3_thread_send"),
		`a parent or sibling needs an explicit thread id (${answer})`,
	] as const),
	[/Multiple T3 children/.test(twin), `an ambiguous creation time never picks an arbitrary child (${twin})`],
	[/yourself/.test(local), `a local recipient keeps precedence over the same T3 name (${local})`],
	[/broadcast/i.test(broadcast), `agent://all uses the local broadcast (${broadcast})`],
	[/Queued for/.test(queued) && !/Delivered/.test(queued), `a queued message is not reported as delivered (${queued})`],
]);
