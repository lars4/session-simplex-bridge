import type { Session } from "@session.js/client";
import { log, errMsg } from "./log.ts";
import { currentSend, outsideSend } from "./send-context.ts";
import { circuitFor, onCircuit } from "./circuit.ts";

// Sits between Session.js and its network module. It puts every request on the Tor circuit
// for the Session ID it reveals (see circuit.ts), and fixes three things:
//
// 1. Session.js sends every message twice: to the contact, then a copy to your own
//    account (so your other devices show it). It reports failure if either one fails,
//    and retrying then sends the contact the same message again. Here only the contact's
//    copy counts; a failed own copy is retried quietly in the background.
// 2. An attempt the bridge gave up on is really stopped, so it can't arrive later in
//    addition to its retry.
// 3. When Session moves an account to other nodes, Session.js keeps asking the old ones.
//    resetNodes() makes it look them up again.

type Net = { onRequest(type: any, body: any): Promise<any> };
const STORE = "/store"; // RequestType.Store

export class SessionNetwork {
  private inner: Net;

  constructor(
    net: Net,
    private retryDelaysMs = [10_000, 60_000, 5 * 60_000],
  ) {
    this.inner = {
      onRequest: (type, body) => onCircuit(circuitFor(type, body), () => net.onRequest(type, body)),
    };
  }

  async onRequest(type: any, body: any): Promise<any> {
    const ctx = currentSend();
    if (!ctx) return this.inner.onRequest(type, body);

    if (ctx.stored) {
      // The contact has the message. What follows is only the copy for your own account.
      if (type !== STORE) return this.inner.onRequest(type, body);
      const copy = { ...body, timestamp: Date.now() };
      try {
        return await this.inner.onRequest(type, copy);
      } catch (e) {
        log.info("Copy of your reply for your own Session devices failed, retrying in the background:", errMsg(e));
        outsideSend(() => void this.retryCopy(copy));
        return { hash: "own-copy-pending" };
      }
    }

    if (ctx.signal.aborted) throw new Error("sending was stopped");
    if (type !== STORE || body.destination !== ctx.to) return this.inner.onRequest(type, body);
    // The message itself keeps its original time; the storage request needs the current one.
    const res = await this.inner.onRequest(type, { ...body, timestamp: Date.now() });
    ctx.stored = true;
    return res;
  }

  private async retryCopy(body: any) {
    for (const delay of this.retryDelaysMs) {
      await Bun.sleep(delay);
      try {
        await this.inner.onRequest(STORE, { ...body, timestamp: Date.now() });
        return;
      } catch {}
    }
    log.info("Gave up on the copy for your own Session devices. Your contact did get the message.");
  }
}

/** Makes Session.js stamp a message with the time from the send context, also on retries. */
export function useStableTimestamps(session: Session) {
  session.getNowWithNetworkOffset = () => currentSend()?.timestamp ?? Date.now();
}

/** Forget which nodes hold our account, and optionally the whole node list. */
export function resetNodes(session: Session, alsoNodeList: boolean) {
  const s = session as any; // protected fields of Session.js 0.0.57 (version is pinned)
  s.ourSwarm = undefined;
  s.ourSwarms = undefined;
  if (alsoNodeList) s.snodes = undefined;
}
