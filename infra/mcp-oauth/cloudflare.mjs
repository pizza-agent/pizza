import { AccountStore } from "./account.mjs";
import { IOSHandoff } from "./ios-handoff.mjs";
import { DurableObject } from "cloudflare:workers";
export { PizzaInferencePool } from "./inference-pool.mjs";
import worker, { GoogleOAuthSession as Session } from "./worker.mjs";

export class GoogleOAuthSession extends DurableObject {
	constructor(ctx, env) { super(ctx, env); this.session = new Session(ctx, env); }
	fetch(request) { return this.session.fetch(request); }
	alarm() { return this.session.alarm(); }
}
export class PizzaAccount extends DurableObject {
	constructor(ctx, env) { super(ctx, env); }
	get account() { return this.store ??= new AccountStore(this.ctx, this.env); }
	fetch(request) {
		if (new URL(request.url).hostname === "ios.internal") {
			this.handoff ??= new IOSHandoff();
			return this.handoff.fetch(request);
		}
		return this.account.fetch(request);
	}
	webSocketMessage(ws, message) { this.account.relay.message(ws, message); }
	webSocketClose(ws) { this.account.relay.close(ws); }
	webSocketError(ws) { this.account.relay.close(ws); }
}
export default worker;
