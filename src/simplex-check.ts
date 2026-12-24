// Does the SimpleX library work on this computer? Opens a throwaway database, sets Tor-only
// mode and stops again. Nothing connects to the internet (the Tor address used is a dead end).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "simplex-check-"));
process.env.BRIDGE_DATA_DIR = dir;
const { ensureDirs } = await import("./config.ts");
const { SimplexClient } = await import("./simplex.ts");
ensureDirs();

const client = new SimplexClient("check", "127.0.0.1:1");
let code = 1;
try {
  const ready = new Promise<boolean>((r) => {
    client.onConnected = () => r(true);
    client.onFatal = () => r(false);
  });
  client.start();
  if (await Promise.race([ready, Bun.sleep(60_000)])) {
    const { networkConfig: n } = await client.cmd("/network");
    const { user } = await client.cmd("/user");
    if (n.socksProxy === "127.0.0.1:1" && n.socksMode === "always" && user.profile.displayName) {
      console.log("    The SimpleX library works here");
      code = 0;
    }
  }
} catch (e) {
  console.error("   ", e instanceof Error ? e.message : e);
}
if (code) console.error("    The SimpleX library does NOT work here");
await client.stop();
fs.rmSync(dir, { recursive: true, force: true });
process.exit(code);
