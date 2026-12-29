/**
 * omp-t3: run omp's `task` subagents as T3 Code child threads.
 *
 * omp-t3-update copies this file to `src/task/t3-backend.ts` of the omp package; omp-t3.patch
 * calls it from `TaskTool.#dispatch` after the task tool's own validation and policy preflight.
 * It acts only when OMP_TASK_BACKEND=t3 (set by the omp-t3 launcher) and the session has T3's
 * `delegate_task` MCP tool. Each spawn starts as an asynchronous T3 child thread and the call
 * returns at once; T3 wakes the parent thread when a child finishes or asks a question, and
 * stops the children when the user stops the parent.
 *
 * T3 cannot enforce everything omp's native subagents do, so those calls stay native (this
 * function returns undefined and omp runs its own subagents): agents with a restricted tool
 * list, plan mode, structured output, `blocking` agents, calls with their own tools, staged
 * `steps`, isolated runs (omp's merge/apply rules) and model selectors pinned to an upstream.
 */
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { extractExplicitThinkingSelector, resolveConfiguredModelPatterns } from "../config/model-resolver";
import type { ToolSession } from "../tools";
import type { EffectiveSubagentPolicy } from "./structured-subagent";

const DELEGATE_TOOL = "mcp__t3_code_delegate_task";
const CANCEL_TOOL = "mcp__t3_code_task_cancel";
const CALL_TOOL = "mcp__t3_code_tool_call";
const TERMINAL: Record<string, true> = { completed: true, failed: true, cancelled: true, interrupted: true };

/** One normalized spawn, as `spawnParamsFor` builds it in task/index.ts. */
export interface T3Spawn {
	agent?: string;
	name?: string;
	task?: string;
	steps?: unknown;
	context?: string;
	solutionSpace?: string;
	tools?: unknown;
}

interface DelegateResult {
	taskId?: string;
	link?: string;
	status?: string;
	summary?: string | null;
	latestTerminalSummary?: string | null;
	hasPendingQuestion?: boolean;
	next?: string;
	error?: string;
	message?: string;
}

interface ThreadList {
	currentThreadId: string;
	nextCursor?: number | null;
	threads: {
		threadId: string;
		title: string;
		link?: string;
		parentThreadId: string | null;
		relationshipToParent: string | null;
		/** ISO time in UTC, so text order is time order. */
		createdAt: string;
	}[];
}

interface ThreadSend {
	delivery: "started" | "queued" | "steered" | "restarted";
	taskId?: string;
}

/** Whether `task` calls in this session go to T3. Also turns off native speculative launches. */
export function t3BackendActive(session: ToolSession): boolean {
	return process.env.OMP_TASK_BACKEND === "t3" && session.getToolForEvalBridge?.(DELEGATE_TOOL) !== undefined;
}

/** `provider/model[:thinking]` as a T3 model id and thinking level; roles, globs and upstream pins give nothing. */
function modelTarget(session: ToolSession, selector: string | undefined): { model?: string; thinking?: string } {
	const value = selector?.trim();
	if (!value || !value.includes("/") || /[*?[\]{}@]/.test(value) || value.startsWith("pi/")) return {};
	const thinking = extractExplicitThinkingSelector(value, session.settings);
	const model = thinking && value.endsWith(`:${thinking}`) ? value.slice(0, -(thinking.length + 1)) : value;
	return { model, thinking: thinking ? String(thinking) : undefined };
}

function parseResult(result: AgentToolResult<unknown>): DelegateResult {
	const text = result.content
		.map(block => (block.type === "text" ? block.text : ""))
		.join("")
		.trim();
	if (result.isError) return { error: text || "delegate_task failed" };
	try {
		return JSON.parse(text) as DelegateResult;
	} catch {
		return { error: text || "delegate_task returned no result" };
	}
}

function describe(label: string, outcome: DelegateResult): string {
	const failed = outcome.error !== undefined || outcome.message !== undefined;
	const lines = [`## ${label}: ${failed ? "did not start" : (outcome.status ?? "started")}`];
	if (failed) lines.push(`Error: ${outcome.error ?? outcome.message}`);
	const summary = outcome.summary ?? outcome.latestTerminalSummary;
	if (summary && TERMINAL[outcome.status ?? ""]) lines.push(summary);
	if (outcome.hasPendingQuestion) lines.push("It is waiting for an answer in its T3 thread.");
	if (outcome.link) lines.push(`T3 thread: ${outcome.link}`);
	if (outcome.taskId) lines.push(`taskId: ${outcome.taskId}`);
	return lines.join("\n");
}

/** Call a T3 MCP tool: directly when T3 declares it, else through `tool_call`, which reaches the deferred ones. */
async function callT3<T>(
	session: ToolSession,
	name: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<Partial<T> & { error?: string; message?: string }> {
	const direct = session.getToolForEvalBridge?.(`mcp__t3_code_${name}`);
	const tool = direct ?? session.getToolForEvalBridge?.(CALL_TOOL);
	if (!tool) throw new Error(`T3's ${name} tool is not available in this session.`);
	const params = direct ? args : { name, arguments: args };
	return parseResult(await tool.execute(`t3-${crypto.randomUUID()}`, params as never, signal)) as Partial<T>;
}

/**
 * Send a message to the T3 child thread this session's `task` call started under `name`, for
 * `write agent://<name>`: it steers a running child and gives a finished one a new task. T3 itself
 * lists the children, so this also works after omp restarted. The newest child wins when a name was
 * reused. Returns undefined when the backend is off.
 */
export async function messageT3Child(
	session: ToolSession,
	name: string,
	message: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	if (!t3BackendActive(session)) return undefined;
	const matches: ThreadList["threads"] = [];
	const lower = name.toLowerCase();
	let cursor: number | null | undefined;
	do {
		const listed = await callT3<ThreadList>(
			session,
			"t3_thread_list",
			{ titleContains: name, includeSubagents: true, limit: 100, cursor },
			signal,
		);
		if (!listed.threads || !listed.currentThreadId) {
			throw new Error(`Could not look up "${name}" among the T3 child threads: ${listed.error ?? listed.message}`);
		}
		for (const thread of listed.threads) {
			if (thread.relationshipToParent === "subagent" && thread.parentThreadId === listed.currentThreadId && thread.title.toLowerCase() === lower) {
				matches.push(thread);
			}
		}
		cursor = listed.nextCursor;
	} while (cursor != null);
	// Match native recipient spelling first. Activity order does not tell us which child was created last.
	const exact = matches.filter(thread => thread.title === name);
	const candidates = exact.length ? exact : matches;
	const child = candidates.reduce<ThreadList["threads"][number] | undefined>((a, b) => (a && a.createdAt > b.createdAt ? a : b), undefined);
	if (!child) {
		throw new Error(
			`Unknown agent ${JSON.stringify(name)}. agent:// reaches local agents and this thread's own T3 children. ` +
			"For a parent or sibling, find its thread id with t3_thread_list (includeSubagents: true), then use t3_thread_send with that id.",
		);
	}
	if (candidates.some(t => t.title !== child.title || (t.createdAt === child.createdAt && t.threadId !== child.threadId))) {
		throw new Error(`Multiple T3 children match "${name}". Use t3_thread_send with the thread id.`);
	}
	// The MCP bridge can replay a call after reconnecting. T3 deduplicates by clientRequestId.
	const sent = await callT3<ThreadSend>(session, "t3_thread_send", {
		threadId: child.threadId, message, mode: "auto", clientRequestId: crypto.randomUUID(),
	}, signal);
	if (sent.error || !sent.delivery) {
		throw new Error(`T3 did not confirm delivery to ${child.title}: ${sent.error ?? sent.message ?? "unexpected response"}`);
	}
	return `${sent.delivery === "queued" ? "Queued for" : "Delivered to"} T3 child thread ${child.link ?? child.title} (${sent.delivery}).${
		sent.taskId ? ` New taskId: ${sent.taskId}; its completion wakes this thread.` : ""
	}`;
}

/**
 * Start the spawns as T3 child threads. `policies[i]` is the task tool's resolved policy for
 * `spawns[i]`. Returns undefined when the backend is off or any spawn needs omp's native path;
 * one such spawn keeps the whole call native.
 */
export async function runTaskViaT3(
	session: ToolSession,
	toolCallId: string,
	spawns: readonly T3Spawn[],
	policies: readonly EffectiveSubagentPolicy[],
	signal?: AbortSignal,
): Promise<AgentToolResult<undefined> | undefined> {
	if (!t3BackendActive(session) || spawns.length === 0) return undefined;
	if (session.getPlanModeState?.()?.enabled === true) return undefined;
	const needsNative = spawns.some((spawn, index) => {
		const policy = policies[index]!;
		const agent = policy.effectiveAgent;
		const selectors = policy.modelOverride ?? agent.model ?? [];
		return (
			policy.structured ||
			policy.isIsolated ||
			policy.perCallModelGrants !== undefined ||
			policy.effort !== undefined ||
			agent.blocking === true ||
			agent.tools !== undefined ||
			Array.isArray(agent.spawns) ||
			(Array.isArray(spawn.tools) && spawn.tools.length > 0) ||
			(Array.isArray(spawn.steps) && spawn.steps.length > 0) ||
			// A role, glob or upstream-pinned candidate would be silently dropped in T3.
			selectors.some(selector => modelTarget(session, selector).model === undefined)
		);
	});
	if (needsNative) return undefined;
	if (signal?.aborted) return { content: [{ type: "text", text: "Stopped before any T3 child thread started." }], details: undefined };

	const delegate = session.getToolForEvalBridge!(DELEGATE_TOOL)!;
	const outcomes = await Promise.all(
		spawns.map(async (spawn, index): Promise<{ label: string; outcome: DelegateResult }> => {
			const policy = policies[index]!;
			const agent = policy.effectiveAgent;
			const label = spawn.name?.trim() || `${policy.agentName} #${index + 1}`;
			// Extensions see one before_subagent_spawn per child, as for a native spawn: they may
			// block it or route it to another model.
			const hook = await session.emitBeforeSubagentSpawn?.(
				{
					type: "before_subagent_spawn",
					agent: policy.agentName,
					invocationKind: "task",
					modelRole: policy.modelRole,
					patterns: policy.modelOverride ?? [],
					spawnKey: `${toolCallId}:${index}`,
					parentToolCallId: toolCallId,
					itemIndex: index,
				},
				signal,
			);
			if (hook?.block) return { label, outcome: { error: hook.reason ?? "Subagent spawn blocked by extension." } };
			const routed = hook?.model === undefined ? [] : resolveConfiguredModelPatterns(hook.model, session.settings);
			const routedTargets = routed.map(candidate => modelTarget(session, candidate)).filter(candidate => candidate.model);
			if (routed.length > 0 && routedTargets.length === 0) {
				return { label, outcome: { error: `An extension routed this spawn to ${routed.join(", ")}, which T3 cannot run.` } };
			}
			// Model candidates in omp's fallback order; with none, T3 uses the parent's provider and model.
			const candidates: { model?: string; thinking?: string }[] =
				routed.length > 0 ? routedTargets : (policy.modelOverride ?? agent.model ?? []).map(selector => modelTarget(session, selector));
			if (candidates.length === 0) candidates.push({});
			// The child is a full omp thread with omp's own task-agent prompt and AGENTS.md. Only an
			// agent prompt that differs from that generic one adds information.
			const generic = policy.discovery.agents.find(candidate => candidate.name === "task")?.systemPrompt?.trim();
			const prompt = agent.systemPrompt?.trim();
			const parts: string[] = [];
			if (prompt && prompt !== generic) parts.push(`<agent_role name="${policy.agentName}">\n${prompt}\n</agent_role>`);
			if (spawn.context?.trim()) parts.push(spawn.context.trim());
			if (spawn.task?.trim()) parts.push(spawn.task.trim());
			if (spawn.solutionSpace?.trim()) parts.push(`Solution space: ${spawn.solutionSpace.trim()}`);
			let outcome: DelegateResult = { error: "no model candidate" };
			// Try the next candidate only when T3 refused to start the child (no taskId), so a child
			// that did start is never duplicated.
			for (const [attempt, { model, thinking }] of candidates.entries()) {
				const target: Record<string, unknown> = {};
				if (process.env.OMP_T3_TASK_PROVIDER) target.providerInstanceId = process.env.OMP_T3_TASK_PROVIDER;
				if (model) target.model = model;
				const level = thinking ?? (agent.thinkingLevel && agent.thinkingLevel !== "auto" ? String(agent.thinkingLevel) : undefined);
				if (level) target.options = { thinking: level };
				try {
					const result = await delegate.execute(
						`${toolCallId}-t3-${index}-${attempt}`,
						{
							task: parts.join("\n\n"),
							...(Object.keys(target).length > 0 ? { target } : {}),
							title: label,
							role: /review/i.test(policy.agentName) ? "review" : "general",
							mode: "async",
							clientRequestId: `omp-task-${toolCallId}-${index}-${attempt}`,
						} as never,
						signal,
					);
					outcome = parseResult(result);
				} catch (error) {
					// A transport error may have started the child anyway: never retry it.
					outcome = { error: error instanceof Error ? error.message : String(error) };
					break;
				}
				if (outcome.taskId || signal?.aborted) break;
			}
			return { label, outcome };
		}),
	);

	// A stop that landed while the children were starting: cancel the ones T3 acknowledged.
	if (signal?.aborted) {
		const cancel = session.getToolForEvalBridge?.(CANCEL_TOOL);
		await Promise.allSettled(
			outcomes.map(({ outcome }, index) =>
				outcome.taskId ? cancel?.execute(`${toolCallId}-t3-cancel-${index}`, { taskId: outcome.taskId } as never) : undefined,
			),
		);
	}
	const running = outcomes.filter(({ outcome }) => outcome.taskId && !TERMINAL[outcome.status ?? ""]);
	const header =
		running.length === 0
			? "T3 child threads:"
			: `Started as T3 child threads. These are not omp jobs, so \`wait\` does not see them. ${
					running[0]!.outcome.next ??
					"Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left."
				} To steer one, or give a finished one more work, write agent://<its name>.`;
	return {
		content: [{ type: "text", text: `${header}\n\n${outcomes.map(({ label, outcome }) => describe(label, outcome)).join("\n\n")}` }],
		details: undefined,
	};
}
