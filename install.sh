#!/bin/bash
# Installs the Session → SimpleX bridge on macOS and starts it in the background.
# Re-running is safe: it updates dependencies and restarts the bridge.
#
#   ./install.sh                  normal install
#   KEEP_AWAKE=1 ./install.sh     also keep the Mac from sleeping while on power,
#                                 so messages are forwarded overnight
#
# Network: by default ALL traffic goes through Tor (a bundled tor is downloaded).
#   TOR_SOCKS=127.0.0.1:9050 ./install.sh   use a Tor you already run instead
#   BRIDGE_TOR=off ./install.sh             no Tor: connect directly (shows your IP)
set -euo pipefail

cd "$(dirname "$0")"
DIR="$(pwd)"
LABEL="local.session-simplex-bridge"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/session-simplex-bridge.log"
BRIDGE_TOR="${BRIDGE_TOR:-on}"
DATA="$HOME/Library/Application Support/session-simplex-bridge"
SETTINGS="$DATA/settings.env"

if [ "$(uname)" != "Darwin" ]; then
  echo "This installer is for macOS. On Linux see README.md (\"Running on a Linux server\")."
  exit 1
fi

echo "==> Settings"
# Options given to this script are remembered in settings.env, so running it again without
# them keeps them. BRIDGE_TOR=off is the exception: it has to be given every time.
mkdir -p "$DATA" && chmod 700 "$DATA"
touch "$SETTINGS" && chmod 600 "$SETTINGS"
get_setting() { sed -n "s/^$1=//p" "$SETTINGS" | tail -1; }
set_setting() {
  grep -v "^$1=" "$SETTINGS" > "$SETTINGS.tmp" || true
  if [ -n "$2" ]; then printf '%s=%s\n' "$1" "$2" >> "$SETTINGS.tmp"; fi
  chmod 600 "$SETTINGS.tmp" && mv "$SETTINGS.tmp" "$SETTINGS"
}
# Versions before 0.4.0 kept two options only in the service file.
if [ -f "$PLIST" ] && [ ! -s "$SETTINGS" ]; then
  if grep -q /usr/bin/caffeinate "$PLIST"; then set_setting KEEP_AWAKE 1; fi
  OLD_SOCKS="$(sed -n 's/.*<key>TOR_SOCKS<\/key><string>\(..*\)<\/string>.*/\1/p' "$PLIST")"
  if [ -n "$OLD_SOCKS" ]; then set_setting TOR_SOCKS "$OLD_SOCKS"; fi
fi
for NAME in KEEP_AWAKE TOR_SOCKS READ_RECEIPTS HEALTH_ALERT_MINUTES KEEP_HISTORY_DAYS ALIVE_FILE SANDBOX POLL_INTERVAL_MS SEND_TIMEOUT_MS \
  SEND_GIVE_UP_MS SIMPLEX_BOT_NAME TOR_SOCKS_PORT; do
  # Set (even to nothing) means: remember it. NAME= ./install.sh removes a setting.
  if eval "[ -n \"\${$NAME+x}\" ]"; then eval "VALUE=\$$NAME"; set_setting "$NAME" "$VALUE"; fi
done
KEEP_AWAKE="$(get_setting KEEP_AWAKE)"; KEEP_AWAKE="${KEEP_AWAKE:-0}"
TOR_SOCKS="$(get_setting TOR_SOCKS)"
if [ -s "$SETTINGS" ]; then sed 's/^/    /' "$SETTINGS"; else echo "    Defaults"; fi

echo "==> Bun"
BUN="$(command -v bun || true)"
if [ -z "$BUN" ] && [ -x "$HOME/.bun/bin/bun" ]; then BUN="$HOME/.bun/bin/bun"; fi
if [ -z "$BUN" ]; then
  # Official release, pinned version, checked against its SHA-256 (from the release's SHASUMS256.txt).
  BUN_VERSION="1.4.5"
  case "$(uname -m)" in
    arm64) BUN_ZIP="bun-darwin-aarch64"; BUN_SHA="b5d6bc2e13caf14e57c89661e89efd073ff16165b41bfe43882616410609cd10" ;;
    *)
      if sysctl -n machdep.cpu.leaf7_features 2>/dev/null | grep -q AVX2; then
        BUN_ZIP="bun-darwin-x64"; BUN_SHA="a4972e778cce4b6a194d7d289f326aa61576d71d80b7a53e9da2f3739566e5fd"
      else
        BUN_ZIP="bun-darwin-x64-baseline"; BUN_SHA="fb0121739a7e80e7511b6bfe4d2116422b48ba18a013acadef0c425348e95891"
      fi ;;
  esac
  echo "    Installing Bun $BUN_VERSION into ~/.bun"
  BUN_TMP="$(mktemp -d)"
  curl -fL --progress-bar -o "$BUN_TMP/bun.zip" \
    "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/$BUN_ZIP.zip"
  if [ "$(shasum -a 256 "$BUN_TMP/bun.zip" | cut -d' ' -f1)" != "$BUN_SHA" ]; then
    rm -rf "$BUN_TMP"
    echo "    Checksum mismatch. The download was not used."
    exit 1
  fi
  unzip -oq "$BUN_TMP/bun.zip" -d "$BUN_TMP"
  mkdir -p "$HOME/.bun/bin"
  mv "$BUN_TMP/$BUN_ZIP/bun" "$HOME/.bun/bin/bun"
  rm -rf "$BUN_TMP"
  BUN="$HOME/.bun/bin/bun"
  echo "    To type just \"bun\" in Terminal: echo 'export PATH=\"\$HOME/.bun/bin:\$PATH\"' >> ~/.zshrc"
fi
echo "    $("$BUN" --version) at $BUN"

echo "==> Dependencies"
# Exactly the versions and checksums in bun.lock, nothing newer.
"$BUN" install --frozen-lockfile

echo "==> SimpleX"
mkdir -p bin
"$BUN" run scripts/fetch-simplex.ts "$DIR/bin/simplex"
xattr -dr com.apple.quarantine bin/simplex 2>/dev/null || true
# Tested before anything about the running bridge is touched.
if ! CHECK="$("$BUN" run src/simplex-check.ts 2>&1)"; then
  # Unsigned libraries are one possible reason, so sign them locally and try once more.
  codesign -f -s - bin/simplex/libs/*.dylib bin/simplex/addon.node >/dev/null 2>&1 || true
  if ! CHECK="$("$BUN" run src/simplex-check.ts 2>&1)"; then
    echo "$CHECK" | tail -8
    echo "    Stopped here. Your data hasn't been changed, and a running bridge keeps running until"
    echo "    the next restart. Please report this together with your macOS version."
    exit 1
  fi
fi
echo "$CHECK" | tail -1

echo "==> Tor"
TORBIN="$DIR/bin/tor/tor/tor"
run_tor() { DYLD_FALLBACK_LIBRARY_PATH="$DIR/bin/tor/tor" "$TORBIN" --version 2>&1 | head -1; }
if [ "$BRIDGE_TOR" = "off" ]; then
  echo "    Turned off (BRIDGE_TOR=off). The bridge connects directly and your IP is visible."
elif [ -n "$TOR_SOCKS" ]; then
  echo "    Using your existing Tor at $TOR_SOCKS"
else
  # Downloads only if the pinned version isn't there yet.
  if ! "$BUN" run scripts/fetch-tor.ts "$DIR/bin/tor"; then
    [ -x "$TORBIN" ] || exit 1
    echo "    Keeping the Tor that is already installed. Run ./install.sh again later to update it."
  fi
  xattr -dr com.apple.quarantine bin/tor 2>/dev/null || true
  if ! TORV="$(run_tor)" || ! echo "$TORV" | grep -q "^Tor version"; then
    codesign -f -s - bin/tor/tor/*.dylib "$TORBIN" >/dev/null 2>&1 || true
    if ! TORV="$(run_tor)" || ! echo "$TORV" | grep -q "^Tor version"; then
      echo "    tor does not start:"
      echo "$TORV"
      exit 1
    fi
  fi
  echo "    $TORV (all traffic will go through Tor)"
fi

# From here on the old bridge must not run: it would write to the same files.
wait_until_stopped() {
  for _ in $(seq 1 30); do
    launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || return 0
    sleep 2
  done
  return 1
}
if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
  echo "==> Stopping the running bridge"
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  if ! wait_until_stopped; then
    echo "    It didn't stop within a minute. Please run ./install.sh again."
    exit 1
  fi
  # If this script is interrupted below, start the bridge again.
  trap 'launchctl bootstrap "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true' EXIT
fi
# The SimpleX program of versions before 0.6.0, in case it was left behind.
pkill -f "$DIR/bin/simplex-chat " 2>/dev/null || true

if [ -f "$DATA/state.json" ] && [ ! -f "$DATA/state.enc" ]; then
  BACKUP="$DATA-before-0.6.0"
  if [ ! -d "$BACKUP" ]; then
    echo "==> Backing up your data"
    cp -Rp "$DATA" "$BACKUP.tmp" && mv "$BACKUP.tmp" "$BACKUP"
    chmod 700 "$BACKUP"
    echo "    Saved in: $BACKUP"
    echo "    It lets you go back to 0.5.0. Delete it once 0.6.0 works for you: like all versions"
    echo "    before 0.6.0 it contains waiting messages and contact names unencrypted."
  fi
fi

echo "==> Setup"
"$BUN" run src/setup.ts

echo "==> Background service"
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
ARGS=""
if [ "$KEEP_AWAKE" = "1" ]; then
  ARGS="<string>/usr/bin/caffeinate</string><string>-s</string>"
fi
ARGS="$ARGS<string>$(xml "$BUN")</string><string>run</string><string>$(xml "$DIR/src/main.ts")</string>"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array>$ARGS</array>
  <key>WorkingDirectory</key><string>$(xml "$DIR")</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$(xml "$LOG")</string>
  <key>StandardErrorPath</key><string>$(xml "$LOG")</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>BRIDGE_TOR</key><string>$(xml "$BRIDGE_TOR")</string>
  </dict>
</dict>
</plist>
EOF
plutil -lint "$PLIST" >/dev/null

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
# Remove a service left by an earlier version under a different name.
for OLD in "$HOME"/Library/LaunchAgents/*.session-simplex-bridge.plist; do
  [ -e "$OLD" ] && [ "$OLD" != "$PLIST" ] || continue
  launchctl bootout "gui/$(id -u)" "$OLD" 2>/dev/null || true
  rm -f "$OLD"
done
# "bootout" returns before the old bridge has really stopped (SimpleX and Tor need a few
# seconds), and until then "bootstrap" fails with "5: Input/output error". So wait and retry.
STARTED=0
for _ in $(seq 1 30); do
  if ! launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 &&
    ERR="$(launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>&1)"; then
    STARTED=1
    break
  fi
  sleep 2
done
trap - EXIT
if [ "$STARTED" != "1" ]; then
  echo "    Could not start the background service: ${ERR:-the old one is still stopping}"
  echo "    Try again in a minute: launchctl bootstrap gui/$(id -u) \"$PLIST\""
  exit 1
fi
echo "    Running. Log: $LOG"
# Not needed anymore since 0.6.0.
rm -rf bin/simplex-chat bin/simplex-chat.download bin/lib
[ "$KEEP_AWAKE" = "1" ] && echo "    Keeps the Mac awake while it is on power."

echo "==> Pairing"
"$BUN" run src/pair.ts
