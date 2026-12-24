# Changelog

## 0.7.0

- **macOS enforces Tor-only:** the bridge and SimpleX run in a macOS sandbox that allows one connection target, the local Tor port. They also can't read your home folder, change their own code or settings, read the Keychain or start programs. The bridge checks this at every start and refuses to run if something isn't blocked. `SANDBOX=off` turns it off.
- **Deleted messages:** what someone deletes in Session is deleted in SimpleX and on the Mac. Only the real author's request counts. For the text to vanish completely, allow "Delete for everyone" in the bridge chat's preferences.
- **Disappearing messages:** timers from Session apply in SimpleX and to your replies.
- `bun run verify` asks macOS whether the bridge and SimpleX are in the sandbox. `/status` shows it, too.
- A small launcher (`src/main.ts`) now starts Tor and the bridge (`src/bridge-main.ts`) as separate processes.

## 0.6.1

- **Sign of life:** with `ALIVE_FILE`, the bridge touches a file every minute, so that another program (such as macping) can alert you when the bridge has stopped. Off by default.
- **All three seed nodes are used.** Session.js always asks the first one, so the bridge couldn't start receiving while that one was down.
- **The log is limited** to about 5 MB.
- **Weekly update check:** GitHub Actions opens an issue when Tor, SimpleX or Session.js have a newer version than the pinned one.

## 0.6.0

- **No open port, no visible key:** SimpleX now runs as the official library in a process of its own, connected to the bridge by a private pipe. Before, the `simplex-chat` program accepted commands from any program on the Mac, and its database key showed up in the process list.
- **Tor-only before anything else:** the library is set to Tor and that setting is read back before it may connect. If it isn't right, it doesn't start.
- **The bridge state is encrypted** (`state.enc`, AES-256-GCM, key derived from the one in the Keychain): waiting messages, contacts and message references. The old `state.json` is converted and deleted.
- **Simpler install:** Intel Macs no longer have to build OpenSSL. The installer tests the library before it touches a running bridge, stops the old bridge before changing data, and backs up your data once.
- `bun run verify` also checks that SimpleX accepts no connections and that no key is in the process list.
- Removed: `SIMPLEX_BIN`, `SIMPLEX_PORT`, `UPDATE_SIMPLEX`.

**Going back to 0.5.0** needs the backup `session-simplex-bridge-before-0.6.0` next to the data folder. Both the state file and the SimpleX database are converted, so 0.5.0 can't read them.

## 0.5.0

- **Separate Tor circuits:** checking for your messages, each contact you write to and each file transfer now use their own circuit. Before, they shared one, so a malicious Tor exit could have linked your Session ID to the IDs of your contacts.
- **`/block` and `/unblock`:** ignore someone completely. After blocking the current chat you pick the next one yourself, so a stranger can't take its place.
- **Files from new senders** are listed but not downloaded until you answer them or send `/files <name>`. People you already had contact with aren't affected.
- **History on the Mac is deleted after 30 days,** on the phone it stays. `KEEP_HISTORY_DAYS` changes this, `0` turns it off. **The first start of this version deletes what is already older.**
- **Installer:** installs exactly the package versions in `bun.lock`. Bun itself is now a pinned version checked with SHA-256 instead of `curl | bash`.
- **CI:** the GitHub Actions used are pinned to exact commits.

## 0.4.0

Fixes from an audit. Each one has a test.

**Messages**
- Contacts no longer get the same reply several times. Session.js also reports failure when only the copy for your own account fails, and the bridge then sent everything again. An attempt that ran into the time limit could also still arrive next to its retry.
- A quote the bridge can't place is no longer sent to the current chat. You get a warning and nothing is sent. Quoting your own message now goes to the same person as before.
- Polling recovers when Session moves the account to other nodes (before: only after a restart). One poll may take 15 instead of 4 seconds, which suits Tor better.
- A message SimpleX refuses no longer blocks all later ones. Long messages are split.
- Messages for you that are stuck in the SimpleX program are noticed after 5 minutes, and SimpleX (then Tor) is restarted.
- Replies to one person stay in order. A retry no longer repeats parts that already arrived (voice message plus text, several attachments).
- Being offline no longer uses up the download tries for an attachment.

**Security and privacy**
- The text of forwarded messages is no longer kept in `state.json`. Old entries are removed at the first start.
- Tor Expert Bundle 16.0.4. `install.sh` now updates Tor when a newer version is pinned.
- The SimpleX CLI download is pinned to a version (7.1.7) and checked with SHA-256.
- Session.js is pinned to the exact version the bridge was tested with.

**Settings**
- Options given to `install.sh` are remembered in `settings.env` and now reach the background service. Before, `READ_RECEIPTS`, `HEALTH_ALERT_MINUTES` and others had no effect there, and running the installer again dropped `KEEP_AWAKE`.
- `install.sh` waits until the old bridge has stopped before it starts the new one (before: `Bootstrap failed: 5: Input/output error`).

**README:** corrected (Session groups aren't supported), and it now describes the limits of the local SimpleX port and database passphrase.

## 0.3.1

- **Replies to Session no longer get stuck:** one attempt is cut off after 3 minutes (a stalled request over Tor used to block the whole reply queue), every request has a time limit, retries are quick (5 s, 10 s, 20 s … then every 2 minutes instead of up to 10 minutes) and use a fresh Tor circuit from the second failure on. The reason for every failed attempt is logged.
- **`/status` explains a waiting reply:** age of the oldest one, number of failed tries, time of the next try and the last error.
- **Read receipts for Session:** the sender is told you read their messages when you answer them, switch to their chat with `/to`, or send the new `/read [name|all]` command. SimpleX can't report that you opened a message, so this is as close as it gets. `READ_RECEIPTS=off` turns it off.
- **Fix (type check):** added `DOM.AsyncIterable` to the TypeScript libs.

## 0.3.0

- **Health alerts:** if Session can't be reached for 30 minutes, the bridge tells you in SimpleX (with the reason), reminds you every 6 hours, and sends "reachable again" afterwards. Time the Mac spends asleep isn't counted. `HEALTH_ALERT_MINUTES` changes the time, `0` turns it off.
- **Faster recovery from failed polls:** retries after 3, 6, 12, 24, then every 30 seconds (before: up to 2 minutes), and from the second failure on uses a fresh Tor circuit.
- **`bun run verify`:** checks the running bridge's real connections (bridge and SimpleX CLI may only talk to the local Tor port, Tor is the only one allowed outside) and asks check.torproject.org through the bridge's Tor.
- **Fix:** with Tor on, the bridge now refuses to start when `NO_PROXY` is set. Bun skips the proxy for hosts matching `NO_PROXY`, which would have bypassed Tor when starting the bridge by hand. The background service was never affected (launchd starts it with a clean environment).
- **Tests and CI:** `bun run test` covers the bridge logic, the health logic, the verify checks and the Tor kill switch (fail-closed, unresolved hostnames, pinned seed upgrade). GitHub Actions runs them on Linux and macOS, plus a type check.

## 0.2.0

- Tor-only mode for all traffic (Session and SimpleX), fail-closed, with a bundled Tor and pinned seed certificates.
- No Homebrew needed (OpenSSL is built or bundled by the installer).
- Rewritten README.

## 0.1.0

- First version: Session messages forwarded to one SimpleX chat, replies by quoting, files, offline catch-up, LaunchAgent.
