import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";

const hash = data => createHash("sha256").update(data).digest("hex");
const b64 = data => Buffer.from(JSON.stringify(data)).toString("base64url");
const topic = "ai.pizza.ios";
const cached = new Map();

function credentials(env, environment) {
	const prefix = environment === "sandbox" && env.APNS_SANDBOX_KEY_ID ? "APNS_SANDBOX_" : "APNS_";
	const kid = env[prefix + "KEY_ID"], key = env[prefix + "PRIVATE_KEY"], team = env.APNS_TEAM_ID;
	if (kid && key && team) return { kid, key, team };
}

async function providerToken({ kid, key, team }) {
	const now = Math.floor(Date.now() / 1000);
	const previous = cached.get(kid);
	if (previous && previous.issued > now - 3000) return previous.jwt;
	const message = b64({ alg: "ES256", kid }) + "." + b64({ iss: team, iat: now });
	const algorithm = { name: "ECDSA", namedCurve: "P-256" };
	const pem = key.replaceAll("\\n", "").replace(/-----[^-]+-----|\s/g, "");
	const jwt = crypto.subtle.importKey("pkcs8", Buffer.from(pem, "base64"), algorithm, false, ["sign"])
		.then(secret => crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, secret, Buffer.from(message)))
		.then(signature => message + "." + Buffer.from(signature).toString("base64url"));
	cached.set(kid, { issued: now, jwt });
	try { return await jwt; }
	catch (error) { cached.delete(kid); throw error; }
}

export function registerPhone({ env, sql }, session, input) {
	if (input.enabled === false) {
		sql.exec("DELETE FROM push_devices WHERE session = ?", session);
		return { enabled: false };
	}
	if (input.enabled !== true || !["sandbox", "production"].includes(input.environment) ||
		typeof input.token !== "string" || !/^(?:[a-f0-9]{2}){16,128}$/.test(input.token)) return;
	if (!credentials(env, input.environment)) return { enabled: false, configured: false };
	// APNs can rotate the token and a new login can replace a previous one.
	sql.exec("DELETE FROM push_devices WHERE session = ? OR (environment = ? AND token = ?)", session, input.environment, input.token);
	sql.exec("DELETE FROM push_devices WHERE session NOT IN (SELECT digest FROM sessions WHERE expires > ?)", Date.now());
	if (sql.exec("SELECT count(*) AS n FROM push_devices").one().n >= 16) return { enabled: false, limit: true };
	sql.exec("INSERT INTO push_devices VALUES (?, ?, ?, ?)", session, input.environment, input.token, Date.now());
	if (input.alertLanguage === "en" || input.alertLanguage === "zh-Hans") {
		sql.exec("INSERT INTO push_languages (session, language) VALUES (?, ?)", session, input.alertLanguage);
	}
	return { enabled: true };
}

// Older builds registered without a language and expect the original Chinese alert.
export function approvalAlert(language) {
	return language === "en"
		? { title: "Approval requested", body: "Open Pizza to review the request and allow or deny it." }
		: { title: "有操作等待审批", body: "打开 Pizza 查看详情并决定是否允许。" };
}

async function send(account, phone, body, id) {
	const { environment, token, session, registered } = phone;
	const config = credentials(account.env, environment);
	if (!config || !account.authorized(session)) return;
	const host = environment === "production" ? "api.push.apple.com" : "api.sandbox.push.apple.com";
	for (let attempt = 0; attempt < 2; attempt++) {
		const response = await fetch("https://" + host + "/3/device/" + token, {
			method: "POST", redirect: "manual", signal: AbortSignal.timeout(10000),
			headers: {
				authorization: "bearer " + await providerToken(config), "content-type": "application/json",
				"apns-topic": topic, "apns-push-type": "alert", "apns-priority": "10",
				"apns-expiration": String(Math.floor(Date.now() / 1000) + 180), "apns-collapse-id": id,
			}, body,
		});
		if (response.ok) return;
		const { reason } = await response.json().catch(() => ({}));
		if (response.status === 410 || reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic") {
			if (account.authorized(session)) account.sql.exec(
				"DELETE FROM push_devices WHERE session = ? AND token = ? AND registered = ?", session, token, registered);
			return;
		}
		if (attempt === 0 && reason === "ExpiredProviderToken" && account.authorized(session)) {
			cached.delete(config.kid);
			continue;
		}
		console.warn("Approval push rejected", response.status);
		return;
	}
}

// Derive a stable routing label per desktop login. Never send the session digest
// itself to APNs or clients, and never trust an origin supplied in a frame.
export const sourceId = session => hash("pizza-approval-source:" + session);

export function notifyApproval(account, route) {
	const { sql } = account;
	const now = Date.now();
	// This may be the first request after upgrading a hibernated account.
	account.migrate();
	sql.exec("DELETE FROM push_seen WHERE created < ?", now - 86400000);
	if (sql.exec("SELECT count(*) AS n FROM push_seen WHERE created > ?", now - 60000).one().n >= 20) return false;
	const id = hash(JSON.stringify(route));
	if (!sql.exec("INSERT OR IGNORE INTO push_seen VALUES (?, ?)", id, now).rowsWritten) return false;
	const phones = sql.exec(`SELECT d.*, l.language
		FROM push_devices d JOIN sessions s ON s.digest = d.session
		LEFT JOIN push_languages l ON l.session = d.session
		WHERE s.expires > ? LIMIT 16`, now).toArray();
	if (phones.length) {
		const body = phone => JSON.stringify({
			aps: { alert: approvalAlert(phone.language), sound: "default", "thread-id": route.source },
			approval: route,
		});
		account.ctx.waitUntil(Promise.all(phones.map(phone => send(account, phone, body(phone), id)
			.catch(() => console.warn("Approval push failed")))));
	}
	return true;
}
