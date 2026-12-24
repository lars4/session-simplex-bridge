# session-simplex-bridge

**Read and answer your [Session](https://getsession.org) messages from [SimpleX Chat](https://simplex.chat), with every connection running over Tor.**

[![CI](https://github.com/lars4/session-simplex-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/lars4/session-simplex-bridge/actions/workflows/ci.yml)

> 🧅 **Tor-only, tested and working.** Every connection the bridge makes, to Session and to SimpleX, goes through Tor. It fails closed: no direct connections, no local DNS lookups, no fallback. This has been tested on real Tor and verified at the connection level ([how to check it yourself](#verify-it-yourself)).

```mermaid
flowchart LR
    A["Session contacts"] <-->|Session network| B["Bridge<br/>(your Mac)"]
    B <-->|SimpleX relays| C["Your SimpleX profile<br/>(can be hidden)"]
    B -.->|everything via| T(("Tor"))
```

People keep writing to your Session ID. Every message shows up in one SimpleX chat, labelled with the sender, and whatever you answer there goes back over Session. You don't need the Session app on your phone anymore.

## Features

- **🧅 Tor-only, fail-closed:** a bundled Tor, SimpleX over `.onion` relays, every Session request forced through Tor, and seed nodes certificate-pinned. If Tor is down, nothing leaves the machine. [More below](#tor-everything-goes-through-tor).
- **🔒 Locked in by macOS:** the bridge and SimpleX run in a macOS sandbox. Even a hijacked bridge can only reach Tor and its own folder. [Details](#the-macos-sandbox).
- **Tells you when something is wrong:** if Session can't be reached for 30 minutes, the bridge says so in your SimpleX chat, and again when it works. [Details](#health-alerts).
- **Two-way:** text, photos, files and voice messages, in both directions.
- **Reply by quoting:** quote a forwarded message to answer that person. A ✅ reaction confirms delivery.
- **Nothing gets lost offline:** Session keeps messages for about 14 days, SimpleX relays hold your replies, and the bridge queues everything on disk. When the Mac comes back, it catches up in order.
- **Respects deleted and disappearing messages:** what's deleted in Session is deleted in SimpleX, and timers apply there too. [Details](#deleted-and-disappearing-messages).
- **Runs in the background:** a LaunchAgent starts it at login and restarts it if it crashes. No Terminal window needed.
- **Locked to you:** pairing uses a one-time SimpleX invitation. Only the profile that used it can control the bridge.
- **Encrypted at home:** the bridge's data is encrypted, and the keys live in the macOS Keychain. The log never contains message text.
- **No Homebrew needed.**

## Status

Early, personal-scale software: one Session account bridged to one SimpleX profile.

| Platform | Status |
|---|---|
| macOS, Intel (macOS 15) | ✅ Tested, in daily use |
| Tor-only mode (default) | ✅ Tested on real Tor and verified working: all traffic over Tor, nothing direct |
| macOS sandbox | ✅ Tested on GitHub's Intel and Apple Silicon Macs, on every push |
| macOS, Apple Silicon | Should work, untested in daily use |
| Linux | Should work (see [Linux](#linux)), untested |

Reports from untested platforms are very welcome. Please open an issue.

The automated tests (`bun run test`) run on every push on Linux and on macOS (Apple Silicon) runners. They test the bridge logic with stand-ins for Session and SimpleX, plus the Tor kill switch. A separate check loads the real SimpleX library on Intel and Apple Silicon Macs and on Linux, and on the Macs it tries to break out of the sandbox. They are not a full install on those systems, so the table above stays as it is.

## Requirements

- A recent macOS on Intel or Apple Silicon (tested on macOS 15)
- SimpleX Chat on your phone or desktop
- A Session account, or let the bridge create a new one

The installer fetches everything else, each checked against a pinned SHA-256: [Bun](https://bun.sh), the official SimpleX library and Tor.

## Install

```bash
git clone https://github.com/lars4/session-simplex-bridge.git ~/session-simplex-bridge
cd ~/session-simplex-bridge
./install.sh
```

The background service runs from this folder, so keep it where it is.

The installer asks two questions:

1. **New Session ID or existing account.** A new ID keeps things separate. Importing your recovery phrase keeps your existing Session ID. Messages then also arrive on any other device still logged into that account.
2. **Display name** your Session contacts see (optional).

To also forward overnight, keep the Mac awake while it's plugged in:

```bash
KEEP_AWAKE=1 ./install.sh
```

### Pair with SimpleX

The installer ends with a QR code.

1. In SimpleX, switch to the profile that should receive the messages. For a hidden profile, type its password into the chat-list search field.
2. Tap **+** → **Scan / paste link** and scan the code, or paste the link printed under it.
3. A chat called **Session** opens with a welcome message and the Session ID people can write to.

The link works once. Show it again with `bun run pair`; pair a different profile with `bun run pair --reset`.

> SimpleX may keep hidden profiles silent. If you want alerts for bridged messages, check that profile's notification settings.

## Usage

Messages arrive in the **Session** chat like this:

```
*Anna Müller* · anna  ↩︎ quote to reply
Are we still on for Friday?
```

- **Reply to someone:** quote (swipe on) one of their messages and write your answer. Quoting one of your own messages writes to the same person again. If the bridge can't tell whose message you quoted, it sends nothing and tells you.
- **A message without a quote** goes to the current chat. That's the last person you quoted or picked with `/to`; at the start it's the first person who writes. Messages from anyone else carry the hint `↩︎ quote to reply`.
- **Files:** send photos, files or voice messages as usual. Session accepts up to 10 MB.
- **Files from someone new** aren't downloaded until you answer them or send `/files <name>`. You see the file names first.
- **✅** on your message means it reached Session. A failed send is retried after 5 s, 10 s, 20 s … then every 2 minutes, with a fresh Tor circuit from the second failure on. After 24 hours you get a notice. Replies to one person always arrive in the order you wrote them. `/status` shows why a reply is still waiting.
- **Long messages** (over about 14 KB) arrive here in several numbered pieces, because SimpleX has a size limit.

| Command | What it does |
|---|---|
| `/to <name or Session ID> [text]` | Switch the current chat (and optionally send). A full Session ID starts a new conversation. |
| `/who` | Show the current chat |
| `/list` | All known Session contacts |
| `/name <name> <new name>` | Rename a contact's short name |
| `/read [name\|all]` | Tell people on Session that you read their messages ([details](#read-receipts)) |
| `/block <name>` | Ignore someone completely. Or quote one of their messages and send `/block`. They aren't told. |
| `/unblock <name>` | Undo that. What they sent in the meantime is gone. |
| `/files <name>` | Download the files someone new has sent you (also works as a quote). Session keeps files for about 14 days. |
| `/id` | Show the bridge's Session ID |
| `/status` | Tor state, queues (with age, tries and last error of a waiting reply), last successful Session check |
| `/help` | Help |

To send a text that starts with `/`, write `//`.

## Deleted and disappearing messages

**Deleted:** when someone deletes a message for everyone in Session, the bridge deletes it from your SimpleX chat and from the Mac, too. Only the person who wrote it (or you, on another device with the same account) can do that.

For the message to vanish completely, allow it once in SimpleX: open the bridge chat, tap its name, then **Contact preferences** → **Delete for everyone** → **yes**. Without that, SimpleX marks the message as deleted and you can still open it.

SimpleX only allows this within 24 hours. After that, the bridge deletes its own copy and tells you that the message was deleted, so that you can remove it on your phone.

**Disappearing:** messages with a timer carry a ⏳ next to the sender's name. In SimpleX they disappear after the same time, counted from when you read them, so one you open late is there longer than in Session. A message whose time ran out before it could reach you isn't forwarded; you get a short notice instead. When someone changes their timer, you're told, and your replies to them use it as well.

This can't undo what has already been seen, saved or shown in a notification.

## Read receipts

SimpleX has no read receipts, so the bridge can't see that you opened a forwarded message. Instead it tells the sender on Session "read" at the moments that show you saw it:

- when you **answer** them (reply by quoting, or write in their chat),
- when you switch to their chat with `/to <name>`,
- when you send **`/read`** (current chat), `/read <name>` or `/read all`.

Session shows this only to senders who have read receipts turned on in their own Session settings. The bridge never reports anything for group messages. If sending the receipt fails, it is kept and sent with your next reply. `READ_RECEIPTS=off` turns it off completely.

## Health alerts

The bridge checks Session every few seconds. When a check fails it retries after 3 seconds, then 6, 12, 24 and every 30 seconds, and from the second failure on it switches to a fresh Tor circuit. Most hiccups (one slow Session node, one bad circuit) fix themselves this way within a minute.

If Session stays unreachable for **30 minutes**, the bridge writes to you in SimpleX with the reason. It repeats the warning every 6 hours while the problem lasts, and sends "reachable again" when it's over. Time the Mac spends asleep doesn't count. Nothing is lost while it's down: Session keeps messages for about 14 days.

If the connection is down on the Mac itself, the warning waits in the SimpleX queue and arrives together with the recovery message.

Change the time with `HEALTH_ALERT_MINUTES` (`0` turns the alerts off).

The way to your phone is watched too. If messages for you sit in the SimpleX program for more than 5 minutes without leaving the Mac (its connection to the relay can go stale), the bridge restarts SimpleX, and next time Tor as well. The waiting messages are then sent. The log shows it as `stuck in SimpleX`.

### If the bridge itself stops

A stopped bridge can't tell you anything. Another program can: with `ALIVE_FILE` set, the bridge touches that file every minute. It only ever says `ok`, or `problem` when something hasn't worked for 30 minutes and may keep the bridge from reaching you.

[macping](https://github.com/lars4/macping) watches such files and alerts you over Telegram:

```bash
ALIVE_FILE=~/.macping/alive/Bridge ./install.sh
```

These alerts go through Telegram, not through Tor and SimpleX. The file name is what Telegram gets to see, so choose one that says little.

## Tor: everything goes through Tor

This is the core of the project, not an add-on. **Tor is on by default, and the bridge has been tested and works fully over Tor:** sending, receiving, files, pairing and catching up after being offline all run through Tor.

The bridge **fails closed**. While Tor isn't connected, nothing goes out. Messages wait, and they're delivered once Tor is back. There's no "connect directly if Tor fails" path anywhere in the code.

What that means in practice:

- **No IP exposure:** Session's nodes and SimpleX's relays never see your IP address.
- **No DNS leaks:** hostnames are resolved by Tor, never by your Mac.
- **No bypass:** library requests that don't ask for a proxy are routed through Tor anyway. If `NO_PROXY` is set in the environment (Bun would then skip Tor for matching hosts), the bridge refuses to start.
- **Your IDs aren't tied together:** checking for your messages, every contact you write to, and every file transfer use separate Tor circuits. A Tor exit that sees your Session ID doesn't also see who you write to.
- **No fake node lists:** seed-node requests are upgraded to HTTPS with pinned certificates, so a Tor exit relay can't tamper with them. If one of Session's three seed nodes is down, the bridge asks the next.

| Part | How it's routed |
|---|---|
| Tor itself | The installer downloads the official [Tor Expert Bundle](https://www.torproject.org/download/tor/) from torproject.org and checks it against a pinned SHA-256. The bridge runs it as a child process with its own data directory, waits for it to finish connecting, and restarts it if it dies. |
| SimpleX | The official SimpleX library runs in its own process. Before it may connect anywhere, it's set to use only Tor's SOCKS port, preferring `.onion` addresses, and the setting is read back. If that fails, it doesn't start. |
| Session | Every `fetch()` in the process is forced through a local proxy that only talks to Tor's SOCKS port. Hostnames are resolved by Tor, never locally. This covers library requests that don't set a proxy themselves. |
| macOS | Enforces the same from outside: the sandbox allows the bridge and SimpleX one connection target, Tor's port on this Mac. |
| Session seed nodes | Session.js fetches the node list over plain HTTP. The bridge upgrades this to HTTPS on port 4443 with the seeds' pinned certificates, as Session Desktop does, so a Tor exit relay can't serve a fake node list. |

### The macOS sandbox

The bridge's own code already sends everything through Tor. The sandbox makes macOS enforce it, so a bug or a hijacked library can't get around it. The bridge handles messages from strangers, so this is the part worth locking in.

`src/main.ts` is a small launcher. It starts Tor and then the bridge, with SimpleX as its child, inside the sandbox. In there they can't:

- connect to anything except Tor's port, not even look up a hostname,
- read your home folder or other disks, or write anywhere except their own data folder, log and sign of life,
- change their own code or settings, or add themselves to autostart,
- start other programs, read the Keychain, or touch other processes.

At every start the bridge tries some of these things, and refuses to run if one of them works. The launcher and Tor stay outside: the launcher reads the keys from the Keychain, and Tor has to reach the internet. Neither handles messages.

The sandbox uses `sandbox-exec`, which Apple calls deprecated but still ships and uses itself. If a future macOS drops it, the bridge stops with a clear message instead of running without it. `SANDBOX=off ./install.sh` turns it off, `SANDBOX= ./install.sh` turns it on again. It needs Tor on this Mac: if `TOR_SOCKS` points to another computer, macOS can only limit the port, not the address.

On Linux there is no such sandbox. Use the options of systemd there.

### Verify it yourself

You don't have to take this on trust. While the bridge runs:

```bash
bun run verify
```

This looks at the real network connections of the bridge, of SimpleX and of Tor, and fails if:

- the bridge or SimpleX has any connection to something other than this computer (they may only talk to the local Tor port),
- anything listens on a port that other computers can reach,
- SimpleX isn't started in Tor-only mode, or accepts connections of any kind,
- macOS says that the bridge or SimpleX isn't in the sandbox,
- a secret key shows up in the process list.

Tor itself is the only process allowed to connect outside, and the addresses it connects to are Tor relays, not Session or SimpleX servers. Finally it asks [check.torproject.org](https://check.torproject.org) through the bridge's Tor and expects "this is Tor" back (`bun run verify --offline` skips that request).

This is a snapshot of the connections open at that moment. For a continuous check, use a firewall that logs outgoing connections, for example [LuLu](https://objective-see.org/products/lulu.html) or Little Snitch: only `tor` should ever show up.

The same check by hand:

```bash
for p in $(pgrep -f "bridge-main.ts") $(pgrep -f "simplex-host.ts"); do lsof -nP -a -p $p -iTCP; done
lsof -nP -a -p $(pgrep -x tor) -iTCP -sTCP:ESTABLISHED
```

`/status` in the SimpleX chat also shows the current state, e.g. `Network: Tor ✅ (bundled Tor), macOS sandbox 🔒`.

Install-time options:

| | |
|---|---|
| `TOR_SOCKS=127.0.0.1:9050 ./install.sh` | Use a Tor you already run instead of the bundled one |
| `BRIDGE_TOR=off ./install.sh` | Disable Tor and connect directly. Not recommended: your IP becomes visible. |
| `UPDATE_TOR=1 ./install.sh` | Download the Tor bundle again. A plain `./install.sh` already updates it when this repository pins a newer version. To pin one yourself, update the version and hashes in [`scripts/fetch-tor.ts`](scripts/fetch-tor.ts) from `sha256sums-signed-build.txt`. |

## Security and privacy

Read this before relying on the bridge.

- **It breaks end-to-end encryption by design.** Messages are decrypted on the Mac and re-encrypted for the other network. Whoever controls the Mac can read them. Use FileVault and a strong login password.
- **What servers learn:** thanks to Tor, no server learns your IP. Session's service nodes still see which Session ID is being checked or written to, and when. So can the Tor exit in front of them, because Session.js neither checks the nodes' certificates nor uses Session's onion routing, unlike the official apps. That's why every ID gets its own Tor circuit. Someone who watches many Tor exits could still match them by timing. SimpleX relays see what they always see, which is very little.
- **What's stored:**
  - **Keychain:** the Session recovery phrase and the SimpleX database key. The key reaches SimpleX through a private pipe, never through the command line.
  - **`~/Library/Application Support/session-simplex-bridge`** (mode 700): the SimpleX database and the bridge state (contacts, which forwarded message belongs to whom, messages that are still waiting). Both are encrypted. Not encrypted are files on their way through (deleted once they're delivered), `settings.env` and Tor's data. The SimpleX database keeps the last 30 days of the bridge chat. Older messages are deleted on the Mac, not on your phone (`KEEP_HISTORY_DAYS` changes that, `0` keeps everything).
  - **Forwarded files:** deleted once they're uploaded.
- **No open port.** SimpleX runs as part of the bridge, so other programs and web pages can't connect to it. The only thing the bridge listens on is its local way into Tor, which gives no access to messages.
- **If the bridge is hijacked,** for example by a manipulated message: it could read your bridged messages and write to your contacts, because that's its job. The [sandbox](#the-macos-sandbox) keeps it away from the rest of your Mac and from your IP address.
- **What this can't stop:** other malware running under your user account. It could ask the Keychain for the same keys.
- **Logs** contain metadata (shortened Session IDs, counts, errors), never message text.
- **Your SimpleX profiles stay separate.** The bridge only knows its one chat with you. It can't tell which profile that is, or whether it's hidden.
- **Back up the recovery phrase.** Show it with
  `security find-generic-password -s session-simplex-bridge -a session-mnemonic -w`
- **Unofficial library.** The Session side uses [Session.js](https://sessionjs.github.io/docs/), a third-party client library. If Session changes its protocol, the bridge may stop working until Session.js catches up (`bun update`).
- **Groups:** Session groups aren't supported. Session.js doesn't fetch group messages, so only direct messages arrive.

## Maintenance

| Task | Command |
|---|---|
| Watch the log | `tail -f ~/Library/Logs/session-simplex-bridge.log` |
| Restart | `launchctl kickstart -k gui/$(id -u)/local.session-simplex-bridge` |
| Check that only Tor is used | `bun run verify` |
| Run the tests | `bun run test` |
| Update the bridge | `git pull && ./install.sh` |
| Pair a different SimpleX profile | `bun run pair --reset` |
| Uninstall, keep data | `./uninstall.sh` |
| Uninstall and delete everything | `./uninstall.sh --purge` |

The log is limited to about 5 MB. When it gets bigger, its newest part moves to `session-simplex-bridge.log.1` and the log starts over.

**New versions of Tor and SimpleX:** they are pinned, so they never change by themselves. Every Monday, GitHub Actions compares them with the newest releases and opens an issue called "Updates available" if something is out of date.

Re-running `./install.sh` is always safe. It keeps your identity, pairing, data and settings.

## Troubleshooting

| Symptom | What to do |
|---|---|
| `The SimpleX library does NOT work here` | The installer tests the library before it touches the running bridge. Please open an issue with your macOS version and the lines above that message. |
| Log says `The macOS sandbox doesn't block: …` or `This macOS has no sandbox-exec` | macOS changed something. The bridge stops on purpose. Please open an issue with your macOS version. Until then, `SANDBOX=off ./install.sh` runs it as before 0.7.0, still Tor-only. |
| Log says `Cannot read … state.enc` | The key in the Keychain doesn't match the data. The bridge doesn't start, so that nothing is overwritten. Restore the Keychain entry `session-simplex-bridge` / `simplex-db-key`, for example from a Time Machine backup. |
| No answer to `/status`, log ends with `Waiting for Tor to connect…` | The bridge waits for Tor before starting SimpleX. Check the log for `[tor]` warnings. Networks that block Tor need Tor bridges; run your own Tor configured with bridges and point `TOR_SOCKS` at it. |
| No messages arrive | Send `/status`. Check that the background item is allowed under **System Settings → General → Login Items & Extensions**. |
| `bun: command not found` | The installer put Bun into `~/.bun/bin`. Add it to your PATH once: `echo 'export PATH="$HOME/.bun/bin:$PATH"' >> ~/.zshrc`, then open a new Terminal window. |
| Log says `NO_PROXY is set … refuses to start` | You started the bridge by hand from a shell that has `NO_PROXY`. Use `env -u NO_PROXY -u no_proxy bun run start`. The background service is not affected. |
| `/status` says `Waiting to send to Session: 1` for a long time | The line includes the last error and when the next try is. Replies are retried every 5 s to 2 min, so a wait of more than a few minutes means Session or Tor isn't answering. Check `tail -f ~/Library/Logs/session-simplex-bridge.log` (look for `Sending to Session failed`) and run `bun run verify`. |
| The bridge chat in SimpleX was deleted | The bridge notices and creates a new pairing link. Run `bun run pair`. |

## Linux

Same code, without launchd. On x86_64:

```bash
bun install
bun run scripts/fetch-tor.ts bin/tor      # or set TOR_SOCKS to your system Tor
bun run scripts/fetch-simplex.ts bin/simplex
bun run setup                             # secrets go to a 0600 file
bun run start                             # run under systemd or similar
bun run pair                              # in a second terminal
```

### Configuration

On macOS, give settings to the installer once. It remembers them and restarts the bridge:

```bash
READ_RECEIPTS=off HEALTH_ALERT_MINUTES=60 ./install.sh
READ_RECEIPTS= ./install.sh       # back to the default
```

They're stored in `settings.env` in the data folder, one `NAME=value` per line. You can edit it and restart the bridge. `BRIDGE_TOR=off` is deliberately not remembered: without it, every install goes back to Tor-only.

On Linux, use `settings.env` or environment variables (these win over the file):

| Variable | Default | Purpose |
|---|---|---|
| `BRIDGE_DATA_DIR` | `~/Library/Application Support/session-simplex-bridge` (macOS), `~/.local/share/session-simplex-bridge` | State, SimpleX database, Tor data |
| `BRIDGE_SECRETS` | `keychain` on macOS, else `file` | Where secrets are stored |
| `BRIDGE_TOR` | `on` | `off` disables Tor (environment only, not `settings.env`) |
| `TOR_SOCKS` | unset | Use an existing Tor instead of the bundled one |
| `TOR_BIN` | `bin/tor/tor/tor` | Bundled tor binary |
| `TOR_SOCKS_PORT` | `9250` | SOCKS port of the bundled Tor (localhost) |
| `SIMPLEX_LIB_DIR` | `bin/simplex` | Where the SimpleX library is |
| `SIMPLEX_BOT_NAME` | `Session` | Name of the bridge chat in SimpleX |
| `POLL_INTERVAL_MS` | `5000` | How often Session is checked |
| `SEND_GIVE_UP_MS` | `86400000` | How long failed replies are retried |
| `READ_RECEIPTS` | `on` | `off` = never tell Session senders that you read their messages |
| `SEND_TIMEOUT_MS` | `180000` | Give up one attempt to send to Session after this long (it is retried) |
| `KEEP_HISTORY_DAYS` | `30` | Delete the bridge chat's history on this computer after this many days (`0` = never). Quoting a message older than that no longer works. |
| `ALIVE_FILE` | unset | File the bridge touches every minute, for a program that watches it ([details](#if-the-bridge-itself-stops)) |
| `SANDBOX` | `on` | `off` = don't lock the bridge into the macOS sandbox ([details](#the-macos-sandbox)) |
| `HEALTH_ALERT_MINUTES` | `30` | Warn in SimpleX when Session was unreachable this long (`0` = off) |

## How it works

```
src/
  main.ts        launcher: reads the keys, starts Tor, then the bridge in the sandbox
  bridge-main.ts the bridge process: kill switch → Session → SimpleX → bridge
  sandbox.ts     the macOS sandbox, and the check that it really blocks
  ipc.ts         what the launcher and the bridge tell each other
  tor.ts         runs the bundled tor and tracks its connection state
  tor-proxy.ts   local HTTP→SOCKS proxy, fetch() kill switch, seed-node pinning
  seed-certs.ts  pinned certificates of Session's seed nodes
  simplex.ts     starts simplex-host.ts and sends it commands
  simplex-host.ts  runs the SimpleX library in its own process, Tor-only
  simplex-check.ts  tests whether the library works on this computer
  seal.ts        encrypts the state file
  circuit.ts     one Tor circuit per Session ID
  session-net.ts keeps retries from sending a message twice, finds moved Session nodes
  bridge.ts      forwarding, reply routing, commands, retry queues
  alive.ts       sign of life for a program that watches the bridge
  delivery.ts    notices messages stuck in the SimpleX program
  settings.ts    reads settings.env
  health.ts      outage alerts and retry timing (pure logic, tested with a fake clock)
  verify.ts      `bun run verify`: checks that only Tor is used
  store.ts       state on disk (atomic writes), Session.js storage adapter
  secrets.ts     Keychain / file secrets
  setup.ts       first-time setup (create or import a Session identity)
  pair.ts        shows the SimpleX pairing QR code
scripts/
  fetch-tor.ts      downloads and verifies the Tor Expert Bundle
  fetch-simplex.ts  downloads and verifies the SimpleX library
  check-updates.ts  compares the pinned versions with the newest releases
patches/            Session.js: longer poll timeout (4 s is too short over Tor), real sender of a
                    deletion, timers for replies
test/               tests, some with the real Session.js on a fake network (no network needed)
.github/workflows/  CI on Linux and macOS, and a weekly check for new versions
```

Every incoming message is written to disk before it's forwarded, and replies are queued until Session confirms them. Session.js records which messages it has already seen, so a restart never forwards anything twice.

Type-check with `bun run check`, run the tests with `bun run test`. See [CHANGELOG.md](CHANGELOG.md) for what changed between versions.

## License

[MIT](LICENSE).

This repository contains only the bridge's own code. The installer downloads these on the user's machine, under their own licenses:

- [SimpleX Chat library](https://github.com/simplex-chat/simplex-chat-libs) (AGPL-3.0), which includes OpenSSL (Apache-2.0)
- [Tor](https://gitlab.torproject.org/tpo/core/tor) (BSD-3-Clause)
- the npm packages listed in `package.json`

The SimpleX library is loaded at runtime and isn't part of this repository. If you distribute the bridge together with it, the AGPL-3.0 applies to the whole.

Not affiliated with the Session or SimpleX Chat projects.
