// Do the SimpleX library and the macOS sandbox work on this computer? Opens a throwaway
// database, inside the sandbox where there is one, sets Tor-only mode and stops again.
// Nothing connects to the internet (the Tor address used is a dead end).
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const SOCKS = { host: "127.0.0.1", port: 1 };
const inside = process.argv.includes("--inside");

if (!inside) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "simplex-check-"));
  process.env.BRIDGE_DATA_DIR = dir;
  const { ensureDirs, config, paths } = await import("./config.ts");
  const { bait, profile, sandboxAvailable, sandboxed } = await import("./sandbox.ts");
  ensureDirs();
  const cmd = [process.execPath, "run", import.meta.path, "--inside"];
  const lock = config.sandbox && sandboxAvailable();
  const trap = await bait();
  const port = String((trap.address() as net.AddressInfo).port);
  const r = Bun.spawnSync(lock ? sandboxed([...cmd, "--sandboxed", port], profile({ socks: SOCKS, proxy: 2 })) : cmd, {
    cwd: path.join(import.meta.dir, ".."),
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env, TMPDIR: paths.simplexTmp, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
  });
  fs.rmSync(dir, { recursive: true, force: true });
  if (r.exitCode !== 0) console.error("    The SimpleX library does NOT work here");
  process.exit(r.exitCode === 0 ? 0 : 1);
}

const { SimplexClient } = await import("./simplex.ts");
const { probe } = await import("./sandbox.ts");
const locked = process.argv.includes("--sandboxed");
let code = 1;
const open = locked ? (await probe(Number(process.argv.at(-1)))).filter((p) => !p.blocked).map((p) => p.name) : [];
if (open.length) console.error(`    The macOS sandbox doesn't block: ${open.join(", ")}`);
else {
  const client = new SimplexClient("check", `${SOCKS.host}:${SOCKS.port}`);
  try {
    const ready = new Promise<boolean>((r) => {
      client.onConnected = () => r(true);
      client.onFatal = () => r(false);
    });
    client.start();
    if (await Promise.race([ready, Bun.sleep(60_000)])) {
      const { networkConfig: n } = await client.cmd("/network");
      const { user } = await client.cmd("/user");
      if (n.socksProxy === `${SOCKS.host}:${SOCKS.port}` && n.socksMode === "always" && user.profile.displayName) code = 0;
    }
  } catch (e) {
    console.error("   ", e instanceof Error ? e.message : e);
  }
  await client.stop();
}
if (code === 0) console.log(`    The SimpleX library works here${locked ? ", locked into the macOS sandbox" : ""}`);
process.exit(code);
