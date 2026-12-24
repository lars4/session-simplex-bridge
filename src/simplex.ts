import fs from "node:fs";
import path from "node:path";
import type { Subprocess } from "bun";
import { config, paths } from "./config.ts";
import { log, errMsg } from "./log.ts";
import type { FromHost, ToHost } from "./simplex-host.ts";

// Starts the SimpleX library in its own process (simplex-host.ts) and sends it commands
// (https://github.com/simplex-chat/simplex-chat/tree/stable/bots).

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ChatResp = { type: string; [key: string]: any };

export class SimplexCommandError extends Error {
  constructor(
    public cmd: string,
    public resp: ChatResp,
  ) {
    super(`SimpleX command failed (${cmd.split(" ")[0]}): ${describeError(resp)}`);
  }
}

function describeError(resp: ChatResp): string {
  const e = resp.chatError;
  if (!e) return resp.type;
  const inner = e.storeError ?? e.errorType ?? e.agentError ?? e.chatError;
  return inner?.type ? `${e.type}/${inner.type}` : e.type;
}

type Pending = {
  resolve: (r: ChatResp) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cmd: string;
};

const HOST = path.join(import.meta.dir, "simplex-host.ts");

export class SimplexClient {
  private proc: Subprocess<"ignore", "pipe", "pipe"> | undefined;
  private lastId = 0;
  private pending = new Map<number, Pending>();
  private stopped = false;
  private restartDelay = 5000;

  connected = false;
  onEvent: (ev: ChatResp) => void = () => {};
  onConnected: () => void = () => {};
  onFatal: () => void = () => {};

  /** socksProxy: "127.0.0.1:port" to route everything through Tor, with no direct fallback. */
  constructor(
    private dbKey: string,
    private socksProxy?: string,
  ) {}

  start() {
    this.spawn();
  }

  async stop() {
    this.stopped = true;
    if (this.proc) await this.end(this.proc);
  }

  /** Restarts SimpleX. It sends everything that is still waiting once it is back. */
  async restart() {
    const proc = this.proc;
    if (this.stopped || !proc || proc.exitCode !== null) return;
    this.restartDelay = 2000;
    await this.end(proc); // the exit handler starts a new one
  }

  private async end(proc: Subprocess) {
    if (proc.exitCode !== null) return;
    try {
      proc.send({ stop: true } satisfies ToHost);
    } catch {
      proc.kill("SIGTERM");
    }
    await Promise.race([proc.exited, Bun.sleep(8000)]);
    if (proc.exitCode === null) proc.kill("SIGKILL");
  }

  private spawn() {
    if (this.stopped) return;
    if (!fs.existsSync(path.join(config.simplexLibDir, "addon.node"))) {
      log.error(`The SimpleX library is missing (${config.simplexLibDir}). Run ./install.sh`);
      this.scheduleRespawn();
      return;
    }
    log.info("Starting SimpleX");
    const proc = Bun.spawn([process.execPath, HOST, ...(this.socksProxy ? ["--socks", this.socksProxy] : ["--direct"])], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      serialization: "json",
      // A UTF-8 locale: the background service has none, and file names may need it.
      env: {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        LANG: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8",
      },
      ipc: (m) => {
        if (this.proc === proc) this.onHostMessage(m as FromHost);
      },
    });
    this.proc = proc;
    void this.pipeOutput(proc.stdout, "out");
    void this.pipeOutput(proc.stderr, "err");
    void proc.exited.then((code) => {
      if (this.proc !== proc) return;
      if (!this.stopped) log.warn(`SimpleX stopped (code ${code})`);
      this.setDisconnected(new Error("SimpleX stopped"));
      this.scheduleRespawn();
    });
    proc.send({
      init: {
        libDir: config.simplexLibDir,
        dbPath: paths.simplexDb,
        dbKey: this.dbKey,
        filesFolder: paths.simplexFiles,
        tempFolder: paths.simplexTmp,
        botName: config.simplexBotName,
      },
    } satisfies ToHost);
  }

  private scheduleRespawn() {
    if (this.stopped) return;
    const delay = this.restartDelay;
    this.restartDelay = Math.min(this.restartDelay * 2, 5 * 60 * 1000);
    log.info(`Restarting SimpleX in ${Math.round(delay / 1000)}s`);
    setTimeout(() => this.spawn(), delay);
  }

  private async pipeOutput(stream: ReadableStream<Uint8Array>, kind: string) {
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for await (const chunk of stream) {
        buf += decoder.decode(chunk, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (line) log.info(`[simplex ${kind}]`, line.slice(0, 400));
        }
      }
    } catch {}
  }

  private setDisconnected(err: Error) {
    this.connected = false;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  private onHostMessage(m: FromHost) {
    if ("ready" in m) {
      this.connected = true;
      this.restartDelay = 5000;
      log.info("SimpleX is ready");
      try {
        this.onConnected();
      } catch (e) {
        log.error("onConnected handler failed:", errMsg(e));
      }
    } else if ("fatal" in m) {
      log.error("SimpleX could not start:", m.fatal);
      this.onFatal();
    } else if ("event" in m) {
      const ev = m.event as ChatResp;
      try {
        if (typeof ev?.type === "string") this.onEvent(ev);
      } catch (e) {
        log.error(`Handling SimpleX event ${ev.type} failed:`, errMsg(e));
      }
    } else {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.result) p.resolve(m.result as ChatResp);
      else p.reject(new SimplexCommandError(p.cmd, { type: "chatCmdError", chatError: m.error }));
    }
  }

  cmd(cmd: string, timeoutMs = 120_000): Promise<ChatResp> {
    const proc = this.proc;
    if (!proc || !this.connected) return Promise.reject(new Error("SimpleX not connected"));
    const id = ++this.lastId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`SimpleX command timed out (${cmd.split(" ")[0]})`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, cmd });
      proc.send({ id, cmd } satisfies ToHost);
    });
  }

  // ---- Typed helpers for the commands the bridge uses ----

  async activeUserId(): Promise<number> {
    const r = await this.cmd("/user");
    return r.user.userId;
  }

  async createInvitation(userId: number) {
    const r = await this.cmd(`/_connect ${userId}`);
    const link: string = r.connLinkInvitation.connShortLink ?? r.connLinkInvitation.connFullLink;
    return {
      link,
      connId: r.connection.pccConnId as number,
      agentConnId: r.connection.pccAgentConnId as string,
    };
  }

  /** Lets SimpleX delete messages older than this from its database here (not on your phone). */
  async setHistoryLimit(userId: number, days: number) {
    await this.cmd(`/_ttl ${userId} ${Math.round(days * 86_400)}`);
  }

  /** Delivery status of the newest messages sent to a contact. */
  async sentItems(contactId: number, count = 100): Promise<{ id: number; status: string }[]> {
    const r = await this.cmd(`/_get chat @${contactId} count=${count}`);
    return (r.chat?.chatItems ?? [])
      .filter((i: any) => i.chatDir?.type === "directSnd" && i.content?.type === "sndMsgContent")
      .map((i: any) => ({ id: i.meta.itemId, status: i.meta.itemStatus?.type ?? "" }));
  }

  /** Sends one message to a contact; returns the SimpleX chat item id of the sent message. */
  async sendToContact(
    contactId: number,
    msg: { text: string; filePath?: string; quotedItemId?: number; ttl?: number },
  ): Promise<{ itemId?: number; fileId?: number }> {
    const composed = {
      ...(msg.filePath && { fileSource: { filePath: msg.filePath } }),
      ...(msg.quotedItemId !== undefined && { quotedItemId: msg.quotedItemId }),
      msgContent: msg.filePath ? { type: "file", text: msg.text } : { type: "text", text: msg.text },
      mentions: {},
    };
    const r = await this.cmd(`/_send @${contactId}${msg.ttl ? ` ttl=${msg.ttl}` : ""} json ${JSON.stringify([composed])}`);
    const ci = r.chatItems?.[0]?.chatItem;
    return { itemId: ci?.meta?.itemId, fileId: ci?.file?.fileId };
  }

  /** Deletes messages the bridge sent: for you too ("broadcast"), or only on this computer. */
  async deleteItems(contactId: number, itemIds: number[], mode: "broadcast" | "internal") {
    await this.cmd(`/_delete item @${contactId} ${itemIds.join(",")} ${mode}`);
  }

  /** Lets the bridge remove messages from your chat completely, if you allow it there as well. */
  async allowFullDelete(contactId: number) {
    await this.cmd(`/_set prefs @${contactId} ${JSON.stringify({ fullDelete: { allow: "yes" } })}`);
  }

  async react(contactId: number, itemId: number, emoji: string) {
    await this.cmd(
      `/_reaction @${contactId} ${itemId} on ${JSON.stringify({ type: "emoji", emoji })}`,
    );
  }

  async receiveFile(fileId: number) {
    await this.cmd(`/freceive ${fileId} approved_relays=on encrypt=off`);
  }
}
