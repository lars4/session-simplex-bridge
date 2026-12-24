import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { loadSettings, num } from "./settings.ts";

/** Project root (one level above src/). */
export const ROOT = path.resolve(import.meta.dir, "..");

const defaultDataDir =
  process.platform === "darwin"
    ? path.join(os.homedir(), "Library", "Application Support", "session-simplex-bridge")
    : path.join(os.homedir(), ".local", "share", "session-simplex-bridge");

const dataDir = process.env.BRIDGE_DATA_DIR ?? defaultDataDir;
/** Lines in settings.env that aren't settings (reported at startup). */
export const ignoredSettings = loadSettings(path.join(dataDir, "settings.env"));

export const config = {
  /** All state lives here: bridge state, SimpleX database, temporary files. */
  dataDir,
  /** Path to the simplex-chat CLI binary (install.sh downloads it into ./bin). */
  simplexBin: process.env.SIMPLEX_BIN ?? path.join(ROOT, "bin", "simplex-chat"),
  /** Local WebSocket port of the SimpleX CLI. Bound to localhost only. */
  simplexPort: num(process.env.SIMPLEX_PORT, 5225),
  /** Display name of the bridge in your SimpleX contact list (only you see it). */
  simplexBotName: process.env.SIMPLEX_BOT_NAME ?? "Session",
  /** How often to poll Session for new messages (ms). */
  pollIntervalMs: num(process.env.POLL_INTERVAL_MS, 5000),
  /** Keep retrying a failed delivery to Session for this long before giving up (ms). */
  sendGiveUpMs: num(process.env.SEND_GIVE_UP_MS, 24 * 60 * 60 * 1000),
  /** Give up on one attempt to send to Session after this long (ms); it is retried afterwards. */
  sendTimeoutMs: num(process.env.SEND_TIMEOUT_MS, 3 * 60 * 1000),
  /** Tell the sender in Session that you read their messages when you answer them (or send /read). */
  readReceipts: (process.env.READ_RECEIPTS ?? "on").toLowerCase() !== "off",
  /** Tell you in SimpleX when Session has been unreachable this long (minutes). 0 turns it off. */
  healthAlertMinutes: num(process.env.HEALTH_ALERT_MINUTES, 30, 0),
  /** Delete the bridge chat's history on this computer after this many days. 0 keeps it forever. */
  keepHistoryDays: num(process.env.KEEP_HISTORY_DAYS, 30, 0),
  /** Where secrets are kept: "keychain" (macOS default) or "file". */
  secretsBackend:
    process.env.BRIDGE_SECRETS ?? (process.platform === "darwin" ? "keychain" : "file"),
  /** Route all traffic through Tor (default). Set BRIDGE_TOR=off to connect directly. */
  tor: (process.env.BRIDGE_TOR ?? "on").toLowerCase() !== "off",
  /** Use an already running Tor (e.g. "127.0.0.1:9050") instead of starting the bundled one. */
  torExternalSocks: process.env.TOR_SOCKS || undefined,
  /** Bundled tor binary (install.sh puts the Tor Expert Bundle into ./bin/tor). */
  torBin: process.env.TOR_BIN ?? path.join(ROOT, "bin", "tor", "tor", "tor"),
  /** SOCKS port of the bundled Tor (localhost only). */
  torSocksPort: num(process.env.TOR_SOCKS_PORT, 9250),
};

export const paths = {
  state: path.join(config.dataDir, "state.json"),
  secretsFile: path.join(config.dataDir, "secrets.json"),
  lock: path.join(config.dataDir, "bridge.lock"),
  pairingLink: path.join(config.dataDir, "pairing-link.txt"),
  simplexDb: path.join(config.dataDir, "simplex", "bridge"),
  simplexFiles: path.join(config.dataDir, "files"),
  simplexTmp: path.join(config.dataDir, "tmp"),
  incoming: path.join(config.dataDir, "files", "from-session"),
  torData: path.join(config.dataDir, "tor"),
};

export function ensureDirs() {
  for (const dir of [
    config.dataDir,
    path.dirname(paths.simplexDb),
    paths.simplexFiles,
    paths.simplexTmp,
    paths.incoming,
  ]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try {
    fs.chmodSync(config.dataDir, 0o700);
  } catch {}
}
