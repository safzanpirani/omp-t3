/**
 * omp-t3: tool-call ids and late tool updates on the ACP wire to T3 Code.
 *
 * omp-t3-update copies this file to `src/modes/acp/t3-tool-calls.ts`; omp-t3.patch calls it from
 * `AcpAgent`. T3 keys a tool row by its tool-call id within the thread and moves the row into
 * whichever run attempt sends an update for that id. Two things therefore move rows between
 * attempts, and T3 then folds a superseded attempt at the moved row's old place, so the
 * attempt's reply vanishes from view:
 *
 * - a background job (async `bash`, `eval` job, background task) keeps updating the tool call
 *   that started it after its prompt ended, for example during the prompt a steer started;
 * - a provider that numbers tool calls per response (`functions.bash:0`) reuses an id that an
 *   earlier prompt's row already has; omp only makes ids unique within one agent run.
 *
 * So every call instance gets its own ACP id (the omp id the first time, a suffixed one when the
 * id was used before in this session), and an update reaches the client only during the prompt
 * that started the call. A finished background job's last frame, which T3 can no longer put on
 * the old row without moving it, goes to a new row of the open prompt instead.
 */
import type { AgentSessionEvent } from "../../session/agent-session";
import type { ClientBridge } from "../../session/client-bridge";
import type { SessionEntry } from "../../session/session-entries";

/** One tool call as T3 sees it. `owner` is the prompt turn that started it. */
interface CallInstance {
	acpId: string;
	owner: object | undefined;
	started: boolean;
	args?: unknown;
	/** ACP id of the row that carries the call's result after its prompt ended. */
	resultId?: string;
}

/** The background job a tool result or progress frame belongs to (`details.async`). */
function asyncJob(result: unknown): { jobId?: string; state?: string } | undefined {
	if (typeof result !== "object" || result === null || !("details" in result)) return undefined;
	const details = result.details;
	if (typeof details !== "object" || details === null || !("async" in details)) return undefined;
	const job = details.async;
	if (typeof job !== "object" || job === null) return undefined;
	const jobId = "jobId" in job && typeof job.jobId === "string" ? job.jobId : undefined;
	const state = "state" in job && typeof job.state === "string" ? job.state : undefined;
	return { jobId, state };
}

/** What to send for one session event; `late` marks a call an earlier prompt started. */
export interface T3ToolRoute {
	events: AgentSessionEvent[];
	late: boolean;
}

const TERMINAL_JOB_STATES: Record<string, true> = { completed: true, failed: true, cancelled: true };

export class T3ToolCalls {
	/** Newest instance per omp tool-call id. */
	#latest = new Map<string, CallInstance>();
	/** Instance that started each background job. */
	#byJob = new Map<string, CallInstance>();
	/** ACP ids already sent (or present in the session's history before this process). */
	#used = new Set<string>();
	#serial = 0;

	constructor(knownIds: Iterable<string> = []) {
		for (const id of knownIds) this.#used.add(id);
	}

	#fresh(id: string): string {
		let candidate = id;
		while (this.#used.has(candidate)) candidate = `${id}~${++this.#serial}`;
		this.#used.add(candidate);
		return candidate;
	}

	/** New instance for a call `owner` starts, unless `reuse` accepts the current one. */
	#instance(owner: object | undefined, toolCallId: string, reuse: (current: CallInstance) => boolean): CallInstance {
		const current = this.#latest.get(toolCallId);
		if (current && current.owner === owner && reuse(current)) return current;
		const instance: CallInstance = { acpId: this.#fresh(toolCallId), owner, started: false };
		this.#latest.set(toolCallId, instance);
		return instance;
	}

	/**
	 * ACP id for a permission request of `owner`'s call. omp may ask before or after the call's
	 * `tool_execution_start`; both must name the same row.
	 */
	claim(owner: object | undefined, toolCallId: string): string {
		return this.#instance(owner, toolCallId, () => true).acpId;
	}

	/**
	 * Events to send for `event` while `owner` is the open prompt, tool-call ids replaced by ACP
	 * ids; `undefined` for an event that is not a tool event, no events to send nothing.
	 */
	route(owner: object, event: AgentSessionEvent): T3ToolRoute | undefined {
		if (event.type === "tool_execution_start") {
			const instance = this.#instance(owner, event.toolCallId, current => !current.started);
			instance.started = true;
			instance.args = event.args;
			return { events: [{ ...event, toolCallId: instance.acpId }], late: false };
		}
		if (event.type !== "tool_execution_update" && event.type !== "tool_execution_end") return undefined;
		const job = asyncJob(event.type === "tool_execution_end" ? event.result : event.partialResult);
		const instance = (job?.jobId && this.#byJob.get(job.jobId)) || this.#latest.get(event.toolCallId);
		if (job?.jobId && instance && !this.#byJob.has(job.jobId)) this.#byJob.set(job.jobId, instance);
		if (instance?.owner === owner) return { events: [{ ...event, toolCallId: instance.acpId }], late: false };
		// An earlier prompt's call: its progress stays off the wire, its last frame gets a row here.
		const terminal = event.type === "tool_execution_end" || TERMINAL_JOB_STATES[job?.state ?? ""] === true;
		if (!terminal) return { events: [], late: true };
		const opened = instance?.resultId === undefined;
		const resultId = instance?.resultId ?? this.#fresh(`${instance?.acpId ?? event.toolCallId}:result`);
		if (instance) instance.resultId = resultId;
		const events: AgentSessionEvent[] = [];
		if (opened) {
			events.push({
				type: "tool_execution_start",
				toolCallId: resultId,
				toolName: event.toolName,
				args: instance?.args ?? (event.type === "tool_execution_update" ? event.args : {}),
				intent: "Result of a background job an earlier turn started",
			});
		}
		events.push({ ...event, toolCallId: resultId });
		return { events, late: true };
	}
}

const routers = new WeakMap<object, T3ToolCalls>();

/** Tool-call ids that an earlier process already sent for this session (a resumed thread). */
function historyToolCallIds(entries: readonly SessionEntry[]): string[] {
	const ids: string[] = [];
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const content: unknown = entry.message.content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (block && typeof block === "object" && block.type === "toolCall" && typeof block.id === "string") ids.push(block.id);
		}
	}
	return ids;
}

/** The session record's router, when T3 runs this omp (`OMP_TASK_BACKEND=t3`). */
export function t3ToolCalls(record: object): T3ToolCalls | undefined {
	return process.env.OMP_TASK_BACKEND === "t3" ? routers.get(record) : undefined;
}

/**
 * Create the session record's router, seeded with the ids its history already used, and return
 * the bridge members that put the same ACP id on permission requests. Empty outside T3.
 */
export function t3ToolCallBridge(
	record: object,
	bridge: ClientBridge,
	entries: readonly SessionEntry[],
	promptTurn: () => object | undefined,
): Partial<ClientBridge> {
	if (process.env.OMP_TASK_BACKEND !== "t3") return {};
	const router = new T3ToolCalls(historyToolCallIds(entries));
	routers.set(record, router);
	const requestPermission = bridge.requestPermission;
	if (!requestPermission) return {};
	return {
		requestPermission: (toolCall, ...rest) =>
			requestPermission({ ...toolCall, toolCallId: router.claim(promptTurn(), toolCall.toolCallId) }, ...rest),
	};
}
