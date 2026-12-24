// Deleted and disappearing messages, with the real Session.js encrypting and decrypting.
import { Session, Poller, ready } from "@session.js/client";
import { SnodeNamespaces } from "@session.js/types";
import { SignalService } from "@session.js/types/signal-bindings";
import { encode } from "@session.js/mnemonic";
import { generateSeedHex } from "@session.js/keypair";
import { UnsendMessage } from "../node_modules/@session.js/client/dist/messages/schema/delete-message.js";
import { toRawMessage } from "../node_modules/@session.js/client/dist/messages/signal-message.js";
import { wrap } from "../node_modules/@session.js/client/dist/crypto/message-encrypt.js";
import { extractContent, decodeMessage, decryptMessage } from "../node_modules/@session.js/client/dist/crypto/message-decrypt.js";
import { ensureDirs } from "../src/config.ts";
import { store } from "../src/store.ts";
import { Bridge } from "../src/bridge.ts";
import { SimplexCommandError } from "../src/simplex.ts";
import { ok, sleep, done } from "./util.ts";

ensureDirs();
store.load("k");
await ready;

const boxes = new Map<string, { hash: string; data: string }[]>(); // what each account has waiting
let n = 0;
const net = {
  async onRequest(type: string, body: any): Promise<any> {
    if (type === "/get_snodes") return { snodes: [{ public_ip: "1.1.1.1", storage_port: 1 }] };
    if (type === "/get_swarms") return { swarms: [{ ip: "10.0.0.1", port: "1" }] };
    if (type === "/upload_attachment") return { id: 1, url: "http://x/file/1" };
    if (type === "/store") {
      const hash = "h" + ++n;
      boxes.set(body.destination, [...(boxes.get(body.destination) ?? []), { hash, data: body.data64 }]);
      return { hash };
    }
    if (type === "/poll") {
      const mine = boxes.get(body.namespaces[0].pubkey) ?? [];
      return { messages: body.namespaces.map((x: any) => ({ namespace: x.namespace, messages: x.namespace === 0 ? mine : [] })) };
    }
    return {};
  },
};
const account = () => {
  const s: any = new Session({ network: net as any });
  s.setMnemonic(encode(generateSeedHex()), undefined);
  return { s, id: s.getSessionID() as string };
};
const anna = account(), eve = account(), me = account();
const poller = new Poller({ interval: null });
me.s.addPoller(poller);
const arrive = async () => {
  await poller.poll();
  await sleep(40);
};
/** A deletion request from `by` that names `author` as the author. */
const unsend = async (by: typeof anna, author: string, timestamp: number) => {
  const raw = toRawMessage(me.id, new UnsendMessage({ timestamp, author } as any) as any, SnodeNamespaces.UserMessages);
  const [data] = await wrap(by.s.keys, [{ destination: me.id, plainTextBuffer: raw.plainTextBuffer, namespace: raw.namespace, ttl: raw.ttl, identifier: raw.identifier, isSyncMessage: false, isGroup: false } as any], { networkTimestamp: Date.now() });
  await by.s._storeMessage({ message: raw, data });
};

const shown: any[] = [];
const deleted: { ids: number[]; mode: string }[] = [];
let item = 100, tooOld = false;
const simplex: any = {
  connected: true, start() {}, activeUserId: async () => 1, setHistoryLimit: async () => {}, allowFullDelete: async () => {}, react: async () => {},
  sendToContact: async (_: number, m: any) => { shown.push({ ...m, itemId: ++item }); return { itemId: item }; },
  deleteItems: async (_: number, ids: number[], mode: string) => {
    if (tooOld && mode === "broadcast") throw new SimplexCommandError("/_delete x", { type: "chatCmdError", chatError: { type: "error", errorType: { type: "invalidChatItemDelete" } } });
    deleted.push({ ids, mode });
  },
};
store.state.owner = { contactId: 7, pairedAt: 1 };
store.state.contacts = { [anna.id]: { alias: "anna", firstSeen: 1, lastSeen: 1, known: true }, [eve.id]: { alias: "eve", firstSeen: 1, lastSeen: 1 } };
const bridge: any = new Bridge(simplex, me.s, poller);
bridge.pollLoop = async () => {};
bridge.start();
me.s.getFile = async () => new File([new Uint8Array(3)], "a.jpg");

// ---- deleted
const one = await anna.s.sendMessage({ to: me.id, text: "oops", attachments: [new File(["x"], "a.jpg", { type: "image/jpeg" })] });
await arrive();
const items = shown.map((s) => s.itemId);
ok(items.length === 2, "message with a file arrives as two items");
await unsend(eve, anna.id, one.timestamp);
await arrive();
ok(deleted.length === 0, "someone else can't delete Anna's message by claiming to be her");
await unsend(eve, eve.id, one.timestamp);
await arrive();
ok(deleted.length === 0, "nor by guessing its time");
await unsend(anna, anna.id, one.timestamp);
await arrive();
ok(deleted.map((d) => d.mode).join() === "broadcast,internal" && deleted.every((d) => d.ids.join() === items.join()), "Anna deletes it → text and file are deleted in SimpleX");
ok(!Object.keys(store.state.refs).length, "and the reference is forgotten");

// deleted while it waits here
simplex.connected = false;
const two = await anna.s.sendMessage({ to: me.id, text: "never mind" });
await arrive();
ok(store.state.toSimplex.length === 1, "SimpleX is down: message waits");
await unsend(anna, anna.id, two.timestamp);
await arrive();
simplex.connected = true;
const before = shown.length;
await bridge.pumpToSimplex();
ok(shown.length === before && !store.state.toSimplex.length, "deleted while waiting → never shown");

// deleted at the very moment it is being sent
let release = () => {};
const send = simplex.sendToContact;
simplex.sendToContact = async (c: number, m: any) => { await new Promise<void>((r) => (release = r)); return send(c, m); };
const three = await anna.s.sendMessage({ to: me.id, text: "race" });
await arrive();
await unsend(anna, anna.id, three.timestamp);
await arrive();
simplex.sendToContact = send;
release();
await sleep(40);
ok(shown.at(-1).text.endsWith("race") && deleted.at(-1)?.ids[0] === shown.at(-1).itemId, "deleted while being sent → removed right after");

// too old for SimpleX
const four = await anna.s.sendMessage({ to: me.id, text: "old one" });
await arrive();
const fourId = shown.at(-1).itemId;
tooOld = true;
await unsend(anna, anna.id, four.timestamp);
await arrive();
ok(deleted.at(-1)?.mode === "internal" && deleted.at(-1)?.ids[0] === fourId && shown.at(-1).text.includes("delete it yourself") && !shown.at(-1).text.includes("old one"), "older than a day → removed on the Mac, and you are asked to do the rest (without repeating the text)");
tooOld = false;

// ---- disappearing
await anna.s.sendMessage({ to: me.id, text: "burn", disappear: { type: "deleteAfterRead", seconds: 60 } } as any);
await arrive();
ok(shown.at(-1).ttl === 60 && shown.at(-1).text.includes("⏳"), "after reading: SimpleX gets the full time");
await anna.s.sendMessage({ to: me.id, text: "burn 2", disappear: { type: "deleteAfterSend", seconds: 3600 } } as any);
await arrive();
ok(shown.at(-1).ttl > 3590 && shown.at(-1).ttl <= 3600, "after sending: what's left of it (" + shown.at(-1).ttl + " s)");
bridge.onSessionMessage({ id: "x", type: "private", from: anna.id, text: "late", attachments: [], timestamp: Date.now() - 50_000, getContent: () => ({ expirationType: 2, expirationTimer: 60 }) });
await sleep(30);
ok(shown.at(-1).ttl <= 10 && shown.at(-1).ttl > 5, "time spent waiting counts (" + shown.at(-1).ttl + " s)");
bridge.onSessionMessage({ id: "y", type: "private", from: anna.id, text: "secret gone", attachments: [], timestamp: Date.now() - 90_000, getContent: () => ({ expirationType: 2, expirationTimer: 60 }) });
await sleep(30);
ok(shown.at(-1).text.includes("ran out before") && !shown.some((s) => s.text?.includes("secret gone")), "already over → not shown, but you are told");

// your replies follow the contact's setting
bridge.setKnown(anna.id);
bridge.enqueueToSession({ ownerItemId: 1, to: anna.id, text: "my reply", files: [] });
await sleep(60);
const env: any = decodeMessage(extractContent(boxes.get(anna.id)!.at(-1)!.data)!, undefined as any);
const c = SignalService.Content.decode(new Uint8Array(decryptMessage([anna.s.keys] as any, env) as any));
ok(c.dataMessage?.body === "my reply" && c.expirationType === 2 && c.expirationTimer === 60, "your reply carries Anna's timer");

// changing the setting
const count = shown.length;
const change = (type: number, seconds: number) => bridge.onSessionMessage({ id: "t" + ++n, type: "private", from: anna.id, attachments: [], timestamp: Date.now() + n, getContent: () => ({ expirationType: type, expirationTimer: seconds, dataMessage: { flags: 2 } }) });
change(1, 86_400);
await sleep(30);
ok(shown.length === count + 1 && shown.at(-1).text.includes("1 day after reading"), "a new setting is announced: " + shown.at(-1).text);
change(1, 86_400);
await sleep(30);
ok(shown.length === count + 1, "but not twice");
change(0, 0);
await sleep(30);
ok(shown.at(-1).text.includes("turned off") && !store.state.contacts[anna.id].timer, "turning it off, too");
await anna.s.sendMessage({ to: me.id, text: "normal again" });
await arrive();
ok(shown.at(-1).ttl === undefined && !shown.at(-1).text.includes("⏳"), "normal messages have no timer");
bridge.stop();
done();
