// Bound a run of image-only reads. A digest, never the pixels, survives the turn.
// Count turns rather than files: parallel reads of the same sheet are one observation.
type Result = {
	toolName: string;
	isError?: boolean;
	content: readonly { type: string; data?: string; mimeType?: string }[];
};

export class ImageReadLoop {
	#seen = new Set<bigint>();
	#repeats = 0;

	get needsAnswer(): boolean {
		return this.#repeats >= 3;
	}

	reset(): void {
		this.#seen.clear();
		this.#repeats = 0;
	}

	observe(results: readonly Result[]): void {
		if (!results.length) return this.reset();
		let changed = false;
		for (const result of results) {
			if (result.toolName !== "read" || result.isError) return this.reset();
			let found = false;
			for (const block of result.content) {
				if (block.type !== "image" || !block.data) continue;
				found = true;
				const digest = Bun.hash.wyhash(block.data, Bun.hash.wyhash(block.mimeType ?? ""));
				if (!this.#seen.has(digest)) {
					this.#seen.add(digest);
					changed = true;
				}
			}
			if (!found) return this.reset();
		}
		this.#repeats = changed ? 0 : this.#repeats + 1;
	}
}
