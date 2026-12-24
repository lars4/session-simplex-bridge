import { DeliveryWatch, waitingItems } from "../src/delivery.ts";
import { splitText } from "../src/split.ts";
import { ok, done } from "./util.ts";

const items = (s: string) => s.split(" ").map((x, i) => ({ id: i + 1, status: x }));
const ids = (s: string) => waitingItems(items(s)).map((i) => i.id).join();
ok(ids("sndRcvd sndRcvd sndNew sndNew") === "3,4", "messages after the last delivered one are waiting");
ok(ids("sndNew sndRcvd") === "", "an old leftover before a delivered message isn't stuck");
ok(ids("sndSent sndWarning sndErrorAuth sndNew") === "2,4", "warnings count as waiting, final errors don't");
ok(ids("sndNew") === "1", "a single waiting message is found");

const run = (w: DeliveryWatch, n: number, waiting: number[]) => {
  const out: string[] = [];
  for (let i = 1; i <= n; i++) { const a = w.tick(waiting.map((id) => ({ id, status: "sndNew" }))); if (a) out.push(`${i}:${a}`); }
  return out.join();
};
ok(run(new DeliveryWatch(), 5, [9]) === "", "a few minutes of waiting is normal");
ok(run(new DeliveryWatch(), 40, [9]) === "6:restart-simplex,17:restart-all,38:restart-all", "restarts SimpleX after 5 min, then Tor too, with growing pauses: " + run(new DeliveryWatch(), 40, [9]));
{
  const w = new DeliveryWatch();
  let acted = 0;
  for (let i = 1; i < 60; i++) if (w.tick([{ id: i, status: "sndNew" }])) acted++;
  ok(acted === 0, "busy but moving queue never triggers a restart");
  run(w, 4, [99]); w.tick([]);
  ok(run(w, 5, [100]) === "", "delivery resets the count");
}
const hard = "\"\\\n\u0001é🎉".repeat(3000);
const p = splitText(hard, 5000);
ok(p.join("") === hard && p.every((x) => Buffer.byteLength(JSON.stringify(x)) <= 5000), "splitting is lossless and respects the limit with special characters");
ok(splitText("short").length === 1 && splitText("").length === 1, "short text stays whole");
done();
