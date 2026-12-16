// Retain only digests, never the arguments, tool output or image pixels.
type Result = {
	toolCallId?: string;
	toolName: string;
	isError?: boolean;
	content: readonly { type: string; data?: string; mimeType?: string; text?: string }[];
};
type Block = { type: string; id?: string; arguments?: unknown };
const hash = Bun.hash.wyhash;
const inspections: Record<string, true> = { read: true, grep: true, find: true, glob: true };
const maxPeriod = 8;
const cycles = 4; // The original observation plus three complete repetitions.

export class ImageReadLoop {
	#seen = new Set<bigint>();
	#repeats = 0;
	#history: { digest: bigint; inspection: boolean }[] = [];

	get needsAnswer(): boolean {
		if (this.#repeats >= 3) return true;
		const h = this.#history;
		for (let period = 1; period * cycles <= h.length; period++) {
			let i = h.length - 1;
			const start = h.length - period * cycles;
			let inspection = false;
			for (; i >= start + period && h[i].digest === h[i - period].digest; i--) {
				inspection ||= h[i].inspection;
			}
			// Repeated shell commands alone may have side effects or be waiting for work.
			if (i < start + period && inspection) return true;
		}
		return false;
	}

	reset(): void {
		this.#seen.clear();
		this.#repeats = 0;
		this.#history.length = 0;
	}

	observe(results: readonly Result[], blocks: readonly Block[] = []): void {
		if (!results.length) return this.reset();
		let changed = false;
		let imagesOnly = true;
		let inspection = false;
		let digest = 0n;
		for (const result of results) {
			const name = result.toolName;
			const inspect = Object.hasOwn(inspections, name);
			if (result.isError || (!inspect && name !== "bash")) return this.reset();
			inspection ||= inspect;
			const call = blocks.find(b => b.type === "toolCall" && b.id === result.toolCallId);
			const imageRead = name === "read" && result.content.some(b => b.type === "image" && b.data);
			// Never infer an identical text operation from two equal outputs alone.
			if (!imageRead && !call?.arguments) return this.reset();
			digest = hash(name, digest);
			if (call?.arguments) digest = hash(JSON.stringify(call.arguments), digest);
			imagesOnly &&= imageRead;
			for (const block of result.content) {
				if (block.type === "image" && block.data) {
					const image = hash(block.data, hash(block.mimeType ?? ""));
					digest = hash(image.toString(), digest);
					if (imageRead && !this.#seen.has(image)) {
						this.#seen.add(image);
						changed = true;
					}
				} else if (!imageRead) {
					if (block.type !== "text" || block.text === undefined) return this.reset();
					digest = hash(block.text, digest);
				}
			}
		}
		// Preserve the image-only guard even when paths, order or read notices vary.
		if (!imagesOnly) this.#seen.clear();
		this.#repeats = imagesOnly && !changed ? this.#repeats + 1 : 0;
		if (this.#history.length === maxPeriod * cycles) this.#history.shift();
		this.#history.push({ digest, inspection });
	}
}
