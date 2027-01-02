// Runs inside the container from test/linux/Dockerfile: real Codex, real daemon, real bubblewrap
// sandbox; only the model is scripted. Scenarios run side by side because most of the time is
// spent waiting out Codex's 60-second unload delay.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

// This script replaces the Codex configuration, so it must never run on a real machine.
if (process.env.CODEX_BG_E2E_CONTAINER !== "1" || !fs.existsSync("/.dockerenv")) {
  console.log("Skipped: run this with `npm run test:linux`.");
  process.exit(0);
}

const CODEX_HOME = `${process.env.HOME}/.codex`;
const BIN = `${CODEX_HOME}/codex-bg/codex-bg`;
const MOCK_LOG = "/tmp/mock.jsonl";
fs.mkdirSync(CODEX_HOME, { recursive: true });
fs.writeFileSync(`${CODEX_HOME}/config.toml`, `
model = "mock"
model_provider = "mock"
approval_policy = "never"
sandbox_mode = "workspace-write"
[model_providers.mock]
name = "mock"
base_url = "http://127.0.0.1:9999/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
[projects."/work"]
trust_level = "trusted"
`);

const sh = (file, args, options = {}) =>
  new Promise((resolve) => {
    execFile(file, args, { cwd: "/work", timeout: 60_000, ...options }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err })).stdin.end();
  });
const mockLog = () => fs.readFileSync(MOCK_LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
async function until(check, seconds, what) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(500)) {
    const value = check();
    if (value) return value;
  }
  throw new Error(`timed out waiting for ${what}`);
}

fs.writeFileSync(MOCK_LOG, "");
const mock = spawn(process.execPath, ["/src/test/linux/mock-model.mjs"], { env: { ...process.env, MOCK_LOG }, stdio: "inherit" });
execFileSync(process.execPath, ["/src/scripts/install.mjs"], { stdio: "inherit" });
const daemon = await sh("codex", ["app-server", "daemon", "start"]);
console.log("daemon:", daemon.code, (daemon.out + daemon.err).trim().slice(0, 300));
assert.equal(daemon.code, 0);

/** Creates a session, then has the daemon run `steps` in it with no client attached. */
async function session(steps, execArgs = []) {
  const created = await sh("codex", ["exec", "--json", "--skip-git-repo-check", ...execArgs, "hello"]);
  const id = /"thread_id":"([0-9a-f-]{36})"/.exec(created.out)?.[1];
  assert.ok(id, created.out + created.err);
  const queued = await sh("codex", ["queue", "--thread", id, "--message", `EXEC ${JSON.stringify(steps)}`, "--resume"]);
  assert.equal(queued.code, 0, queued.err);
  assert.doesNotMatch(queued.err, /could not resume/);
  return id;
}

/** Starts a named job through the model and returns its codex-bg ID. */
async function job(name, command, { watch = true, checkAfter, execArgs, then = [] } = {}) {
  const threadId = await session([`codex-bg run --name ${name} -- sh -c '${command}'`, ...(watch ? [`$WATCH${checkAfter ? ` --check-after ${checkAfter}` : ""}`] : []), ...then], execArgs);
  const output = (await until(() => mockLog().find((e) => e.output?.includes(`/output.log`) && jobName(e.output) === name), 40, `${name} to start`)).output;
  return { id: /Job ID: (\S+)/.exec(output)[1], output, threadId };
}
const jobName = (output) => {
  const id = /Job ID: (\S+)/.exec(output)?.[1];
  return id && JSON.parse(fs.readFileSync(`/tmp/codex-bg-${process.getuid()}/${id}/job.json`, "utf8")).name;
};
const wakeups = (id) => mockLog().filter((e) => e.user?.startsWith("[codex-bg notification]") && e.user.includes(id)).map((e) => e.user);
/** How many notifications the session itself has recorded. The model may see two in one request. */
const recorded = (id) => fs.readdirSync(`${CODEX_HOME}/sessions`, { recursive: true }).filter((f) => f.endsWith(".jsonl"))
  .flatMap((f) => fs.readFileSync(`${CODEX_HOME}/sessions/${f}`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)))
  .filter(({ type, payload }) => type === "response_item" && payload.role === "user" && payload.content?.[0]?.text?.startsWith("[codex-bg notification]") && payload.content[0].text.includes(id)).length;
const woken = (id, seconds) => until(() => wakeups(id)[0], seconds, `wake-up for ${id}`);
const list = async (id) => (await sh(BIN, ["list"])).out.split("\n").find((l) => l.startsWith(id));

const watchLog = (id) => fs.readFileSync(`${CODEX_HOME}/codex-bg/watches/${id}.log`, "utf8");

/** Connects to the daemon like a TUI does, and passes `use` a function that sends one request. */
async function client(use) {
  const socket = await new Promise((resolve, reject) => {
    http.get({
      socketPath: fs.realpathSync(`${CODEX_HOME}/app-server-control/app-server-control.sock`),
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64") },
    }).on("upgrade", (_, upgraded) => resolve(upgraded)).on("error", reject);
  });
  let received = Buffer.alloc(0);
  socket.on("data", (chunk) => (received = Buffer.concat([received, chunk])));
  let id = 0;
  const call = async (method, params) => {
    const start = `{"id":${++id},`;
    const body = Buffer.from(JSON.stringify({ id, method, params }));
    socket.write(Buffer.concat([Buffer.from([0x81, 0xfe, body.length >> 8, body.length & 255, 0, 0, 0, 0]), body]));
    // Good enough for these small replies: look for the JSON without parsing the frames around it.
    const reply = await until(() => {
      const text = received.toString("latin1");
      return text.includes(start) && text.slice(text.indexOf(start) + start.length);
    }, 10, `a reply to ${method}`);
    assert.ok(reply.startsWith('"result"'), `${method}: ${reply.slice(0, 300)}`);
    return reply;
  };
  await call("initialize", { clientInfo: { name: "e2e", title: null, version: "0" }, capabilities: { experimentalApi: true } });
  await use(call);
  socket.destroy();
}

/** What pressing Esc does. */
const interrupt = (threadId) => client(async (call) => {
  const turns = await call("thread/turns/list", { threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
  await call("turn/interrupt", { threadId, turnId: /"id":"([0-9a-f-]{36})"/.exec(turns)[1] });
});

/** What typing a message does. */
const say = (threadId, text) => client((call) => call("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] }));

const scenarios = {
  async "a busy session gets the message during its turn and finishes its work"() {
    const then = [...Array.from({ length: 10 }, (_, i) => `sleep 1.5; echo step-${i} >> busy-steps`), "echo busy-work-done"];
    const { id } = await job("busy", "sleep 8; echo busy-job-sentinel", { then });
    assert.match(await woken(id, 30), /succeeded, exit code 0[\s\S]*Resume your current work first/);
    await until(() => mockLog().some((e) => e.output?.includes("\nbusy-work-done\n")), 40, "the work to be finished");
    const log = mockLog();
    const at = (test) => log.findIndex(test);
    assert.ok(at((e) => e.user?.includes(id) && e.user.startsWith("[codex-bg")) < at((e) => e.output?.includes("\nbusy-work-done\n")));
    assert.ok(log.some((e) => e.output?.includes("\nbusy-job-sentinel\n")));
    // The command that was running when the message arrived must have finished too.
    assert.deepEqual(fs.readFileSync("/work/busy-steps", "utf8").trim().split("\n").sort(), Array.from({ length: 10 }, (_, i) => `step-${i}`));
    await sleep(5000);
    assert.equal(recorded(id), 1);
    assert.doesNotMatch(watchLog(id), /codex queue/);
    assert.match(await list(id), /wake-up: delivered/);
  },
  async "a message that an interrupted turn has not read is queued instead"() {
    const { id, threadId } = await job("interrupted", "sleep 6", { then: ["WAIT sleep 28"] });
    await until(() => fs.existsSync(`/tmp/codex-bg-${process.getuid()}/${id}/exit.json`), 20, "the job to end");
    await sleep(5000); // By now the message has been accepted, but the model is still waiting for its command.
    assert.equal(wakeups(id).length, 0, "read before the interrupt, so this tests nothing");
    await interrupt(threadId);
    await until(() => /codex queue --thread: ok/.test(watchLog(id)), 20, "the message to be queued");
    assert.match(watchLog(id), /the turn ended without reading the message/);
    // Codex holds queued messages back after an interrupt, until the user's next turn has ended.
    await sleep(3000);
    assert.equal(recorded(id), 0);
    await say(threadId, 'EXEC ["echo back"]');
    assert.doesNotMatch(await woken(id, 30), /Resume your current work/);
    await sleep(3000);
    assert.equal(recorded(id), 1);
  },
  async "a short job wakes the session once"() {
    const { id, output } = await job("short", "sleep 6; echo short-job-sentinel");
    assert.match(output, /stays open for as long as the job runs/);
    assert.match(await woken(id, 30), /succeeded, exit code 0/);
    await until(() => mockLog().some((e) => e.output?.includes("\nshort-job-sentinel\n")), 15, "the log to be read");
    await sleep(3000);
    assert.equal(recorded(id), 1);
  },
  async "a job outlives the 60-second unload delay with no client attached"() {
    const { id } = await job("long", "sleep 85; exit 3");
    assert.match(await woken(id, 110), /failed, exit code 3/);
  },
  async "without watch, Codex kills the same job (why the watcher holds the session)"() {
    const { id } = await job("unwatched", "sleep 85; exit 3", { watch: false });
    await sleep(95_000);
    assert.match(await list(id), /supervisor died/);
  },
  async "a cancelled job does not wake the session"() {
    const { id } = await job("cancelled", "sleep 60");
    assert.match((await sh(BIN, ["cancel", id])).out, /Cancellation requested/);
    await sleep(8000);
    assert.match(await list(id), /cancelled .*not needed/);
    assert.equal(wakeups(id).length, 0);
  },
  async "each check can schedule the next one, and the end still wakes once"() {
    const { id } = await job("checked", "sleep 40", { checkAfter: "8s" });
    await until(() => wakeups(id).some((text) => /has ended/.test(text)), 75, `the end of ${id}`);
    await sleep(3000);
    const checks = wakeups(id).filter((text) => /still running/.test(text));
    assert.ok(checks.length >= 2, `${checks.length} checks`);
    assert.equal(wakeups(id).length, checks.length + 1);
  },
  async "the job stays inside the sandbox"() {
    const { id } = await job("confined", "touch $HOME/escaped || echo blocked; touch /work/inside");
    await woken(id, 30);
    assert.ok(!fs.existsSync(`${process.env.HOME}/escaped`));
    assert.ok(fs.existsSync("/work/inside"));
  },
  async "an unsandboxed session detaches the job, as on macOS"() {
    const { id, output } = await job("detached", "sleep 5", { execArgs: ["--sandbox", "danger-full-access"] });
    assert.doesNotMatch(output, /stays open/);
    assert.match(await woken(id, 30), /succeeded, exit code 0/);
  },
};

const only = process.argv[2];
let failed = 0;
const run = async ([name, body]) => {
  const start = Date.now();
  const error = await body().then(() => null, (e) => e);
  if (error) failed++;
  console.log(`${error ? "✖" : "✔"} ${name} (${Math.round((Date.now() - start) / 1000)}s)${error ? `\n${error.stack}` : ""}`);
};
await Promise.all(Object.entries(scenarios).filter(([name]) => !only || name.includes(only)).map(run));

// Last, because it takes every job down with the daemon.
if (!only || "daemon restart".includes(only)) {
  await run(["a daemon restart kills the job, and the session hears about it", async () => {
    const { id } = await job("restart", "sleep 60");
    await sleep(3000);
    await sh("codex", ["app-server", "daemon", "restart"], { timeout: 100_000 });
    assert.match(await woken(id, 60), /supervisor died|killed by/);
  }]);
}
if (failed) {
  console.log("--- mock log");
  for (const e of mockLog().slice(-30)) console.log(JSON.stringify(e).slice(0, 400));
  const dir = `${CODEX_HOME}/codex-bg/watches`;
  if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".log"))) console.log(`--- ${f}\n${fs.readFileSync(`${dir}/${f}`, "utf8")}`);
}
mock.kill();
process.exit(failed ? 1 : 0);
