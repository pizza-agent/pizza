#!/bin/bash
# Sign staged resources before Tauri seals the app. Also support local app copies.
set -euo pipefail
cd "$(dirname "$0")/.."
identity="Developer ID Application: Xiao Yao Yao (7A9LHDMTV5)"
requirement='anchor apple generic and certificate leaf[subject.OU] = "7A9LHDMTV5" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'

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
	*) echo "Usage: $0 stage | remote PACKAGE | verify-remote PACKAGE | verify APP" >&2; exit 2 ;;
esac
