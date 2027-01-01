import assert from "node:assert/strict";
import test from "node:test";
import { destination, distribute, plan } from "./testflight.mjs";

const target = { app: "pizza", group: "internal" };
const ready = { version: "5", processingState: "VALID", buildAudienceType: "INTERNAL_ONLY", expired: false };
const release = { version: "0.1.0", platform: "IOS" };

test("requires the named group to be internal", async () => {
	const api = async (path) => path === "apps"
		? [{ id: "pizza", attributes: { bundleId: "ai.pizza.ios" } }]
		: [{ id: "other", attributes: { name: "Pizza Internal", isInternalGroup: false } }];
	await assert.rejects(destination(api), /Pizza Internal testing group/);
});

test("accounts for local uploads, expired builds and builds still processing", async () => {
	const builds = async () => [
		{ attributes: { version: "10", expired: true } },
		{ attributes: { version: "9", processingState: "PROCESSING" } },
		{ attributes: ready },
	];
	assert.deepEqual(await plan(builds, target.app), { number: "11", upload: true });
	assert.deepEqual(await plan(builds, target.app, "5"), { number: "5", upload: false });
	await assert.rejects(plan(builds, target.app, "11"), /not been uploaded/);
	await assert.rejects(plan(builds, target.app, "5\nupload=true"), /Invalid/);
});

function fixture({ info = ready, version = release, linked = false } = {}) {
	const posts = [];
	let poll = 0;
	const api = async (path, params, body) => {
		switch (path) {
			case "builds":
				assert.deepEqual(params, { "filter[app]": "pizza", "filter[version]": "5" });
				if (++poll === 1) return [];
				return [{ id: "build", attributes: poll === 2 ? { ...info, processingState: "PROCESSING" } : info }];
			case "builds/build/preReleaseVersion":
				return { attributes: version };
			case "betaGroups/internal/builds":
				return linked || poll >= 5 ? [{ id: "build" }] : [];
			case "betaGroups/internal/relationships/builds":
				posts.push(body);
				return;
			case "builds/build/buildBetaDetail":
				return { attributes: { internalBuildState: "IN_BETA_TESTING" } };
			default:
				throw new Error("Unexpected request " + path);
		}
	};
	return { posts, run: () => distribute(api, target, release.version, "5", async () => {}) };
}

test("waits for group membership without repeating an accepted Apple request", async () => {
	const pending = fixture();
	await pending.run();
	assert.deepEqual(pending.posts, [{ data: [{ type: "builds", id: "build" }] }]);
	const automatic = fixture({ linked: true });
	await automatic.run();
	assert.deepEqual(automatic.posts, []);
});

test("never assigns an external, expired, failed or mismatched build", async () => {
	for (const overrides of [
		{ info: { ...ready, buildAudienceType: "APP_STORE_ELIGIBLE" } },
		{ info: { ...ready, expired: true } },
		{ info: { ...ready, processingState: "FAILED" } },
		{ version: { ...release, version: "0.2.0" } },
		{ version: { ...release, platform: "MAC_OS" } },
	]) {
		const rejected = fixture(overrides);
		await assert.rejects(rejected.run(), /Expected a valid|Unexpected TestFlight/);
		assert.deepEqual(rejected.posts, []);
	}
});

test("store candidates validate without a group, distribution or submission request", async () => {
	const api = async (path, params, body) => {
		assert.equal(body, undefined);
		switch (path) {
			case "apps": return [{ id: "pizza", attributes: { bundleId: "ai.pizza.ios" } }];
			case "builds": return [{ id: "build", attributes: { ...ready, buildAudienceType: "APP_STORE_ELIGIBLE" } }];
			case "builds/build/preReleaseVersion": return { attributes: release };
			default: throw new Error("Unexpected store request " + path);
		}
	};
	const store = await destination(api, "app-store");
	await distribute(api, store, release.version, "5");
	await assert.rejects(destination(api, "store"), /Invalid/);
	await assert.rejects(distribute(async () => [{ id: "build", attributes: ready }], store, release.version, "5"), /APP_STORE_ELIGIBLE/);
});
