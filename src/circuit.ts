import { AsyncLocalStorage } from "node:async_hooks";

// Tor puts connections with different SOCKS usernames on different circuits. Every
// Session ID gets its own name here, so one Tor exit doesn't see both your own ID (when
// checking for messages) and the ID of someone you write to.

const current = new AsyncLocalStorage<string>();
const salt = crypto.randomUUID(); // names change with every start and never show the ID

export const currentCircuit = () => current.getStore();
export const onCircuit = <T>(name: string, fn: () => T): T => current.run(name, fn);

/** The circuit a Session.js request belongs on, judged by whose ID it reveals. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function circuitFor(type: string, body: any): string {
  const id: unknown = body?.destination ?? body?.pubkey ?? body?.namespaces?.[0]?.pubkey;
  if (typeof id === "string") {
    return "id" + new Bun.CryptoHasher("sha256").update(salt + id).digest("hex").slice(0, 16);
  }
  if (type === "/get_snodes") return "nodes";
  // File transfers and anything else: a circuit of their own each time.
  return "one" + crypto.randomUUID().replaceAll("-", "").slice(0, 16);
}
