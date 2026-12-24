// Which Session IDs does one Tor circuit get to see? The real Session.js and the real Tor
// proxy, talking to a fake Tor that ends in a fake Session node.
import fs from "node:fs";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { Session, Poller, ready } from "@session.js/client";
import { BunNetwork } from "@session.js/bun-network";
import { encode } from "@session.js/mnemonic";
import { generateSeedHex } from "@session.js/keypair";
import { startTorHttpProxy, forceFetchThroughProxy } from "../src/tor-proxy.ts";
import { SessionNetwork } from "../src/session-net.ts";
import { ok, done } from "./util.ts";

const dir = process.env.BRIDGE_DATA_DIR!;
const key = path.join(dir, "k.pem"), cert = path.join(dir, "c.pem");
Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=node"], { stderr: "ignore" });

const listen = (s: net.Server) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as net.AddressInfo).port)));
// The node (or a malicious Tor exit) sees the request body. Map its connection to the circuit.
const circuitOf = new Map<number, string>();
const seen: { circuit: string; ids: string[]; what: string }[] = [];
const answer = (req: http.IncomingMessage, res: http.ServerResponse) => {
  let body = Buffer.alloc(0);
  req.on("data", (d) => (body = Buffer.concat([body, d])));
  req.on("end", () => {
    const circuit = circuitOf.get(req.socket.remotePort!) ?? "?";
    if (req.url!.startsWith("/file")) {
      seen.push({ circuit, ids: [], what: "file" });
      return res.end(JSON.stringify({ id: 1 }));
    }
    const reqs = JSON.parse(body.toString()).params.requests;
    seen.push({ circuit, ids: reqs.map((r: any) => r.params.pubkey), what: reqs[0].method });
    res.end(JSON.stringify({ results: reqs.map((r: any) => ({ code: 200, body: r.method === "get_swarm" ? { snodes: [{ ip: "10.0.0.1", port: "443" }] } : r.method === "store" ? { hash: "h" } : { messages: [] } })) }));
  });
};
const nodePort = await listen(https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, answer) as any);
const filePort = await listen(http.createServer(answer) as any);
const tor = net.createServer((c) => {
  let stage = 0, user = "";
  c.on("error", () => {});
  const onData = (d: Buffer) => {
    if (stage === 0) { c.write(Buffer.from([5, 2])); stage = 1; }
    else if (stage === 1) { user = d.subarray(2, 2 + d[1]).toString(); c.write(Buffer.from([1, 0])); stage = 2; }
    else {
      c.removeListener("data", onData);
      const port = d.readUInt16BE(d.length - 2);
      const up = net.connect(port === 80 ? filePort : nodePort, "127.0.0.1", () => {
        circuitOf.set(up.localPort!, user);
        c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        c.pipe(up); up.pipe(c);
      });
      up.on("error", () => c.destroy());
    }
  };
  c.on("data", onData);
});
const torPort = await listen(tor);
const proxy = await startTorHttpProxy({ host: "127.0.0.1", port: torPort }, { isolation: "bridge", isReady: () => true });
forceFetchThroughProxy(proxy.url);

await ready;
const other = () => { const s = new Session({ network: { onRequest: async () => ({}) } as any }); s.setMnemonic(encode(generateSeedHex())); return s.getSessionID(); };
const anna = other(), ben = other();
const session: any = new Session({ network: new SessionNetwork(new BunNetwork()) as any });
session.setMnemonic(encode(generateSeedHex()));
const me = session.getSessionID();
session.snodes = [{ public_ip: "10.0.0.1", storage_port: 443 }];
const poller = new Poller({ interval: null });
session.addPoller(poller);

await poller.poll();
await session.sendMessage({ to: anna, text: "hi" });
await session.sendMessage({ to: ben, text: "hi", attachments: [new File(["x"], "x.txt"), new File(["y"], "y.txt")] });
await session.markMessagesAsRead({ from: anna, messagesTimestamps: [1] });
await poller.poll();

const idsPer = new Map<string, Set<string>>();
for (const s of seen) idsPer.set(s.circuit, new Set([...(idsPer.get(s.circuit) ?? []), ...s.ids]));
const all = [me, anna, ben];
ok(all.every((id) => seen.some((s) => s.ids.includes(id))) && !idsPer.has("?"), `the test sees all three IDs, in ${seen.length} requests`);
ok([...idsPer.values()].every((ids) => ids.size <= 1), "no circuit ever sees more than one Session ID");
const files = seen.filter((s) => s.what === "file").map((s) => s.circuit);
ok(files.length === 2 && new Set(files).size === 2 && files.every((f) => idsPer.get(f)!.size === 0), "each file goes over a circuit of its own, without any ID");
ok(![...idsPer.keys()].some((k) => all.some((id) => k.includes(id.slice(2, 12)))), "circuit names don't contain the IDs");
const before = new Set(idsPer.keys());
seen.length = 0;
proxy.newCircuit();
await poller.poll();
ok(seen.length > 0 && seen.every((s) => !before.has(s.circuit)), "newCircuit() also applies to connections that were kept open");
process.exitCode ||= 0;
done();
