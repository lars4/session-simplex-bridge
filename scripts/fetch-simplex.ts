// Downloads the official SimpleX library (made for bots) and checks it against pinned
// SHA-256 values.
//
//   bun run scripts/fetch-simplex.ts <destination-dir>
//
// To update: take the release names and hashes from dist/release.js of the npm package
// "simplex-chat" (https://www.npmjs.com/package/simplex-chat).
import fs from "node:fs";
import path from "node:path";

const LIBS = "core-7.2.0.0";
const ADDON = "nodejs-addon-9b0b6a2";
const BASE = "https://github.com/simplex-chat/simplex-chat-libs/releases/download";
const FILES: Record<string, { tag: string; libs: string; addon: string }> = {
  "darwin-x64": {
    tag: "macos-x86_64",
    libs: "579548683d18c87e2dc3716e717bac1cf955b482cc84e6a492c78177a9345706",
    addon: "d2e518f33e82972f7a52443d027f189a5f749155e14bae2c3469c2854857b4ed",
  },
  "darwin-arm64": {
    tag: "macos-aarch64",
    libs: "d2956eef21c7b11b62b4c72c472492a2e1ab022e71894399dd88ad642a39baac",
    addon: "03a54b139bed1f51658c0e976631dc0475e489611c36a953383b1e0ee0e12cf0",
  },
  "linux-x64": {
    tag: "linux-x86_64",
    libs: "7ac21f3102ad8364df2caf60f930aed79bd6ddf595322dcfd25316e8d4fc9aa6",
    addon: "b7424c150c42f392e490c7df695832ce659e0730c4bff09a7926ebf8565d680e",
  },
};

const dest = path.resolve(process.argv[2] ?? "bin/simplex");
const version = `${LIBS} ${ADDON}`;

function fail(msg: string): never {
  console.error(`    ${msg}`);
  process.exit(1);
}

try {
  if (fs.readFileSync(path.join(dest, "VERSION"), "utf8").trim() === version) process.exit(0);
} catch {}

const f = FILES[`${process.platform}-${process.arch}`];
if (!f) fail(`No SimpleX library for ${process.platform}/${process.arch}.`);

async function get(url: string, sha256: string): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) fail(`Download failed (HTTP ${res.status}): ${url}`);
  const data = new Uint8Array(await res.arrayBuffer());
  if (new Bun.CryptoHasher("sha256").update(data).digest("hex") !== sha256) {
    fail("Checksum mismatch. The download was not used.");
  }
  return data;
}

console.log(`    Downloading the SimpleX library (${LIBS}, about 60 MB)`);
const tmp = dest + ".new";
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(tmp, { recursive: true });
try {
  const zip = path.join(tmp, "libs.zip");
  fs.writeFileSync(zip, await get(`${BASE}/${LIBS}/simplex-chat-libs-${f.tag}.zip`, f.libs));
  if (Bun.spawnSync(["unzip", "-q", zip, "-d", tmp]).exitCode !== 0) fail("Could not unpack the library.");
  fs.rmSync(zip);
  fs.writeFileSync(path.join(tmp, "addon.node"), await get(`${BASE}/${ADDON}/simplex-chat-nodejs-${f.tag}.node`, f.addon));
  fs.writeFileSync(path.join(tmp, "VERSION"), version + "\n");
  fs.rmSync(dest, { recursive: true, force: true });
  fs.renameSync(tmp, dest);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
