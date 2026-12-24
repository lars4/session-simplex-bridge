// Blocking, files from new senders, and how long things are kept.
import fs from "node:fs";
import { ok, sleep, done } from "./util.ts";
import { FakeSession, FakePoller } from "./fakes.ts";
import { ensureDirs, paths, config } from "../src/config.ts";
import { store } from "../src/store.ts";
import { Bridge } from "../src/bridge.ts";
import { open, stateKey } from "../src/seal.ts";

ensureDirs();
const ANNA = "05" + "a1".repeat(32), EVE = "05" + "e5".repeat(32), OLD = "05" + "0d".repeat(32);

// Upgrade from 0.4.0: existing contacts keep getting their files.
fs.writeFileSync(paths.oldState, JSON.stringify({ version: 1, sessionjs: {}, contacts: { [OLD]: { alias: "old", firstSeen: 1, lastSeen: 1 } }, active: OLD, refs: {}, toSimplex: [], toSession: [], pendingOwnerFiles: {}, sentFiles: {}, unread: {}, owner: { contactId: 7, pairedAt: 1 } }));
store.load("test key");
ok(store.state.contacts[OLD].known && store.state.version === 2, "upgrade: people you already know stay known");

const shown: any[] = [];
let item = 100;
let limit: number[] = [];
const simplex: any = {
  connected: true, start() {}, activeUserId: async () => 1, react: async () => {},
  setHistoryLimit: async (_: number, d: number) => void limit.push(d),
  allowFullDelete: async () => {},
  sendToContact: async (_: number, m: any) => { shown.push({ ...m, itemId: ++item }); return { itemId: item }; },
};
const session: any = new FakeSession();
let downloads = 0;
const getFile = session.getFile;
session.getFile = async (a: any) => { downloads++; return getFile.call(session, a); };
const bridge: any = new Bridge(simplex, session, new FakePoller() as any);
bridge.start();
await simplex.onConnected(); await sleep(30);
ok(limit.join() === "30", "SimpleX is told to delete history after 30 days");

const from = async (id: string, text: string | undefined, ts: number, files: any[] = [], name = "") => {
  session.emit("message", { id: "m" + ts, type: "private", from: id, author: { displayName: name }, text, attachments: files, timestamp: ts });
  await sleep(500);
};
const say = async (itemId: number, text: string, quoted?: number) => {
  simplex.onEvent({ type: "newChatItems", chatItems: [{ chatInfo: { type: "direct", contact: { contactId: 7 } }, chatItem: { chatDir: { type: "directRcv" }, meta: { itemId }, content: { type: "rcvMsgContent", msgContent: { type: "text", text } }, ...(quoted && { quotedItem: { itemId: quoted, content: { text: "x" } } }) } }] });
  await sleep(600);
};
const file = (name: string, size: number) => ({ id: "9", name, size, metadata: { contentType: "image/jpeg" }, _key: new Uint8Array([1]), _digest: new Uint8Array([2]) });
const now = Date.now();

await from(OLD, "pic", now, [file("cat.jpg", 5000)]);
ok(downloads === 1, "files from someone you know are downloaded");
await from(EVE, "look", now + 1, [file("a\nb.jpg", 1_500_000), file("x.exe", 20)], "Eve");
const eve = shown.at(-1);
ok(downloads === 1 && eve.text.includes("a b.jpg (1.5 MB)") && eve.text.includes("/files eve"), "files from a new sender aren't downloaded, only listed: " + JSON.stringify(eve.text));
await say(1, "/files", eve.itemId);
ok(downloads === 3 && shown.filter((s) => s.filePath).length === 3 && !store.state.held.length, "quoting it with /files fetches them");
await from(EVE, "more", now + 2, [file("c.jpg", 10)]);
ok(downloads === 4, "after that, their files come by themselves");
await from(ANNA, "hi", now + 3, [file("d.jpg", 10)], "Anna");
await say(2, "hello anna", shown.at(-1).itemId);
await from(ANNA, "again", now + 4, [file("e.jpg", 10)]);
ok(downloads === 5, "answering someone has the same effect");

// Blocking
const eveMsg = shown.find((s) => s.text?.includes("more"));
await say(3, "/block", eveMsg.itemId);
ok(shown.at(-1).text.startsWith("🚫 Eve (eve) is blocked"), "quote + /block blocks that person");
const n = shown.length;
await from(EVE, "still here?", now + 5, [file("f.jpg", 10)]);
ok(shown.length === n && !store.state.toSimplex.length && !store.state.held.some((h) => h.from === EVE) && downloads === 5, "nothing from a blocked person gets through");
await say(4, "answer eve", eveMsg.itemId);
ok(!session.sent.some((m: any) => m.to === EVE) && shown.at(-1).text.includes("/unblock eve"), "you can't write to them by accident");
ok(store.state.active === ANNA, "…and that doesn't change the current chat");
await say(5, "/list");
ok(shown.at(-1).text.includes("🚫 eve"), "/list marks them");
ok(!session.reads.some((r: any) => r.from === EVE && r.messagesTimestamps.includes(now + 5)), "no read receipt for them");
await say(6, "/block anna");
await from("05" + "77".repeat(32), "me first", now + 6);
ok(store.state.active === undefined, "after blocking the current chat, a stranger doesn't become the current chat");
await say(7, "who gets this?");
ok(shown.at(-1).text.startsWith("Who should get this?"), "a plain message then asks who it's for");
await say(8, "/unblock eve"); await from(EVE, "back", now + 7, [file("g.jpg", 10)]);
ok(shown.at(-1).text.includes("back") && downloads === 5, "/unblock lets them write again, files wait for you as with anyone new");
await say(9, "/block nobody");
ok(shown.at(-1).text.startsWith("No contact matches"), "unknown name");
store.flush();
ok(JSON.parse(open(fs.readFileSync(paths.state), stateKey("test key"))).contacts[ANNA].blocked, "blocks survive a restart");

// Keeping things only as long as needed
store.state.refs = { "1": { sessionId: ANNA, timestamp: now - 31 * 86_400_000 }, "2": { sessionId: ANNA, timestamp: now - 86_400_000 } };
store.prune(30);
ok(Object.keys(store.state.refs).join() === "2" && store.state.held.length === 1, "old references go, recent ones and waiting files stay");
store.prune(30, now + 15 * 86_400_000);
ok(!store.state.held.length, "files Session has deleted are forgotten");
store.state.refs = { "1": { sessionId: ANNA, timestamp: 5 } };
store.prune(0);
ok("1" in store.state.refs, "KEEP_HISTORY_DAYS=0 keeps everything");
void config;
bridge.stop();
done();
