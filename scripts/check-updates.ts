// Compares the pinned versions with the newest releases. Run every week by GitHub Actions
// (.github/workflows/updates.yml), which opens an issue when something is out of date.
//
//   bun run scripts/check-updates.ts            prints a report; exit code 0 = up to date,
//                                               10 = updates available, 1 = check failed
import fs from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dir, "..");
const read = (f: string) => fs.readFileSync(path.join(root, f), "utf8");
const pick = (text: string, re: RegExp, what: string) => {
  const m = re.exec(text);
  if (!m) throw new Error(`Can't find the pinned version of ${what}`);
  return m[1];
};

export function newer(a: string, b: string): boolean {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  }
  return false;
}

async function json(url: string): Promise<any> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}
const npm = async (name: string) => (await json(`https://registry.npmjs.org/${name}/latest`)).version as string;

const pkg = JSON.parse(read("package.json"));
export const CHECKS = [
  {
    name: "Tor",
    pinned: () => pick(read("scripts/fetch-tor.ts"), /VERSION = "([\d.]+)"/, "Tor"),
    latest: async () => (await json("https://aus1.torproject.org/torbrowser/update_3/release/download-macos.json")).version as string,
    how: "`VERSION` and the hashes in `scripts/fetch-tor.ts`",
  },
  {
    name: "SimpleX library",
    pinned: () => pick(read("scripts/fetch-simplex.ts"), /"core-(\d+\.\d+\.\d+)/, "SimpleX"),
    latest: () => npm("simplex-chat"),
    how: "release names and hashes in `scripts/fetch-simplex.ts` (from `dist/release.js` of the npm package `simplex-chat`)",
  },
  {
    name: "Session.js",
    pinned: () => pkg.dependencies["@session.js/client"] as string,
    latest: () => npm("@session.js/client"),
    how: "`package.json`, then `bun install`. `src/session-net.ts` relies on its internals: run the tests",
  },
  {
    name: "Session.js network",
    pinned: () => pkg.dependencies["@session.js/bun-network"] as string,
    latest: () => npm("@session.js/bun-network"),
    how: "`package.json`, then `bun install`. The patch in `patches/` has to be redone",
  },
];

if (import.meta.main) {
  const rows: string[] = [];
  let outdated = 0;
  let failed = 0;
  for (const c of CHECKS) {
    const pinned = c.pinned();
    try {
      const latest = await c.latest();
      if (!/^\d+(\.\d+)+$/.test(latest)) throw new Error("unexpected version format");
      if (newer(latest, pinned)) {
        outdated++;
        rows.push(`| **${c.name}** | ${pinned} | **${latest}** | ${c.how} |`);
      } else rows.push(`| ${c.name} | ${pinned} | up to date | |`);
    } catch (e) {
      failed++;
      rows.push(`| ${c.name} | ${pinned} | check failed: ${e instanceof Error ? e.message : e} | |`);
    }
  }
  console.log(["| Part | Used here | Newest | Where to change it |", "|---|---|---|---|", ...rows].join("\n"));
  process.exit(outdated ? 10 : failed ? 1 : 0);
}
