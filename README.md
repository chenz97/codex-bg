# codex-bg

让 Codex 在后台跑长任务：任务结束时自动通知同一会话。Codex 可以结束本轮等待唤醒，也可以先做别的事，通知会插入正在进行的工作。

```
Codex 本轮
 ├─ codex-bg run -- npm test     沙箱内：启动任务，给出任务 ID
 ├─ codex-bg watch <任务ID>       沙箱外：启动监控进程，立即返回
 └─ 后续工作依赖任务结果：结束本轮；不依赖：继续工作
        … 任务结束 …
监控进程 ─┬─ 会话正忙：turn/steer ──────────> app-server daemon ──> 插入当前这一轮
          └─ 会话空闲：codex queue --resume ─> app-server daemon ──> 同一会话开始新一轮
```

会话空闲时，新一轮立即开始；会话正忙时，通知直接插入当前这一轮，正在执行的命令不受影响。无法插入时改为排队，等本轮正常结束后开始新一轮。关掉 TUI 也能唤醒，之后用 `codex resume` 查看结果。

## 快速开始

> 这是支持 Linux 的 `linux` 分支，同时也支持 macOS。

需要 Linux 或 macOS、Node.js ≥ 22、已登录的 Codex CLI。已在 Codex 0.180.0 上验证；`codex queue --resume` 从 0.166.0 开始提供。

```sh
git clone -b linux https://github.com/chenz97/codex-bg.git
cd codex-bg
npm run install:codex    # 安装程序和规则
```

再把使用说明告诉 Codex：

```sh
(echo; cat prompts/AGENTS.md) >> ~/.codex/AGENTS.md
```

> [!IMPORTANT]
> 这条命令会**修改你的全局 `~/.codex/AGENTS.md`**，在末尾追加一段说明，对所有项目的 Codex 会话生效。只需执行一次，重复执行会重复追加。只想在单个项目中使用，见[写入 AGENTS.md](#写入-agentsmd)。

然后在新的 Codex 会话里直接说：

> 后台跑完整测试，跑完后修复失败的用例。

## 安装

项目没有依赖，不需要先执行 `npm install`。`npm run install:codex` 运行的是 `node scripts/install.mjs`，它会：

1. 在 `PATH` 中找到 `node` 和 `codex`，记下绝对路径。
2. 把 `src/codex-bg.mjs` **复制**为可执行文件 `~/.codex/codex-bg/codex-bg`，首行改为 `node` 的绝对路径。不用软链接，原因见[安全设计](#安全设计)。
3. 在同一目录写入 `config.json`（`codex` 的路径）和 `package.json`（声明为 ES 模块）。
4. 在 `codex` 所在目录创建软链接 `codex-bg`，作为全局命令。该目录不可写或已有同名文件时只给出警告，不会覆盖。
5. 生成 `~/.codex/rules/codex-bg.rules`，只允许 `codex-bg watch` 免审批并在沙箱外运行。

脚本不修改 `config.toml` 和 `AGENTS.md`，也不需要 `sudo`。设置了 `CODEX_HOME` 时，以上 `~/.codex` 都换成该目录。

**验证**：第一条应输出 `"decision":"allow"`，第二条应输出 `{"matchedRules":[]}`，即没有放行。

```sh
codex execpolicy check --rules ~/.codex/rules/codex-bg.rules -- ~/.codex/codex-bg/codex-bg watch x
codex execpolicy check --rules ~/.codex/rules/codex-bg.rules -- ~/.codex/codex-bg/codex-bg run -- ls
```

### 写入 AGENTS.md

安装脚本不会替你写入使用说明。**不做这一步，Codex 不知道 `codex-bg` 的存在。** 把 [`prompts/AGENTS.md`](prompts/AGENTS.md) 的内容加到以下任一位置：

- 所有项目生效：`~/.codex/AGENTS.md`，命令见[快速开始](#快速开始)，只需执行一次。
- 单个项目生效：该项目根目录的 `AGENTS.md`。

这份说明放在子目录里，是为了避免在本项目中工作的 agent 自动加载它。写入后新开会话即可，实测不需要重启 Codex daemon。

### 更新和卸载

**更新**：修改源码，或 `node`、`codex` 的路径变化后，重新运行安装命令。`prompts/AGENTS.md` 有变化时，手动替换已写入的内容。已在运行的任务和监控继续使用旧版代码，不受影响；由不支持重新安排检查的旧版登记的任务，要等结束后才用得上这项功能，期间尝试会报错说明。

**卸载**：

```sh
npm run uninstall:codex
```

这会删除全局命令、`~/.codex/codex-bg/` 和 `~/.codex/rules/codex-bg.rules`。写入 `AGENTS.md` 的内容需要手动删除。还有任务等待唤醒时会拒绝卸载；改用 `npm run uninstall:codex -- --force` 可强制卸载，任务不再唤醒会话；在 macOS 上会继续运行，在 Linux 沙箱内则可能随会话卸载而终止。

## 使用

通常由 Codex 调用，你也可以在终端里查看和取消任务：

```sh
codex-bg run --name tests -- npm test         # 启动任务
codex-bg run -- sh -c 'make 2>&1 | tail -50'  # 需要 shell 语法时用 sh -c
codex-bg watch <任务ID> --check-after 30m      # 只能由 Codex 执行；30 分钟后仍在运行就先唤醒一次检查，结束时照常唤醒
codex-bg list
codex-bg status <任务ID>                       # 状态和日志末尾
codex-bg cancel <任务ID>                       # 取消，不会唤醒会话
```

对已登记的任务再次执行 `watch <任务ID> --check-after <时间>`，会安排下一次检查：从当时重新计时，并取代尚未触发的检查时间。任务结束时仍只唤醒一次。只有登记该任务的会话可以这样做；不带 `--check-after` 的重复执行不改变任何设置。

`watch` 由 Codex 按 `run` 打印的完整路径执行，因为放行规则只认绝对路径；直接写 `codex-bg watch` 会留在沙箱内，并提示正确的命令。按名字放行会让 `PATH` 中的同名程序也能跳出沙箱，所以没有这样做。

任务文件在 `/tmp/codex-bg-<uid>/<任务ID>/`，日志是其中的 `output.log`。`run` 的输出和唤醒通知都带有日志的完整路径，Codex 不需要事先知道这个位置。`/tmp` 由系统清理，重要结果应写到别处。

## Linux 上的区别

Codex 的 Linux 沙箱（bubblewrap）会在命令结束时杀掉沙箱里的所有进程，任务无法像在 macOS 上那样脱离会话。所以：

- **`run` 会一直开着**，作为 Codex 的后台终端运行，直到任务结束。这是正常现象，停掉它就会停掉任务。
- **监控进程会让会话保持加载**。否则没有客户端连接时，Codex 会在空闲约 60 秒后卸载会话，并杀掉其中的后台终端。任务结束并送达通知后，监控进程就会断开。

在沙箱外运行的任务（会话使用 `danger-full-access`，或这条 `run` 已获准提权）没有这个限制，行为与 macOS 相同。

沙箱内的任务因此比 macOS 上脆弱一些：

- Codex daemon 重启或更新时，任务会被终止。会话会收到任务被终止或结果未知的通知，任务不会重跑。
- 没有成功登记 `watch` 的任务，会在会话空闲约 60 秒且没有客户端连接时被终止。
- 在 TUI 中停止后台终端，任务也会停止。
- 会话由 `--no-daemon` 的 Codex 打开时，退出该 Codex 就会终止任务。

Codex 的沙箱本身要能正常工作。Ubuntu 24.04 等系统可能限制普通用户创建沙箱，可以用 `codex sandbox -- true` 检查，报错时先按 Codex 文档解决。WSL1 和原生 Windows 不受支持。

## 配置

无需配置。Codex 的路径在安装时写入 `~/.codex/codex-bg/config.json` 的 `codexBin`，路径变化后重新安装。

| 环境变量 | 作用 |
|---|---|
| `CODEX_HOME` | Codex 目录，默认 `~/.codex`，安装和运行时都生效 |
| `CODEX_BG_*` | 仅供测试使用，见 `src/codex-bg.mjs` 开头 |

## 安全设计

- 任务本身留在 Codex 沙箱内，权限与普通命令相同。
- 只有 `watch` 在沙箱外运行。它不执行任务目录中的任何内容，读到的数据都经过校验。**不要在 rules 中放行 `run`**，否则任意命令都能绕过沙箱。
- 唤醒消息是固定模板，不包含日志内容，并注明不代表新的用户授权。
- 程序以复制方式安装，沙箱内的 Codex 改不到沙箱外运行的那一份。不要在把 `~` 或 `~/.codex` 设为可写目录的会话中使用。

## 已知限制

- 通知只能插入由 daemon 运行的会话，`codex` 默认如此。由其他进程运行的会话（桌面 App、`--no-daemon`、`codex exec` 等）仍要等本轮结束。
- 通知插入时，Codex 正在生成的回复可能被截断。通知中已要求它接着做原来的工作，但不能保证。
- 插入通知用的是 app-server 的 `turn/steer` 接口，Codex 升级后可能变化。连接失败或被拒绝时会自动改为排队。
- 最近一轮被 Esc 中断的会话不会自动投递排队的消息。消息会保留，等下一轮正常结束后执行。通知插入后还没被读到就中断的，也会转为排队。
- Linux 上沙箱内的任务受 Codex daemon 影响，见 [Linux 上的区别](#linux-上的区别)。
- 重启电脑后，任务和监控都会终止，不会重跑。
- 唤醒命令超时、插入通知后无法确认是否送达，或会话恢复失败时不会重发，避免同一任务触发两轮；此时会弹出桌面通知（Linux 需要 `notify-send`，没有则只记录在日志和 `codex-bg list` 中），请手动打开会话查看。
- 会话由桌面 App 或 `--no-daemon` 的 Codex 打开时，消息由该进程自行领取，最多延迟约 10 秒；如果它已卸载会话，要等重新打开才执行。这种用法没有做过真实环境验证。
- 无人值守时，新一轮照常消耗额度，需要你处理的审批会一直等待。

排查唤醒问题：查看 `~/.codex/codex-bg/watches/<任务ID>.log`。

## 开发与测试

单文件、零依赖，代码在 `src/codex-bg.mjs`，给 Codex 的使用说明在 `prompts/AGENTS.md`，安装脚本在 `scripts/install.mjs`。

```sh
npm test              # 单元测试，约 15 秒
npm run test:linux    # Linux 端到端测试，需要 Docker，首次要下载约 500 MB
```

两者都不消耗额度，也不影响已安装的版本。单元测试使用临时目录和假的 `codex`，要在 Codex 沙箱外运行。

Linux 端到端测试在一次性容器里运行真实的 Codex、daemon 和沙箱，只有模型由 `test/linux/mock-model.mjs` 模拟。容器需要 `--privileged`，因为要在里面创建沙箱。下载慢时可以先用镜像源构建：

```sh
docker build -t codex-bg-linux-test -f test/linux/Dockerfile \
  --build-arg APT_MIRROR=<Debian 镜像域名> --build-arg NPM_REGISTRY=<npm 镜像地址> .
```

## 贡献

- 保持单文件、零依赖；行为变化要有对应测试，并同步更新 README 和 `prompts/AGENTS.md`。程序输出用英文，因为主要读者是 Codex。
- `watch` 在沙箱外运行，任务目录中的数据一律视为不可信。
- 升级 Codex 后，用真实会话重新验证一次唤醒流程，空闲和正忙两种情况都要测。

## 许可证

[MIT](LICENSE)
