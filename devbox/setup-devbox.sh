#!/usr/bin/env bash
# thinkpool devbox — turn an always-plugged-in Mac into a permanent
# thinkpool code host (the old-MacBook-on-a-shelf setup, 2026-06-11).
#
#   bash setup-devbox.sh <ROOM> [project-dir]
#
#   ROOM         fixed room code — thinkpool.io/code?r=<ROOM> becomes the
#                permanent address you and your partner share
#   project-dir  the repo the bridge shares (default: current directory)
#
# What it does:
#   1. pmset: never sleep (lid closed included), restart after power loss
#   2. Remote Login (SSH) on — your emergency way in
#   3. LaunchAgent com.thinkpool.pair: runs `npx thinkpool-pair@latest
#      <ROOM> --continue` from the project dir, restarts it forever
#      (KeepAlive). --continue resumes the latest Claude Code session in
#      that directory on every restart; harmless for agents without
#      resume support (they start fresh).
#
# What it can NOT do (one-time manual steps, printed at the end):
#   - Auto-login (System Settings → Users & Groups)
#   - Tailscale install (recommended)
#
# Re-run any time — it rewrites the agent idempotently.

set -euo pipefail

ROOM="${1:?usage: setup-devbox.sh <ROOM> [project-dir]}"
PROJ="${2:-$PWD}"
ROOM="$(echo "$ROOM" | tr '[:lower:]' '[:upper:]')"
PROJ="$(cd "$PROJ" && pwd)"
PLIST="$HOME/Library/LaunchAgents/com.thinkpool.pair.plist"
LOG="$HOME/Library/Logs/thinkpool-pair.log"

echo "── thinkpool devbox setup ──"
echo "   room:    $ROOM"
echo "   project: $PROJ"

# ── 1. power: never sleep, survive power cuts ───────────────────────────
echo "── pmset (needs sudo) ──"
sudo pmset -a sleep 0 disksleep 0 displaysleep 1
sudo pmset -a disablesleep 1      # lid closed ≠ sleep, no external display needed
sudo pmset -a autorestart 1       # power cut → boots back up
sudo pmset -a womp 1 2>/dev/null || true   # wake on LAN, when supported

# ── 2. SSH in case the bridge wedges ────────────────────────────────────
sudo systemsetup -setremotelogin on >/dev/null 2>&1 || \
  echo "   (Remote Login refused — enable it in System Settings → Sharing)"

# ── 3. the forever-bridge LaunchAgent ───────────────────────────────────
# Login shell (-l) so launchd's bare PATH still finds node/npx/claude
# (nvm, Homebrew, ~/.local/bin — whatever this Mac uses).
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>            <string>com.thinkpool.pair</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>-l</string>
    <string>-c</string>
    <string>exec npx --yes thinkpool-pair@latest $ROOM --continue</string>
  </array>
  <key>WorkingDirectory</key> <string>$PROJ</string>
  <key>RunAtLoad</key>        <true/>
  <key>KeepAlive</key>        <true/>
  <key>ThrottleInterval</key> <integer>15</integer>
  <key>StandardOutPath</key>  <string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
PLIST

launchctl unload "$PLIST" 2>/dev/null || true
launchctl load "$PLIST"
echo "   LaunchAgent loaded — log: $LOG"

# ── done ────────────────────────────────────────────────────────────────
cat <<EOF

── done. two manual steps remain ──
  1. System Settings → Users & Groups → automatically log in as this
     user (the agent runs at login, not at boot, until you do this).
  2. Recommended: install Tailscale so you can SSH from anywhere.

  permanent room:  https://thinkpool.io/code?r=$ROOM
  watch the log:   tail -f $LOG
  stop it:         launchctl unload $PLIST

  battery note: a dead 2017 battery on permanent AC can swell — glance
  at the lid/trackpad for bulge now and then, or have it removed.
EOF
