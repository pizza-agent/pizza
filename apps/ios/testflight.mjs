import { sign } from "node:crypto";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const bundle = "ai.pizza.ios";
const groupName = "Pizza Internal";
const origin = "https://api.appstoreconnect.apple.com";

function authorization() {
	const { APPLE_API_KEY: kid, APPLE_API_ISSUER: iss, APPLE_API_KEY_CONTENT: key } = process.env;
	if (!kid || !iss || !key) throw new Error("Missing App Store Connect credentials");
	const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const iat = Math.floor(Date.now() / 1000) - 10;
	const header = encode({ alg: "ES256", kid, typ: "JWT" });
	const claims = encode({ iss, iat, exp: iat + 300, aud: "appstoreconnect-v1" });
	const input = header + "." + claims;
	const signature = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
	return "Bearer " + input + "." + signature.toString("base64url");
}

async function apple(path, params = {}, body) {
	let url = new URL("/v1/" + path, origin);
	url.search = new URLSearchParams(params);
	const items = [];
	for (;;) {
		if (url.origin !== origin) throw new Error("Unexpected App Store Connect pagination URL");
		const response = await fetch(url, {
			method: body ? "POST" : "GET",
			redirect: "error",
			signal: AbortSignal.timeout(30000),
			headers: { Authorization: authorization(), "Content-Type": "application/json" },
			body: body ? JSON.stringify(body) : undefined,
		});
		if (response.status === 204) return;
		const result = await response.json().catch(() => ({}));
		if (!response.ok || !result.data) {
			const reason = result.errors?.map((error) => error.code).join(", ") ?? "Unexpected response";
			throw new Error(`Apple ${response.status} on ${path} (${reason})`);
		}
		if (!Array.isArray(result.data)) return result.data;
		items.push(...result.data);
		if (!result.links?.next || body) return items;
		url = new URL(result.links.next, origin);
	}
}

export async function destination(api, mode = "internal") {
	if (!["internal", "app-store"].includes(mode)) throw new Error("Invalid iOS distribution mode");
	const apps = await api("apps", { "filter[bundleId]": bundle });
	if (apps.length !== 1 || apps[0].attributes.bundleId !== bundle) throw new Error("Expected Pizza for iPhone");
	const app = apps[0].id;
	if (mode === "app-store") return { app, mode };
	const groups = await api(`apps/${app}/betaGroups`, { limit: 100 });
	const matched = groups.filter(({ attributes }) => attributes.isInternalGroup && attributes.name === groupName);
	if (matched.length !== 1) throw new Error("Expected exactly one Pizza Internal testing group");
	return { app, group: matched[0].id };
}

// Both Xcode and Actions upload to the same app. Count processing and expired
// builds too. An explicit number resumes distribution without uploading again.
export async function plan(api, app, resume) {
	if (resume && !/^[1-9]\d*$/.test(resume)) throw new Error("Invalid existing build number");
	const builds = await api("builds", { "filter[app]": app, limit: 200 });
	const numbers = builds.map(({ attributes }) => attributes.version);
	if (resume) {
		if (!numbers.includes(resume)) throw new Error("Requested build has not been uploaded");
		return { number: resume, upload: false };
	}
	if (numbers.some((value) => !/^[1-9]\d*$/.test(value))) throw new Error("Expected integer iOS build numbers");
	const next = numbers.reduce((max, value) => Math.max(max, Number(value)), 0) + 1;
	if (!Number.isSafeInteger(next)) throw new Error("Invalid next build number");
	return { number: String(next), upload: true };
}

export async function distribute(api, { app, group, mode = "internal" }, version, number, wait = sleep) {
	const store = mode === "app-store";
	if (!store && (mode !== "internal" || !group)) throw new Error("Missing internal testing group");
	const audience = store ? "APP_STORE_ELIGIBLE" : "INTERNAL_ONLY";
	const groupPath = `betaGroups/${group}`;
	let added = false;
	for (let attempt = 0; attempt < 45; attempt++) {
		if (attempt) await wait(20000);
		const builds = await api("builds", { "filter[app]": app, "filter[version]": number });
		if (!builds.length) continue;
		const [build] = builds;
		const info = build.attributes;
		if (builds.length !== 1 || info.version !== number) throw new Error("Ambiguous iOS build");
		console.log(`Pizza ${version} (${number}) — ${info.processingState}`);
		if (info.processingState === "PROCESSING") continue;
		if (info.processingState !== "VALID" || info.expired || info.buildAudienceType !== audience) {
			throw new Error(`Expected a valid, unexpired ${audience} build`);
		}
		const release = await api(`builds/${build.id}/preReleaseVersion`);
		if (release.attributes.version !== version || release.attributes.platform !== "IOS") {
			throw new Error("Unexpected TestFlight version or platform");
		}
		// Store candidates stop at validation. No reviewer submission or public release.
		if (store) return;
		const linked = await api(groupPath + "/builds", { limit: 200 });
		if (!linked.some(({ id }) => id === build.id)) {
			if (!added) {
				await api(groupPath + "/relationships/builds", {}, { data: [{ type: "builds", id: build.id }] });
				added = true;
			}
			continue;
		}
		const detail = await api(`builds/${build.id}/buildBetaDetail`);
		console.log(groupName, detail.attributes.internalBuildState);
		if (detail.attributes.internalBuildState === "IN_BETA_TESTING") return;
	}
	if (store) throw new Error(`Check App Store Connect for build ${number} before uploading again.`);
	throw new Error(`Timed out waiting for Pizza Internal. Resume with existing build ${number}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const target = await destination(apple, process.env.PIZZA_IOS_DISTRIBUTION);
	const version = process.env.PIZZA_IOS_VERSION;
	if (!version) throw new Error("Missing iOS marketing version");
	if (process.argv[2] === "plan") {
		const { number, upload } = await plan(apple, target.app, process.env.EXISTING_BUILD);
		console.log(`${upload ? "Upload" : "Resume"} Pizza ${version} (${number})`);
		appendFileSync(process.env.GITHUB_OUTPUT, `number=${number}\nupload=${upload}\n`);
	} else if (process.argv[2] === "distribute") {
		const number = process.env.BUILD_NUMBER;
		if (!/^[1-9]\d*$/.test(number)) throw new Error("Invalid build number");
		await distribute(apple, target, version, number);
		const url = `https://appstoreconnect.apple.com/apps/${target.app}/testflight/ios`;
		const status = target.mode === "app-store" ? "is eligible for App Review. No submission was made" : `is testing in **${groupName}**`;
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `[Pizza ${version} (${number})](${url}) ${status}.\n`);
	} else {
		throw new Error("Expected plan or distribute");
	}
}
