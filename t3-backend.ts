/**
 * omp-t3: run omp's `task` subagents as T3 Code child threads.
 *
 * omp-t3-update copies this file to `src/task/t3-backend.ts` of the omp package; omp-t3.patch
 * calls it from `TaskTool.#dispatch` after the task tool's own validation and policy preflight.
 * It acts only when OMP_TASK_BACKEND=t3 (set by the omp-t3 launcher) and the session has T3's
 * `delegate_task` MCP tool. Each spawn starts as an asynchronous T3 child thread and the call
 * returns at once; T3 wakes the parent thread when a child finishes or asks a question, and
 * stops the children when the user stops the parent. Spawns T3 cannot carry fall back to omp's
 * native subagents by returning undefined.
 */
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { extractExplicitThinkingSelector } from "../config/model-resolver";
import type { ToolSession } from "../tools";
import { isReadOnlyAgent } from "./read-only-policy";
import type { EffectiveSubagentPolicy } from "./structured-subagent";

const DELEGATE_TOOL = "mcp__t3_code_delegate_task";
const CANCEL_TOOL = "mcp__t3_code_task_cancel";

/** One normalized spawn, as `spawnParamsFor` builds it in task/index.ts. */
export interface T3Spawn {
	agent?: string;
	name?: string;
	task?: string;
	steps?: unknown;
	context?: string;
	solutionSpace?: string;
	tools?: unknown;
	effort?: unknown;
}

interface DelegateResult {
	taskId?: string;
	link?: string;
	status?: string;
	next?: string;
	error?: string;
	message?: string;
}

/** Whether `task` calls in this session go to T3. Also turns off native speculative launches. */
export function t3BackendActive(session: ToolSession): boolean {
	return process.env.OMP_TASK_BACKEND === "t3" && session.getToolForEvalBridge?.(DELEGATE_TOOL) !== undefined;
}

/** Split `provider/model[@upstream][:thinking]` into a T3 model id and thinking level; roles and globs give nothing. */
function modelTarget(session: ToolSession, selector: string | undefined): { model?: string; thinking?: string } {
	const value = selector?.trim();
	if (!value || !value.includes("/") || /[*?[\]{}]/.test(value) || value.startsWith("pi/")) return {};
	const thinking = extractExplicitThinkingSelector(value, session.settings);
	const withoutLevel = thinking && value.endsWith(`:${thinking}`) ? value.slice(0, -(thinking.length + 1)) : value;
	return { model: withoutLevel.replace(/@[^/]*$/, ""), thinking: thinking ? String(thinking) : undefined };
}

function parseResult(result: AgentToolResult<unknown>): DelegateResult {
	const text = result.content
		.map(block => (block.type === "text" ? block.text : ""))
		.join("")
		.trim();
	try {
		return JSON.parse(text) as DelegateResult;
	} catch {
		return { error: text || "delegate_task returned no result" };
	}
}

function describe(label: string, outcome: DelegateResult): string {
	const lines = [`## ${label}: ${outcome.status ?? (outcome.error || outcome.message ? "failed to start" : "started")}`];
	if (outcome.error || outcome.message) lines.push(`Error: ${outcome.error ?? outcome.message}`);
	if (outcome.link) lines.push(`T3 thread: ${outcome.link}`);
	if (outcome.taskId) lines.push(`taskId: ${outcome.taskId}`);
	return lines.join("\n");
}

function taskText(spawn: T3Spawn): string | undefined {
	if (Array.isArray(spawn.steps) && spawn.steps.length > 0) {
		return spawn.steps.map((step, index) => `${index + 1}. ${String(step)}`).join("\n");
	}
	return spawn.task?.trim() || undefined;
}

/**
 * Start the spawns as T3 child threads. `policies[i]` is the task tool's resolved policy for
 * `spawns[i]`. Returns undefined when the backend is off or a spawn needs omp's native path:
 * structured output, eval-defined tools, or an agent that declares `blocking: true`.
 */
export async function runTaskViaT3(
	session: ToolSession,
	toolCallId: string,
	spawns: readonly T3Spawn[],
	policies: readonly EffectiveSubagentPolicy[],
	signal?: AbortSignal,
): Promise<AgentToolResult<undefined> | undefined> {
	if (!t3BackendActive(session) || spawns.length === 0) return undefined;
	const needsNative = spawns.some((spawn, index) => {
		const policy = policies[index]!;
		return policy.structured || policy.effectiveAgent.blocking === true || (Array.isArray(spawn.tools) && spawn.tools.length > 0);
	});
	if (needsNative) return undefined;
	if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled before any T3 child thread started." }], details: undefined };

	const delegate = session.getToolForEvalBridge!(DELEGATE_TOOL)!;
	const provider = process.env.OMP_T3_TASK_PROVIDER || "acpRegistry_omp";
	const outcomes = await Promise.all(
		spawns.map(async (spawn, index): Promise<{ label: string; outcome: DelegateResult }> => {
			const policy = policies[index]!;
			const agent = policy.effectiveAgent;
			const label = spawn.name?.trim() || `${policy.agentName} #${index + 1}`;
			const { model, thinking } = modelTarget(session, policy.modelOverride?.[0] ?? agent.model?.[0]);
			const target: Record<string, unknown> = { providerInstanceId: provider };
			if (model) target.model = model;
			const level = thinking ?? (typeof spawn.effort === "string" ? spawn.effort : undefined) ?? agent.thinkingLevel;
			if (level) target.options = { thinking: String(level) };
			// The child is a full omp thread with omp's own task-agent prompt and AGENTS.md. Only an
			// agent prompt that differs from that generic one adds information.
			const generic = policy.discovery.agents.find(candidate => candidate.name === "task")?.systemPrompt?.trim();
			const prompt = agent.systemPrompt?.trim();
			const parts: string[] = [];
			if (prompt && prompt !== generic) parts.push(`<agent_role name="${policy.agentName}">\n${prompt}\n</agent_role>`);
			if (spawn.context?.trim()) parts.push(spawn.context.trim());
			const text = taskText(spawn);
			if (text) parts.push(text);
			if (spawn.solutionSpace?.trim()) parts.push(`Solution space: ${spawn.solutionSpace.trim()}`);
			// T3 cannot enforce omp's per-agent tool list: a read-only agent gets T3's research or
			// review role and keeps its own prompt, which forbids edits.
			const role = /review/i.test(policy.agentName)
				? "review"
				: isReadOnlyAgent(agent) || policy.agentName === "scout" || policy.agentName === "explore"
					? "research"
					: "general";
			try {
				const result = await delegate.execute(`${toolCallId}-t3-${index}`, {
					task: parts.join("\n\n"),
					target,
					title: label,
					role,
					isolation: policy.isIsolated ? "worktree" : "shared",
					mode: "async",
					clientRequestId: `omp-task-${toolCallId}-${index}`,
				} as never);
				return { label, outcome: parseResult(result) };
			} catch (error) {
				return { label, outcome: { error: error instanceof Error ? error.message : String(error) } };
			}
		}),
	);

	// A stop that landed while the children were starting: cancel the ones that started.
	if (signal?.aborted) {
		const cancel = session.getToolForEvalBridge?.(CANCEL_TOOL);
		await Promise.allSettled(
			outcomes.map(({ outcome }, index) =>
				outcome.taskId ? cancel?.execute(`${toolCallId}-t3-cancel-${index}`, { taskId: outcome.taskId } as never) : undefined,
			),
		);
	}
	const next =
		outcomes.find(({ outcome }) => outcome.next)?.outcome.next ??
		"Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left.";
	const reports = outcomes.map(({ label, outcome }) => describe(label, outcome)).join("\n\n");
	return {
		content: [
			{
				type: "text",
				text: `Started as T3 child threads. These are not omp jobs: \`wait\` does not see them. ${next}\n\n${reports}`,
			},
		],
		details: undefined,
	};
}
