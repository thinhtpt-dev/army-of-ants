#!/usr/bin/env bash
# Links the aoa skills in ./skills into the Claude Code skills folder
# (${CLAUDE_CONFIG_DIR:-~/.claude}/skills). Symlinks, so `git pull` updates them.
# Usage: scripts/install-skills.sh [--uninstall | --force]
#   --force      replace a symlink of the same name that points somewhere else
#   --uninstall  remove only the links that point back into this repo
# Exits 1 when any skill was skipped.
set -euo pipefail
mode="${1:-}"
case "$#:$mode" in 0:|1:--force|1:--uninstall) ;; *) echo "usage: $0 [--uninstall | --force]" >&2; exit 2 ;; esac
src="$(cd "$(dirname "$0")/../skills" && pwd -P)"
dest="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills"
mkdir -p "$dest"
skipped=0

# Physical path a symlink resolves to, or empty when it is dangling.
resolved() { (cd "$1" 2>/dev/null && pwd -P) || true; }

for dir in "$src"/*/; do
  name="$(basename "$dir")"
  target="$dest/$name"
  ours=false
  [[ -L "$target" && "$(resolved "$target")" == "$src/$name" ]] && ours=true
  if [[ "$mode" == "--uninstall" ]]; then
    if $ours; then rm "$target"; echo "removed $name"; fi
    continue
  fi
  if $ours; then echo "already linked $name"; continue; fi
  if [[ -e "$target" && ! -L "$target" ]]; then
    echo "skip $name: $target exists and is not a symlink" >&2
    skipped=1; continue
  fi
  if [[ -L "$target" && "$mode" != "--force" ]]; then
    echo "skip $name: $target links to $(readlink "$target"); rerun with --force to replace it" >&2
    skipped=1; continue
  fi
  ln -sfn "$src/$name" "$target"
  echo "linked $name -> $target"
done
exit "$skipped"
