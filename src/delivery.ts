// Notices when messages for you are stuck inside the SimpleX program, and what to do
// about it. Pure logic (no timers, no I/O) so it can be tested.

export type SentItem = { id: number; status: string };
export type DeliveryAction = "restart-simplex" | "restart-all";

const DELIVERED = new Set(["sndSent", "sndRcvd"]);
const WAITING = new Set(["sndNew", "sndWarning"]);

/**
 * The messages still waiting to leave this computer, oldest first. SimpleX delivers in
 * order, so anything older than the last delivered message isn't stuck.
 */
export function waitingItems(items: SentItem[]): SentItem[] {
  const out: SentItem[] = [];
  for (const it of [...items].sort((a, b) => b.id - a.id)) {
    if (DELIVERED.has(it.status)) break;
    if (WAITING.has(it.status)) out.unshift(it);
  }
  return out;
}

export class DeliveryWatch {
  private oldest: number | undefined;
  private checks = 0;
  private attempts = 0;

  /** `patience`: how many checks in a row (one a minute) before acting; doubles each time. */
  constructor(
    private patience = 5,
    private maxPatience = 120,
  ) {}

  /** True when even a restart hasn't got the messages out. */
  get stuck() {
    return this.attempts > 1;
  }

  /** Call once a minute while the network is up. Counting checks keeps sleep time out of it. */
  tick(waiting: SentItem[]): DeliveryAction | undefined {
    const oldest = waiting[0]?.id;
    if (oldest === undefined) {
      this.oldest = undefined;
      this.checks = this.attempts = 0;
      return undefined;
    }
    if (this.oldest === undefined || oldest > this.oldest) {
      // Something got through since the last check, so it isn't stuck.
      this.oldest = oldest;
      this.checks = 1;
      this.attempts = 0;
      return undefined;
    }
    this.checks++;
    if (this.checks <= Math.min(this.patience * 2 ** this.attempts, this.maxPatience)) return undefined;
    this.checks = 0;
    this.attempts++;
    return this.attempts === 1 ? "restart-simplex" : "restart-all";
  }
}
