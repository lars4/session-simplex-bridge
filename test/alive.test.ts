import fs from "node:fs";
import path from "node:path";
import { SignOfLife } from "../src/alive.ts";
import { limitLog } from "../src/log.ts";
import { ok, done } from "./util.ts";

const dir = process.env.BRIDGE_DATA_DIR!;
const file = path.join(dir, "Bridge");
const read = () => fs.readFileSync(file, "utf8").trim();
const s = new SignOfLife(file);
s.beat(false);
ok(read() === "ok", "says ok while everything works");
for (let i = 0; i < 29; i++) s.beat(true);
ok(read() === "ok", "a short problem isn't reported");
s.beat(true);
ok(read() === "problem", "a problem of 30 minutes is");
s.beat(false);
ok(read() === "ok", "and it ends as soon as things work again");
new SignOfLife(undefined).beat(true);
new SignOfLife(path.join(dir, "nope", "x")).beat(true);
ok(!fs.existsSync(path.join(dir, "nope")), "off by default, and it creates no folders");

// The log, opened for appending like launchd does it.
const log = path.join(dir, "test.log");
const fd = fs.openSync(log, "a");
const line = (i: number) => `line ${String(i).padStart(6, "0")}\n`;
for (let i = 0; i < 1000; i++) fs.writeSync(fd, line(i));
limitLog(log, 20_000, 1000, fd);
ok(fs.statSync(log).size === 12_000, "a small log is left alone");
limitLog(log, 10_000, 1000, fd);
const old = fs.readFileSync(log + ".1", "utf8");
ok(old.endsWith(line(999)) && old.startsWith("line ") && old.length < 1000, "a big one keeps its newest part, in whole lines");
fs.writeSync(fd, "after\n");
ok(fs.readFileSync(log, "utf8") === "after\n", "and writing goes on in the emptied file");
const other = fs.openSync(path.join(dir, "other"), "w");
fs.writeSync(other, "x".repeat(20_000));
limitLog(log, 10_000, 1000, other);
ok(fs.statSync(path.join(dir, "other")).size === 20_000, "a different output file is never touched");
done();
