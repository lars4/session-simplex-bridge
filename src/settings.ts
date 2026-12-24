import fs from "node:fs";

// The background service doesn't see variables you set in Terminal, so settings are kept
// in settings.env in the data folder. install.sh writes them there. A variable that is
// set in the environment wins over the file.

/** Settings that may come from settings.env. */
export const SETTINGS = [
  "TOR_SOCKS",
  "READ_RECEIPTS",
  "HEALTH_ALERT_MINUTES",
  "KEEP_HISTORY_DAYS",
  "ALIVE_FILE",
  "SANDBOX",
  "POLL_INTERVAL_MS",
  "SEND_TIMEOUT_MS",
  "SEND_GIVE_UP_MS",
  "SIMPLEX_BOT_NAME",
  "TOR_SOCKS_PORT",
] as const;

export function parseSettings(text: string): { values: Record<string, string>; ignored: string[] } {
  const values: Record<string, string> = {};
  const ignored: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    const key = line.slice(0, Math.max(eq, 0)).trim();
    if ((SETTINGS as readonly string[]).includes(key)) values[key] = line.slice(eq + 1).trim();
    // KEEP_AWAKE is for install.sh. BRIDGE_TOR is refused on purpose: a leftover line in a
    // file must not be able to turn Tor off.
    else if (key !== "KEEP_AWAKE") ignored.push(key || line.slice(0, 40));
  }
  return { values, ignored };
}

export function loadSettings(file: string, env: Record<string, string | undefined> = process.env): string[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const { values, ignored } = parseSettings(text);
  for (const [k, v] of Object.entries(values)) if (!env[k] && v) env[k] = v;
  return ignored;
}

/** A number from a setting; anything that isn't a sensible number gives the default. */
export function num(value: string | undefined, fallback: number, min = 1): number {
  const n = Number(value);
  return value !== undefined && value.trim() !== "" && Number.isFinite(n) && n >= min ? n : fallback;
}
