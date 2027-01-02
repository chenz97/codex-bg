// A scripted stand-in for the Responses API, so a real Codex can be tested without an account.
// The user's message selects what "the model" does: `EXEC <json array of steps>` runs one shell
// command per step, and a codex-bg notification is answered by reading the job's log and, if the
// job is still running, by scheduling another check with the command from the notification. When
// the notification arrives during an EXEC turn, "the model" then goes on with the remaining steps.
// A step that starts with `WAIT ` is waited for, instead of being left in the background after 2s.
import { appendFileSync } from "node:fs";
import http from "node:http";

if (!process.env.MOCK_LOG) process.exit(0); // Only e2e.mjs starts this.

const log = (entry) => appendFileSync(process.env.MOCK_LOG, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((c) => c.text ?? "").join("\n"));
let n = 0;

function reply(input) {
  const last = input.findLastIndex((i) => i.role === "user" && /^(EXEC |\[codex-bg notification\])/.test(textOf(i.content)));
  if (last < 0) return { text: "idle" };
  const text = textOf(input[last].content);
  if (text.includes("Resume your current work first")) return resume(input, last, text);
  const outputs = input.slice(last + 1).filter((i) => i.type === "function_call_output").map((i) => textOf(i.output));
  const commands = text.startsWith("EXEC ")
    ? JSON.parse(text.slice(5))
    : [`cat ${/Log: (\S+)/.exec(text)[1]}`];
  const again = /^(\/\S+\/codex-bg watch \S+ --check-after) 30m$/m.exec(text)?.[1];
  if (!text.startsWith("EXEC ") && again) commands.push(`${again} 10s`);
  if (!outputs.length) log({ user: text });
  else log({ output: outputs.at(-1) });
  if (outputs.length >= commands.length) return { text: `DONE ${outputs.at(-1)}` };
  // "$WATCH" stands for the command that `run` printed, which a real model copies.
  const printed = /^(\/\S+\/codex-bg watch \S+)$/m.exec(outputs.join("\n"))?.[1] ?? "echo no-watch-command";
  return { cmd: commands[outputs.length].replace("$WATCH", printed) };
}

/** Reads the log of the job, then continues the interrupted steps. Handles one notification per turn. */
function resume(input, last, text) {
  const isOutput = (i) => i.type === "function_call_output";
  const since = input.slice(last + 1).filter(isOutput).map((i) => textOf(i.output));
  if (!since.length) {
    log({ user: text, during: textOf(input.slice(0, last).findLast(isOutput)?.output) });
    return { cmd: `cat ${/Log: (\S+)/.exec(text)[1]}` };
  }
  log({ output: since.at(-1) });
  const start = input.findLastIndex((i, at) => at < last && i.role === "user" && textOf(i.content).startsWith("EXEC "));
  const commands = JSON.parse(textOf(input[start].content).slice(5));
  const done = input.slice(start + 1).filter(isOutput).length - 1; // Without the log that was read.
  return done < commands.length ? { cmd: commands[done] } : { text: `DONE ${since.at(-1)}` };
}

http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    if (!req.url.endsWith("/responses")) return res.writeHead(404).end("{}");
    const { cmd, text } = reply(JSON.parse(body).input);
    if (cmd) log({ cmd });
    const wait = cmd?.startsWith("WAIT ");
    const id = `resp_${++n}`;
    const item = cmd
      ? { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: "exec_command", arguments: JSON.stringify({ cmd: wait ? cmd.slice(5) : cmd, yield_time_ms: wait ? 30_000 : 2000 }) }
      : { type: "message", id: `msg_${n}`, role: "assistant", content: [{ type: "output_text", text, annotations: [] }] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send("response.created", { response: { id } });
    send("response.output_item.done", { output_index: 0, item });
    send("response.completed", { response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    res.end();
  });
}).listen(9999, "127.0.0.1");
