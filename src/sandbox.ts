import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { config, paths, ROOT } from "./config.ts";

// Locks the bridge and SimpleX into a macOS sandbox. The system itself, not our code, then
// makes sure that they
//   - connect to nothing but Tor's port on this computer (no internet, no DNS),
//   - see nothing of your home folder except their own files,
//   - write nowhere except the bridge's data folder and log,
//   - can't start other programs or talk to other apps and system services (Keychain,
//     clipboard, ...).
// Tor runs outside of it. A process can't leave its sandbox, and its children are in it too.

const EXEC = "/usr/bin/sandbox-exec";

export function sandboxAvailable(): boolean {
  return process.platform === "darwin" && fs.existsSync(EXEC);
}

/** Text for a sandbox profile, quoted. */
const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
/** The sandbox compares real paths, e.g. /private/var instead of /var. */
function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    const dir = path.dirname(p);
    return dir === p ? p : path.join(real(dir), path.basename(p));
  }
}

export function profile(ports: { socks?: { host: string; port: number }; proxy: number }): string {
  const home = real(os.homedir());
  const data = real(config.dataDir);
  const bun = real(process.execPath);
  const readable = [data, real(ROOT)];
  const writable = [paths.log, paths.log + ".1", ...(config.aliveFile ? [config.aliveFile] : [])].map(real);
  const loopback = ports.socks && /^(127\.0\.0\.1|localhost|::1)$/.test(ports.socks.host);
  // Profiles only know "localhost" and "any computer". Without Tor there is no such limit.
  const out = !ports.socks
    ? ["(allow network*)", "(allow mach-lookup (global-name \"com.apple.dnssd.service\"))"]
    : [`(allow network-outbound (remote ip "${loopback ? "localhost" : "*"}:${ports.socks.port}"))`];
  // Folders above the ones we may read: their names, not their contents.
  const parents = new Set<string>();
  for (const p of [...readable, ...writable, bun]) for (let d = path.dirname(p); d !== "/"; d = path.dirname(d)) parents.add(d);

  // The last matching rule counts.
  return `(version 1)
(allow default)

(deny network*)
(allow network-outbound (remote ip "localhost:${ports.proxy}"))
(allow network-bind network-inbound (local ip "localhost:${ports.proxy}"))
(deny mach-lookup)
${out.join("\n")}

(deny file-read* (subpath ${q(home)}))
(deny file-read* (subpath "/Volumes"))
(allow file-read-metadata ${[...parents].map((p) => `(literal ${q(p)})`).join(" ")})
(allow file-read* ${readable.map((p) => `(subpath ${q(p)})`).join(" ")} (literal ${q(bun)}) ${writable.map((p) => `(literal ${q(p)})`).join(" ")})

(deny file-write*)
(allow file-write* (subpath ${q(data)}) (literal "/dev/null") (literal "/dev/tty") ${writable.map((p) => `(literal ${q(p)})`).join(" ")})
; The rules for the next start and Tor's own files are none of the bridge's business.
(deny file-write* (literal ${q(path.join(data, "settings.env"))}) (literal ${q(real(paths.lock))}))
(deny file-read* file-write* (subpath ${q(path.join(data, "tor"))}))

(deny process-exec*)
(allow process-exec* (literal ${q(bun)}))
(deny appleevent-send)
(deny job-creation)
(deny signal)
(allow signal (target same-sandbox))
(deny process-info* (target others))
`;
}

/** The command that starts `cmd` inside the sandbox. */
export function sandboxed(cmd: string[], text: string): string[] {
  return [EXEC, "-p", text, ...cmd];
}

/** Asks macOS whether another process is in a sandbox. undefined = can't tell. */
export async function isSandboxed(pid: number): Promise<boolean | undefined> {
  if (process.platform !== "darwin") return undefined;
  try {
    const { dlopen, ptr, FFIType } = await import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.B.dylib", {
      sandbox_check: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    });
    // null operation: "is it in any sandbox at all?"
    const any = lib.symbols.sandbox_check(pid, null, 0);
    // and is it one that keeps it off the network?
    const net_ = lib.symbols.sandbox_check(pid, ptr(Buffer.from("network-outbound\0")), 0);
    return any === 1 && net_ === 1;
  } catch {
    return undefined;
  }
}

export type Probe = { name: string; blocked: boolean };

/** Opens a port that the sandbox must keep the bridge away from (see probe). */
export function bait(): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const s = net.createServer((c) => c.destroy());
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
}

/** Tries what must not work. Run inside the sandbox. `baitPort` is open, so without a sandbox connecting works. */
export async function probe(baitPort: number): Promise<Probe[]> {
  const connects = (port: number) =>
    new Promise<boolean>((resolve) => {
      const s = net.connect(port, "127.0.0.1");
      const end = (worked: boolean) => {
        s.destroy();
        resolve(worked);
      };
      s.setTimeout(3000, () => end(false));
      s.once("connect", () => end(true));
      s.once("error", () => end(false));
    });
  const denied = (f: () => unknown) => {
    try {
      f();
      return false;
    } catch (e) {
      return ["EPERM", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "");
    }
  };
  const outside = path.join(os.homedir(), `.bridge-sandbox-test-${process.pid}`);
  const write = denied(() => fs.writeFileSync(outside, ""));
  if (!write) fs.rmSync(outside, { force: true });
  return [
    { name: "other connections", blocked: !(await connects(baitPort)) },
    { name: "your home folder", blocked: denied(() => fs.readdirSync(os.homedir())) },
    { name: "writing outside its folder", blocked: write },
    {
      name: "starting programs",
      blocked: denied(() => {
        const r = Bun.spawnSync(["/usr/bin/true"]);
        if (r.exitCode !== 0) throw Object.assign(new Error("blocked"), { code: "EPERM" });
      }),
    },
  ];
}
