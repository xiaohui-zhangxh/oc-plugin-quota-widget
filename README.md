# oc-plugin-quota-widget

![OpenCode Go quota widget](assets/screenshot.png)

An OpenCode Desktop plugin that shows your OpenCode Go allowance in a pill above the composer, with per-account quotas for every account signed in to the `opencode` integration.

一个 OpenCode 桌面端插件：在输入框上方显示 OpenCode Go 额度胶囊，按账号列出 `opencode` 集成里所有已登录账号的配额。

## Features / 功能

The pill always shows the active account's usable remaining allowance — the smallest of the three windows — right above the composer, so an account with a spent weekly or monthly window never looks healthy.

胶囊始终显示当前账号的可用额度（三个窗口里最小的那个），就在输入框上方；周或月窗口用完的账号不会再显示成健康状态。

Click the pill to open a table of every account with remaining quota for the 5-hour, weekly, and monthly windows. The reset countdown sits under each number.

点胶囊展开所有账号的表格，列出 5 小时、周、月三个窗口的剩余额度，数字下方是重置倒计时。

Click an account name to make it the active account. The current one is marked with a green dot and 当前.

点账号名即可切换账号，当前账号用绿色圆点和「当前」标注。

Auto switch is on by default. When any window of the active account reaches 99% used — or any window is exhausted — the plugin switches to an account that still has room in every window, because one spent window blocks the account even when the others have room. In auto mode the monthly window is compared first, then weekly, then the 5-hour window: the account resetting sooner goes first, and when two reset at the same moment the less-used one goes first, so allowance closest to expiring is spent first. In manual mode the switch follows the order dragged in settings, top to bottom, and wraps at the end. The threshold defaults to 99% and is configurable. When nothing is below the threshold it falls back to any account that still has room, in the same order, and it stays put when no account qualifies. The pill shows the usable allowance, which is the smallest of the three windows.

自动切换默认开启。当前账号任一窗口用到 99%（可配置）或任一窗口用完时，切到一个三个窗口都还有余量的账号：只要有一个窗口用完，账号就不能用了，另外两个窗口剩再多也没用。自动模式先比月额度，再比周额度，最后比 5 小时额度：同一级先选重置时间更早的账号，重置时间相同再选用量更少的，这样先到期的额度先被用掉；手动模式按设置里拖动出的顺序从上到下切换，到底后回到顶部。没有账号低于阈值时，退回到还有余量的账号中按同一规则最靠前的；都不满足就不切。胶囊显示的是可用额度，即三个窗口里最小的那个。

When a request fails with 402 / 429 / a quota 403, the plugin switches immediately and retries the request on the new account.

请求报 402 / 429 / 配额类 403 时，立即切换账号并用新账号重试该请求。

Click the gear at the bottom right of the panel to open settings: the switch threshold, the rule (auto or manual), the draggable account order for manual mode, and the switch log for the last two days with the time, the accounts, and the reason. Settings and the log are stored in `settings.json` next to the plugin.

点面板右下角的齿轮进入设置：切换阈值、切换规则（自动或手动）、手动模式下可拖动的账号顺序，以及最近两天的切换记录（时间、账号、原因）。设置和记录都保存在插件目录的 `settings.json`。

Switching rebuilds the provider list, so turns that are running at that moment can stop on `Model unavailable: …`. Every 15 seconds the server plugin checks sessions that failed this way in the last 30 minutes. For a top-level session it waits until the model is routable, then sends `继续`, retrying with a 30-second to 5-minute backoff. A failed subagent is left to its parent: if the parent already finished successfully and, 30 seconds after the failure, still started no newer child as a retry, the plugin sends the parent a short notice with the child's id and error. The parent decides whether to retry; the child is never resumed directly. This runs in the server process, so it works even when the desktop window is closed.

切换会重建 provider 列表，正好在跑的会话可能停在 `Model unavailable: …`。服务端插件每 15 秒检查一次 30 分钟内因此失败的会话。一级会话等模型恢复可路由后发送「继续」，失败则按 30 秒到 5 分钟退避重试。子代理失败交给父会话：如果父会话已成功结束，且失败 30 秒后仍没有新建重试子会话，插件就给父会话发一条通知，带上子会话 id 和错误；由父会话决定要不要重试，插件不会直接补跑子会话。恢复逻辑在服务端进程里跑，桌面窗口关着也生效。

### TUI

The same directory also ships a TUI part. The composer footer always shows the active account's usable remaining quota, the smallest of the three windows, and at wide widths the session sidebar also shows the account with its 5-hour, weekly, and monthly remaining amounts; click either line to open the full table. In the terminal UI, run `/quota` (or pick **OpenCode Go 用量** in the command palette) to open that table in the session's right-side panel; run it again to close. Use ↑/↓ to pick an account, Enter to switch, `a` to toggle auto switch, `r` to refresh, `f` to toggle full screen, and Esc or `q` to close; the host falls back to full screen when the terminal is too narrow. The TUI part polls the same server RPC every 30 seconds, so proactive switching also works while the desktop window is closed.

同一个目录也带 TUI 部分。输入框下方的状态行常显当前账号的可用额度（三个窗口里最小的那个）；终端较宽时，会话右侧栏还会显示账号和 5 小时 / 周 / 月剩余量，点这两处都能打开完整表格。在终端里运行 `/quota`（或在命令面板选 **OpenCode Go 用量**），完整表格会开在会话右侧面板；再运行一次即关闭。↑↓ 选账号，Enter 切换，`a` 开关自动切换，`r` 刷新，`f` 全屏，Esc 或 `q` 关闭；终端太窄时宿主自动改成全屏。TUI 部分每 30 秒调同一个服务端 RPC，所以桌面窗口关着也能主动切号。

## Install / 安装

Requires OpenCode v2 with Psychoscript GUI plugin support (OpenCode Desktop 2.6.0 or newer). Clone the repo into the global plugins directory; the server, TUI, and GUI parts load automatically.

需要 OpenCode v2，且桌面端支持 Psychoscript GUI 插件（OpenCode Desktop 2.6.0 及以上）。把仓库克隆到全局插件目录即可自动加载服务端、TUI 和桌面 GUI 部分。

```sh
git clone https://github.com/xiaohui-zhangxh/oc-plugin-quota-widget \
  ~/.config/opencode/plugins/quota-widget
```

To load it from another directory, add that directory to `plugins` in `~/.config/opencode/opencode.json`. Reload the window (Cmd+R) after the first install.

如果放在别处，把目录加进 `~/.config/opencode/opencode.json` 的 `plugins`。首次安装后重载窗口（Cmd+R）。

```jsonc
{
  "plugins": ["./plugins/quota-widget"]
}
```

## Build / 构建

The Desktop GUI is a Psychoscript plugin loaded directly from `gui/plugin.toml` and `gui/init.js`; no build step is needed. The TUI part `tui.tsx` is also loaded directly. After editing GUI files, reload the window (Cmd+R) or let Desktop hot-reload it; Desktop asks you to trust the updated `server-write` capability again when the plugin files change.

桌面 GUI 是 Psychoscript 插件，直接加载 `gui/plugin.toml` 和 `gui/init.js`，不需要构建；TUI 部分 `tui.tsx` 也直接加载。修改 GUI 文件后重载窗口（Cmd+R）或等桌面端热重载即可；文件变化后桌面端会再次弹出信任确认，需要确认 `server-write` 能力。

## How it works / 工作原理

The server part lists the `opencode` integration's connections and resolves each credential through the plugin API, then reads `https://opencode.ai/zen/go/v1/usage` per account. Keys never leave the server process and are not written to disk.

服务端读取 `opencode` 集成的连接列表，通过插件 API 解析每个连接凭据，再逐账号请求 `https://opencode.ai/zen/go/v1/usage`。key 不出服务端进程，也不落盘。

The GUI part polls the `quota-widget/accounts` RPC every 15 seconds and renders a `ComposerPill`. The TUI part polls the same RPC every 30 seconds and renders the session panel. Switching calls `quota-widget/activate`, which uses the app's own `credential.activate`.

GUI 每 15 秒轮询 `quota-widget/accounts` RPC 并渲染 `ComposerPill`；TUI 每 30 秒轮询同一个 RPC 并渲染会话面板。切换调用 `quota-widget/activate`，走应用自己的 `credential.activate`。

Settings (auto switch, mode, threshold, manual order) and the last two days of switch logs are stored in `settings.json` next to the plugin, which git ignores.

设置（自动切换开关、模式、阈值、手动顺序）和最近两天的切换记录保存在插件目录的 `settings.json`，该文件已被 gitignore。

In auto mode the windows are compared in order monthly → weekly → 5-hour, and only a tie falls through to the next window. Within a window the account that resets sooner wins; when the reset times are equal, the account with the lower used percentage wins. Manual mode follows the dragged order instead.

自动模式下按 月 → 周 → 5 小时 的顺序逐级比较，前一级有差异就不再往下比。每个窗口内先比重置时间，越早重置越靠前；重置时间相同再比已用百分比，用得越少越靠前。手动模式改用拖动出的顺序，不再算分。

## Files / 文件

`index.ts` is the server plugin: RPC methods, usage fetch, auto switch, the retry hook, and failed-session recovery.

`index.ts` 是服务端插件：RPC 方法、拉取用量、自动切换、失败重试钩子和中断会话恢复。

`tui.tsx` is the TUI part: the `/quota` command and the right-side quota panel.

`tui.tsx` 是 TUI 部分：`/quota` 命令和右侧额度面板。

`rpc.ts` defines the RPC contract between the server and GUI parts.

`rpc.ts` 定义服务端与 GUI 之间的 RPC 契约。

`gui/plugin.toml` and `gui/init.js` are the Desktop Psychoscript GUI: the composer pill, account table, and settings panel, talking to the server over the `quota-widget` RPC.

`gui/plugin.toml` 和 `gui/init.js` 是桌面端 Psychoscript GUI：胶囊、账号表格和设置面板，通过 `quota-widget` RPC 与服务端通信。

`src/gui.tsx`, `gui-experimental.cjs`, and `vite.config.ts` are the legacy Electron GUI bundle kept for history; current OpenCode Desktop no longer loads them.

`src/gui.tsx`、`gui-experimental.cjs` 和 `vite.config.ts` 是保留作参考的旧 Electron GUI 产物，当前 OpenCode 桌面端不再加载。

## License / 许可

MIT
