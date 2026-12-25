import { expect, test } from "bun:test";
import { resolveForkPoint } from "../t3-fork-point";

type Entry = Parameters<typeof resolveForkPoint>[0][number];
const reply = (id: string, at: number, ...content: object[]) =>
	({ type: "message", id, timestamp: new Date(at).toISOString(), message: { role: "assistant", content } }) as Entry;
const result = (toolCallId: string) => ({ type: "message", message: { role: "toolResult", toolCallId } }) as Entry;
const call = (id: string) => ({ type: "toolCall", id });
const narration = { type: "thinking", narration: true, thinking: "Checking." };

test("the nearest reply wins, but repeated narration on one timestamp cannot pull in the next call", () => {
	const entries = [
		reply("old", 100, narration),
		reply("wanted", 500, narration, call("later"), narration),
		result("later"),
	];
	expect(resolveForkPoint(entries, [{ type: "message", text: "Checking.", at: 501 }])).toEqual({
		entryId: "wanted", keepPart: 0,
	});
});

test("a call does not borrow a different batch's result, even when the provider reuses the id", () => {
	const entries = [reply("pending", 100, call("x")), reply("later", 500, call("x")), result("x")];
	expect(resolveForkPoint(entries, [{ type: "tool", id: "x", at: 101 }])).toBeUndefined();
	expect(resolveForkPoint(entries, [{ type: "tool", id: "x~1", at: 501 }])).toEqual({ entryId: "later" });
});

test("an unanswered parallel sibling requires a cut copy even at the final part", () => {
	const entries = [reply("tools", 100, call("pending"), call("done")), result("done")];
	expect(resolveForkPoint(entries, [{ type: "tool", id: "done" }])).toEqual({ entryId: "tools", keepPart: 1 });
});

test("narration after a call is outside the fork and final narration needs conversion to text", () => {
	const entries = [reply("tools", 100, call("done"), narration), result("done")];
	expect(resolveForkPoint(entries, [{ type: "tool", id: "done" }])).toEqual({ entryId: "tools", keepPart: 0 });
	expect(resolveForkPoint(entries, [{ type: "message", text: "Checking." }])).toEqual({ entryId: "tools", keepPart: 1 });
});
