// The bridge with the real Session.js library on top of a fake network: what does a contact
// actually receive when things fail halfway? One test per bug fixed in 0.4.0.
import { Session, Poller, ready } from "@session.js/client";
import { SessionFetchError, SessionFetchErrorCode } from "@session.js/errors";
import { encode } from "@session.js/mnemonic";
import { generateSeedHex } from "@session.js/keypair";
import { extractContent, decodeMessage, decryptMessage } from "../node_modules/@session.js/client/dist/crypto/message-decrypt.js";
import { SignalService } from "@session.js/types/signal-bindings";
import { ensureDirs, config } from "../src/config.ts";
import { store } from "../src/store.ts";
import { Bridge } from "../src/bridge.ts";
import { SimplexCommandError } from "../src/simplex.ts";
import { SessionNetwork, useStableTimestamps } from "../src/session-net.ts";
import { ok, sleep, done } from "./util.ts";

ensureDirs();
store.load("test key");
await ready;

// Contacts with real keys, so the test can decrypt what they receive.
const person = () => {
  const s = new Session({ network: { onRequest: async () => ({}) } as any });
  s.setMnemonic(encode(generateSeedHex()));
  return { id: s.getSessionID(), keys: s.getKeys()! };
};
const anna = person(), ben = person();
const fail = (code: any, message: string) => new SessionFetchError({ code, message });

let me = "";
let failOwnCopy = 0, failContact = 0, storeDelay = 0;
let nodes = [1, 2, 3];
const node = (i: number) => ({ ip: `10.0.0.${i}`, port: "1", pubkey_ed25519: "x", pubkey_x25519: "x" });
const stored: { to: string; data: string }[] = [];
const net = {
  async onRequest(type: string, body: any): Promise<any> {
    if (type === "/get_snodes") return { snodes: [{ public_ip: "1.1.1.1", storage_port: 1 }] };
    if (type === "/get_swarms") return { swarms: nodes.map(node) };
    if (type === "/upload_attachment") return { id: 1, url: "http://x/file/1" };
    if (type === "/poll") {
      if (!nodes.some((i) => node(i).ip === body.swarm.ip)) throw fail(SessionFetchErrorCode.RetryWithOtherNode421Error, "421 handled");
      return { messages: body.namespaces.map((n: any) => ({ namespace: n.namespace, messages: [] })) };
    }
    if (type === "/store") {
      if (body.destination === me) {
        if (failOwnCopy > 0 && failOwnCopy--) throw fail(SessionFetchErrorCode.FetchFailed, "own node unreachable");
      } else {
        if (failContact > 0 && failContact--) throw fail(SessionFetchErrorCode.FetchFailed, "contact node unreachable");
        if (storeDelay) await sleep(storeDelay);
      }
      stored.push({ to: body.destination, data: body.data64 });
      return { hash: "h" + stored.length };
    }
    throw new Error("unexpected " + type);
  },
};
const received = (p: typeof anna) =>
  stored.filter((s) => s.to === p.id).map((s) => {
    const env = decodeMessage(extractContent(s.data)!, undefined as any)!;
    const c = SignalService.Content.decode(new Uint8Array(decryptMessage([p.keys] as any, env as any)));
    return { text: c.dataMessage?.body, at: Number(c.dataMessage?.timestamp), quote: c.dataMessage?.quote, receipt: !!c.receiptMessage, voice: !!c.dataMessage?.attachments?.length };
  }).filter((m) => !m.receipt);

const session = new Session({ network: new SessionNetwork(net, [100, 100]) as any });
useStableTimestamps(session);
session.setMnemonic(encode(generateSeedHex()), "Bridge");
me = session.getSessionID();
const poller = new Poller({ interval: null });
session.addPoller(poller);

const shown: { text: string; itemId: number; filePath?: string }[] = [];
let nextItem = 1000;
let refuse = (_: any) => false;
const simplex: any = {
  connected: true, start() {}, activeUserId: async () => 1, react: async () => {}, receiveFile: async () => {},
  async sendToContact(_: number, m: any) {
    if (refuse(m)) throw new SimplexCommandError("/_send x", { type: "chatCmdError", chatError: { type: "errorStore", storeError: { type: "largeMsg" } } });
    shown.push({ ...m, itemId: ++nextItem });
    return { itemId: nextItem };
  },
};
store.state.owner = { contactId: 7, pairedAt: 1 };
store.state.contacts = { [anna.id]: { alias: "anna", firstSeen: 1, lastSeen: 1 }, [ben.id]: { alias: "ben", firstSeen: 1, lastSeen: 1 } };
store.state.active = anna.id;
const bridge: any = new Bridge(simplex, session, poller);
const pollLoop = bridge.pollLoop.bind(bridge);
bridge.pollLoop = async () => {}; // started by the last test
bridge.start();
const write = (itemId: number, text: string, quotedItem?: any, extra: any = {}) =>
  simplex.onEvent({ type: "newChatItems", chatItems: [{ chatInfo: { type: "direct", contact: { contactId: 7 } }, chatItem: { chatDir: { type: "directRcv" }, meta: { itemId }, content: { type: "rcvMsgContent", msgContent: { type: "text", text } }, quotedItem, ...extra } }] });
const retryNow = async () => { for (const i of store.state.toSession) i.nextAt = 0; await bridge.pumpToSession(); };
const fromSession = (from: string, text: string, timestamp: number, extra: any = {}) =>
  bridge.onSessionMessage({ id: "m" + timestamp, type: "private", from, text, attachments: [], timestamp, author: {}, ...extra });
await sleep(100);

// 1. The copy for our own account fails: the contact still gets the message exactly once.
stored.length = 0; failOwnCopy = 2;
write(1, "hello"); await sleep(100);
ok(store.state.toSession.length === 0, "own copy fails → the reply still counts as delivered");
await retryNow(); await sleep(400);
ok(received(anna).length === 1, `own copy fails → contact receives it once (${received(anna).length})`);
ok(stored.some((s) => s.to === me), "the own copy is delivered later in the background");

// 2. An attempt outlasts the time limit but gets through: no second copy.
stored.length = 0; storeDelay = 300; config.sendTimeoutMs = 100;
write(2, "slow"); await sleep(200);
ok(store.state.toSession.length === 1, "slow send: given up on for now");
await sleep(300); storeDelay = 0; config.sendTimeoutMs = 5000;
await retryNow(); await sleep(50);
ok(received(anna).length === 1 && store.state.toSession.length === 0, `slow send that did arrive isn't sent again (${received(anna).length})`);

// 2b. If a repeat can't be avoided (the answer got lost), it carries the same time.
stored.length = 0;
const realStore = net.onRequest;
let loseAnswer = 1;
net.onRequest = async (t, b) => { const r = await realStore(t, b); if (t === "/store" && b.destination !== me && loseAnswer-- > 0) throw fail(SessionFetchErrorCode.FetchFailed, "answer lost"); return r; };
write(3, "answer lost"); await sleep(60); await sleep(20); await retryNow(); await sleep(60);
net.onRequest = realStore;
const twice = received(anna);
ok(twice.length === 2 && twice[0].at === twice[1].at, "unavoidable repeat has the same timestamp, so Session apps can recognise it");

// 3. Quoting something unknown must not go to the current chat.
stored.length = 0; const n3 = shown.length;
write(4, "secret for ben", { itemId: 55, content: { type: "text", text: "*Ben* · ben\nold" } }); await sleep(100);
ok(received(anna).length === 0 && received(ben).length === 0, "unknown quote → sent to nobody");
ok(shown.slice(n3).some((s) => s.text.startsWith("⚠️ Not sent")), "unknown quote → you are told");
write(5, "secret too", { content: { type: "text", text: "x" } }); await sleep(100);
ok(received(anna).length === 0, "quote without an id → sent to nobody");

// 3b. Quoting a forwarded message: right person, and the quote holds only their words.
stored.length = 0;
fromSession(ben.id, "line one\nline two", 7000, { replyToMessage: { text: "before" } }); await sleep(60);
const f = shown.at(-1)!;
ok(!JSON.stringify(store.state.refs).includes("line one"), "message text isn't kept in the state file");
write(6, "hi ben", { itemId: f.itemId, content: { type: "text", text: f.text } }); await sleep(100);
ok(received(ben)[0]?.text === "hi ben" && received(ben)[0].quote?.text === "line one\nline two" && Number(received(ben)[0].quote?.id) === 7000, "quote reply reaches Ben with his exact words quoted");
// ...and quoting your own earlier message goes to the same person again.
write(7, "/to anna"); await sleep(50);
write(8, "one more thing", { itemId: 6, content: { type: "text", text: "hi ben" } }); await sleep(100);
ok(received(ben).at(-1)?.text === "one more thing" && received(ben).at(-1)?.quote?.author === me, "quoting your own message → same person as before");

// 4. Order is kept per contact, and one contact's trouble doesn't delay the others.
write(9, "/to anna"); await sleep(50); stored.length = 0; failContact = 1;
write(10, "first"); await sleep(60); write(11, "second"); write(12, "/to ben hello ben"); await sleep(100);
ok(received(ben).length === 1 && received(anna).length === 0, "other contacts aren't held up");
await retryNow(); await sleep(60);
ok(received(anna).map((m) => m.text).join() === "first,second", "replies arrive in order: " + received(anna).map((m) => m.text).join());

// 5. Voice message plus text: the voice part isn't repeated when the text part fails.
stored.length = 0;
const voice = config.dataDir + "/v.m4a"; await Bun.write(voice, "audio");
const os = session.sendMessage; let failText = 1;
session.sendMessage = (async (a: any) => { if (a.text && failText-- > 0) throw new Error("net"); return os(a); }) as any;
bridge.enqueueToSession({ ownerItemId: 13, to: anna.id, text: "caption", voice: true, files: [{ path: voice, name: "v.m4a", contentType: "audio/mp4" }] });
await sleep(80); await retryNow(); await sleep(60); session.sendMessage = os;
ok(received(anna).filter((m) => m.voice).length === 1 && received(anna).filter((m) => m.text === "caption").length === 1, "voice + text: each part arrives once");

// 6. A message SimpleX refuses doesn't block the rest.
refuse = (m) => /poison/.test(m.text); const n6 = shown.length;
fromSession(ben.id, "poison", 8000); fromSession(anna.id, "normal", 8001);
for (let i = 0; i < 4; i++) { await sleep(30); await bridge.pumpToSimplex(); }
const after = shown.slice(n6).map((s) => s.text);
ok(after.some((t) => t.startsWith("⚠️ A message from ben")) && after.some((t) => t.endsWith("normal")) && !store.state.toSimplex.length, "refused message is skipped with a notice, the next one arrives");
// But if SimpleX refuses everything (the connection to you is the problem), nothing is dropped.
refuse = () => true; fromSession(ben.id, "keep me", 8002);
for (let i = 0; i < 6; i++) { await sleep(20); await bridge.pumpToSimplex(); }
ok(store.state.toSimplex.length === 1, "SimpleX refuses everything → message is kept");
refuse = () => false; await bridge.pumpToSimplex();
ok(shown.at(-1)!.text.endsWith("keep me") && !store.state.toSimplex.length, "…and delivered later");

// 6b. Long messages are split, with nothing lost, and a retry doesn't repeat pieces.
const long = Array.from({ length: 6000 }, (_, i) => `wört${i}`).join(" ") + "\n🎉".repeat(500);
const n7 = shown.length; let calls = 0;
refuse = () => ++calls === 2; // the second piece fails once
fromSession(ben.id, long, 9000); await sleep(60); await bridge.pumpToSimplex(); refuse = () => false;
const pieces = shown.slice(n7).map((s) => s.text);
ok(pieces.length > 2 && pieces.every((p) => Buffer.byteLength(JSON.stringify(p)) < 15000), `long message split into ${pieces.length} pieces below the limit`);
ok(pieces.map((p) => p.slice(p.indexOf("\n") + 1)).join("") === long, "the pieces add up to the original text");

// 7. Session moves our account to other nodes: polling recovers without a restart.
await poller.poll();
nodes = [7, 8, 9]; config.pollIntervalMs = 50; bridge.lastPollOk = 0;
void pollLoop();
for (let i = 0; i < 100 && !bridge.lastPollOk; i++) await sleep(100);
ok(bridge.lastPollOk > 0, "polling recovers after the account moved to other nodes");
bridge.stop();
done();
