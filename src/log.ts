import fs from "node:fs";

// Logs metadata only. Message contents are never written to the log.
function ts() {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

export const log = {
  info: (...args: unknown[]) => console.log(ts(), "INFO ", ...args),
  warn: (...args: unknown[]) => console.warn(ts(), "WARN ", ...args),
  error: (...args: unknown[]) => console.error(ts(), "ERROR", ...args),
};

export function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

/** Shortened Session ID for logs and headers: 05ab12…9f3c */
export function shortId(id: string) {
  return id.length > 12 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

/**
 * Keeps the background service's log small: above `max` its newest part moves to <file>.1 and
 * the file starts over. launchd keeps the file open, so it is emptied instead of replaced.
 * Does nothing when the output goes somewhere else, e.g. to a terminal.
 */
export function limitLog(file: string, max = 5_000_000, keep = 1_000_000, fd = 1) {
  try {
    const out = fs.fstatSync(fd);
    if (!out.isFile() || out.size <= max || fs.statSync(file).ino !== out.ino) return;
    const tail = Buffer.alloc(keep);
    const r = fs.openSync(file, "r");
    const n = fs.readSync(r, tail, 0, keep, out.size - keep);
    fs.closeSync(r);
    fs.writeFileSync(file + ".1", tail.subarray(tail.indexOf(10) + 1, n), { mode: 0o600 });
    fs.truncateSync(file);
    log.info(`Log restarted. The end of the old one is in ${file}.1`);
  } catch (e) {
    log.warn("Could not shorten the log:", errMsg(e));
  }
}
