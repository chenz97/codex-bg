import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const CLI = path.resolve(import.meta.dirname, "../src/codex-bg.mjs");
const INSTALL = path.resolve(import.meta.dirname, "../scripts/install.mjs");
const THREAD = "00000000-0000-7000-8000-000000000001";
const roots = [];
after(() => roots.forEach((r) => fs.rmSync(r, { recursive: true, force: true })));

// Records each call, then follows the plan: one "ok", "fail", "hang" or "noresume" per queue call.
const FAKE_CODEX = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2), dir = __dirname;
fs.appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify(args) + "\\n");
if (args[0] !== "queue") process.exit(0);
const plan = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf8"));
const step = plan.shift() ?? "ok";
fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify(plan));
if (step === "hang") { setTimeout(() => {}, 20000); return; }
if (step === "fail") { console.error("boom"); process.exit(1); }
if (step === "noresume") console.error("Warning: message was queued, but could not resume thread x: no daemon");
console.log("Queued message m for thread t.");
`;

function setup(plan = []) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-bg-test-")));
  roots.push(root);
  const file = (name) => path.join(root, name);
  fs.writeFileSync(file("fake-codex.cjs"), FAKE_CODEX, { mode: 0o755 });
  fs.writeFileSync(file("osascript"), `#!/bin/sh\nshift 2\necho "$1" >> "${file("notifications")}"\n`, { mode: 0o755 });
  fs.writeFileSync(file("notify-send"), `#!/bin/sh\nshift\necho "$1" >> "${file("notifications")}"\n`, { mode: 0o755 });
  fs.writeFileSync(file("plan.json"), JSON.stringify(plan));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CODEX_")));
  Object.assign(env, {
    CODEX_HOME: file("codex-home"),
    CODEX_BG_JOBS_DIR: file("jobs"),
    CODEX_BG_CODEX_BIN: file("fake-codex.cjs"),
    CODEX_BG_OSASCRIPT: file("osascript"),
    CODEX_BG_NOTIFY_SEND: file("notify-send"),
    CODEX_BG_POLL_MS: "50",
    CODEX_BG_RETRY_MS: "20,20,20",
    CODEX_BG_KILL_GRACE_MS: "300",
    CODEX_THREAD_ID: THREAD,
  });
  const lines = (name) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), "utf8").trim().split("\n") : []);
  const t = {
    root, env, file,
    cli: (args, extra = {}) =>
      new Promise((resolve) => {
        execFile(process.execPath, [CLI, ...args], { env: { ...env, ...extra }, cwd: root }, (e, stdout, stderr) =>
          resolve({ code: e ? e.code : 0, stdout, stderr }));
      }),
    start: async (...command) => {
      const r = await t.cli(["run", "--name", "job", "--", ...command]);
      assert.equal(r.code, 0, r.stderr);
      return /Job ID: (\S+)/.exec(r.stdout)[1];
    },
    calls: () => lines("calls.jsonl").map((l) => JSON.parse(l)),
    queued: () => t.calls().filter((c) => c[0] === "queue"),
    text: (i = 0) => t.queued()[i][t.queued()[i].indexOf("--message") + 1],
    notifications: () => lines("notifications"),
    json: (...p) => JSON.parse(fs.readFileSync(file(path.join(...p)), "utf8")),
    watchStatus: (id) => t.json("codex-home", "codex-bg", "watches", `${id}.json`).status,
    settled: (id) => until(() => t.watchStatus(id) !== "watching"),
  };
  return t;
}

/** Ended processes that a container's init has not reaped count as gone. */
function gone(pid) {
  try {
    process.kill(pid, 0);
    return process.platform === "linux" && / Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true;
  }
}

/**
 * A stand-in for the app-server daemon. `turn` is the latest turn of the session. `onSteer` gets the
 * steered item and decides what happens to it; what it returns is the reply, and undefined means none.
 */
async function fakeDaemon(t, turn, onSteer) {
  // Like Codex, keep the socket at a short path and link to it, because socket paths are limited.
  const dir = fs.mkdtempSync("/tmp/cbg-");
  roots.push(dir);
  const daemon = { turn, items: [], steers: [], sockets: new Set(), legacy: false, closeBeforeSteer: false };
  const handle = {
    initialize: () => ({ result: {} }),
    "thread/turns/list": () => ({ result: { data: daemon.turn ? [daemon.turn] : [] } }),
    "thread/items/list": ({ cursor, limit }) => {
      if (daemon.legacy) return { error: { code: -32601, message: "not supported for legacy threads" } };
      const start = Number(cursor ?? 0);
      const data = daemon.items.slice(start, start + limit).map((item) => ({ item }));
      return { result: { data, nextCursor: start + limit < daemon.items.length ? String(start + limit) : null } };
    },
    "turn/steer": (params) => {
      daemon.steers.push(params);
      return onSteer(daemon, { type: "userMessage", clientId: params.clientUserMessageId });
    },
  };
  const server = http.createServer().on("upgrade", (request, socket) => {
    daemon.sockets.add(socket.on("error", () => {}));
    const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const frame = (first, body) => {
      const header = Buffer.from(body.length < 126 ? [first, body.length] : [first, 126, body.length >> 8, body.length & 255]);
      socket.write(Buffer.concat([header, body]));
    };
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 6) {
        const start = (buffer[1] & 127) === 126 ? 4 : 2;
        const size = start === 4 ? buffer.readUInt16BE(2) : buffer[1] & 127;
        if (buffer.length < start + 4 + size) return;
        const mask = buffer.subarray(start, start + 4);
        const text = buffer.subarray(start + 4, start + 4 + size).map((byte, i) => byte ^ mask[i % 4]).toString();
        const opcode = buffer[0] & 15;
        buffer = buffer.subarray(start + 4 + size);
        if (opcode !== 1) continue;
        const { id, method, params } = JSON.parse(text);
        const reply = id && handle[method](params);
        if (!reply) continue;
        // Mix in what a real server may send: a ping, a notification and a fragmented, padded reply.
        frame(0x89, Buffer.from("hi"));
        frame(0x81, Buffer.from('{"method":"thread/status/changed","params":{}}'));
        const body = Buffer.from(JSON.stringify({ id, ...reply, padding: "x".repeat(200) }));
        frame(0x01, body.subarray(0, 10));
        const last = body.subarray(10);
        if (daemon.closeBeforeSteer && method === "thread/items/list") {
          // The reply and a close frame in one write, so that the client sees both at once.
          socket.write(Buffer.concat([Buffer.from([0x80, 126, last.length >> 8, last.length & 255]), last, Buffer.from([0x88, 0])]));
        } else frame(0x80, last);
      }
    });
  });
  await new Promise((resolve) => server.listen(path.join(dir, "s"), resolve));
  server.unref();
  fs.mkdirSync(t.file("codex-home/app-server-control"), { recursive: true });
  fs.symlinkSync(path.join(dir, "s"), t.file("codex-home/app-server-control/app-server-control.sock"));
  return daemon;
}

async function until(check, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${check}`);
    await sleep(25);
  }
}

describe("codex-bg", { concurrency: 6 }, () => {
  test("wakes the session once when a job succeeds", async () => {
    const t = setup();
    const id = await t.start("sh", "-c", "sleep 0.3; echo SECRET-LOG-TEXT");
    const r = await t.cli(["watch", id]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Registered/);
    await t.settled(id);
    await sleep(200);
    assert.equal(t.queued().length, 1);
    assert.equal(t.queued()[0][2], THREAD);
    assert.match(t.text(), /succeeded, exit code 0/);
    assert.match(t.text(), new RegExp(id));
    assert.doesNotMatch(t.text(), /SECRET-LOG-TEXT/);
    assert.match((await t.cli(["status", id])).stdout, /SECRET-LOG-TEXT/);
    assert.match((await t.cli(["list"])).stdout, /wake-up: delivered/);
  });

  test("reports a non-zero exit, even when the job ended before watch", async () => {
    const t = setup();
    const id = await t.start("sh", "-c", "exit 7");
    await until(() => fs.existsSync(t.file(`jobs/${id}/exit.json`)));
    await t.cli(["watch", id]);
    await t.settled(id);
    assert.match(t.text(), /failed, exit code 7/);
  });

  test("reports the signal that killed the job", async () => {
    const t = setup();
    const id = await t.start("sh", "-c", "kill -9 $$");
    await t.cli(["watch", id]);
    await t.settled(id);
    assert.match(t.text(), /killed by SIGKILL/);
  });

  test("after the runner is killed, still waits for the command itself", async () => {
    const t = setup();
    const id = await t.start("sh", "-c", "sleep 2; echo done > finished");
    await t.cli(["watch", id]);
    process.kill(t.json("jobs", id, "runner.json").pid, "SIGKILL");
    await sleep(300);
    assert.equal(t.queued().length, 0);
    assert.match((await t.cli(["cancel", id])).stderr, /kill process group \d+/);
    await t.settled(id);
    assert.ok(fs.existsSync(t.file("finished")));
    assert.match(t.text(), /exit code is unknown/);
  });

  test("fails at once when the command does not exist", async () => {
    const r = await setup().cli(["run", "--", "no-such-command-xyz"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /could not be started[\s\S]*ENOENT/);
  });

  test("cancel stops the whole process group and does not wake", async () => {
    const t = setup();
    const id = await t.start("sh", "-c", "trap '' TERM; sleep 30 & echo $! > child.pid; wait; sleep 30");
    await t.cli(["watch", id]);
    await until(() => fs.existsSync(t.file("child.pid")) && fs.readFileSync(t.file("child.pid"), "utf8").trim());
    await t.cli(["cancel", id]);
    await t.settled(id);
    assert.equal(t.watchStatus(id), "cancelled");
    assert.equal(t.queued().length, 0);
    const child = Number(fs.readFileSync(t.file("child.pid"), "utf8"));
    await until(() => gone(child));
  });

  test("cancel wins over a command that ends before the runner notices", async () => {
    const t = setup();
    const id = await t.start("sleep", "10");
    await t.cli(["watch", id]);
    fs.writeFileSync(t.file(`jobs/${id}/cancel`), "");
    process.kill(t.json("jobs", id, "runner.json").childPid, "SIGKILL");
    await t.settled(id);
    assert.equal(t.watchStatus(id), "cancelled");
    assert.equal(t.queued().length, 0);
  });

  test("drops a reminder whose retry comes after the job ended", async () => {
    const t = setup(["fail"]);
    t.env.CODEX_BG_RETRY_MS = "2500";
    const id = await t.start("sleep", "2.5");
    await t.cli(["watch", id, "--check-after", "1s"]);
    await t.settled(id);
    assert.equal(t.queued().length, 2);
    assert.match(t.text(0), /still running/);
    assert.match(t.text(1), /has ended/);
  });

  test("does not resend after a timeout, because the message may be stored", async () => {
    const t = setup(["hang"]);
    t.env.CODEX_BG_QUEUE_TIMEOUT_MS = "800";
    const id = await t.start("true");
    await t.cli(["watch", id]);
    await t.settled(id);
    assert.equal(t.queued().length, 1);
    assert.equal(t.watchStatus(id), "unknown");
    assert.equal(t.notifications().length, 1);
  });

  test("works with a relative CODEX_HOME", async () => {
    const t = setup();
    t.env.CODEX_HOME = "codex-home";
    const id = await t.start("true");
    await t.cli(["watch", id]);
    await t.settled(id);
    assert.equal(t.queued()[0][2], THREAD);
    assert.equal(t.watchStatus(id), "delivered");
  });

  test("a terminated runner cleans up its process group and still wakes the session", async () => {
    const t = setup();
    const id = await t.start("sh", "-c", "(trap '' TERM; echo > ready; exec sleep 30) & echo $! > child.pid; wait");
    await t.cli(["watch", id]);
    await until(() => fs.existsSync(t.file("ready")));
    process.kill(t.json("jobs", id, "runner.json").pid, "SIGTERM");
    await t.settled(id);
    assert.match(t.text(), /killed by SIGTERM/);
    await until(() => gone(Number(fs.readFileSync(t.file("child.pid"), "utf8"))), 3000);
  });

  test("honours a cancellation that the runner did not live to record", async () => {
    const t = setup();
    const id = await t.start("sleep", "20");
    await t.cli(["watch", id]);
    const { pid, childPid } = t.json("jobs", id, "runner.json");
    process.kill(pid, "SIGKILL");
    fs.writeFileSync(t.file(`jobs/${id}/cancel`), "");
    process.kill(childPid, "SIGKILL");
    await t.settled(id);
    assert.equal(t.watchStatus(id), "cancelled");
    assert.equal(t.queued().length, 0);
  });

  const onlyLinux = { skip: process.platform !== "linux" && "Linux only" };

  test("takes back an end notification when the heartbeat recovers", onlyLinux, async () => {
    const t = setup(["fail"]);
    Object.assign(t.env, { CODEX_BG_HEARTBEAT_TIMEOUT_MS: "400", CODEX_BG_RETRY_MS: "1500" });
    const id = await t.start("sleep", "5");
    const runner = t.json("jobs", id, "runner.json");
    fs.writeFileSync(t.file(`jobs/${id}/runner.json`), JSON.stringify({ ...runner, pidNamespace: "another" }));
    await t.cli(["watch", id]);
    process.kill(runner.pid, "SIGSTOP");
    await until(() => t.queued().length === 1);
    process.kill(runner.pid, "SIGCONT");
    await sleep(2000);
    assert.equal(t.queued().length, 1);
    assert.equal(t.watchStatus(id), "watching");
    await t.settled(id);
    assert.match(t.text(1), /succeeded, exit code 0/);
  });

  test("reports the real end of a job that comes back while its loss is being reported", onlyLinux, async () => {
    const t = setup();
    Object.assign(t.env, { CODEX_BG_HEARTBEAT_TIMEOUT_MS: "400" });
    const id = await t.start("sleep", "5");
    const runner = t.json("jobs", id, "runner.json");
    fs.writeFileSync(t.file(`jobs/${id}/runner.json`), JSON.stringify({ ...runner, pidNamespace: "another" }));
    const daemon = await fakeDaemon(t, { id: "turn-1", status: "inProgress" }, (d, item) => {
      d.items.unshift(item); // Read at once.
      if (d.steers.length === 1) {
        process.kill(runner.pid, "SIGCONT"); // The job comes back right then.
        const end = Date.now() + 150; // Long enough for a heartbeat before the watcher looks again.
        while (Date.now() < end);
      }
      return { result: { turnId: "turn-1" } };
    });
    process.kill(runner.pid, "SIGSTOP");
    await sleep(600);
    await withHost(t, id, { daemon: true });
    const texts = daemon.steers.map(({ input }) => input[0].text);
    assert.equal(texts.length, 2);
    assert.match(texts[0], /exit code is unknown/);
    assert.match(texts[1], /succeeded, exit code 0/);
    assert.equal(t.watchStatus(id), "delivered");
  });

  test("reconnects when the daemon accepts a connection but never answers", onlyLinux, async () => {
    const t = setup();
    Object.assign(t.env, { CODEX_BG_HOLD_TIMEOUT_MS: "200", CODEX_BG_RPC_TIMEOUT_MS: "500" });
    fs.mkdirSync(t.file("codex-home/app-server-control"), { recursive: true });
    let connections = 0;
    const server = net.createServer((socket) => { connections++; socket.on("error", () => {}); });
    await new Promise((resolve) => server.listen(t.file("codex-home/app-server-control/app-server-control.sock"), resolve));
    const id = await t.start("sleep", "3");
    fs.writeFileSync(t.file(`jobs/${id}/runner.json`), JSON.stringify({ ...t.json("jobs", id, "runner.json"), foreground: true }));
    await t.cli(["watch", id]);
    await until(() => connections >= 2, 2500);
    assert.ok(!fs.existsSync(t.file(`jobs/${id}/exit.json`))); // So these were not made to deliver the message.
    await t.settled(id);
    server.close();
    assert.equal(t.watchStatus(id), "delivered");
  });

  test("survives the daemon socket being absent, as during a daemon restart", onlyLinux, async () => {
    const t = setup();
    t.env.CODEX_BG_HOLD_TIMEOUT_MS = "200";
    const id = await t.start("sleep", "2");
    fs.writeFileSync(t.file(`jobs/${id}/runner.json`), JSON.stringify({ ...t.json("jobs", id, "runner.json"), foreground: true }));
    await t.cli(["watch", id]);
    await t.settled(id);
    assert.equal(t.watchStatus(id), "delivered");
  });

  test("registers a job only once", async () => {
    const t = setup();
    const id = await t.start("sleep", "0.5");
    const results = await Promise.all([t.cli(["watch", id]), t.cli(["watch", id]), t.cli(["watch", id])]);
    assert.equal(results.filter((r) => /^Registered:/.test(r.stdout)).length, 1);
    await t.settled(id);
    await sleep(200);
    assert.equal(t.queued().length, 1);
  });

  test("--check-after reminds once, then reports the end", async () => {
    const t = setup();
    const id = await t.start("sleep", "2.5");
    await t.cli(["watch", id, "--check-after", "1s"]);
    await t.settled(id);
    assert.equal(t.queued().length, 2);
    assert.match(t.text(0), /still running/);
    assert.match(t.text(1), /has ended/);
  });

  test("repeating watch with --check-after schedules another check", async () => {
    const t = setup();
    const id = await t.start("sleep", "5");
    assert.match((await t.cli(["watch", id, "--check-after", "1s"])).stdout, /ends, and once in 1s if it is still running\./);
    const { watcherPid } = t.json("codex-home", "codex-bg", "watches", `${id}.json`);
    await until(() => t.queued().length === 1);
    assert.ok(t.text(0).includes(`${CLI} watch ${id} --check-after 30m`));
    const r = await t.cli(["watch", id, "--check-after", "1s"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^Check scheduled:/);
    await t.settled(id);
    assert.equal(t.json("codex-home", "codex-bg", "watches", `${id}.json`).watcherPid, watcherPid);
    assert.equal(t.queued().length, 3);
    assert.match(t.text(1), /still running/);
    assert.match(t.text(2), /has ended/);
  });

  test("a new check time replaces the pending one, and a plain repeat keeps it", async () => {
    const t = setup();
    const [later, sooner] = [await t.start("sleep", "4"), await t.start("sleep", "4")];
    await t.cli(["watch", later, "--check-after", "2s"]);
    await t.cli(["watch", later, "--check-after", "1h"]);
    await t.cli(["watch", sooner]);
    await t.cli(["watch", sooner, "--check-after", "1s"]);
    assert.match((await t.cli(["watch", sooner])).stdout, /already registered/);
    await Promise.all([t.settled(later), t.settled(sooner)]);
    const checks = t.queued().map((_, i) => t.text(i)).filter((text) => /still running/.test(text));
    assert.equal(checks.length, 1);
    assert.ok(checks[0].includes(sooner));
    assert.equal(t.queued().length, 3);
  });

  test("drops a reminder that is rescheduled before its retry", async () => {
    const t = setup(["fail"]);
    t.env.CODEX_BG_RETRY_MS = "1500";
    const id = await t.start("sleep", "4");
    await t.cli(["watch", id, "--check-after", "1s"]);
    await until(() => t.queued().length === 1);
    await t.cli(["watch", id, "--check-after", "1h"]);
    await t.settled(id);
    assert.equal(t.queued().length, 2);
    assert.match(t.text(1), /has ended/);
  });

  test("does not claim to schedule a check that no watcher would make", async () => {
    const t = setup();
    const id = await t.start("sleep", "3");
    await t.cli(["watch", id]);
    const again = (extra) => t.cli(["watch", id, "--check-after", "1s"], extra);
    const other = await again({ CODEX_THREAD_ID: THREAD.replace(/1$/, "2") });
    assert.equal(other.code, 1);
    assert.match(other.stderr, /another session/);

    // A registration written by a version whose watcher does not look for a new check time.
    const file = t.file(`codex-home/codex-bg/watches/${id}.json`);
    const { checkAt, ...old } = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ ...old, checkAfterMs: null }));
    fs.renameSync(`${file}.tmp`, file); // The watcher must never see a partial file.
    const r = await again();
    assert.equal(r.code, 1);
    assert.match(r.stderr, /older version[\s\S]*still be woken/);

    await t.settled(id);
    assert.equal(t.queued().length, 1);
    assert.match((await again()).stdout, /already registered. Wake-up: delivered/);
  });

  test("retries a failed queue call", async () => {
    const t = setup(["fail", "fail", "ok"]);
    const id = await t.start("true");
    await t.cli(["watch", id]);
    await t.settled(id);
    assert.equal(t.queued().length, 3);
    assert.equal(t.watchStatus(id), "delivered");
    assert.equal(t.notifications().length, 0);
  });

  test("gives up after the last retry and notifies the user", async () => {
    const t = setup(["fail", "fail", "fail", "fail"]);
    const id = await t.start("true");
    await t.cli(["watch", id]);
    await t.settled(id);
    assert.equal(t.queued().length, 4);
    assert.equal(t.watchStatus(id), "failed");
    assert.equal(t.notifications().length, 1);
  });

  test("does not resend a stored message when only the resume failed", async () => {
    const t = setup(["noresume"]);
    const id = await t.start("true");
    await t.cli(["watch", id]);
    await t.settled(id);
    assert.equal(t.queued().length, 1);
    assert.equal(t.watchStatus(id), "queued");
    assert.equal(t.notifications().length, 1);
  });

  // A process named "codex" that runs `watch` and then stays alive, like a real host.
  async function withHost(t, id, { daemon, exitEarly, options = [] }) {
    fs.symlinkSync(process.execPath, t.file("codex"));
    const script = `
      const { execFileSync } = require("node:child_process"), fs = require("node:fs"), path = require("node:path");
      if (${daemon}) {
        const dir = path.join(process.env.CODEX_HOME, "app-server-daemon");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "daemon.pid"), JSON.stringify({ pid: process.pid }));
      }
      execFileSync(${JSON.stringify(process.execPath)}, [${JSON.stringify(CLI)}, "watch", ...${JSON.stringify([id, ...options])}]);
      console.log("ready");
      ${exitEarly ? "" : "setTimeout(() => {}, 20000);"}`;
    const host = spawn(t.file("codex"), ["-e", script], { env: t.env, stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((resolve) => host.stdout.once("data", resolve));
    if (exitEarly) await new Promise((resolve) => (host.exitCode === null ? host.once("exit", resolve) : resolve()));
    await t.settled(id);
    host.kill();
  }

  test("resumes through the daemon when the daemon hosts the session", async () => {
    const t = setup();
    await withHost(t, await t.start("sleep", "1"), { daemon: true });
    assert.deepEqual(t.calls()[0], ["app-server", "daemon", "start"]);
    assert.ok(t.queued()[0].includes("--resume"));
  });

  test("does not resume while another Codex process hosts the session", async () => {
    const t = setup();
    const daemon = await fakeDaemon(t, { id: "turn-1", status: "inProgress" }, () => ({ result: {} }));
    await withHost(t, await t.start("sleep", "1"), { daemon: false });
    assert.equal(daemon.steers.length, 0);
    assert.equal(t.calls().length, 1);
    assert.ok(!t.queued()[0].includes("--resume"));
  });

  test("resumes once that other process is gone", async () => {
    const t = setup();
    await withHost(t, await t.start("sleep", "2"), { daemon: false, exitEarly: true });
    assert.ok(t.queued()[0].includes("--resume"));
  });

  const BUSY = { id: "turn-1", status: "inProgress" };
  const accepted = { result: { turnId: BUSY.id } };

  test("inserts the message into a turn in progress", async () => {
    const t = setup();
    const daemon = await fakeDaemon(t, BUSY, (d, item) => {
      setTimeout(() => d.items.unshift(item), 300); // Read by the session only after a while.
      return accepted;
    });
    const id = await t.start("true");
    await withHost(t, id, { daemon: true });
    assert.equal(t.watchStatus(id), "delivered");
    assert.equal(t.queued().length, 0);
    assert.equal(daemon.steers.length, 1);
    const [{ threadId, expectedTurnId, input }] = daemon.steers;
    assert.deepEqual([threadId, expectedTurnId], [THREAD, BUSY.id]);
    assert.match(input[0].text, /succeeded, exit code 0[\s\S]*Resume your current work first/);
  });

  test("a check during a turn does not tell the session to end it", async () => {
    const t = setup();
    const daemon = await fakeDaemon(t, BUSY, (d, item) => (d.items.unshift(item), accepted));
    const id = await t.start("sleep", "2.5");
    await withHost(t, id, { daemon: true, options: ["--check-after", "1s"] });
    assert.equal(t.queued().length, 0);
    const texts = daemon.steers.map(({ input }) => input[0].text);
    assert.equal(texts.length, 2);
    assert.match(texts[0], /still running/);
    assert.doesNotMatch(texts[0], /end the turn/);
    assert.match(texts[1], /has ended/);
  });

  test("a check that the session has not read yet does not hide the end of the job", async () => {
    const t = setup();
    // Like a turn that waits for an approval: it accepts messages but reads none until it goes on.
    const daemon = await fakeDaemon(t, BUSY, (d, item) => {
      if (d.steers.length === 2) d.items.unshift(item);
      return accepted;
    });
    const id = await t.start("sleep", "2.5");
    await withHost(t, id, { daemon: true, options: ["--check-after", "1s"] });
    assert.equal(daemon.steers.length, 2);
    assert.match(daemon.steers[1].input[0].text, /has ended/);
    assert.equal(t.queued().length, 0);
    assert.equal(t.watchStatus(id), "delivered");
  });

  test("finds a message that many later items have pushed down", async () => {
    const t = setup();
    await fakeDaemon(t, BUSY, (d, item) => {
      d.items = [...Array.from({ length: 70 }, () => ({ type: "agentMessage", text: "x".repeat(500) })), item];
      d.turn = { ...BUSY, status: "completed" };
      return accepted;
    });
    const id = await t.start("true");
    await withHost(t, id, { daemon: true });
    assert.equal(t.watchStatus(id), "delivered");
    assert.equal(t.queued().length, 0);
  });

  test("queues the message when it cannot be inserted", async () => {
    const refuse = () => ({ error: { code: -32600, message: "no active turn to steer" } });
    const interrupt = (d) => {
      setTimeout(() => { d.turn = { ...BUSY, status: "interrupted" }; }, 200);
      return accepted;
    };
    const moveOn = (d) => {
      d.turn = { id: "turn-2", status: "inProgress" };
      return accepted;
    };
    const cases = [
      ["idle", { ...BUSY, status: "completed" }, refuse, 0],
      ["no turns", null, refuse, 0],
      ["refused", BUSY, refuse, 1],
      ["interrupted before reading it", BUSY, interrupt, 1],
      ["ended, and another turn began", BUSY, moveOn, 1],
      ["legacy session", BUSY, refuse, 0, { legacy: true }],
      ["closed before sending", BUSY, refuse, 0, { closeBeforeSteer: true }],
    ];
    await Promise.all(cases.map(async ([name, turn, onSteer, steers, options]) => {
      const t = setup();
      const daemon = Object.assign(await fakeDaemon(t, turn, onSteer), options);
      const id = await t.start("true");
      await withHost(t, id, { daemon: true });
      assert.equal(daemon.steers.length, steers, name);
      assert.equal(t.queued().length, 1, name);
      assert.doesNotMatch(t.text(), /current work/, name);
      assert.equal(t.watchStatus(id), "delivered", name);
    }));
  });

  test("does not queue a message that may have been inserted", async () => {
    const lose = (d) => {
      for (const socket of d.sockets) socket.destroy();
    };
    await Promise.all([["no reply", () => undefined], ["connection lost", lose]].map(async ([name, onSteer]) => {
      const t = setup();
      t.env.CODEX_BG_RPC_TIMEOUT_MS = "800";
      await fakeDaemon(t, BUSY, onSteer);
      const id = await t.start("true");
      await withHost(t, id, { daemon: true });
      assert.equal(t.watchStatus(id), "unknown", name);
      assert.equal(t.queued().length, 0, name);
      assert.equal(t.notifications().length, 1, name);
    }));
  });

  test("watch rejects bad input", async () => {
    const t = setup();
    for (const id of ["../../etc", "x", "20270101-000000-abcdeg", ""]) {
      assert.equal((await t.cli(["watch", id])).code, 2, id);
    }
    assert.match((await t.cli(["watch", "20270101-000000-abcdef"])).stderr, /No such job/);
    const id = await t.start("true");
    assert.equal((await t.cli(["watch", id, "--check-after", "soon"])).code, 2);
    assert.match((await t.cli(["watch", id], { CODEX_SANDBOX: "seatbelt" })).stderr, /outside the sandbox/);
    assert.match((await t.cli(["watch", id], { CODEX_THREAD_ID: "" })).stderr, /CODEX_THREAD_ID/);
  });

  test("tampered job files cannot inject text into the message", async () => {
    const t = setup();
    const id = await t.start("sleep", "0.3");
    const dir = t.file(`jobs/${id}`);
    await until(() => fs.existsSync(path.join(dir, "exit.json")));
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({ name: "x\nEVIL", command: [], startedAt: "EVIL" }));
    fs.writeFileSync(path.join(dir, "exit.json"), JSON.stringify({ code: "EVIL", signal: "SIG EVIL", endedAt: "EVIL" }));
    await t.cli(["watch", id]);
    await t.settled(id);
    assert.doesNotMatch(t.text(), /EVIL/);
  });

  test("refuses a jobs directory that others can access", async () => {
    const t = setup();
    fs.mkdirSync(t.file("jobs"));
    fs.chmodSync(t.file("jobs"), 0o755);
    assert.match((await t.cli(["run", "--", "true"])).stderr, /0700/);
  });

  test("installs, reinstalls and uninstalls", async () => {
    const t = setup();
    fs.mkdirSync(t.file("bin"));
    fs.copyFileSync(t.file("fake-codex.cjs"), t.file("bin/codex"));
    const env = { ...t.env, PATH: `${t.file("bin")}:${process.env.PATH}` };
    const exec = (...args) => new Promise((resolve) => execFile(process.execPath, [INSTALL, ...args], { env }, (e, out, err) => resolve({ e, out, err })));
    const bin = t.file("codex-home/codex-bg/codex-bg");
    for (let i = 0; i < 2; i++) assert.equal((await exec()).e, null);
    assert.ok(!fs.lstatSync(bin).isSymbolicLink());
    assert.match(fs.readFileSync(bin, "utf8"), /^#!\/\S+\n/);
    assert.equal(t.json("codex-home/codex-bg/config.json").codexBin, t.file("bin/codex"));
    assert.ok(!fs.existsSync(t.file("codex-home/skills")) && !fs.existsSync(t.file("codex-home/AGENTS.md")));
    assert.ok(fs.readFileSync(t.file("codex-home/rules/codex-bg.rules"), "utf8").includes(`[${JSON.stringify(bin)}, "watch"]`));

    // Run the installed copy through the global command, below a directory that declares CommonJS.
    fs.writeFileSync(t.file("codex-home/package.json"), '{"type":"commonjs"}');
    const out = await new Promise((resolve) => execFile("codex-bg", ["run", "--", "sleep", "1.5"], { env, cwd: t.root }, (e, o) => resolve(o)));
    const id = /Job ID: (\S+)/.exec(out)[1];
    assert.ok(out.includes(`${bin} watch ${id}`)); // AGENTS.md relies on this matching the rule.
    await t.cli(["watch", id]);
    assert.match((await exec("--uninstall")).err, /等待唤醒/);

    // A forced uninstall revokes the pending wake-up.
    assert.equal((await exec("--uninstall", "--force")).e, null);
    await until(() => fs.existsSync(t.file(`jobs/${id}/exit.json`)));
    await sleep(500);
    assert.equal(t.queued().length, 0);
    assert.ok(!fs.existsSync(t.file("codex-home/codex-bg")));
    assert.ok(!fs.lstatSync(t.file("bin/codex-bg"), { throwIfNoEntry: false }));

    // Someone else's command of the same name is left alone.
    fs.writeFileSync(t.file("bin/codex-bg"), "theirs");
    const again = await exec();
    assert.equal(again.e, null);
    assert.match(again.err, /无法创建全局命令/);
    assert.equal((await exec("--uninstall")).e, null);
    assert.equal(fs.readFileSync(t.file("bin/codex-bg"), "utf8"), "theirs");
  });
});
