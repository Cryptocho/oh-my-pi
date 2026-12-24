#!/bin/sh
set -eu
LC_ALL=C
export LC_ALL

repo='Cryptocho/oh-my-pi'
version_url="https://raw.githubusercontent.com/$repo/main/scripts/omp-version"
asset_base="https://github.com/$repo/releases/download"

fail() {
	printf 'omp installer: %s\n' "$*" >&2
	exit 1
}

force=no
case "$#" in
	0) ;;
	1)
		[ "$1" = --force ] || fail "unknown option: $1 (usage: install.sh [--force])"
		force=yes
		;;
	*) fail 'usage: install.sh [--force]' ;;
esac

reported_version() {
	binary=$1
	output=$("$binary" --version 2>/dev/null) || return 1
	case "$output" in omp/*) output=${output#omp/} ;; *) return 1 ;; esac
	printf '%s\n' "$output" | grep -Ex '(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)' >/dev/null || return 1
	printf '%s\n' "$output"
}

number_is_greater() {
	left_number=$1
	right_number=$2
	if [ "${#left_number}" -ne "${#right_number}" ]; then
		[ "${#left_number}" -gt "${#right_number}" ]
	else
		[ "$left_number" \> "$right_number" ]
	fi
}

version_is_newer() {
	candidate=$1
	installed=$2

	candidate_major=${candidate%%.*}
	candidate_rest=${candidate#*.}
	candidate_minor=${candidate_rest%%.*}
	candidate_patch=${candidate_rest#*.}
	installed_major=${installed%%.*}
	installed_rest=${installed#*.}
	installed_minor=${installed_rest%%.*}
	installed_patch=${installed_rest#*.}

	if number_is_greater "$candidate_major" "$installed_major"; then return 0; fi
	if number_is_greater "$installed_major" "$candidate_major"; then return 1; fi
	if number_is_greater "$candidate_minor" "$installed_minor"; then return 0; fi
	if number_is_greater "$installed_minor" "$candidate_minor"; then return 1; fi
	number_is_greater "$candidate_patch" "$installed_patch"
}

is_elf() {
	magic=$(od -An -tx1 -N4 "$1" 2>/dev/null | tr -d ' \n') || return 1
	[ "$magic" = 7f454c46 ]
}

file_sha256() {
	digest_line=$(sha256sum "$1") || return 1
	digest=${digest_line%% *}
	case "$digest" in
		*[!0-9a-fA-F]*|'') return 1 ;;
	esac
	[ "${#digest}" -eq 64 ] || return 1
	printf '%s\n' "$digest"
}

validate_existing_target() {
	if [ -L "$target" ]; then
		[ "$force" = yes ] || fail "refusing to replace symlink $target (use --force to replace the launcher link)"
		command -v stat >/dev/null 2>&1 || fail 'stat is required to safely replace a symlink with --force'
		initial_link_identity=$(stat -c '%d:%i' "$target") || fail "could not identify symlink $target"
		[ -n "$initial_link_identity" ] || fail "could not identify symlink $target"
		initial_present=symlink
		return 0
	fi
	if [ ! -e "$target" ]; then
		return 0
	fi
	[ -f "$target" ] && [ -x "$target" ] || fail "refusing to replace non-executable or non-file target: $target"
	is_elf "$target" || fail "refusing to replace non-ELF target: $target"
	old_version=$(reported_version "$target") || fail "refusing to replace an unrecognized binary at $target"
	initial_sha=$(file_sha256 "$target") || fail "could not identify existing binary: $target"
	initial_present=file
}

os=$(uname -s 2>/dev/null) || fail 'could not determine operating system'
[ "$os" = Linux ] || fail 'this installer supports Linux only'
arch=$(uname -m 2>/dev/null) || fail 'could not determine CPU architecture'
case "$arch" in
	x86_64|amd64) ;;
	*) fail 'this release supports Linux x86_64/amd64 only' ;;
esac
command -v getconf >/dev/null 2>&1 || fail 'getconf is required to confirm glibc'
libc_version=$(getconf GNU_LIBC_VERSION 2>/dev/null || :)
case "$libc_version" in
	glibc\ *) ;;
	*) fail "this release requires glibc; musl or unknown libc is not supported (detected: ${libc_version:-unknown})" ;;
esac

command -v curl >/dev/null 2>&1 || fail 'curl is required'
command -v sha256sum >/dev/null 2>&1 || fail 'sha256sum is required'
command -v awk >/dev/null 2>&1 || fail 'awk is required'
command -v grep >/dev/null 2>&1 || fail 'grep is required'
command -v od >/dev/null 2>&1 || fail 'od is required'
command -v tr >/dev/null 2>&1 || fail 'tr is required'
command -v mktemp >/dev/null 2>&1 || fail 'mktemp is required'
command -v wc >/dev/null 2>&1 || fail 'wc is required'
command -v mv >/dev/null 2>&1 || fail 'mv is required'

[ -n "${HOME:-}" ] || fail 'HOME is not set'
case "$HOME" in /*) ;; *) fail 'HOME must be an absolute path' ;; esac
bin_dir=$HOME/.local/bin
target=$bin_dir/omp
initial_present=no
initial_sha=
initial_link_identity=
old_version=
mkdir -p "$bin_dir" || fail "could not create $bin_dir"
validate_existing_target
work_dir=$(mktemp -d "$bin_dir/.omp-install.XXXXXX") || fail "could not create temporary download directory in $bin_dir"
cleanup() {
	rm -rf "$work_dir"
}
trap cleanup 0
trap 'exit 1' HUP INT TERM

curl -fsSL "$version_url" -o "$work_dir/omp-version" || fail "could not fetch release selector; check network access to $version_url"
selector_lines=$(wc -l < "$work_dir/omp-version")
[ "$selector_lines" -eq 1 ] || fail "release selector must contain exactly one newline-terminated version: $version_url"
version=$(grep -Ex '(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)' "$work_dir/omp-version") || fail "release selector is not a stable X.Y.Z version: $version_url"
tag="omp-v$version"
if [ "$force" != yes ] && [ -n "$old_version" ] && version_is_newer "$old_version" "$version"; then
	fail "installed OMP $old_version is newer than release $version; refusing to downgrade"
fi

binary_url="$asset_base/$tag/omp-linux-x64"
checksum_url="$binary_url.sha256"
curl -fsSL "$binary_url" -o "$work_dir/omp-linux-x64" || fail "could not download release binary for $tag"
curl -fsSL "$checksum_url" -o "$work_dir/omp-linux-x64.sha256" || fail "could not download release checksum for $tag"

awk '
	NR != 1 { exit 1 }
	NF != 2 || length($1) != 64 || $1 !~ /^[[:xdigit:]]+$/ || ($2 != "omp-linux-x64" && $2 != "*omp-linux-x64") { exit 1 }
	END { if (NR != 1) exit 1 }
' "$work_dir/omp-linux-x64.sha256" || fail 'release checksum is not a single standard sha256sum record for omp-linux-x64'
(cd "$work_dir" && sha256sum -c omp-linux-x64.sha256) || fail 'release binary checksum mismatch'

chmod 755 "$work_dir/omp-linux-x64" || fail 'could not mark downloaded binary executable'
is_elf "$work_dir/omp-linux-x64" || fail 'downloaded release is not a Linux ELF executable'
actual_version=$(reported_version "$work_dir/omp-linux-x64") || fail 'downloaded release did not report a valid omp/X.Y.Z version'
[ "$actual_version" = "$version" ] || fail "downloaded release reports omp/$actual_version, expected omp/$version"

# Re-check the destination after network I/O so a new or changed target is never clobbered.
case "$initial_present" in
	file)
		[ ! -L "$target" ] && [ -f "$target" ] && [ -x "$target" ] && is_elf "$target" || fail "target changed during download; refusing to replace $target"
		current_sha=$(file_sha256 "$target") || fail "could not recheck existing target: $target"
		[ "$current_sha" = "$initial_sha" ] || fail "target changed during download; refusing to replace $target"
		;;
	symlink)
		[ -L "$target" ] || fail "target changed during download; refusing to replace $target"
		current_link_identity=$(stat -c '%d:%i' "$target") || fail "could not recheck symlink $target"
		[ "$current_link_identity" = "$initial_link_identity" ] || fail "target changed during download; refusing to replace $target"
		;;
	*)
		[ ! -e "$target" ] && [ ! -L "$target" ] || fail "target appeared during download; refusing to replace $target"
		;;
esac

mv -fT "$work_dir/omp-linux-x64" "$target" || fail "could not atomically install $target"

printf 'Installed OMP %s to %s\n' "$version" "$target"
case ":${PATH:-}:" in
	*":$bin_dir:"*) ;;
	*) printf 'Add ~/.local/bin to PATH, for example: export PATH="$HOME/.local/bin:$PATH"\n' ;;
esac
