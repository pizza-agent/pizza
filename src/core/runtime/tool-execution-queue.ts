/** A sequential tool waits for all preceding calls and holds back later calls.
 * Give nested tools their own queue so they never wait on their parent. */
export class ToolExecutionQueue {
	private toolBarrier: Promise<void> = Promise.resolve();
	private parallelTools = new Set<Promise<void>>();

	run<T>(sequential: boolean, run: () => Promise<T>): Promise<T> {
		const preceding = sequential ? Promise.all([this.toolBarrier, ...this.parallelTools]) : this.toolBarrier;
		const result = preceding.then(run);
		const settled = result.then(() => {}, () => {});
		if (sequential) this.toolBarrier = settled;
		else {
			this.parallelTools.add(settled);
			void settled.then(() => this.parallelTools.delete(settled));
		}
		return result;
	}
}
