#!/usr/bin/env bash
set -euo pipefail

readonly release_url='https://github.com/jingh12312-rgb/bailong-desktop-pet/releases/download/v0.5.1/bailong-desktop-pet-v0.5.1-windows-x64-webm.zip'
readonly cache_dir="${HOME:?HOME must be set}/.local/share/omp-desktop/bailong"
readonly output="$cache_dir/frames-128.png"
readonly clips=(idle.webm move01left.webm move01right.webm)
readonly archive_dir='BailongPet/outputs/白龙桌宠素材/透明WebM'

# Do not replace a user's existing cache, even if it was installed another way.
if [[ -e "$output" || -L "$output" ]]; then
    printf 'Bailong frame already exists; leaving it unchanged: %s\n' "$output"
    exit 0
fi

command -v ffmpeg >/dev/null || { printf 'ffmpeg is required.\n' >&2; exit 1; }
mkdir -p -- "$cache_dir"
work=$(mktemp -d "$cache_dir/.install-bailong.XXXXXX")
trap 'rm -rf -- "$work"' EXIT

need_archive=0
archive_members=''
for clip in "${clips[@]}"; do
    if [[ ! -f "$cache_dir/$clip" || ! -s "$cache_dir/$clip" ]]; then
        need_archive=1
    fi
done

if (( need_archive )); then
    command -v curl >/dev/null || { printf 'curl is required to download the Bailong assets.\n' >&2; exit 1; }
    command -v unzip >/dev/null || { printf 'unzip is required to extract the Bailong assets.\n' >&2; exit 1; }
    printf 'Downloading Bailong WebM assets from the author’s v0.5.1 release…\n'
    curl --fail --location --silent --show-error "$release_url" --output "$work/assets.zip"
    archive_members=$(unzip -Z1 "$work/assets.zip")
fi

inputs=()
for clip in "${clips[@]}"; do
    cached="$cache_dir/$clip"
    if [[ -f "$cached" && -s "$cached" ]]; then
        inputs+=("$cached")
        continue
    fi

    member="$archive_dir/$clip"
    if ! grep -Fqx -- "$member" <<< "$archive_members"; then
        printf 'Required clip is missing from the release archive: %s\n' "$clip" >&2
        exit 1
    fi
    extracted="$work/$clip"
    unzip -p "$work/assets.zip" "$member" > "$extracted"
    if [[ ! -s "$extracted" ]]; then
        printf 'Extracted clip is empty: %s\n' "$clip" >&2
        exit 1
    fi
    inputs+=("$extracted")
done

for index in "${!inputs[@]}"; do
    ln -s -- "${inputs[$index]}" "$work/clip-$index.webm"
    printf "file 'clip-%s.webm'\n" "$index"
done > "$work/concat.txt"

(
    cd -- "$work"
    ffmpeg -hide_banner -loglevel error -y -c:v libvpx-vp9 \
        -f concat -safe 0 -i concat.txt \
        -vf 'scale=128:128:flags=lanczos,format=rgba,tile=18x19:nb_frames=338' \
        -frames:v 1 frames-128.png
)

if [[ ! -s "$work/frames-128.png" ]]; then
    printf 'ffmpeg did not create the expected sprite sheet.\n' >&2
    exit 1
fi

# Hard-linking within the cache directory installs atomically without clobbering
# an output created by another installer process in the meantime.
if ln -- "$work/frames-128.png" "$output" 2>/dev/null; then
    printf 'Installed local Bailong sprite sheet: %s\n' "$output"
else
    if [[ -e "$output" || -L "$output" ]]; then
        printf 'Bailong frame appeared while installing; leaving it unchanged: %s\n' "$output"
        exit 0
    fi
    printf 'Could not install sprite sheet at %s\n' "$output" >&2
    exit 1
fi
