import fs from "node:fs";
import path from "node:path";
import type { Session, Poller } from "@session.js/client";
import { config, paths } from "./config.ts";
import { log, errMsg, shortId, limitLog } from "./log.ts";
import {
  store,
  type InboundItem,
  type OutboundItem,
  type Ref,
  type SerializedAttachment,
  type Deletion,
  type Timer,
} from "./store.ts";
import { SimplexClient, SimplexCommandError, type ChatResp } from "./simplex.ts";
import { DeliveryWatch, waitingItems } from "./delivery.ts";
import { runSend, type SendContext } from "./send-context.ts";
import { resetNodes } from "./session-net.ts";
import { splitText, SIMPLEX_MAX_JSON } from "./split.ts";
import { SignOfLife } from "./alive.ts";
import { Health, pollDelay, sendDelay, formatDuration, type HealthEvent } from "./health.ts";

// Session's file server rejects attachments above 10 MB.
const SESSION_MAX_FILE = 10 * 1024 * 1024;
const MAX_DOWNLOAD_TRIES = 5;
// After SimpleX has refused the same message this often, skip it (and say so).
const MAX_REFUSED = 3;

// The parts of a Session.js message the bridge uses.
type SessionMessage = {
  id: string;
  type: "private" | "group";
  groupId?: string;
  from: string;
  author?: { displayName?: string };
  text?: string;
  attachments: {
    id: string;
    caption?: string;
    metadata: { width?: number; height?: number; contentType?: string };
    size?: number;
    name?: string;
    _key?: Uint8Array;
    _digest?: Uint8Array;
  }[];
  replyToMessage?: { text?: string };
  timestamp: number;
  getContent?: () => {
    expirationType?: number | null;
    expirationTimer?: number | null;
    dataMessage?: { flags?: number | null; expireTimer?: number | null } | null;
  };
};

const TIMER_CHANGED = 2; // DataMessage.Flags.EXPIRATION_TIMER_UPDATE

const HELP = [
  "How to use this chat",
  "",
  "• Messages sent to your Session ID appear here, labelled with the sender.",
  "• To reply to someone: quote (swipe on) one of their messages and write your answer.",
  "• A message without a quote goes to the current chat (see /who).",
  "• Files, photos and voice messages work in both directions (max 10 MB to Session).",
  "• ✅ on your message = delivered to Session.",
  "",
  "/to <name or Session ID> [text] – switch the current chat (and send)",
  "/who – show the current chat",
  "/list – Session contacts the bridge knows",
  "/name <name> <new name> – rename a contact",
  "/block <name> – ignore someone completely (or quote their message and send /block)",
  "/unblock <name> – undo that",
  "/files <name> – download files from someone new",
  "/id – the Session ID people can write to",
  "/read [name|all] – tell people on Session that you read their messages",
  "/status – queue and connection status",
  "/help – this text",
  "",
  "To send a message that starts with /, write // instead.",
].join("\n");

export class Bridge {
  private stopped = false;
  private userId: number | undefined;
  private pumpingSimplex = false;
  private pumpingSession = false;
  private lastPollOk = 0;
  private lastPollError: string | undefined;
  private pollFailures = 0;
  private mySessionId: string;
  private markingRead = new Set<string>();
  private deleting = false;
  private delivery = new DeliveryWatch();
  private alive = new SignOfLife(config.aliveFile);
  private waitingForPhone = 0;
  private lastSentAt = 0;
  /** The previous attempt per queued reply: it may still have succeeded after we gave up on it. */
  private attempts = new Map<string, { part: number; ctx: SendContext }>();
  private health = new Health({
    alertAfterMs: config.healthAlertMinutes * 60_000,
    remindEveryMs: 6 * 60 * 60_000,
    sleepGapMs: 3 * 60_000,
  });

  constructor(
    private simplex: SimplexClient,
    private session: Session,
    private poller: Poller,
    private network: {
      isReady: () => boolean;
      status: () => string;
      newCircuit?: () => void;
      restart?: () => Promise<void>;
    } = {
      isReady: () => true,
      status: () => "direct",
    },
  ) {
    this.mySessionId = session.getSessionID();
  }

  start() {
    this.simplex.onEvent = (ev) => this.onSimplexEvent(ev);
    this.simplex.onConnected = () => void this.onSimplexConnected();
    this.session.on("message", (m) => this.onSessionMessage(m as unknown as SessionMessage));
    this.session.on("messageDeleted", (m) =>
      this.onSessionDeleted(m as unknown as { from: string; sender?: string; timestamp: number }),
    );
    this.cleanupOldFiles();
    this.simplex.start();
    void this.pollLoop();
    setInterval(() => {
      this.checkHealth();
      void this.checkDelivery();
      this.alive.beat(!this.working());
      limitLog(paths.log);
    }, 60_000);
    this.alive.beat(false);
    limitLog(paths.log);
    store.prune(config.keepHistoryDays);
    setInterval(() => store.prune(config.keepHistoryDays), 6 * 60 * 60_000);
    setInterval(() => {
      void this.pumpToSimplex();
      void this.pumpToSession();
      void this.pumpDeletions();
    }, 10_000);
  }

  stop() {
    this.stopped = true;
  }

  // ---------------------------------------------------------------- Session side

  private async pollLoop() {
    while (!this.stopped) {
      if (!this.network.isReady()) {
        await Bun.sleep(2000);
        continue;
      }
      try {
        await this.poller.poll();
        if (this.lastPollError) log.info("Session polling works again");
        this.lastPollOk = Date.now();
        this.lastPollError = undefined;
        this.pollFailures = 0;
      } catch (e) {
        const msg = errMsg(e);
        if (msg !== this.lastPollError) log.warn("Session poll failed:", msg);
        this.lastPollError = msg;
        this.pollFailures++;
        // The first failure is often one slow Session node. If it keeps failing, the
        // Tor circuit may be the problem, so the next requests get a fresh one.
        if (this.pollFailures >= 2) this.network.newCircuit?.();
        // Session may have moved our account to other nodes: look them up again.
        resetNodes(this.session, this.pollFailures >= 3);
      }
      await Bun.sleep(pollDelay(this.pollFailures, config.pollIntervalMs));
    }
  }

  // ---------------------------------------------------------------- Health alert

  private working() {
    return this.simplex.connected && this.network.isReady() && !this.lastPollError && !this.delivery.stuck;
  }

  /** Runs every minute: tells you in SimpleX when Session has been unreachable for a while. */
  private checkHealth() {
    const down = !this.network.isReady() || this.lastPollError !== undefined;
    const ev = this.health.tick(down, Date.now());
    if (ev) this.notifyHealth(ev);
  }

  private notifyHealth(ev: HealthEvent) {
    const dur = formatDuration(ev.downMs);
    log.info(`Health: ${ev.type} (${dur})`);
    if (ev.type === "recovered") {
      return this.notify(`✅ Session is reachable again (it was down for about ${dur}). Nothing was lost.`);
    }
    const reason = !this.network.isReady() ? this.network.status() : (this.lastPollError ?? "unknown");
    this.notify(
      `⚠️ ${ev.type === "remind" ? "Still no" : "No"} connection to Session for about ${dur}.\n` +
        `Reason: ${reason}\n\n` +
        `Messages sent to you wait on Session's servers (about 14 days) and arrive once this works again. ` +
        `If it stays like this, check the Mac's internet connection or restart the bridge.`,
    );
  }

  /**
   * Runs every minute: finds messages for you that never left the SimpleX program (this
   * happens when its connection to the relay goes stale) and restarts it.
   */
  private async checkDelivery() {
    const owner = store.state.owner;
    if (!owner || !this.simplex.connected || !this.network.isReady()) return;
    try {
      const waiting = waitingItems(await this.simplex.sentItems(owner.contactId));
      this.waitingForPhone = waiting.length;
      const action = this.delivery.tick(waiting);
      if (!action) return;
      log.warn(
        `${waiting.length} message(s) for you are stuck in SimpleX. Restarting ` +
          (action === "restart-all" ? "Tor and SimpleX" : "SimpleX"),
      );
      if (action === "restart-all") await this.network.restart?.();
      await this.simplex.restart();
    } catch (e) {
      log.warn("Could not check SimpleX deliveries:", errMsg(e));
    }
  }

  private onSessionMessage(m: SessionMessage) {
    if (m.from === this.mySessionId) return;
    if (store.state.contacts[m.from]?.blocked) return log.info(`Ignored a message from ${shortId(m.from)} (blocked)`);
    const groupId = m.type === "group" ? m.groupId : undefined;
    const newContact = !store.state.contacts[m.from];
    this.touchContact(m.from, m.author?.displayName);
    // Only the very first contact becomes the current chat by itself. Later (e.g. after
    // blocking the current one) you choose, so a stranger can't slip in there.
    if (!store.state.active && !groupId && Object.keys(store.state.contacts).length === 1) {
      store.state.active = m.from;
    }

    const timer = timerOf(m);
    const contact = store.state.contacts[m.from];
    const timerChanged = (m.getContent?.().dataMessage?.flags ?? 0) & TIMER_CHANGED;
    if (!groupId) {
      const before = JSON.stringify(contact.timer);
      contact.timer = timer;
      store.save();
      if (timerChanged) {
        // Only announces the new setting; there is no message in it.
        if (JSON.stringify(timer) !== before) {
          this.notify(
            timer
              ? `⏳ ${this.label(m.from)} turned on disappearing messages: ${describeTimer(timer)}. This applies here and to your replies.`
              : `⏳ ${this.label(m.from)} turned off disappearing messages.`,
          );
        }
        return;
      }
      this.trackUnread(m.from, m.timestamp);
    }

    let attachments = m.attachments.map(serializeAttachment);
    let heldFiles: string[] | undefined;
    if (attachments.length && !store.state.contacts[m.from].known) {
      heldFiles = attachments.map(describeFile);
      store.state.held.push({ from: m.from, timestamp: m.timestamp, receivedAt: Date.now(), timer, attachments });
      // Bounded, so nobody can fill up the state file.
      if (store.state.held.length > 200) store.state.held.splice(0, store.state.held.length - 200);
      attachments = [];
    }

    const item: InboundItem = {
      hash: m.id,
      from: m.from,
      groupId,
      displayName: cleanName(m.author?.displayName, m.from),
      timestamp: m.timestamp,
      text: m.text,
      quoteText: m.replyToMessage?.text,
      attachments,
      heldFiles,
      timer,
      tries: 0,
      receivedAt: Date.now(),
      newContact,
    };
    store.state.toSimplex.push(item);
    store.flush(); // persist right away so a crash can't lose it
    log.info(
      `Session message from ${shortId(m.from)}${groupId ? " (group)" : ""}` +
        `${m.attachments.length ? `, ${m.attachments.length} attachment(s)` : ""}${heldFiles ? " (not downloaded, new sender)" : ""}`,
    );
    void this.pumpToSimplex();
  }

  // ---------------------------------------------------------------- deleted and disappearing messages

  /** Someone deleted a message for everyone in Session: remove it here as well. */
  private onSessionDeleted(m: { from: string; sender?: string; timestamp: number }) {
    // The request names an author, but anyone can write anything there. Only the author
    // may delete a message, or you yourself from another device.
    if (!m.sender || (m.sender !== m.from && m.sender !== this.mySessionId)) {
      return log.warn(`Ignored a request by ${shortId(m.sender ?? "?")} to delete someone else's message`);
    }
    if (m.from === this.mySessionId) return; // your own message: SimpleX lets only you delete it
    const s = store.state;
    const same = (i: { from: string; timestamp: number }) => i.from === m.from && i.timestamp === m.timestamp;
    const busy = this.pumpingSimplex ? s.toSimplex[0] : undefined;
    if (busy && same(busy)) busy.deleted = true; // removed right after it is through
    for (const i of s.toSimplex) if (same(i) && i !== busy) (i.downloaded ?? []).forEach((d) => safeRm(d.path));
    s.toSimplex = s.toSimplex.filter((i) => !same(i) || i === busy);
    s.held = s.held.filter((h) => !same(h));
    s.unread[m.from] = (s.unread[m.from] ?? []).filter((t) => t !== m.timestamp);
    if (!s.unread[m.from].length) delete s.unread[m.from];
    this.queueDeletion(m.from, m.timestamp);
    log.info(`${shortId(m.from)} deleted a message`);
  }

  private queueDeletion(from: string, timestamp: number) {
    const itemIds = Object.entries(store.state.refs)
      .filter(([, r]) => !r.own && r.sessionId === from && r.timestamp === timestamp)
      .map(([id]) => Number(id));
    if (itemIds.length) store.state.toDelete.push({ from, timestamp, itemIds });
    store.flush();
    void this.pumpDeletions();
  }

  private async pumpDeletions() {
    const owner = store.state.owner;
    if (this.deleting || !owner || !this.simplex.connected) return;
    this.deleting = true;
    try {
      while (store.state.toDelete.length && this.simplex.connected && !this.stopped) {
        const d = store.state.toDelete[0];
        await this.deleteHere(owner.contactId, d);
        store.state.toDelete.shift();
        for (const id of d.itemIds) delete store.state.refs[String(id)];
        store.flush();
      }
    } catch (e) {
      log.warn("Deleting in SimpleX failed, will retry:", errMsg(e));
    } finally {
      this.deleting = false;
    }
  }

  private async deleteHere(contactId: number, d: Deletion) {
    try {
      await this.simplex.deleteItems(contactId, d.itemIds, "broadcast");
      // That only marks them as deleted in the database here, so remove them for good.
      await this.simplex.deleteItems(contactId, d.itemIds, "internal").catch((err) => {
        if (!(err instanceof SimplexCommandError)) throw err;
      });
    } catch (e) {
      if (!(e instanceof SimplexCommandError)) throw e;
      // SimpleX lets a sender take messages back for 24 hours only. After that the bridge
      // can remove its own copy, but not yours.
      await this.simplex.deleteItems(contactId, d.itemIds, "internal").catch((err) => {
        if (!(err instanceof SimplexCommandError)) throw err;
      });
      await this.sendNotice(
        contactId,
        `🗑 ${this.label(d.from)} deleted a message in Session that is older than a day ` +
          `(from ${new Date(d.timestamp).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}). ` +
          `SimpleX doesn't let me remove it here anymore, so please delete it yourself.`,
      );
    }
  }

  // ---------------------------------------------------------------- read receipts
  // SimpleX can't tell the bridge when you open a message (it has no read receipts), so the
  // Session sender is told "read" at moments that do show you saw it: when you answer them,
  // switch to their chat with /to, or send /read.

  private trackUnread(sessionId: string, timestamp: number) {
    const list = (store.state.unread[sessionId] ??= []);
    if (!list.includes(timestamp)) list.push(timestamp);
    if (list.length > 100) list.splice(0, list.length - 100);
  }

  /** Returns true when the sender was told (or there was nothing to tell). */
  private async markRead(sessionId: string): Promise<boolean> {
    if (!config.readReceipts) return true;
    const stamps = [...(store.state.unread[sessionId] ?? [])];
    if (!stamps.length || this.markingRead.has(sessionId)) return true;
    this.markingRead.add(sessionId);
    try {
      await withTimeout(
        Promise.resolve(this.session.markMessagesAsRead({ from: sessionId, messagesTimestamps: stamps })),
        config.sendTimeoutMs,
        "sending the read receipt timed out",
      );
      const rest = (store.state.unread[sessionId] ?? []).filter((t) => !stamps.includes(t));
      if (rest.length) store.state.unread[sessionId] = rest;
      else delete store.state.unread[sessionId];
      store.save();
      log.info(`Read receipt sent to ${shortId(sessionId)} (${stamps.length} message(s))`);
      return true;
    } catch (e) {
      log.warn("Read receipt failed, will be sent with your next reply:", errMsg(e));
      return false;
    } finally {
      this.markingRead.delete(sessionId);
    }
  }

  private touchContact(sessionId: string, displayName?: string) {
    const c = store.state.contacts[sessionId];
    const name = cleanName(displayName, sessionId);
    if (c) {
      c.lastSeen = Date.now();
      if (name) c.displayName = name;
    } else {
      const now = Date.now();
      store.state.contacts[sessionId] = {
        alias: this.makeAlias(name, sessionId),
        displayName: name,
        firstSeen: now,
        lastSeen: now,
      };
    }
    store.save();
  }

  private makeAlias(name: string | undefined, sessionId: string) {
    let base = (name ?? "")
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "")
      .slice(0, 16);
    if (!base) base = "s" + sessionId.slice(2, 6);
    const taken = new Set(Object.values(store.state.contacts).map((c) => c.alias));
    let alias = base;
    for (let n = 2; taken.has(alias); n++) alias = `${base}${n}`;
    return alias;
  }

  private label(sessionId: string) {
    const c = store.state.contacts[sessionId];
    if (!c) return shortId(sessionId);
    return c.displayName ? `${c.displayName} (${c.alias})` : c.alias;
  }

  // ---------------------------------------------------------------- SimpleX side

  private setupBusy = false;
  private setupRetry: ReturnType<typeof setTimeout> | undefined;

  private async onSimplexConnected() {
    if (this.setupBusy) return;
    this.setupBusy = true;
    clearTimeout(this.setupRetry);
    try {
      this.userId = await this.simplex.activeUserId();
      await this.simplex
        .setHistoryLimit(this.userId, config.keepHistoryDays)
        .catch((e) => log.warn("Could not set how long history is kept:", errMsg(e)));
      if (!store.state.owner) await this.ensureInvitation();
      else await this.allowFullDelete();
      void this.pumpToSimplex();
      void this.pumpToSession();
    } catch (e) {
      log.error("SimpleX setup failed, retrying in 60s:", errMsg(e));
      this.setupRetry = setTimeout(() => {
        if (!this.stopped && this.simplex.connected) void this.onSimplexConnected();
      }, 60_000);
    } finally {
      this.setupBusy = false;
    }
  }

  /** Once per pairing. */
  private async allowFullDelete() {
    const owner = store.state.owner;
    if (!owner || owner.fullDelete) return;
    try {
      await this.simplex.allowFullDelete(owner.contactId);
      owner.fullDelete = true;
      store.save();
    } catch (e) {
      log.warn("Could not allow complete deletion:", errMsg(e));
    }
  }

  private async ensureInvitation() {
    if (!store.state.invitation) {
      const inv = await this.simplex.createInvitation(this.userId!);
      store.state.invitation = { ...inv, createdAt: Date.now() };
      store.flush();
    }
    fs.writeFileSync(paths.pairingLink, store.state.invitation.link + "\n", { mode: 0o600 });
    log.info(
      "Not paired yet. Open the pairing link in SimpleX (from your hidden profile). " +
        "Show it as a QR code with: bun run pair",
    );
  }

  private onSimplexEvent(ev: ChatResp) {
    switch (ev.type) {
      case "contactConnected":
      case "contactSndReady":
        this.maybeClaimOwner(ev.contact);
        break;
      case "newChatItems":
        for (const aci of ev.chatItems ?? []) void this.onChatItem(aci);
        break;
      case "rcvFileComplete":
        void this.onOwnerFileComplete(ev.chatItem);
        break;
      case "rcvFileError":
      case "rcvFileSndCancelled":
        this.onOwnerFileFailed(ev.chatItem, ev.type);
        break;
      case "sndFileCompleteXFTP":
      case "sndFileError":
        this.forgetSentFile(ev.chatItem?.chatItem?.file?.fileId);
        break;
      case "contactDeletedByContact":
        if (ev.contact?.contactId === store.state.owner?.contactId) {
          log.warn("You deleted the bridge chat in SimpleX. Creating a new pairing link.");
          store.state.owner = undefined;
          store.state.invitation = undefined;
          store.flush();
          void this.ensureInvitation().catch((e) => log.error(errMsg(e)));
        }
        break;
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private maybeClaimOwner(contact: any) {
    const inv = store.state.invitation;
    if (store.state.owner || !inv || !contact) return;
    const conn = contact.activeConn;
    if (!conn || (conn.connId !== inv.connId && conn.agentConnId !== inv.agentConnId)) return;
    store.state.owner = { contactId: contact.contactId, pairedAt: Date.now() };
    store.state.invitation = undefined;
    store.flush();
    try {
      fs.rmSync(paths.pairingLink, { force: true });
    } catch {}
    log.info("Paired with your SimpleX profile");
    void this.allowFullDelete();
    this.notify(
      `Paired ✅\n\nThis chat now receives everything sent to this Session ID:\n${this.mySessionId}\n\n${HELP}`,
    );
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async onChatItem(aci: any) {
    const owner = store.state.owner;
    const info = aci?.chatInfo;
    const ci = aci?.chatItem;
    if (ci?.chatDir?.type !== "directRcv" || ci?.content?.type !== "rcvMsgContent") return;
    if (!owner) return log.info("SimpleX message received, but the bridge isn't paired yet");
    if (info?.type !== "direct" || info.contact?.contactId !== owner.contactId) {
      return log.info(
        `Ignored a SimpleX message from another chat (${info?.type ?? "?"} ${info?.contact?.contactId ?? ""}, paired contact is ${owner.contactId})`,
      );
    }
    try {
      await this.onOwnerMessage(ci);
    } catch (e) {
      log.error("Handling your SimpleX message failed:", errMsg(e));
      this.notify(`⚠️ Something went wrong: ${errMsg(e)}`, ci.meta?.itemId);
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async onOwnerMessage(ci: any) {
    const itemId: number = ci.meta.itemId;
    const mc = ci.content.msgContent ?? {};
    let text: string = (mc.text ?? "").trim();
    const hasFile = !!ci.file;

    if (!hasFile && text.startsWith("/") && !text.startsWith("//")) {
      log.info(`Command from you: ${text.split(/\s+/)[0].slice(0, 20)}`);
      return this.onCommand(text, itemId, ci.quotedItem);
    }
    log.info(`Message from you in SimpleX${hasFile ? " (with file)" : ""}`);
    if (text.startsWith("//")) text = text.slice(1);

    // Who is this for? A quoted forwarded message wins, otherwise the current chat.
    let to = store.state.active;
    let quote: OutboundItem["quote"];
    const quotedId = ci.quotedItem?.itemId;
    const ref: Ref | undefined = quotedId !== undefined ? store.state.refs[String(quotedId)] : undefined;
    if (ci.quotedItem && !ref) {
      // Never guess here: it could send a private answer to the wrong person.
      return this.notify(
        "⚠️ Not sent. I can't tell whose message you quoted (it's too old, or it's one of my own notices). " +
          "Quote a newer message, or use /to <name> <text>.",
        itemId,
      );
    }
    if (ref) {
      if (ref.groupId) {
        return this.notify("Replying to Session groups isn't supported, only to direct chats.", itemId);
      }
      to = ref.sessionId;
      quote = {
        timestamp: ref.timestamp,
        author: ref.own ? this.mySessionId : ref.sessionId,
        text: quotedText(ref, ci.quotedItem),
      };
    }
    if (!to) {
      return this.notify(
        "Who should get this? Quote (swipe on) a forwarded message, or use /to <name>.",
        itemId,
      );
    }
    if (store.state.contacts[to]?.blocked) return this.notify(this.blockedNotice(to), itemId);
    if (ref) this.setActive(to);
    this.setKnown(to);
    void this.markRead(to);

    if (hasFile) {
      const fileId: number = ci.file.fileId;
      store.state.pendingOwnerFiles[String(fileId)] = {
        ownerItemId: itemId,
        to,
        text: text || undefined,
        msgType: mc.type ?? "file",
        fileName: ci.file.fileName ?? "file",
        quote,
        requestedAt: Date.now(),
      };
      store.save();
      await this.simplex.receiveFile(fileId);
      return;
    }
    if (!text) return;
    this.enqueueToSession({ ownerItemId: itemId, to, text, files: [], quote });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async onOwnerFileComplete(aci: any) {
    const ci = aci?.chatItem;
    const fileId = ci?.file?.fileId;
    const p = fileId !== undefined ? store.state.pendingOwnerFiles[String(fileId)] : undefined;
    if (!p) return;
    delete store.state.pendingOwnerFiles[String(fileId)];
    store.save();

    const stored: string | undefined = ci.file.fileSource?.filePath;
    if (!stored) return this.notify("⚠️ Couldn't find the received file.", p.ownerItemId);
    const filePath = path.isAbsolute(stored) ? stored : path.join(paths.simplexFiles, stored);
    const size = fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
    if (size > SESSION_MAX_FILE) {
      safeRm(filePath);
      return this.notify("⚠️ Not sent: Session only accepts files up to 10 MB.", p.ownerItemId);
    }
    this.enqueueToSession({
      ownerItemId: p.ownerItemId,
      to: p.to,
      text: p.text,
      files: [{ path: filePath, name: p.fileName, contentType: guessType(p.fileName, p.msgType) }],
      voice: p.msgType === "voice",
      quote: p.quote,
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private onOwnerFileFailed(aci: any, why: string) {
    const fileId = aci?.chatItem?.file?.fileId;
    const p = fileId !== undefined ? store.state.pendingOwnerFiles[String(fileId)] : undefined;
    if (!p) return;
    delete store.state.pendingOwnerFiles[String(fileId)];
    store.save();
    log.warn(`Receiving your file failed (${why})`);
    this.notify("⚠️ The bridge couldn't download this file, so it wasn't sent.", p.ownerItemId);
  }

  private forgetSentFile(fileId: number | undefined) {
    if (fileId === undefined) return;
    const p = store.state.sentFiles[String(fileId)];
    if (!p) return;
    safeRm(p);
    delete store.state.sentFiles[String(fileId)];
    store.save();
  }

  // ---------------------------------------------------------------- commands

  private blockedNotice(id: string) {
    const name = store.state.contacts[id]?.alias;
    return `Not sent: ${this.label(id)} is blocked. Undo it with /unblock ${name}`;
  }

  private setKnown(sessionId: string) {
    if (!store.state.contacts[sessionId]) this.touchContact(sessionId);
    store.state.contacts[sessionId].known = true;
    store.save();
  }

  /** The contact a command is about: named, or the sender of the quoted message. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private commandTarget(name: string | undefined, quotedItem: any): string | undefined {
    if (name) return this.resolveContact(name);
    return quotedItem?.itemId !== undefined ? store.state.refs[String(quotedItem.itemId)]?.sessionId : undefined;
  }

  private block(id: string, itemId: number) {
    const s = store.state;
    s.contacts[id].blocked = true;
    s.contacts[id].known = false;
    // The first one may be on its way to you right now, so leave it.
    const busy = this.pumpingSimplex ? s.toSimplex[0] : undefined;
    for (const i of s.toSimplex) {
      if (i.from === id && i !== busy) (i.downloaded ?? []).forEach((d) => safeRm(d.path));
    }
    s.toSimplex = s.toSimplex.filter((i) => i.from !== id || i === busy);
    s.held = s.held.filter((h) => h.from !== id);
    delete s.unread[id];
    const wasActive = s.active === id;
    if (wasActive) s.active = undefined;
    store.flush();
    log.info(`Blocked ${shortId(id)}`);
    this.notify(
      `🚫 ${this.label(id)} is blocked. New messages from them are thrown away and they aren't told.` +
        `${wasActive ? "\nThey were your current chat, so pick another one with /to <name>." : ""}` +
        `\nUndo: /unblock ${s.contacts[id].alias}`,
      itemId,
    );
  }

  /** Downloads the files we held back from a new sender. */
  private fetchHeld(id: string, itemId: number) {
    const s = store.state;
    const held = s.held.filter((h) => h.from === id);
    s.held = s.held.filter((h) => h.from !== id);
    this.setKnown(id);
    for (const h of held) {
      s.toSimplex.push({
        hash: `files-${h.timestamp}`,
        from: id,
        timestamp: h.timestamp,
        attachments: h.attachments,
        timer: h.timer,
        tries: 0,
        receivedAt: h.receivedAt,
      });
    }
    store.flush();
    const n = held.reduce((sum, h) => sum + h.attachments.length, 0);
    this.notify(
      (n ? `Downloading ${n} file${n > 1 ? "s" : ""} from ${this.label(id)}.` : `No files waiting from ${this.label(id)}.`) +
        " Their files will come by themselves from now on.",
      itemId,
    );
    void this.pumpToSimplex();
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async onCommand(text: string, itemId: number, quotedItem?: any) {
    const [cmdRaw, ...rest] = text.split(/\s+/);
    const cmd = cmdRaw.toLowerCase();
    switch (cmd) {
      case "/help":
      case "/start":
        return this.notify(HELP);
      case "/id":
        return this.notify(`People can write to this Session ID:\n${this.mySessionId}`);
      case "/who": {
        const a = store.state.active;
        return this.notify(a ? `Current chat: ${this.label(a)}\n${a}` : "No current chat. Use /to <name>.");
      }
      case "/list": {
        const list = Object.entries(store.state.contacts)
          .sort((a, b) => b[1].lastSeen - a[1].lastSeen)
          .map(([id, c]) => `${c.blocked ? "🚫" : id === store.state.active ? "▶" : "•"} ${c.alias}${c.displayName ? ` – ${c.displayName}` : ""} (${shortId(id)})`);
        return this.notify(list.length ? list.join("\n") : "No Session contacts yet.");
      }
      case "/to": {
        const target = rest[0];
        if (!target) return this.notify("Usage: /to <name or Session ID> [message]");
        const id = this.resolveContact(target);
        if (!id) return this.notify(`No contact matches "${target}". See /list, or use a full Session ID.`);
        if (store.state.contacts[id]?.blocked) return this.notify(this.blockedNotice(id), itemId);
        this.setActive(id);
        void this.markRead(id);
        const body = text.slice(cmdRaw.length).trimStart().slice(target.length).trim();
        if (body) {
          this.setKnown(id);
          this.enqueueToSession({ ownerItemId: itemId, to: id, text: body, files: [] });
        } else this.notify(`Current chat: ${this.label(id)}`);
        return;
      }
      case "/block":
      case "/unblock":
      case "/files": {
        const id = this.commandTarget(rest[0], quotedItem);
        if (!id) {
          return this.notify(
            rest[0]
              ? `No contact matches "${rest[0]}". See /list.`
              : `Who? Use ${cmd} <name>, or quote one of their messages and send ${cmd}.`,
          );
        }
        // Can be missing when an old message is quoted; a full Session ID always works.
        if (!store.state.contacts[id]) this.touchContact(id);
        const c = store.state.contacts[id];
        if (cmd === "/block") return this.block(id, itemId);
        if (cmd === "/files") return c.blocked ? this.notify(this.blockedNotice(id), itemId) : this.fetchHeld(id, itemId);
        if (!c.blocked) return this.notify(`${this.label(id)} isn't blocked.`);
        c.blocked = false;
        store.save();
        return this.notify(`${this.label(id)} can write to you again. What they sent while blocked is gone.`);
      }
      case "/read": {
        if (!config.readReceipts) return this.notify("Read receipts are turned off (READ_RECEIPTS=off).");
        const arg = rest[0];
        let ids: string[] = [];
        if (!arg) ids = store.state.active ? [store.state.active] : [];
        else if (arg === "all") ids = Object.keys(store.state.unread);
        else {
          const id = this.resolveContact(arg);
          if (!id) return this.notify(`No contact matches "${arg}". See /list.`);
          ids = [id];
        }
        const pending = ids.filter((id) => store.state.unread[id]?.length);
        if (!pending.length) return this.notify("Nothing unread to report.");
        const results = await Promise.all(pending.map((id) => this.markRead(id)));
        const told = pending.filter((_, i) => results[i]).map((id) => this.label(id));
        if (told.length === pending.length) return this.notify(`Told ${told.join(", ")} that you read their messages.`);
        return this.notify(`⚠️ Couldn't send the read receipt${told.length ? ` to everyone (sent to ${told.join(", ")})` : ""}. It will be retried with your next reply.`);
      }
      case "/name": {
        const [who, ...nameParts] = rest;
        const newAlias = nameParts.join("").toLowerCase().replace(/[^a-z0-9]/g, "");
        if (!who || !newAlias) return this.notify("Usage: /name <name> <new name>");
        const id = this.resolveContact(who);
        if (!id) return this.notify(`No contact matches "${who}".`);
        const clash = Object.entries(store.state.contacts).find(([k, c]) => c.alias === newAlias && k !== id);
        if (clash) return this.notify(`"${newAlias}" is already used.`);
        store.state.contacts[id].alias = newAlias;
        store.save();
        return this.notify(`Renamed to ${newAlias}.`);
      }
      case "/status": {
        const s = store.state;
        const poll = this.lastPollOk ? `${Math.round((Date.now() - this.lastPollOk) / 1000)}s ago` : "not yet";
        return this.notify(
          [
            `Session ID: ${shortId(this.mySessionId)}`,
            `Network: ${this.network.status()}`,
            `Last successful Session check: ${poll}${this.lastPollError ? ` (last error: ${this.lastPollError})` : ""}`,
            `Waiting to forward here: ${s.toSimplex.length}`,
            this.queueLine(),
            ...(this.waitingForPhone ? [`Waiting to reach your phone: ${this.waitingForPhone}`] : []),
            `Current chat: ${s.active ? this.label(s.active) : "none"}`,
          ].join("\n"),
        );
      }
      default:
        return this.notify(`Unknown command ${cmd}. Send /help, or start with // to send a literal "/".`);
    }
  }

  private queueLine(): string {
    const q = store.state.toSession;
    if (!q.length) return "Waiting to send to Session: 0";
    const o = q[0];
    const now = Date.now();
    const next = o.nextAt > now ? `next try in ${Math.round((o.nextAt - now) / 1000)}s` : "trying now";
    return (
      `Waiting to send to Session: ${q.length} (oldest ${ago(now - o.createdAt)}, ` +
      `${o.tries} failed ${o.tries === 1 ? "try" : "tries"}, ${next}` +
      `${o.lastError ? `, last error: ${o.lastError}` : ""})`
    );
  }

  private resolveContact(q: string): string | undefined {
    const query = q.toLowerCase().replace(/^@/, "");
    if (/^05[0-9a-f]{64}$/.test(query)) {
      if (!store.state.contacts[query]) this.touchContact(query);
      return query;
    }
    const entries = Object.entries(store.state.contacts);
    const exact = entries.find(([, c]) => c.alias === query);
    if (exact) return exact[0];
    if (query.length < 3) return undefined;
    const matches = entries.filter(
      ([id, c]) =>
        c.alias.startsWith(query) ||
        id.startsWith(query) ||
        (c.displayName ?? "").toLowerCase().startsWith(query),
    );
    return matches.length === 1 ? matches[0][0] : undefined;
  }

  private setActive(sessionId: string) {
    if (store.state.active === sessionId) return;
    store.state.active = sessionId;
    store.save();
  }

  // ---------------------------------------------------------------- queues

  private notify(text: string, quotedItemId?: number) {
    const owner = store.state.owner;
    if (!owner || !this.simplex.connected) {
      log.info(`Reply to you not sent (${owner ? "SimpleX not connected" : "not paired"})`);
      return;
    }
    this.sendNotice(owner.contactId, text, quotedItemId)
      .then(() => log.info("Reply to you queued in SimpleX"))
      .catch((e) => log.warn("Could not send notice:", errMsg(e)));
  }

  private async sendNotice(contactId: number, text: string, quotedItemId?: number) {
    for (const piece of splitText(text)) {
      await this.simplex.sendToContact(contactId, { text: piece, quotedItemId });
      quotedItemId = undefined;
    }
  }

  private enqueueToSession(item: Omit<OutboundItem, "id" | "createdAt" | "tries" | "nextAt">) {
    const sentAt = this.uniqueTime();
    store.state.toSession.push({
      ...item,
      timer: store.state.contacts[item.to]?.timer,
      id: crypto.randomUUID(),
      createdAt: Date.now(),
      sentAt,
      tries: 0,
      nextAt: 0,
    });
    store.addRef(item.ownerItemId, { sessionId: item.to, timestamp: sentAt, own: true });
    store.flush();
    void this.pumpToSession();
  }

  /** Session identifies messages by sender and time, so no two may share one (2 = parts per reply). */
  private uniqueTime() {
    this.lastSentAt = Math.max(Date.now(), this.lastSentAt + 2);
    return this.lastSentAt;
  }

  /** Forward queued Session messages to your SimpleX profile, oldest first. */
  private async pumpToSimplex() {
    const owner = store.state.owner;
    if (this.pumpingSimplex || !owner || !this.simplex.connected) return;
    this.pumpingSimplex = true;
    try {
      while (store.state.toSimplex.length && this.simplex.connected && !this.stopped) {
        const item = store.state.toSimplex[0];
        if (secondsLeft(item) === 0) {
          (item.downloaded ?? []).forEach((d) => safeRm(d.path));
          await this.sendNotice(
            owner.contactId,
            `⏳ A disappearing message from ${this.label(item.from)} ran out before it could reach you.`,
          );
          store.state.toSimplex.shift();
          store.flush();
          continue;
        }
        if (!item.downloaded) {
          const ok = await this.downloadAttachments(item);
          if (!ok) break; // retry later, keep order
        }
        try {
          await this.forward(owner.contactId, item);
        } catch (e) {
          if (!(await this.skipRefused(owner.contactId, item, e))) throw e;
        }
        store.state.toSimplex.shift();
        store.flush();
        if (item.deleted) this.queueDeletion(item.from, item.timestamp);
      }
    } catch (e) {
      log.warn("Forwarding to SimpleX failed, will retry:", errMsg(e));
    } finally {
      this.pumpingSimplex = false;
    }
  }

  /**
   * One message that SimpleX refuses must not hold up all the others. Returns true when it
   * was given up on. That only happens if SimpleX accepts the notice about it, which shows
   * that the message is the problem and not the connection to you.
   */
  private async skipRefused(contactId: number, item: InboundItem, e: unknown): Promise<boolean> {
    if (!(e instanceof SimplexCommandError)) return false;
    item.refused = (item.refused ?? 0) + 1;
    store.save();
    if (item.refused < MAX_REFUSED) return false;
    const what = item.filesSent !== undefined ? "An attachment" : "A message";
    await this.sendNotice(
      contactId,
      `⚠️ ${what} from ${this.label(item.from)} couldn't be shown here (${errMsg(e)}). Ask them to send it again, or read it in the Session app.`,
    );
    log.warn("Skipped a message that SimpleX refuses:", errMsg(e));
    (item.downloaded ?? []).slice(item.filesSent ?? 0).forEach((f) => safeRm(f.path));
    return true;
  }

  private async downloadAttachments(item: InboundItem): Promise<boolean> {
    // Being offline says nothing about the attachment, so it doesn't count as a try.
    if (item.attachments.length && !this.network.isReady()) return false;
    const downloaded: { path: string; name: string }[] = [];
    let failed = 0;
    for (const att of item.attachments) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const file: File = await this.session.getFile(deserializeAttachment(att) as any);
        const name = safeName(file.name || att.name || `attachment-${att.id}`);
        const p = path.join(paths.incoming, `${crypto.randomUUID().slice(0, 8)}-${name}`);
        await Bun.write(p, file);
        fs.chmodSync(p, 0o600);
        downloaded.push({ path: p, name });
      } catch (e) {
        failed++;
        log.warn("Attachment download failed:", errMsg(e));
      }
    }
    if (failed && item.tries + 1 < MAX_DOWNLOAD_TRIES) {
      item.tries++;
      downloaded.forEach((d) => safeRm(d.path));
      store.save();
      return false;
    }
    item.downloaded = downloaded;
    item.failedAttachments = failed;
    store.save();
    return true;
  }

  private async forward(ownerContactId: number, item: InboundItem) {
    const base = { sessionId: item.from, groupId: item.groupId, timestamp: item.timestamp };
    const files = item.downloaded ?? [];
    // Fixed on the first try, so that retries split the text the same way.
    item.header ??= this.header(item);
    const top = [item.header];
    if (item.quoteText) top.push(`> ${oneLine(item.quoteText).slice(0, 120)}`);
    const notes: string[] = [];
    if (!item.text && files.length) notes.push(`📎 ${files.length} attachment${files.length > 1 ? "s" : ""}`);
    if (item.heldFiles?.length) {
      notes.push(
        `📎 Not downloaded, because you haven't answered this person yet:\n` +
          item.heldFiles.slice(0, 20).map((f) => `   ${f}`).join("\n") +
          `\nTo get them: /files ${store.state.contacts[item.from]?.alias ?? item.from}`,
      );
    }
    if (item.failedAttachments) notes.push(`⚠️ ${item.failedAttachments} attachment(s) could not be downloaded`);

    const bodies = item.text ? splitText(item.text, SIMPLEX_MAX_JSON - 1500) : [undefined];
    for (let i = item.piecesSent ?? 0; i < bodies.length; i++) {
      const head = i === 0 ? top : [`${item.header} (${i + 1}/${bodies.length})`];
      const lines = [...head, ...(bodies[i] !== undefined ? [bodies[i]!] : []), ...(i === bodies.length - 1 ? notes : [])];
      const sent = await this.simplex.sendToContact(ownerContactId, { text: lines.join("\n"), ttl: secondsLeft(item) });
      const skipLines = bodies[i] === undefined ? lines.length : head.length;
      if (sent.itemId !== undefined) store.addRef(sent.itemId, { ...base, skipLines });
      item.piecesSent = i + 1;
      store.flush();
    }
    for (let i = item.filesSent ?? 0; i < files.length; i++) {
      item.filesSent = i;
      const r = await this.simplex.sendToContact(ownerContactId, {
        text: "",
        filePath: files[i].path,
        ttl: secondsLeft(item),
      });
      if (r.itemId !== undefined) store.addRef(r.itemId, { ...base, skipLines: 0 });
      if (r.fileId !== undefined) store.state.sentFiles[String(r.fileId)] = files[i].path;
      item.filesSent = i + 1;
      store.flush();
    }
  }

  private header(item: InboundItem) {
    const c = store.state.contacts[item.from];
    const who = c?.displayName ? `*${c.displayName}* · ${c.alias}` : `*${c?.alias ?? shortId(item.from)}*`;
    const prefix = item.groupId ? `👥 ${shortId(item.groupId)} – ` : "";
    const clock = item.timer ? " ⏳" : "";
    const hint =
      item.groupId || item.from === store.state.active ? "" : "  ↩︎ quote to reply";
    return `${prefix}${who}${item.newContact ? " 🆕" : ""}${clock}${hint}`;
  }

  /** Send queued replies to Session, retrying with backoff while offline. */
  private async pumpToSession() {
    if (this.pumpingSession || !this.network.isReady()) return;
    this.pumpingSession = true;
    try {
      const now = Date.now();
      // A reply waits for earlier ones to the same person, so they arrive in order.
      const held = new Set<string>();
      for (const item of [...store.state.toSession]) {
        if (this.stopped) break;
        if (held.has(item.to)) continue;
        if (item.nextAt > now) {
          held.add(item.to);
          continue;
        }
        try {
          await this.sendToSession(item);
          this.removeOutbound(item);
          item.files.forEach((f) => safeRm(f.path));
          this.touchContact(item.to);
          this.react(item.ownerItemId, "✅");
          log.info(`Delivered your reply to ${shortId(item.to)} on Session`);
        } catch (e) {
          const msg = errMsg(e);
          const permanent =
            /validation/i.test((e as Error)?.name ?? "") ||
            /invalid session id|must be a hex|attachment size|must be instances of file/i.test(msg);
          item.tries++;
          item.lastError = msg.slice(0, 200);
          if (permanent || now - item.createdAt > config.sendGiveUpMs) {
            log.warn("Giving up sending to Session:", msg);
            this.removeOutbound(item);
            item.files.forEach((f) => safeRm(f.path));
            this.notify(`⚠️ Not delivered to ${this.label(item.to)}: ${msg}`, item.ownerItemId);
          } else {
            held.add(item.to);
            const wait = sendDelay(item.tries);
            item.nextAt = Date.now() + wait;
            log.warn(`Sending to Session failed (try ${item.tries}), retrying in ${Math.round(wait / 1000)}s: ${msg}`);
            // Repeated failures: fresh Tor circuit and a fresh list of Session nodes.
            if (item.tries >= 2) {
              this.network.newCircuit?.();
              resetNodes(this.session, true);
            }
          }
          store.save();
        }
      }
    } finally {
      this.pumpingSession = false;
    }
  }

  private async sendToSession(item: OutboundItem) {
    const files: File[] = [];
    for (const f of item.files) {
      const data = await Bun.file(f.path).arrayBuffer();
      files.push(new File([data], f.name, { type: f.contentType }));
    }
    const to = item.to;
    // Your replies disappear for them the way they have set it up (see the Session.js patch).
    const disappear = item.timer && { disappear: item.timer };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parts: any[] =
      item.voice && files[0]
        ? [{ to, voiceMessage: files[0], ...disappear }, ...(item.text ? [{ to, text: item.text, ...disappear }] : [])]
        : [
            {
              to,
              ...(item.text && { text: item.text }),
              ...(files.length && { attachments: files }),
              ...(item.quote && { replyToMessage: item.quote }),
              ...disappear,
            },
          ];
    item.sentAt ??= this.uniqueTime();
    for (let part = item.partsDone ?? 0; part < parts.length; part++) {
      // Did the last attempt get through after all, after we had stopped waiting for it?
      const previous = this.attempts.get(item.id);
      if (!(previous?.part === part && previous.ctx.stored)) {
        await this.sendPart(item.id, part, item.sentAt + part, parts[part]);
      }
      item.partsDone = part + 1;
      store.flush();
    }
  }

  /** One attempt. Counts as sent as soon as the contact's copy is stored, whatever happens after. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async sendPart(itemId: string, part: number, timestamp: number, args: any) {
    const stop = new AbortController();
    const ctx: SendContext = { to: args.to, timestamp, signal: stop.signal, stored: false };
    this.attempts.set(itemId, { part, ctx });
    try {
      const sending = runSend(ctx, () => this.session.sendMessage(args));
      await withTimeout(sending, config.sendTimeoutMs, "sending to Session timed out");
    } catch (e) {
      stop.abort();
      if (!ctx.stored) throw e;
    }
  }

  private removeOutbound(item: OutboundItem) {
    this.attempts.delete(item.id);
    store.state.toSession = store.state.toSession.filter((i) => i.id !== item.id);
    store.flush();
  }

  private react(itemId: number, emoji: string) {
    const owner = store.state.owner;
    if (!owner || !this.simplex.connected) return;
    this.simplex.react(owner.contactId, itemId, emoji).catch(() => {});
  }

  /** Remove leftovers older than two weeks (e.g. after a crash mid-transfer). */
  private cleanupOldFiles() {
    const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
    const keep = new Set([
      ...Object.values(store.state.sentFiles),
      ...store.state.toSession.flatMap((i) => i.files.map((f) => f.path)),
      ...store.state.toSimplex.flatMap((i) => (i.downloaded ?? []).map((d) => d.path)),
    ]);
    for (const dir of [paths.incoming, paths.simplexFiles]) {
      for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
        const p = path.join(dir, name);
        try {
          const st = fs.statSync(p);
          if (st.isFile() && st.mtimeMs < cutoff && !keep.has(p)) fs.rmSync(p);
        } catch {}
      }
    }
  }
}

// ---------------------------------------------------------------- helpers

/** The disappearing-message timer a message came with. */
function timerOf(m: SessionMessage): Timer | undefined {
  const c = m.getContent?.();
  // Older Session versions put it into the data message, and it counted from reading.
  const seconds = c?.expirationTimer || c?.dataMessage?.expireTimer || 0;
  if (!(seconds > 0)) return undefined;
  return { type: c?.expirationType === 2 ? "deleteAfterSend" : "deleteAfterRead", seconds: Math.floor(seconds) };
}

/**
 * How long a message may still be shown. "After sending" keeps running while the message
 * waits here; "after reading" starts when you open it. 0 = already over.
 */
function secondsLeft(item: InboundItem): number | undefined {
  if (!item.timer) return undefined;
  if (item.timer.type === "deleteAfterRead") return item.timer.seconds;
  return Math.max(0, Math.ceil(item.timer.seconds - Math.max(0, Date.now() - item.timestamp) / 1000));
}

function describeTimer(t: Timer): string {
  const units: [number, string][] = [[604_800, "week"], [86_400, "day"], [3600, "hour"], [60, "minute"], [1, "second"]];
  const [size, name] = units.find(([u]) => t.seconds % u === 0 && t.seconds >= u)!;
  const n = t.seconds / size;
  return `${n} ${name}${n > 1 ? "s" : ""} after ${t.type === "deleteAfterSend" ? "sending" : "reading"}`;
}

function cleanName(name: string | undefined, sessionId: string): string | undefined {
  if (!name) return undefined;
  const n = name.replace(/[\r\n*_~`]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
  // Session.js fills in "(05ab...cd12)" when the sender has no display name.
  if (!n || n === `(${sessionId.slice(0, 4)}...${sessionId.slice(-4)})`) return undefined;
  return n;
}

/** The quoted text, taken from the quote itself and without the lines the bridge added on top. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function quotedText(ref: Ref, quotedItem: any): string | undefined {
  const lines = String(quotedItem?.content?.text ?? "").split("\n");
  // References saved before 0.4.0 don't know the line count: drop the name, and a quote below it.
  const skip = ref.own ? 0 : (ref.skipLines ?? (lines[1]?.startsWith("> ") ? 2 : 1));
  return lines.slice(skip).join("\n").slice(0, 200) || undefined;
}

function oneLine(s: string) {
  return s.replace(/\s+/g, " ").trim();
}

function safeName(name: string) {
  return name.replace(/[/\\:\0]/g, "_").replace(/^\.+/, "_").slice(0, 100) || "file";
}

function describeFile(a: SerializedAttachment): string {
  const name = oneLine(safeName(a.name || a.contentType || "file")).slice(0, 60);
  if (!a.size) return name;
  return `${name} (${a.size < 1e6 ? `${Math.max(1, Math.round(a.size / 1000))} KB` : `${(a.size / 1e6).toFixed(1)} MB`})`;
}

function safeRm(p: string) {
  try {
    fs.rmSync(p, { force: true });
  } catch {}
}

function b64(u?: Uint8Array) {
  return u ? Buffer.from(u).toString("base64") : undefined;
}

function serializeAttachment(a: SessionMessage["attachments"][number]): SerializedAttachment {
  return {
    id: a.id,
    name: a.name,
    size: a.size,
    caption: a.caption,
    contentType: a.metadata?.contentType,
    width: a.metadata?.width,
    height: a.metadata?.height,
    key: b64(a._key),
    digest: b64(a._digest),
  };
}

function deserializeAttachment(a: SerializedAttachment) {
  return {
    id: a.id,
    name: a.name,
    size: a.size,
    caption: a.caption,
    metadata: { contentType: a.contentType, width: a.width, height: a.height },
    _key: a.key ? new Uint8Array(Buffer.from(a.key, "base64")) : undefined,
    _digest: a.digest ? new Uint8Array(Buffer.from(a.digest, "base64")) : undefined,
  };
}

const MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  mp4: "video/mp4",
  mov: "video/quicktime",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  pdf: "application/pdf",
  txt: "text/plain",
  zip: "application/zip",
};

function guessType(fileName: string, msgType: string) {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  if (MIME[ext]) return MIME[ext];
  if (msgType === "image") return "image/jpeg";
  if (msgType === "voice") return "audio/mp4";
  if (msgType === "video") return "video/mp4";
  return "application/octet-stream";
}

function ago(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s}s`;
  return formatDuration(ms);
}

/** Rejects if `p` takes longer than `ms`. (A late result of `p` is ignored.) */
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(what)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
