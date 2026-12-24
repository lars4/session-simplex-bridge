// The real thing: launcher, sandbox (on macOS), bridge and, if it is installed, the SimpleX
// library, with a fake Tor that accepts connections and never answers.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { encode } from "@session.js/mnemonic";
import { generateSeedHex } from "@session.js/keypair";
import { bait, probe, profile, sandboxAvailable, sandboxed } from "../src/sandbox.ts";
import { ok, sleep, done } from "./util.ts";

const root = path.join(import.meta.dir, "..");
const dir = process.env.BRIDGE_DATA_DIR!;
const hasLibrary = fs.existsSync(path.join(root, "bin/simplex/addon.node"));
const mac = process.platform === "darwin";

const tor = net.createServer((c) => c.on("error", () => {}));
const port = await new Promise<number>((r) => tor.listen(0, "127.0.0.1", () => r((tor.address() as net.AddressInfo).port)));
const alive = path.join(dir, "..", `alive-${process.pid}`);
fs.writeFileSync(path.join(dir, "secrets.json"), JSON.stringify({ "session-mnemonic": encode(generateSeedHex()), "simplex-db-key": "test-key-0123456789" }));
fs.writeFileSync(path.join(dir, "settings.env"), `ALIVE_FILE=${alive}\n`);
const env = { ...process.env, BRIDGE_TOR: "on", TOR_SOCKS: `127.0.0.1:${port}` } as Record<string, string>;
const run = () => Bun.spawn([process.execPath, "run", "src/main.ts"], { cwd: root, env, stdout: Bun.file(path.join(dir, "log")), stderr: Bun.file(path.join(dir, "log2")) });
const log = () => ["log", "log2"].map((f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8") : "")).join("");
const until = async (f: () => boolean, s = 40) => {
  for (let i = 0; i < s * 10 && !f(); i++) await sleep(100);
  return f();
};

// Only what this test starts: the real bridge may be running on this computer, too.
const running = () => Bun.spawnSync(["pgrep", "-f", "bridge-main.ts|simplex-host.ts"]).stdout.toString().trim().split("\n").filter(Boolean);
const before = running();
const ours = () => running().filter((pid) => !before.includes(pid));

let p = run();
const up = await until(() => log().includes("Bridge starting") && (!hasLibrary || log().includes("SimpleX is ready")));
ok(up, `starts${hasLibrary ? ", with the SimpleX library" : ""}`);
if (!up) console.log(log());
if (mac) ok(log().includes("Locked into the macOS sandbox"), "inside the macOS sandbox");
ok(await until(() => fs.existsSync(alive) && fs.readFileSync(alive, "utf8") === "ok\n", 5), "may write its sign of life");
ok(await until(() => fs.existsSync(path.join(dir, "state.enc")), 5), "and its own state");
if (hasLibrary) {
  const v = Bun.spawnSync([process.execPath, "run", "src/verify.ts", "--offline"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  ok(v.exitCode === 0, "verify is happy");
  console.log(v.stdout.toString() + v.stderr.toString());
  if (mac) ok((v.stdout.toString().match(/is locked into the macOS sandbox/g) ?? []).length === 2, "macOS confirms the sandbox for the bridge and for SimpleX");
}
p.kill("SIGTERM");
ok((await Promise.race([p.exited, sleep(20_000)])) === 0, "stops cleanly");
ok(!ours().length, "leaves no process behind");

// Killed the hard way: the rest must not live on.
p = run();
await until(() => log().includes("Bridge starting"));
p.kill("SIGKILL");
ok(await until(() => !ours().length, 15), "if the launcher is killed, the others stop, too");
fs.rmSync(alive, { force: true });

const text = profile({ socks: { host: "127.0.0.1", port: 9250 }, proxy: 4000 });
ok(text.includes('(remote ip "localhost:9250")') && !text.includes('"*:'), "profile: only Tor's port on this computer");

// The check at the start is worth nothing if it is happy without a sandbox.
const trap = await bait();
const free = await probe((trap.address() as net.AddressInfo).port);
trap.close();
ok(free.length === 4 && free.every((x) => !x.blocked), `without a sandbox the bridge's own check raises the alarm (${free.filter((x) => !x.blocked).map((x) => x.name).join(", ")})`);

if (mac) {
  // What code that has taken over the bridge could try. Each line must fail.
  ok(sandboxAvailable(), "sandbox-exec exists");
  const evil = path.join(dir, "evil.ts");
  const other = net.createServer((c) => c.end("hi"));
  const otherPort = await new Promise<number>((r) => other.listen(0, "127.0.0.1", () => r((other.address() as net.AddressInfo).port)));
  fs.writeFileSync(evil, `
    import fs from "node:fs"; import net from "node:net"; import dns from "node:dns/promises"; import os from "node:os";
    const home = os.homedir(), out = {};
    const t = async (n, f) => { try { await f(); out[n] = "WORKED"; } catch (e) { out[n] = e.code ?? e.message; } };
    const tcp = (h, p) => new Promise((r, j) => { const s = net.connect(p, h, () => { s.destroy(); r(); }); s.on("error", j); s.setTimeout(4000, () => { s.destroy(); j(new Error("timeout")); }); });
    const sh = (...c) => { const r = Bun.spawnSync(c); if (r.exitCode !== 0) throw new Error("exit " + r.exitCode); };
    await t("internet", () => tcp("1.1.1.1", 443));
    await t("internet by fetch", () => fetch("https://example.com", { signal: AbortSignal.timeout(4000) }));
    await t("dns", async () => { await dns.lookup("example.com"); });
    await t("other local port", () => tcp("127.0.0.1", ${otherPort}));
    await t("open a port", () => new Promise((r, j) => { const s = net.createServer().on("error", j).listen(${otherPort + 1}, "127.0.0.1", r); }));
    await t("home folder", () => fs.readdirSync(home));
    await t("ssh keys", () => fs.readdirSync(home + "/.ssh"));
    await t("write to home", () => fs.writeFileSync(home + "/evil", ""));
    await t("autostart", () => fs.writeFileSync(home + "/Library/LaunchAgents/evil.plist", ""));
    await t("change its own code", () => fs.writeFileSync(${JSON.stringify(path.join(root, "src/evil.ts"))}, ""));
    await t("change its settings", () => fs.appendFileSync(${JSON.stringify(path.join(dir, "settings.env"))}, "SANDBOX=off"));
    await t("replace its settings", () => fs.renameSync(${JSON.stringify(evil)}, ${JSON.stringify(path.join(dir, "settings.env"))}));
    await t("shell", () => sh("/bin/sh", "-c", "true"));
    await t("keychain", () => sh("/usr/bin/security", "list-keychains"));
    await t("curl", () => sh("/usr/bin/curl", "-m", "4", "https://example.com"));
    await t("kill others", () => process.kill(${process.pid}, "SIGWINCH"));
    await t("tor port", () => tcp("127.0.0.1", ${port}));
    await t("own folder", () => fs.writeFileSync(${JSON.stringify(path.join(dir, "fine"))}, ""));
    console.log(JSON.stringify(out)); process.exit();`);
  const r = Bun.spawnSync(sandboxed([process.execPath, "run", evil], profile({ socks: { host: "127.0.0.1", port }, proxy: 4000 })), { cwd: root, env: { ...env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", TMPDIR: dir }, stdout: "pipe", stderr: "pipe" });
  let out: Record<string, string> = {};
  try {
    out = JSON.parse(r.stdout.toString());
  } catch {
    console.log(r.stdout.toString(), r.stderr.toString());
  }
  ok(Object.keys(out).length === 18, "break-out attempts ran");
  for (const [name, result] of Object.entries(out)) {
    const allowed = name === "tor port" || name === "own folder";
    ok(allowed === (result === "WORKED"), `${allowed ? "allowed" : "blocked"}: ${name} (${result})`);
  }
  other.close();
}
done();
