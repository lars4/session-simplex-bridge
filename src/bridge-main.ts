// The bridge itself. Started by the launcher (main.ts), which locks it into a sandbox and
// hands it the keys over a private pipe.
import { Session, Poller, ready } from "@session.js/client";
import { BunNetwork } from "@session.js/bun-network";
import { ensureDirs } from "./config.ts";
import { log, errMsg, shortId } from "./log.ts";
import { store, sessionStorage } from "./store.ts";
import { SimplexClient } from "./simplex.ts";
import { SessionNetwork, useStableTimestamps } from "./session-net.ts";
import { Bridge } from "./bridge.ts";
import { startTorHttpProxy, forceFetchThroughProxy, proxyBypassProblem } from "./tor-proxy.ts";
import { probe } from "./sandbox.ts";
import type { FromBridge, ToBridge } from "./ipc.ts";

type Init = Extract<ToBridge, { init: unknown }>["init"];

/** Logs why, and tells the launcher not to try again. */
function refuse(...why: string[]): never {
  why.forEach((w) => log.error(w));
  process.exit(0);
}

if (!process.send) refuse("Start the bridge with: bun run start");

const tor = { ready: false, status: "", waiters: [] as (() => void)[] };
function setTor(isReady: boolean, status: string) {
  tor.status = status;
  tor.ready = isReady;
  if (isReady) tor.waiters.splice(0).forEach((r) => r());
}

let simplex: SimplexClient | undefined;
let bridge: Bridge | undefined;
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  bridge?.stop();
  if (bridge) store.flush();
  await simplex?.stop();
  if (bridge) store.flush();
  process.exit(0);
}

let gotInit: (i: Init) => void;
const init = new Promise<Init>((r) => (gotInit = r));
process.on("message", (m: ToBridge) => {
  if ("init" in m) {
    setTor(m.init.torReady, m.init.torStatus);
    gotInit(m.init);
  } else if ("tor" in m) setTor(m.tor.ready, m.tor.status);
  else void stop();
});
process.on("disconnect", () => void stop()); // the launcher is gone
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => {}); // Ctrl-C reaches the launcher as well, which stops us in order
process.on("unhandledRejection", (e) => log.error("Unhandled rejection:", errMsg(e)));
process.on("uncaughtException", (e) => {
  log.error("Uncaught exception:", errMsg(e));
  if (bridge) store.flush();
});

const { mnemonic, dbKey, socks, proxyPort, sandboxed, baitPort } = await init;

if (sandboxed) {
  const open = (await probe(baitPort)).filter((p) => !p.blocked).map((p) => p.name);
  if (open.length) {
    refuse(`The macOS sandbox doesn't block: ${open.join(", ")}.`, "The bridge doesn't start like this. SANDBOX=off runs it without the sandbox.");
  }
  process.send!({ locked: true } satisfies FromBridge);
  log.info("Locked into the macOS sandbox");
}

ensureDirs();
try {
  store.load(dbKey);
} catch (e) {
  refuse(errMsg(e), "The bridge doesn't start, so that it can't overwrite this file. Is the Keychain entry still the right one?");
}

// ---- Network: Tor only, unless explicitly turned off ----
let newCircuit: (() => void) | undefined;
if (socks) {
  const problem = proxyBypassProblem();
  if (problem) refuse(problem);
  // Kill switch for the Session side: every fetch() in this process goes through
  // this proxy, which only talks to Tor. Installed before anything touches the network.
  const proxy = await startTorHttpProxy(socks, { isolation: "session-bridge", isReady: () => tor.ready, port: proxyPort });
  forceFetchThroughProxy(proxy.url);
  newCircuit = proxy.newCircuit;
  if (!tor.ready) {
    log.info("Waiting for Tor to connect…");
    await new Promise<void>((r) => tor.waiters.push(r));
  }
}

await ready;
const session = new Session({ storage: sessionStorage, network: new SessionNetwork(new BunNetwork()) });
useStableTimestamps(session);
session.setMnemonic(mnemonic, store.state.sessionDisplayName);
const poller = new Poller({ interval: null }); // the bridge drives polling itself
session.addPoller(poller);
log.info(`Bridge starting. Session ID ${shortId(session.getSessionID())}`);

simplex = new SimplexClient(dbKey, socks && `${socks.host}:${socks.port}`);
bridge = new Bridge(simplex, session, poller, {
  isReady: () => !socks || tor.ready,
  status: () => (socks ? tor.status : "direct (Tor turned off)") + (sandboxed ? ", macOS sandbox 🔒" : ""),
  newCircuit,
  restart: async () => void process.send!({ restartTor: true } satisfies FromBridge),
});
bridge.start();
