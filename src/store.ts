import fs from "node:fs";
import { paths } from "./config.ts";
import { log, errMsg } from "./log.ts";
import { open, seal, stateKey } from "./seal.ts";

export type SessionContact = {
  alias: string;
  displayName?: string;
  firstSeen: number;
  lastSeen: number;
  /** You have written to them (or fetched their files), so their files are downloaded by themselves. */
  known?: boolean;
  blocked?: boolean;
  /** Their setting for disappearing messages, as seen on their last message. */
  timer?: Timer;
};

/** Disappearing messages: gone this many seconds after being read, or after being sent. */
export type Timer = { type: "deleteAfterRead" | "deleteAfterSend"; seconds: number };

/** A message its sender has deleted in Session, waiting to be deleted in SimpleX. */
export type Deletion = { from: string; timestamp: number; itemIds: number[] };

/** What a forwarded SimpleX message points back to, so quoting it replies to the right person. */
export type Ref = {
  sessionId: string;
  groupId?: string;
  timestamp: number;
  /** Set when this is a message you wrote (quoting it writes to the same person again). */
  own?: boolean;
  /** Lines the bridge put above the text (name, quote). The text itself is not stored. */
  skipLines?: number;
};

export type SerializedAttachment = {
  id: string;
  name?: string;
  size?: number;
  caption?: string;
  contentType?: string;
  width?: number;
  height?: number;
  key?: string; // base64
  digest?: string; // base64
};

/** Files from someone you haven't answered yet. Fetched only when you ask for them. */
export type HeldFiles = { from: string; timestamp: number; receivedAt: number; timer?: Timer; attachments: SerializedAttachment[] };

/** A Session message waiting to be forwarded to SimpleX. */
export type InboundItem = {
  hash: string;
  from: string;
  groupId?: string;
  displayName?: string;
  timestamp: number;
  text?: string;
  quoteText?: string;
  attachments: SerializedAttachment[];
  downloaded?: { path: string; name: string }[];
  failedAttachments?: number;
  /** Descriptions of files that were not downloaded because the sender is new. */
  heldFiles?: string[];
  tries: number;
  receivedAt: number;
  newContact?: boolean;
  /** Progress, so a retry doesn't repeat parts that already went through. */
  header?: string;
  piecesSent?: number;
  filesSent?: number;
  timer?: Timer;
  /** Deleted by its sender while it was on its way to you. */
  deleted?: boolean;
  /** How often SimpleX itself refused this message. */
  refused?: number;
};

/** A reply from SimpleX waiting to be sent to Session. */
export type OutboundItem = {
  id: string;
  ownerItemId: number;
  to: string;
  text?: string;
  files: { path: string; name: string; contentType: string }[];
  voice?: boolean;
  quote?: { timestamp: number; author: string; text?: string };
  timer?: Timer;
  createdAt: number;
  /** Time shown in Session. Stays the same for every retry. */
  sentAt?: number;
  /** Parts already delivered (a voice message with text is sent as two). */
  partsDone?: number;
  tries: number;
  nextAt: number;
  /** Why the last attempt failed (shown by /status). */
  lastError?: string;
};

/** A file the owner sent in SimpleX that is still being downloaded by SimpleX. */
export type PendingOwnerFile = {
  ownerItemId: number;
  to: string;
  text?: string;
  msgType: string;
  fileName: string;
  quote?: OutboundItem["quote"];
  requestedAt: number;
};

export type State = {
  version: 1 | 2;
  /** Key/value storage used internally by Session.js (keys, last poll hashes, seen-message hashes). */
  sessionjs: Record<string, string>;
  /** Name shown to Session contacts (optional). */
  sessionDisplayName?: string;
  owner?: { contactId: number; pairedAt: number; fullDelete?: boolean };
  invitation?: { link: string; connId: number; agentConnId: string; createdAt: number };
  contacts: Record<string, SessionContact>;
  active?: string;
  refs: Record<string, Ref>;
  toSimplex: InboundItem[];
  toSession: OutboundItem[];
  pendingOwnerFiles: Record<string, PendingOwnerFile>;
  sentFiles: Record<string, string>;
  /** Timestamps of forwarded messages per Session ID that haven't been reported as read yet. */
  unread: Record<string, number[]>;
  held: HeldFiles[];
  toDelete: Deletion[];
};

const MAX_REFS = 3000;
const HELD_TTL_MS = 14 * 24 * 60 * 60 * 1000; // Session deletes files after about 14 days
const SEEN_HASH_TTL_MS = 30 * 24 * 60 * 60 * 1000; // Session keeps messages ~14 days

function emptyState(): State {
  return {
    version: 2,
    sessionjs: {},
    contacts: {},
    refs: {},
    toSimplex: [],
    toSession: [],
    pendingOwnerFiles: {},
    sentFiles: {},
    unread: {},
    held: [],
    toDelete: [],
  };
}

class Store {
  state: State = emptyState();
  private timer: ReturnType<typeof setTimeout> | undefined;

  private key: Buffer | undefined;

  /** `secret` is the SimpleX database passphrase; the key for the state file is derived from it. */
  load(secret: string) {
    this.key = stateKey(secret);
    const file = [paths.state, paths.oldState].find((f) => fs.existsSync(f));
    if (file) {
      try {
        const raw = fs.readFileSync(file);
        const text = file === paths.state ? open(raw, this.key) : raw.toString("utf8");
        this.state = { ...emptyState(), ...JSON.parse(text) };
      } catch (e) {
        // Never silently start fresh: that would re-pair and lose the queue.
        throw new Error(`Cannot read ${file}: ${errMsg(e)}`);
      }
    }
    if (file === paths.oldState) this.replaceOldState();
    this.pruneSeenHashes();
    this.dropOldTexts();
    if (this.state.version < 2) {
      // Everyone you had contact with before 0.5.0 stays as trusted as they were.
      for (const c of Object.values(this.state.contacts)) c.known = true;
      this.state.version = 2;
      this.flush();
    }
  }

  /** Before 0.6.0 the state was not encrypted. Remove that file once the new one is proven good. */
  private replaceOldState() {
    this.flush();
    if (JSON.stringify(JSON.parse(open(fs.readFileSync(paths.state), this.key!))) !== JSON.stringify(this.state)) {
      throw new Error("The encrypted state file could not be verified");
    }
    fs.rmSync(paths.oldState);
    fs.rmSync(paths.oldState + ".tmp", { force: true });
    log.info("The bridge's state is now stored encrypted");
  }

  /** Forget which old messages belonged to whom, and files Session has deleted by now. */
  prune(historyDays: number, now = Date.now()) {
    const cutoff = now - historyDays * 86_400_000;
    if (historyDays > 0) {
      for (const [k, r] of Object.entries(this.state.refs)) if (r.timestamp < cutoff) delete this.state.refs[k];
    }
    this.state.held = this.state.held.filter((h) => h.receivedAt > now - HELD_TTL_MS);
    this.pruneSeenHashes();
    this.save();
  }

  /** Versions before 0.4.0 kept the start of every forwarded message here, unencrypted. */
  private dropOldTexts() {
    let found = false;
    for (const ref of Object.values(this.state.refs) as (Ref & { text?: string })[]) {
      if ("text" in ref) {
        delete ref.text;
        found = true;
      }
    }
    if (found) this.flush();
  }

  /** Schedule a write. Writes are debounced and atomic (tmp file + rename). */
  save() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, 250);
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.key) throw new Error("store.load() has to come first");
    try {
      const tmp = paths.state + ".tmp";
      fs.writeFileSync(tmp, seal(JSON.stringify(this.state), this.key), { mode: 0o600 });
      fs.renameSync(tmp, paths.state);
    } catch (e) {
      log.error("Could not save state:", errMsg(e));
    }
  }

  addRef(itemId: number, ref: Ref) {
    this.state.refs[String(itemId)] = ref;
    const keys = Object.keys(this.state.refs); // integer keys iterate in ascending order
    if (keys.length > MAX_REFS) {
      for (const k of keys.slice(0, keys.length - MAX_REFS)) delete this.state.refs[k];
    }
    this.save();
  }

  /** Session.js remembers every message hash it has seen; drop ones older than Session's own retention. */
  private pruneSeenHashes() {
    const cutoff = Date.now() - SEEN_HASH_TTL_MS;
    for (const [k, v] of Object.entries(this.state.sessionjs)) {
      if (k.startsWith("message_hash:") && Number(v) < cutoff) delete this.state.sessionjs[k];
    }
  }
}

export const store = new Store();

/** Storage adapter for Session.js, persisted inside the state file. */
export const sessionStorage = {
  get(key: string) {
    return store.state.sessionjs[key] ?? null;
  },
  set(key: string, value: string) {
    if (store.state.sessionjs[key] === value) return;
    store.state.sessionjs[key] = value;
    store.save();
  },
  delete(key: string) {
    delete store.state.sessionjs[key];
    store.save();
  },
  has(key: string) {
    return key in store.state.sessionjs;
  },
};
