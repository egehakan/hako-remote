#!/usr/bin/env bash
# Installs the Hako AWS agent on this machine, from the checkout this script is in, as the user
# who runs it (sudo is used only for the systemd unit).
#
#   agent/install.sh --relay-url wss://hako.example.com --key-stdin < key-file
#   agent/install.sh                 # keeps an existing ~/.config/hako-agent/env
#   agent/install.sh --no-start      # installs and enables, but does not start
#
# What it does: installs the packages (pnpm), writes ~/.config/hako-agent/env (mode 600) when a
# relay address is given, copies hako-notify to ~/.hako-agent/bin, merges the Claude Code hooks
# into ~/.claude/settings.json (a dated backup of the old file beside it), and writes, enables and
# starts /etc/systemd/system/hako-agent.service. Running it again updates all of that.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
user="$(id -un)"
group="$(id -gn)"
home="$HOME"
config_dir="$home/.config/hako-agent"
config="$config_dir/env"
data="$home/.hako-agent"
unit=/etc/systemd/system/hako-agent.service
relay_url=""
read_key=0
start=1

while [ $# -gt 0 ]; do
  case "$1" in
    --relay-url) relay_url="$2"; shift 2 ;;
    --key-stdin) read_key=1; shift ;;
    --no-start) start=0; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done

for tool in node tmux python3 git flock; do
  command -v "$tool" >/dev/null || { echo "$tool is needed" >&2; exit 1; }
done
node_major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$node_major" -ge 24 ] || { echo "Node 24 or newer is needed" >&2; exit 1; }
node="$(command -v node)"

echo "packages"
(cd "$repo" && CI=1 pnpm install --frozen-lockfile --silent)

mkdir -p "$data/bin" "$config_dir"
chmod 700 "$data" "$config_dir"

if [ -n "$relay_url" ]; then
  key=""
  if [ "$read_key" = 1 ]; then IFS= read -r key || true; fi
  [ -n "$key" ] || key="${HAKO_AGENT_KEY:-}"
  [ -n "$key" ] || { echo "no agent key: pass it on stdin with --key-stdin" >&2; exit 1; }
  umask 077
  printf 'HAKO_RELAY_URL=%s\nHAKO_AGENT_KEY=%s\n' "$relay_url" "$key" > "$config.tmp"
  mv "$config.tmp" "$config"
  echo "wrote $config"
elif [ ! -f "$config" ]; then
  echo "no $config yet: run again with --relay-url and --key-stdin" >&2
  exit 1
fi
chmod 600 "$config"

install -m 755 "$repo/agent/bin/hako-notify" "$data/bin/hako-notify"
node "$repo/agent/hooks.ts" install "$data/bin/hako-notify"

version="$(git -C "$repo" rev-parse --short HEAD 2>/dev/null || echo unknown)"
sudo tee "$unit" >/dev/null <<UNIT
[Unit]
Description=Hako AWS agent: this machine's terminals, files and git for the Hako phone app
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$user
Group=$group
WorkingDirectory=$repo
Environment=HOME=$home
Environment=HAKO_AGENT_VERSION=$version
ExecStart=$node $repo/agent/main.ts
Restart=always
RestartSec=2
# 78: the configuration is unusable; restarting would not help.
RestartPreventExitStatus=78
# The tmux server, and with it every terminal, runs in this unit's cgroup: stopping or restarting
# the agent must leave it alone.
KillMode=process
TimeoutStopSec=10

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable hako-agent.service >/dev/null
if [ "$start" = 1 ]; then
  sudo systemctl restart hako-agent.service
  echo "hako-agent is running: journalctl -u hako-agent -f"
else
  echo "hako-agent is installed and enabled, not started"
fi
