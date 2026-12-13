#!/usr/bin/env bash
# Install or refresh Franz's personal Slack bridge on mini, then restart it.
# Run from the repo checkout on mini: bash personal-slack/install.sh
set -euo pipefail
dir_src=$(cd "$(dirname "$0")" && pwd)
dir_dst="$HOME/.local/lib/personal-slack"
units="$HOME/.config/systemd/user"

node --test "$dir_src"/test/*.test.mjs >/dev/null

mkdir -p "$dir_dst"
install -m 644 "$dir_src/bridge-lib.mjs" "$dir_dst/bridge-lib.mjs"
install -m 644 "$dir_src/slack.mjs" "$dir_dst/slack.mjs"
install -m 644 "$dir_src/linked.mjs" "$dir_dst/linked.mjs"
install -m 644 "$dir_src/store.mjs" "$dir_dst/store.mjs"
install -m 644 "$dir_src/ASSISTANT.md" "$dir_dst/ASSISTANT.md"
install -m 755 "$dir_src/bridge.mjs" "$dir_dst/bridge.mjs"

mkdir -p "$units"
install -m 644 "$dir_src/systemd/personal-slack-bridge.service" "$units/personal-slack-bridge.service"
systemctl --user daemon-reload
systemctl --user enable personal-slack-bridge.service
systemctl --user restart personal-slack-bridge.service
systemctl --user --no-pager status personal-slack-bridge.service | grep -E 'Active:|●'
