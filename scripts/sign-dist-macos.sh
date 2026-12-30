#!/bin/bash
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