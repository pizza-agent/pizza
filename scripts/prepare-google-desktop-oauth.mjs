// Older builds left a registration inside dist/. Remove it on incremental builds too.
import { rmSync } from "node:fs";
for (const path of [
	"assets/google-desktop-oauth.json",
	"src/builtin-extensions/connectors/google-desktop-client.js",
	"src/builtin-extensions/connectors/google-desktop-client.d.ts",
]) rmSync(new URL("../dist/" + path, import.meta.url), { force: true });
