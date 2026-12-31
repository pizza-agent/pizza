import { AccountStore } from "./account.mjs";
import { DurableObject } from "cloudflare:workers";
import worker, { GoogleOAuthSession as Session } from "./worker.mjs";

export class GoogleOAuthSession extends DurableObject {
	constructor(ctx, env) { super(ctx, env); this.session = new Session(ctx, env); }
	fetch(request) { return this.session.fetch(request); }
	alarm() { return this.session.alarm(); }
}
export class PizzaAccount extends DurableObject {
	constructor(ctx, env) { super(ctx, env); this.account = new AccountStore(ctx, env); }
	fetch(request) { return this.account.fetch(request); }
	webSocketMessage(ws, message) { this.account.relay.message(ws, message); }
	webSocketClose(ws) { this.account.relay.close(ws); }
	webSocketError(ws) { this.account.relay.close(ws); }
}
export default worker;
