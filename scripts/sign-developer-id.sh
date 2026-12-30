#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "${1:-}" == identity ]]; then
	shift
	security find-identity -vp codesigning "$@" | awk -F'"' '
		$2 ~ /^Developer ID Application: .* \([A-Z0-9]{10}\)$/ { name = $2; count++ }
		END { if (count != 1) exit 1; print name }'
	exit
fi

identity=${APPLE_SIGNING_IDENTITY:-$(bash scripts/sign-developer-id.sh identity)}
pattern='^Developer ID Application: .+ \(([A-Z0-9]{10})\)$'
[[ "$identity" =~ $pattern ]] || { echo "Expected one Developer ID Application identity" >&2; exit 1; }
team=${BASH_REMATCH[1]}
requirement="anchor apple generic and certificate leaf[subject.OU] = \"$team\" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"

verify() {
	codesign --verify --strict -R "=$requirement" "$1"
	local info
	info=$(codesign -dv --verbose=4 "$1" 2>&1)
	[[ "$info" == *"Timestamp="* && "$info" == *"(runtime)"* ]] || {
		echo "Missing timestamp or hardened runtime: $1" >&2
		exit 1
	}
}

sign() {
	local target=$1
	shift
	codesign --force --sign "$identity" --options runtime --timestamp "$@" "$target"
	verify "$target"
}

case "${1:-}" in
	verify-dmg)
		codesign --verify --strict -R "=$requirement" "${2:?Specify DMG path}"
		;;
	remote|verify-remote)
		root=${2:?Specify extracted package directory}
		[[ -d "$root/node_modules" && -d "$root/dist" ]]
		while IFS= read -r -d '' file; do
			if file -b "$file" | grep -q Mach-O; then
				if [[ "$1" == remote ]]; then sign "$file"; else verify "$file"; fi
			fi
		done < <(find "$root" -type f \( -path '*/darwin-*/*' -o -name '*.node' -o -name '*.dylib' -o -perm +111 \) -print0)
		;;
	stage)
		for file in dist/{pizza,agent-desktop,agent-desktop-macos-helper,libagent_desktop_ffi.dylib} apps/desktop/{vendor-bin,prebuilds-bin}/darwin-*/*; do
			[[ -f "$file" ]] || exit 1
			if [[ "$file" == dist/pizza ]]; then
				sign "$file" --entitlements scripts/bun-jit.plist
			elif file -b "$file" | grep -q Mach-O; then
				sign "$file"
			fi
		done
		;;
	verify)
		app=${2:?Specify Pizza.app}
		[[ -x "$app/Contents/Resources/pizza" ]]
		while IFS= read -r -d '' file; do
			if ! file -b "$file" | grep -q Mach-O; then continue; fi
			verify "$file"
		done < <(find "$app/Contents" -type f -print0)
		verify "$app"
		codesign --verify --deep --strict "$app"
		tmp=$(mktemp -d)
		trap 'rm -rf "$tmp"' EXIT
		remote="$app/Contents/Resources/remote"
		archive=$(plutil -extract archive raw "$remote/manifest.json")
		[[ "$archive" == pizza-server-*.tgz && "$archive" != */* ]]
		expected=$(plutil -extract sha256 raw "$remote/manifest.json")
		[[ "$(shasum -a 256 "$remote/$archive" | cut -d' ' -f1)" == "$expected" ]]
		tar -xzf "$remote/$archive" -C "$tmp"
		bash scripts/sign-developer-id.sh verify-remote "$tmp/package"
		node scripts/prepare-macos-binary.mjs --verify "$app/Contents/Resources/pizza"
		;;
	*) echo "Usage: $0 identity [KEYCHAIN] | verify-dmg DMG | stage | remote PACKAGE | verify-remote PACKAGE | verify APP" >&2; exit 2 ;;
esac
