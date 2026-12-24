// Downloads the official simplex-chat CLI and checks it against a pinned SHA-256.
//
//   bun run scripts/fetch-simplex.ts <destination-file>
//
// To update: change VERSION and the hashes (shasum -a 256 of the files from
// https://github.com/simplex-chat/simplex-chat/releases/tag/v<VERSION>).
import fs from "node:fs";
import path from "node:path";

const VERSION = "7.1.7";
const ASSETS: Record<string, [name: string, sha256: string]> = {
  "darwin-x64": ["simplex-chat-macos-x86-64", "fb38caef5b28b97bb009eae18d6f39662ce1b89bb86e55f36bf73c1705877c6c"],
  "darwin-arm64": ["simplex-chat-macos-aarch64", "a5f9ba7f97efe6f86aa9c48687a87ba12f0df87ca7f8b588cd7cee11195838ca"],
};

const dest = path.resolve(process.argv[2] ?? "bin/simplex-chat");
const asset = ASSETS[`${process.platform}-${process.arch}`];

function fail(msg: string): never {
  console.error(`    ${msg}`);
  process.exit(1);
}

if (!asset) fail(`No simplex-chat download configured for ${process.platform}/${process.arch}.`);
const [name, expected] = asset;
const url = `https://github.com/simplex-chat/simplex-chat/releases/download/v${VERSION}/${name}`;
console.log(`    Downloading simplex-chat ${VERSION}`);
const res = await fetch(url);
if (!res.ok) fail(`Download failed (HTTP ${res.status}): ${url}`);
const data = new Uint8Array(await res.arrayBuffer());
if (new Bun.CryptoHasher("sha256").update(data).digest("hex") !== expected) {
  fail("Checksum mismatch. The download was not used.");
}
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest + ".download", data, { mode: 0o755 });
fs.renameSync(dest + ".download", dest);
