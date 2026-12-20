import { describe, expect, test } from "bun:test";
import {
	ESTABLISHED_CONVERSATION_HOLD_MS,
	NEW_CONVERSATION_HOLD_MS,
	t3FollowUpHoldMs,
	t3PromptOrigin,
	t3SettledOrigin,
} from "../t3-retention";

describe("t3FollowUpHoldMs", () => {
	test("a new conversation started by a person is held 15 minutes", () => {
		expect(t3FollowUpHoldMs({ userPrompts: 1, lastPromptOrigin: "user", backgroundWork: false })).toBe(15 * 60_000);
		expect(NEW_CONVERSATION_HOLD_MS).toBe(15 * 60_000);
	});

	test("a prompt from a T3 build that sends no origin keeps the 15-minute hold", () => {
		expect(t3FollowUpHoldMs({ userPrompts: 1, lastPromptOrigin: undefined, backgroundWork: false })).toBe(
			NEW_CONVERSATION_HOLD_MS,
		);
	});

	test("a conversation with two or more user prompts is held 30 minutes", () => {
		expect(t3FollowUpHoldMs({ userPrompts: 2, lastPromptOrigin: "user", backgroundWork: false })).toBe(30 * 60_000);
		expect(ESTABLISHED_CONVERSATION_HOLD_MS).toBe(30 * 60_000);
	});

	test("an agent-started thread that got a second prompt counts as established", () => {
		expect(t3FollowUpHoldMs({ userPrompts: 2, lastPromptOrigin: "agent", backgroundWork: false })).toBe(
			ESTABLISHED_CONVERSATION_HOLD_MS,
		);
	});

	test("a finished one-off whose background work still runs stays held", () => {
		expect(t3FollowUpHoldMs({ userPrompts: 1, lastPromptOrigin: "agent", backgroundWork: true })).toBe(
			NEW_CONVERSATION_HOLD_MS,
		);
	});

	test("a finished one-off with all work done gets no hold, so T3's 2-minute idle release applies", () => {
		expect(t3FollowUpHoldMs({ userPrompts: 1, lastPromptOrigin: "agent", backgroundWork: false })).toBe(0);
	});

	test("a scheduled automation run is not treated as a one-off", () => {
		expect(t3FollowUpHoldMs({ userPrompts: 1, lastPromptOrigin: "automation", backgroundWork: false })).toBe(
			NEW_CONVERSATION_HOLD_MS,
		);
	});
});

describe("t3PromptOrigin", () => {
	test("reads the origin T3 puts in the prompt _meta", () => {
		expect(t3PromptOrigin({ t3: { origin: "agent" } })).toBe("agent");
		expect(t3PromptOrigin({ t3: { origin: "user" }, steering: {} })).toBe("user");
	});

	test("ignores missing or unknown origins", () => {
		expect(t3PromptOrigin(undefined)).toBeUndefined();
		expect(t3PromptOrigin({})).toBeUndefined();
		expect(t3PromptOrigin({ t3: "agent" })).toBeUndefined();
		expect(t3PromptOrigin({ t3: { origin: "server" } })).toBeUndefined();
	});
});

describe("t3SettledOrigin", () => {
	test("a cancelled or rejected agent prompt after a person's prompt keeps the hold on a later self-wake", () => {
		let remembered = t3SettledOrigin(undefined, { origin: "user", completed: true });
		remembered = t3SettledOrigin(remembered, { origin: "agent", completed: false });
		expect(remembered).toBe("user");
		// The self-wake turn re-evaluates with the remembered origin; the rejected prompt left one user prompt.
		expect(t3FollowUpHoldMs({ userPrompts: 1, lastPromptOrigin: remembered, backgroundWork: false })).toBe(
			NEW_CONVERSATION_HOLD_MS,
		);
		expect(t3FollowUpHoldMs({ userPrompts: 2, lastPromptOrigin: remembered, backgroundWork: false })).toBe(
			ESTABLISHED_CONVERSATION_HOLD_MS,
		);
	});

	test("a completed agent prompt becomes the remembered origin", () => {
		expect(t3SettledOrigin("user", { origin: "agent", completed: true })).toBe("agent");
		expect(t3SettledOrigin("agent", { origin: undefined, completed: true })).toBeUndefined();
	});
});
