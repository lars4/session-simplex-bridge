// Runs the official SimpleX library in a process of its own. The bridge starts it and talks
// to it over a private pipe (IPC): there is no network port, and the database key arrives
// through the pipe, not on the command line. As a separate process it can be restarted when
// it gets stuck, which a library inside the bridge couldn't.
//
//   simplex-host.ts --socks 127.0.0.1:9250     (or --direct when Tor is turned off)
import path from "node:path";

export type HostInit = {
  libDir: string;
  dbPath: string;
  dbKey: string;
  filesFolder: string;
  tempFolder: string;
  botName: string;
};
export type ToHost = { init: HostInit } | { id: number; cmd: string } | { stop: true };
export type FromHost =
  | { ready: true }
  | { fatal: string }
  | { id: number; result?: unknown; error?: unknown }
  | { event: unknown };

type Addon = {
  load(libPath: string): void;
  chat_migrate_init(dbPath: string, key: string, confirm: string): Promise<[bigint, string]>;
  chat_send_cmd(ctrl: bigint, cmd: string): Promise<string>;
  chat_recv_msg_wait(ctrl: bigint, waitMicros: number): Promise<string>;
  chat_close_store(ctrl: bigint): Promise<string>;
};

const LIB = process.platform === "darwin" ? "libsimplex.dylib" : "libsimplex.so";
const args = process.argv.slice(2);
const socks = args.includes("--socks") ? args[args.indexOf("--socks") + 1] : undefined;
const send = (m: FromHost) => void process.send?.(m);

let addon: Addon;
let ctrl: bigint | undefined;
let stopping = false;

function die(why: string): never {
  send({ fatal: why });
  process.exit(1);
}

async function command(cmd: string): Promise<{ result?: any; error?: any }> {
  return JSON.parse(await addon.chat_send_cmd(ctrl!, cmd));
}

/** For setup steps: anything but success ends the process. */
async function must(cmd: string): Promise<any> {
  const r = await command(cmd);
  if (!r.result) die(`${cmd.split(" ")[0]} failed: ${JSON.stringify(r.error).slice(0, 300)}`);
  return r.result;
}

async function start(init: HostInit) {
  if (!socks && !args.includes("--direct")) die("neither --socks nor --direct given");
  const module = { exports: {} as Addon };
  process.dlopen(module, path.join(init.libDir, "addon.node"));
  addon = module.exports;
  addon.load(path.join(init.libDir, "libs", LIB));

  const [c, res] = await addon.chat_migrate_init(init.dbPath, init.dbKey, "yesUp");
  if (JSON.parse(res).type !== "ok") die(`the SimpleX database can't be opened: ${res.slice(0, 300)}`);
  ctrl = c;

  const user = await command("/user");
  if (!user.result) {
    if (user.error?.errorType?.type !== "noActiveUser") die(`no SimpleX profile: ${JSON.stringify(user.error).slice(0, 300)}`);
    const profile = {
      displayName: init.botName,
      fullName: "",
      peerType: "bot",
      preferences: { files: { allow: "always" } },
    };
    await must(`/_create user ${JSON.stringify({ profile, pastTimestamp: false, userChatRelay: false, clientService: false })}`);
  }

  // The library doesn't connect anywhere before /_start, so Tor is set first, and read back:
  // if it isn't exactly as asked for, the chat never starts.
  if (socks) {
    const { networkConfig } = await must("/network");
    await must(
      "/_network " +
        JSON.stringify({
          ...networkConfig,
          socksProxy: socks,
          socksMode: "always",
          hostMode: "onionViaSocks",
          smpProxyMode: "unknown",
          smpProxyFallback: "allowProtected",
          // Tor is slower: the same limits the SimpleX command-line program uses with a proxy.
          tcpConnectTimeout: { backgroundTimeout: 67_500_000, interactiveTimeout: 22_500_000 },
          tcpTimeout: { backgroundTimeout: 45_000_000, interactiveTimeout: 15_000_000 },
        }),
    );
    const now = (await must("/network")).networkConfig;
    if (now.socksProxy !== socks || now.socksMode !== "always") die("Tor-only mode could not be set");
  }

  await must(`/_files_folder ${init.filesFolder}`);
  await must(`/_temp_folder ${init.tempFolder}`);
  void receive();
  await must("/_start");
  send({ ready: true });
}

async function receive() {
  while (!stopping) {
    try {
      const raw = await addon.chat_recv_msg_wait(ctrl!, 500_000);
      if (!raw) continue;
      const { result, error } = JSON.parse(raw);
      send({ event: result ?? { type: "chatError", chatError: error } });
    } catch (e) {
      console.error("Receiving from SimpleX failed:", e instanceof Error ? e.message : e);
      await Bun.sleep(1000);
    }
  }
}

async function stop() {
  if (stopping) return;
  stopping = true;
  // A stuck library must not keep the process alive.
  setTimeout(() => process.exit(0), 5000);
  try {
    if (ctrl !== undefined) {
      await command("/_stop");
      await addon.chat_close_store(ctrl);
    }
  } catch {}
  process.exit(0);
}

process.on("message", (m: ToHost) => {
  if ("init" in m) start(m.init).catch((e) => die(e instanceof Error ? e.message : String(e)));
  else if ("stop" in m) void stop();
  else {
    command(m.cmd).then(
      (r) => send({ id: m.id, ...r }),
      (e) => send({ id: m.id, error: { type: "hostError", message: String(e) } }),
    );
  }
});
process.on("disconnect", () => void stop()); // the bridge is gone
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => {}); // Ctrl-C reaches the whole group; the bridge decides
