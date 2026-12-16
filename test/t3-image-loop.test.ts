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
