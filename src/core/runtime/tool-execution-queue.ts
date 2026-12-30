/** A sequential tool waits for all preceding calls and holds back later calls.
 * Give nested tools their own queue so they never wait on their parent. */
export class ToolExecutionQueue {
	private toolBarrier?: Promise<void>;
	private parallelTools = new Set<Promise<void>>();

	async run<T>(sequential: boolean, run: () => Promise<T>): Promise<T> {
		const preceding = sequential ? [...this.parallelTools] : [];
		if (this.toolBarrier) preceding.push(this.toolBarrier);
		// Reserve a place before invoking the callback. An idle queue must start
		// synchronously so an approval can be answered as soon as its intent lands.
		let release!: () => void;
		const settled = new Promise<void>((resolve) => { release = resolve; });
		if (sequential) this.toolBarrier = settled;
		else this.parallelTools.add(settled);
		try {
			if (preceding.length) await Promise.all(preceding);
			return await run();
		} finally {
			if (this.toolBarrier === settled) this.toolBarrier = undefined;
			this.parallelTools.delete(settled);
			release();
		}
	}

	async drain(): Promise<void> {
		await Promise.all([this.toolBarrier, ...this.parallelTools]);
	}
}
