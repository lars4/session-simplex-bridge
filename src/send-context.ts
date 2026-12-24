import { AsyncLocalStorage } from "node:async_hooks";

/**
 * One attempt to send one message to a Session contact. Everything Session.js does for
 * that attempt (lookups, uploads, storing the message) can see it.
 */
export type SendContext = {
  to: string;
  /** Sent-time of the message. The same for every retry, so Session apps recognise a repeat. */
  timestamp: number;
  /** Fires when the bridge gives up on this attempt. */
  signal: AbortSignal;
  /** True once a Session node has accepted the contact's copy. */
  stored: boolean;
};

const sending = new AsyncLocalStorage<SendContext>();

export const currentSend = () => sending.getStore();
export const runSend = <T>(ctx: SendContext, fn: () => Promise<T>): Promise<T> => sending.run(ctx, fn);
export const outsideSend = <T>(fn: () => T): T => sending.exit(fn);
