import fs from "node:fs";
import path from "node:path";
import { log, errMsg } from "./log.ts";

// A sign of life for a program that watches this one (e.g. macping). The bridge can't
// report that it is dead, but the watcher sees that this file is no longer touched.
// It says "ok" or "problem", and nothing about what the bridge is or does.

const PATIENCE = 30; // checks in a row (one a minute) before it says "problem"

export class SignOfLife {
  private bad = 0;
  private lastError = "";

  constructor(private file: string | undefined) {}

  beat(trouble: boolean) {
    if (!this.file) return;
    this.bad = trouble ? this.bad + 1 : 0;
    try {
      // The watcher's folder must exist: without the watcher there is nobody to tell.
      if (!fs.existsSync(path.dirname(this.file))) throw new Error(`no folder ${path.dirname(this.file)}`);
      fs.writeFileSync(this.file, this.bad >= PATIENCE ? "problem\n" : "ok\n", { mode: 0o600 });
      this.lastError = "";
    } catch (e) {
      const msg = errMsg(e);
      if (msg !== this.lastError) log.warn("Can't write the sign of life (ALIVE_FILE):", msg);
      this.lastError = msg;
    }
  }
}
