// The state file: encrypted, tamper-proof, and never replaced by an empty one.
import fs from "node:fs";
import { ensureDirs, paths } from "../src/config.ts";
import { store } from "../src/store.ts";
import { open, seal, stateKey } from "../src/seal.ts";
import { ok, done } from "./util.ts";

const throws = (f: () => unknown) => {
  try {
    f();
    return "";
  } catch (e) {
    return (e as Error).message;
  }
};
const key = stateKey("a");
const s = seal("häll🎉", key);
ok(open(s, key) === "häll🎉" && !s.includes("häll") && !s.equals(seal("häll🎉", key)), "round trip, and never the same twice");
ok(!!throws(() => open(s, stateKey("b"))), "a different key can't open it");
const bad = Buffer.from(s);
bad[bad.length - 1] ^= 1;
ok(!!throws(() => open(bad, key)) && !!throws(() => open(Buffer.from("{}"), key)), "changed or foreign files are refused");

ensureDirs();
ok(!!throws(() => store.flush()), "nothing is written before a key is set");
// Upgrade: an unencrypted state.json with a waiting message.
const old = { version: 2, sessionjs: { k: "v" }, contacts: { x: { alias: "anna", firstSeen: 1, lastSeen: 1, known: true } }, active: "x", refs: {}, toSimplex: [], toSession: [{ id: "1", ownerItemId: 1, to: "x", text: "very private", files: [], createdAt: 1, tries: 0, nextAt: 0 }], pendingOwnerFiles: {}, sentFiles: {}, unread: {}, held: [], owner: { contactId: 7, pairedAt: 1 } };
fs.writeFileSync(paths.oldState, JSON.stringify(old));
store.load("secret");
ok(!fs.existsSync(paths.oldState) && fs.existsSync(paths.state), "upgrade: the unencrypted file is replaced");
ok(store.state.owner?.contactId === 7 && store.state.toSession[0].text === "very private" && store.state.active === "x", "upgrade: pairing, contacts and waiting messages are kept");
const raw = fs.readFileSync(paths.state);
ok(!["very private", "anna", "contacts", "owner"].some((t) => raw.includes(t)), "nothing readable is left in the file");
ok((fs.statSync(paths.state).mode & 0o777) === 0o600, "only you can read the file");
store.state.toSession = [];
store.load("secret");
ok(store.state.toSession.length === 1, "loads again after a restart");
ok(throws(() => store.load("wrong")).includes("Cannot read") && fs.readFileSync(paths.state).equals(raw), "wrong key: stops with an error and leaves the file alone");
done();
