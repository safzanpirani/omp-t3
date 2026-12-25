/**
 * omp-t3: fork a session at any step T3 shows, a tool call in the middle of a turn included.
 *
 * omp-t3-update copies this file to `src/modes/acp/t3-fork-point.ts`; omp-t3.patch calls it from
 * `session/fork`. ACP forks whole sessions only, so T3 names the step in the request's
 * `_meta.omp.forkAt`: the last steps the fork keeps, newest first. The first one found in the
 * session is where the copy ends. Later steps cover rows that have no counterpart in the
 * transcript, such as the late result of a background job.
 *
 * T3 stores omp's own tool-call ids, so a call is found by id. It stores no id for a reply that
 * omp would know (message ids on the wire are minted per process), so a reply is found by its
 * text. The time settles which one is meant when several match.
 */
import type { AgentSession } from "../../session/agent-session";
import type { SessionEntry } from "../../session/session-entries";

/** A step the fork ends with. `at` is when T3 saw it, in epoch milliseconds. */
export type ForkStep = { type: "tool"; id: string; at?: number } | { type: "message"; text: string; at?: number };

/** What to keep: everything through `entryId`, of which only the content parts through `keepPart` when set. */
export interface ForkPoint {
	entryId: string;
	keepPart?: number;
}

/** Capability `session/fork` advertises to T3. */
export const FORK_AT_CAPABILITY = { _meta: { omp: { forkAt: true } } };

/** Custom entry that ends a cut copy: the session file's last entry decides where a reload continues. */
export const FORK_POINT_ENTRY_TYPE = "t3-fork-point";

/** The steps `session/fork` named, or `undefined` for a fork of the whole session. */
export function forkStepsFrom(meta: unknown): ForkStep[] | undefined {
	const forkAt = (meta as { omp?: { forkAt?: unknown } | null } | null | undefined)?.omp?.forkAt;
	if (forkAt === undefined) return undefined;
	if (!Array.isArray(forkAt)) throw new Error("_meta.omp.forkAt must be a list of steps");
	return forkAt.map((step: { [key in "type" | "id" | "text" | "at"]?: unknown } | null): ForkStep => {
		const at = typeof step?.at === "number" ? { at: step.at } : {};
		if (step?.type === "tool" && typeof step.id === "string") return { type: "tool", id: step.id, ...at };
		if (step?.type === "message" && typeof step.text === "string") return { type: "message", text: step.text, ...at };
		throw new Error("_meta.omp.forkAt holds a step that is neither a tool call nor a message");
	});
}

/** omp's id of a call T3 knows as `id`: T3ToolCalls adds `~N` when a provider reuses an id. */
function ownToolCallId(id: string): string {
	return id.replace(/~\d+$/, "");
}

const words = (text: string) => text.replace(/\s+/g, " ").trim();

/** Where `step` stands in `entries`, a path from the root; `undefined` when it is not there. */
function findStep(entries: readonly SessionEntry[], step: ForkStep): ForkPoint | undefined {
	const callId = step.type === "tool" ? ownToolCallId(step.id) : undefined;
	const wanted = step.type === "message" ? words(step.text) : "";
	if (step.type === "message" && !wanted) return undefined;
	let best: { point: ForkPoint | undefined; distance: number } | undefined;
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index]!;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const { content } = entry.message;
		let spoken = "";
		for (let part = 0; part < content.length; part++) {
			const block = content[part]!;
			let matches = false;
			if (step.type === "tool") {
				matches = block.type === "toolCall" && (block.id === step.id || block.id === callId);
			} else {
				// Claude's words between calls arrive as thinking blocks marked as narration; T3 shows them as replies.
				const text = block.type === "text" ? block.text : block.type === "thinking" && block.narration ? block.thinking : undefined;
				if (text === undefined) continue;
				spoken += text;
				matches = words(text) === wanted || words(spoken) === wanted;
			}
			if (!matches) continue;
			const distance = step.at === undefined ? 0 : Math.abs(Date.parse(entry.timestamp) - step.at);
			// Duplicate narration in one reply shares a timestamp. Never cross an intervening call on a tie.
			if (best && (distance > best.distance || (step.at !== undefined && distance === best.distance))) continue;
			// Only the results in this batch belong to its calls. Providers can reuse ids in the next reply.
			const pending = new Set<string>();
			for (const part of content) if (part.type === "toolCall") pending.add(part.id);
			for (let next = index + 1; pending.size && next < entries.length; next++) {
				const result = entries[next]!;
				if (result.type === "reset_boundary" || result.type === "compaction" || result.type === "branch_summary") break;
				if (result.type !== "message") continue;
				if (result.message.role !== "toolResult" || !pending.delete(result.message.toolCallId)) break;
			}
			if (block.type === "toolCall" && pending.has(block.id)) {
				// A later reuse of this id must not stand in for a missing result.
				best = { point: undefined, distance };
				continue;
			}
			// A cut copy also drops unanswered siblings and converts trailing narration to text.
			const cut = part < content.length - 1 || pending.size > 0 || block.type === "thinking";
			best = { point: { entryId: entry.id, ...(cut ? { keepPart: part } : {}) }, distance };
		}
	}
	return best?.point;
}

/** The first of `steps` that `entries` holds. */
export function resolveForkPoint(entries: readonly SessionEntry[], steps: readonly ForkStep[]): ForkPoint | undefined {
	for (const step of steps) {
		const point = findStep(entries, step);
		if (point) return point;
	}
	return undefined;
}

/** End `session`, a fresh copy, at the first of `steps` it holds. Throws when it holds none. */
export async function cutAtForkPoint(session: AgentSession, steps: readonly ForkStep[]): Promise<void> {
	const manager = session.sessionManager;
	const point = resolveForkPoint(manager.getBranch(), steps);
	if (!point) throw new Error("The session does not hold the step to fork from");
	const { cancelled } = await session.navigateTree(point.entryId, { keepPart: point.keepPart });
	if (cancelled) throw new Error("An extension cancelled the fork");
	manager.appendCustomEntry(FORK_POINT_ENTRY_TYPE, { entryId: point.entryId, keepPart: point.keepPart });
}
