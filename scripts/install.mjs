// Installs codex-bg into the user's Codex home. Safe to run again. Use --uninstall to remove it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
let codexHome = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
// The program prints its real path, and the rule only matches that exact text.
if (fs.existsSync(codexHome)) codexHome = fs.realpathSync(codexHome);
const home = path.join(codexHome, "codex-bg");
const bin = path.join(home, "codex-bg");
// The global command. The rule still names the absolute path, so a look-alike on PATH gains nothing.
const linkIn = (dir) => path.join(dir, "codex-bg");
const rules = path.join(codexHome, "rules", "codex-bg.rules");

/** Path of a command on PATH, keeping symlinks so that upgrades do not break it. */
function which(name, accept = () => true) {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (path.isAbsolute(file) && accept(file)) return file;
    } catch {}
  }
  return null;
}

function write(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, file);
  console.log(`已写入 ${file}`);
}

const pointsToUs = (link) => {
  try {
    return fs.readlinkSync(link) === bin;
  } catch {
    return false;
  }
};

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
  } catch {
    return {};
  }
}

/** Links the command next to codex, which is on PATH wherever codex is. Returns null on failure. */
function linkCommand(dir) {
  const link = linkIn(dir);
  try {
    if (!pointsToUs(link)) fs.symlinkSync(bin, link); // Never replaces someone else's file.
    console.log(`已链接 ${link}`);
    return link;
  } catch (e) {
    console.warn(`警告：无法创建全局命令 ${link}（${e.code}）。请自行把 ${bin} 链接到 PATH 中的目录，或在 AGENTS.md 中改用完整路径。`);
    return null;
  }
}

function activeWatches() {
  const dir = path.join(home, "watches");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).filter((f) => {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      process.kill(record.watcherPid, 0);
      return record.status === "watching";
    } catch {
      return false;
    }
  });
}

function install() {
  const node = which("node", (f) => fs.realpathSync(f) === fs.realpathSync(process.execPath)) ?? process.execPath;
  const codexBin = which("codex");
  if (!codexBin) throw new Error("PATH 中找不到 codex，请先安装 Codex CLI");
  if (/\s/.test(node) || /\s/.test(bin)) throw new Error("node 或 Codex 目录的路径不能包含空格");

  // A copy, not a symlink: `watch` runs unsandboxed, so sandboxed edits must not be able to reach it.
  // The program has no extension, so this file is what marks it as an ES module.
  write(path.join(home, "package.json"), `${JSON.stringify({ private: true, type: "module" })}\n`, 0o644);
  const source = fs.readFileSync(path.join(root, "src", "codex-bg.mjs"), "utf8");
  write(bin, source.replace(/^#!.*\n/, `#!${node}\n`), 0o755);
  const oldLink = readConfig().link;
  const link = linkCommand(path.dirname(codexBin));
  if (oldLink && oldLink !== link && pointsToUs(oldLink)) fs.rmSync(oldLink);
  write(path.join(home, "config.json"), `${JSON.stringify({ codexBin, link }, null, 2)}\n`, 0o600);
  write(rules, `# 由 codex-bg 安装脚本生成。
# 只放行 watch。不要放行 run：它会执行任意命令，放行等于绕过沙箱。
prefix_rule(
    pattern = [${JSON.stringify(bin)}, "watch"],
    decision = "allow",
    justification = "只为已在运行的 codex-bg 任务登记唤醒，不执行任务命令",
    match = [[${JSON.stringify(bin)}, "watch", "JOB_ID"]],
    not_match = [[${JSON.stringify(bin)}, "run", "--", "ls"]],
)
`, 0o644);
  console.log("安装完成。还需把 prompts/AGENTS.md 的内容加入你的 Codex 指令，见 README。");
}

function uninstall(force) {
  const active = activeWatches();
  if (active.length && !force) {
    throw new Error(`还有 ${active.length} 个任务等待唤醒。等它们结束，或加 --force 强制卸载（这些任务将不再唤醒会话）`);
  }
  const { link } = readConfig();
  for (const target of [link && pointsToUs(link) ? link : null, rules, home].filter(Boolean)) {
    fs.rmSync(target, { recursive: true, force: true });
    console.log(`已删除 ${target}`);
  }
}

try {
  if (!["darwin", "linux"].includes(process.platform)) throw new Error(`不支持 ${process.platform}，只支持 macOS 和 Linux`);
  if (process.argv.includes("--uninstall")) uninstall(process.argv.includes("--force"));
  else install();
} catch (e) {
  console.error(`错误：${e.message}`);
  process.exitCode = 1;
}
