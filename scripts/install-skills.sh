#!/usr/bin/env bash
# Links the aoa skills in ./skills into the Claude Code skills folder
# (${CLAUDE_CONFIG_DIR:-~/.claude}/skills). Symlinks, so `git pull` updates them.
# Usage: scripts/install-skills.sh [--uninstall]
set -euo pipefail
src="$(cd "$(dirname "$0")/../skills" && pwd)"
dest="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills"
mkdir -p "$dest"
for dir in "$src"/*/; do
  name="$(basename "$dir")"
  target="$dest/$name"
  if [[ "${1:-}" == "--uninstall" ]]; then
    # Only remove links that point back into this repo.
    if [[ -L "$target" && "$(readlink "$target")" == "$src/$name" ]]; then rm "$target"; echo "removed $name"; fi
    continue
  fi
  if [[ -e "$target" && ! -L "$target" ]]; then
    echo "skip $name: $target exists and is not a symlink" >&2
    continue
  fi
  ln -sfn "$src/$name" "$target"
  echo "linked $name -> $target"
done
