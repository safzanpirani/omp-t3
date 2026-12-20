/**
 * omp-t3: how long T3 keeps an idle omp session's process for a follow-up.
 *
 * omp-t3-update copies this file to `src/modes/acp/t3-retention.ts`; omp-t3.patch calls it after
 * every completed turn and sends the deadline in `_omp/idle_hold`. T3 releases an idle session
 * after two minutes unless it still runs background work or holds a deadline, and rechecks every
 * two minutes, so a hold of 0 means "release on T3's normal schedule".
 *
 * - Two or more user prompts: an established conversation, held 30 minutes. Most follow-ups
 *   that arrive 16 to 30 minutes after a turn come from these.
 * - One prompt sent by another agent (a T3 child thread or an MCP-started thread), with no
 *   background work left: a finished one-off, released on T3's schedule. Most never get a
 *   second prompt. While its background work runs it keeps the 15-minute hold; the turn that
 *   delivers the last result asks again and then gets 0.
 * - Anything else, including every prompt from a T3 build that sends no origin: 15 minutes.
 *
 * Idle compaction has its own deadline; the bridge sends the later of the two.
 */

/** Who sent a prompt, as T3 reports it in the prompt's `_meta.t3.origin`. */
export type T3PromptOrigin = "user" | "agent" | "automation";

export const NEW_CONVERSATION_HOLD_MS = 15 * 60_000;
export const ESTABLISHED_CONVERSATION_HOLD_MS = 30 * 60_000;

export function t3PromptOrigin(meta: unknown): T3PromptOrigin | undefined {
	if (typeof meta !== "object" || meta === null) return undefined;
	const t3 = (meta as Record<string, unknown>).t3;
	if (typeof t3 !== "object" || t3 === null) return undefined;
	const origin = (t3 as Record<string, unknown>).origin;
	return origin === "user" || origin === "agent" || origin === "automation" ? origin : undefined;
}

/**
 * The origin a session remembers for its later turns (self-wakes included). A prompt replaces it
 * only once it completed: a cancelled or rejected agent prompt must not turn a person's
 * conversation into a one-off.
 */
export function t3SettledOrigin(
	remembered: T3PromptOrigin | undefined,
	prompt: { origin: T3PromptOrigin | undefined; completed: boolean },
): T3PromptOrigin | undefined {
	return prompt.completed ? prompt.origin : remembered;
}

export function t3FollowUpHoldMs(input: {
	/** User-authored prompts in the conversation, counted up to 2. */
	userPrompts: number;
	/** Origin of the latest client prompt; undefined when T3 did not say. */
	lastPromptOrigin: T3PromptOrigin | undefined;
	/** Background jobs or child agents that can still wake this session. */
	backgroundWork: boolean;
}): number {
	if (input.userPrompts >= 2) return ESTABLISHED_CONVERSATION_HOLD_MS;
	if (input.lastPromptOrigin === "agent" && !input.backgroundWork) return 0;
	return NEW_CONVERSATION_HOLD_MS;
}
