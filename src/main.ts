// The launcher. It reads the keys, runs Tor, and starts the bridge itself (bridge-main.ts)
// locked into a sandbox. It handles no messages and connects to nothing.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { ensureDirs, paths, config, ignoredSettings } from "./config.ts";
import { log } from "./log.ts";
import { getSecret } from "./secrets.ts";
import { Tor } from "./tor.ts";
import { bait, profile, sandboxAvailable, sandboxed } from "./sandbox.ts";
import type { FromBridge, ToBridge } from "./ipc.ts";

function acquireLock() {
  if (fs.existsSync(paths.lock)) {
    const pid = Number(fs.readFileSync(paths.lock, "utf8"));
    let alive = false;
    try {
      if (pid && pid !== process.pid) {
        process.kill(pid, 0);
        // Make sure the pid wasn't reused by an unrelated process after a crash.
        const ps = Bun.spawnSync(["ps", "-p", String(pid), "-o", "command="], { stdout: "pipe" });
        alive = ps.stdout.toString().includes("main.ts");
      }
    } catch {}
    if (alive) {
      log.error(`Another bridge is already running (pid ${pid}). Exiting.`);
      process.exit(0);
    }
  }
  fs.writeFileSync(paths.lock, String(process.pid), { mode: 0o600 });
}

function releaseLock() {
  try {
    if (Number(fs.readFileSync(paths.lock, "utf8")) === process.pid) fs.rmSync(paths.lock);
  } catch {}
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

ensureDirs();
acquireLock();
if (ignoredSettings.length) log.warn("Ignored unknown lines in settings.env:", ignoredSettings.join(", "));

const mnemonic = getSecret("session-mnemonic");
const dbKey = getSecret("simplex-db-key");
if (!mnemonic || !dbKey) {
  log.error("Not set up yet. Run: bun run setup");
  releaseLock();
  process.exit(0); // exit 0 so launchd doesn't restart in a loop
}

const useSandbox = config.sandbox && process.platform === "darwin";
if (useSandbox && !sandboxAvailable()) {
  log.error("This macOS has no sandbox-exec. The bridge doesn't start without it, unless you set SANDBOX=off.");
  releaseLock();
  process.exit(0);
}
if (!useSandbox && process.platform === "darwin") log.warn("The sandbox is turned off (SANDBOX=off).");

let tor: Tor | undefined;
if (config.tor) {
  tor = new Tor();
  tor.start();
  const progress = setInterval(() => {
    if (!tor!.ready) log.info(tor!.status());
  }, 30_000);
  void tor.whenReady().then(() => clearInterval(progress));
} else {
  log.warn("Tor is turned off (BRIDGE_TOR=off): connecting directly, your IP is visible.");
}

const proxyPort = await freePort();
const trap = useSandbox ? await bait() : undefined;
const command = [process.execPath, "run", path.join(import.meta.dir, "bridge-main.ts")];
// Only what the bridge needs. Bun would skip Tor for hosts in NO_PROXY, so that stays out too.
const env: Record<string, string | undefined> = { ...process.env, TMPDIR: paths.simplexTmp, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
for (const name of ["NO_PROXY", "no_proxy", "HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "BUN_OPTIONS"]) delete env[name];

const bridge = Bun.spawn(useSandbox ? sandboxed(command, profile({ socks: tor?.socks, proxy: proxyPort })) : command, {
  cwd: path.join(import.meta.dir, ".."),
  stdin: "ignore",
  stdout: "inherit",
  stderr: "inherit",
  serialization: "json",
  env,
  ipc: (m) => {
    if ("locked" in (m as FromBridge)) trap?.close();
    else if ("restartTor" in (m as FromBridge)) void tor?.restart();
  },
});
const send = (m: ToBridge) => {
  try {
    bridge.send(m);
  } catch {}
};
send({
  init: {
    mnemonic,
    dbKey,
    socks: tor?.socks,
    proxyPort,
    sandboxed: useSandbox,
    baitPort: trap ? (trap.address() as net.AddressInfo).port : 0,
    torReady: tor?.ready ?? true,
    torStatus: tor?.status() ?? "",
  },
});
let last = "";
setInterval(() => {
  if (!tor) return;
  const status = tor.status();
  if (status !== last) send({ tor: { ready: tor.ready, status } });
  last = status;
}, 250);

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info(`Stopping (${signal})`);
  send({ stop: true });
  await Promise.race([bridge.exited, Bun.sleep(11_000)]);
  if (bridge.exitCode === null) bridge.kill("SIGKILL");
  await tor?.stop();
  releaseLock();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

const code = await bridge.exited;
if (!stopping) {
  // 0: the bridge doesn't want to be restarted (it said why). Anything else: launchd restarts us.
  if (code !== 0) log.error(`The bridge stopped unexpectedly (code ${code})`);
  await tor?.stop();
  releaseLock();
  process.exit(code === 0 ? 0 : 1);
}
