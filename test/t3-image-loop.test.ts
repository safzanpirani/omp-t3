import { expect, test } from "bun:test";
import { ImageReadLoop } from "../t3-image-loop";

const image = (data: string, label = data) => ({
	toolName: "read",
	content: [{ type: "text", text: label }, { type: "image", mimeType: "image/png", data }],
});

test("a six-image cycle yields a final text turn despite changing repeat notices", () => {
	const guard = new ImageReadLoop();
	guard.observe(Array.from("ABCDEF", id => image(id)));
	guard.observe([image("A", "read again")]);
	guard.observe([image("B")]);
	expect(guard.needsAnswer).toBe(false);
	guard.observe([image("C")]);
	expect(guard.needsAnswer).toBe(true);
	guard.reset();
	expect(guard.needsAnswer).toBe(false);
});

test("a changed image at the same path, a mixed batch or normal work breaks the streak", () => {
	for (const progress of [
		[image("new", "A")], [image("A"), image("new")], [image("A"), { toolName: "bash", content: [] }],
		[{ toolName: "read", content: [{ type: "text" }] }], [{ ...image("A"), isError: true }],
	]) {
		const guard = new ImageReadLoop();
		for (let i = 0; i < 3; i++) guard.observe([image("A")]);
		guard.observe(progress);
		guard.observe([image("A")]);
		expect(guard.needsAnswer).toBe(false);
	}
});

test("a repeated parallel batch counts once even if image order changes", () => {
	const guard = new ImageReadLoop();
	for (const order of ["ABC", "CAB", "BCA"]) guard.observe(Array.from(order, id => image(id)));
	expect(guard.needsAnswer).toBe(false);
	guard.observe([image("B"), image("C")]);
	expect(guard.needsAnswer).toBe(true);
	guard.observe([]);
	expect(guard.needsAnswer).toBe(false);
});

let callNumber = 0;
function mixed(guard: ImageReadLoop, kind: string, arg: string, text: string) {
	const id = `call-${++callNumber}`;
	const result = kind === "read" ? image("photo", id) : { toolName: kind, content: [{ type: "text", text }] };
	guard.observe([{ ...result, toolCallId: id }], [{ type: "toolCall", id, arguments: { arg } }]);
}

test("one unchanged inspection and shell cycle cannot run indefinitely", () => {
	const guard = new ImageReadLoop();
	for (let i = 0; i < 4; i++) {
		mixed(guard, "read", "pic.png", "");
		expect(guard.needsAnswer).toBe(false);
		mixed(guard, "bash", "file pic.png", "PNG");
	}
	expect(guard.needsAnswer).toBe(true);
	guard.reset();
	expect(guard.needsAnswer).toBe(false);
});

test("repeated text inspections require identical calls and results", () => {
	const guard = new ImageReadLoop();
	for (let i = 0; i < 50; i++) {
		mixed(guard, "grep", `${i}`, "no match");
		mixed(guard, "bash", "list", "unchanged");
		expect(guard.needsAnswer).toBe(false);
	}
	for (let i = 0; i < 4; i++) mixed(guard, "grep", "symbol", "no match");
	expect(guard.needsAnswer).toBe(true);
});

test("changed output, tools that make progress, and shell-only runs stay available", () => {
	for (const name of ["bash", "edit", "write", "wait", "task"]) {
		const guard = new ImageReadLoop();
		for (let i = 0; i < 10; i++) {
			mixed(guard, name, "step", "same");
			if (name !== "bash") mixed(guard, "read", "x", "");
			expect(guard.needsAnswer).toBe(false);
		}
	}
	const guard = new ImageReadLoop();
	for (let i = 0; i < 12; i++) {
		mixed(guard, "read", "pic", "");
		mixed(guard, "bash", "status", `progress ${i}`);
		expect(guard.needsAnswer).toBe(false);
	}
});
