// Give `cargo run` a real macOS app bundle so the development window has
// its own Dock entry and can be opened independently of the installed app.
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkgVersion = (() => {
	try {
		return JSON.parse(readFileSync(join(root, "package.json"), "utf-8")).version || "0.0.0";
	} catch {
		return "0.0.0";
	}
})();

const executable = resolve(process.argv[2]);
const bundle = join(dirname(executable), "Pizza Dev.app");
const contents = join(bundle, "Contents");
mkdirSync(join(contents, "MacOS"), { recursive: true });
const target = join(contents, "MacOS", "pizza-gui");
// Unlink first so macOS allocates a fresh inode: overwriting a Mach-O binary
// in place leaves the kernel's cached vnode csblob pointing at the previous
// build and kills the relaunched process with SIGKILL (Code Signature Invalid).
rmSync(target, { force: true });
copyFileSync(executable, target);
writeFileSync(join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>pizza-gui</string>
<key>CFBundleIdentifier</key><string>ai.pizza.gui.dev</string>
<key>CFBundleName</key><string>Pizza Dev</string>
<key>CFBundleDisplayName</key><string>Pizza Dev</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>${pkgVersion}</string>
<key>CFBundleShortVersionString</key><string>${pkgVersion}</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSMicrophoneUsageDescription</key><string>Pizza needs microphone access for voice input.</string>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><true/></dict>
</dict></plist>`);

if (process.platform === "darwin") {
	// Prefer the stable local signing cert when installed so TCC grants stick;
	// otherwise fall back to an ad-hoc signature for the freshly written bundle.
	let identity = "-";
	try {
		execFileSync("security", ["find-certificate", "-c", "Pizza Local Signing"], { stdio: "ignore" });
		identity = "Pizza Local Signing";
	} catch {
		// No local cert — ad-hoc is enough to launch cleanly on Apple Silicon.
	}
	execFileSync("codesign", ["--force", "--sign", identity, "--timestamp=none", bundle], { stdio: "inherit" });
}

const child = spawn(target, process.argv.slice(3), { stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("error", error => { console.error(error); process.exitCode = 1; });
child.on("exit", code => { process.exitCode = code ?? 0; });
