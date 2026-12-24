import { CHECKS, newer } from "../scripts/check-updates.ts";
import { ok, done } from "./util.ts";

ok(newer("16.0.10", "16.0.9") && newer("7.3.0", "7.2.0") && newer("1.0.15.1", "1.0.15") && newer("1.0", "0.9.9"), "recognises newer versions");
ok(!newer("7.2.0", "7.2.0") && !newer("7.2", "7.2.0") && !newer("0.0.9", "0.0.57"), "same or older isn't newer");
ok(CHECKS.every((c) => /^\d+(\.\d+)+$/.test(c.pinned())), "finds every pinned version: " + CHECKS.map((c) => `${c.name} ${c.pinned()}`).join(", "));
done();
