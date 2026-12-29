#!/bin/bash
# Sign the staged macOS binaries in dist/ with the stable local self-signed
# identity, BEFORE tauri copies them into the app bundle as resources.
#
# Why: tauri-bundler signs inside-out but only covers MacOS/Frameworks/Helpers
# and declared sidecars. Resources like dist/agent-desktop land in
# Contents/Resources unsigned (or adhoc linker-signed), and their hash-based
# identity never matches the TCC grant the user makes for Pizza.app, so
# Accessibility stays denied. Signing them here — before bundling — keeps the
# signature intact through copying, so the shipped .app.tar.gz/.dmg are
# correct with no post-build repackaging.
#
# No-op when the cert is not in the keychain (local dev machines can sign the
# final .app afterwards with scripts/sign-desktop-local.sh instead).
#
# Usage: bash scripts/sign-dist-macos.sh

set -euo pipefail

CERT_NAME="Pizza Local Signing"

if [ "$(uname)" != "Darwin" ]; then
	exit 0
fi

if [[ "${PIZZA_DEVELOPER_ID:-}" == 1 ]]; then
	exec bash scripts/sign-developer-id.sh stage
fi

if ! security find-certificate -c "$CERT_NAME" >/dev/null 2>&1; then
	echo "sign-dist-macos: cert '$CERT_NAME' not in keychain, skipping."
	exit 0
fi

signed=0
for f in dist/*; do
	[ -f "$f" ] || continue
	if file -b "$f" | grep -q 'Mach-O'; then
		codesign --force --sign "$CERT_NAME" --timestamp=none "$f"
		signed=$((signed + 1))
	fi
done
echo "sign-dist-macos: signed $signed dist binaries with '$CERT_NAME'"