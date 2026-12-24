/**
 * ACP harness for `write agent://<name>` to a T3 child thread, against a local stand-in for T3's MCP
 * server that declares only its core tools, as T3 does. Asserted:
 *   1. the message reaches the newest child of this thread with that name, under T3's own thread id;
 *   2. a thread of the same name under another parent, and a longer name containing it, get nothing;
 *   3. a send that T3 refuses comes back as an error with T3's reason;
 *   4. a name T3 does not know keeps omp's own "Unknown agent" answer.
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
	thread("longer", "PortFixReview", "me"),
	thread("thread:command%3Aold", "PortFix", "me", 1),
	thread("thread:command%3Anew", "PortFix", "me", 2),
	thread("refused", "Stuck", "me"),
];
const sends: { threadId: string; message: string; mode: string }[] = [];

function callTool(name: string, args: Record<string, never>): { text: string; isError?: boolean } {
	if (name === "t3_thread_list") {
		const wanted = String(args.titleContains).toLowerCase();
		const found = args.includeSubagents ? threads.filter(({ title }) => title.toLowerCase().includes(wanted)) : [];
		return { text: JSON.stringify({ currentThreadId: "me", threads: found }) };
	}
	if (name === "t3_thread_send") {
		if (args.threadId === "refused") return { text: '{"code":"thread_not_sendable","message":"Thread is read-only."}', isError: true };
		sends.push(args as never);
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
const [sent = "", refused = "", unknown = ""] = await runTools(
	launcher,
	mkdtempSync(join(tmpdir(), "omp-t3-child-message-")),
	[write("PortFix", "Port the rest."), write("Stuck", "Hello?"), write("Nobody", "Hello?")],
	[{ type: "http", name: "t3-code", url: `http://127.0.0.1:${t3.port}/mcp`, headers: [] }],
);
t3.stop(true);

finish([
	[
		sends.length === 1 && sends[0]?.threadId === "thread:command%3Anew" && sends[0].message === "Port the rest." && sends[0].mode === "auto",
		`only this thread's newest PortFix gets the message (${JSON.stringify(sends)})`,
	],
	[/Delivered/.test(sent) && sent.includes("task-2"), `the answer confirms the delivery and names the new task (${sent})`],
	[/Thread is read-only/.test(refused) && !/Unknown agent/.test(refused), `a refused send reports T3's reason (${refused})`],
	[/Unknown agent "Nobody"/.test(unknown), `an unknown name keeps omp's answer (${unknown})`],
]);
