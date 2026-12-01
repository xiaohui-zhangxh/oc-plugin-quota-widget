# oc-plugin-quota-widget

![OpenCode Go quota widget](assets/screenshot.png)

An OpenCode Desktop plugin that shows your OpenCode Go allowance in a pill above the composer, with per-account quotas for every account signed in to the `opencode` integration.

一个 OpenCode 桌面端插件：在输入框上方显示 OpenCode Go 额度胶囊，按账号列出 `opencode` 集成里所有已登录账号的配额。

## Features / 功能

The pill always shows the active account's remaining 5-hour allowance, right above the composer.

胶囊始终显示当前账号 5 小时窗口的剩余额度，就在输入框上方。

Click the pill to open a table of every account with remaining quota for the 5-hour, weekly, and monthly windows. The reset countdown sits under each number.

点胶囊展开所有账号的表格，列出 5 小时、周、月三个窗口的剩余额度，数字下方是重置倒计时。

Click an account name to make it the active account. The current one is marked 当前.

点账号名即可切换账号，当前账号标注「当前」。

Auto switch is on by default. When the active account's worst window reaches 95% used, the plugin switches to the account whose unused allowance expires soonest, so quota is spent before it resets. At 100% it takes the least-used account that still has room, and it stays put when no account qualifies.

自动切换默认开启。当前账号任一窗口用到 95% 时，切到额度最快过期、还能用的账号，尽量在重置前把额度用完；到 100% 时切到剩余压力最小的账号；都不满足就不切。

When a request fails with 402 / 429 / a quota 403, the plugin switches immediately and retries the request on the new account.

请求报 402 / 429 / 配额类 403 时，立即切换账号并用新账号重试该请求。

Switching rebuilds the provider list, so turns that are running at that moment can stop on `Model unavailable: …`. Every 15 seconds the server plugin checks sessions that failed this way in the last 30 minutes. For a top-level session it waits until the model is routable, then sends `继续`, retrying with a 30-second to 5-minute backoff. A failed subagent is left to its parent: if the parent already finished successfully and, 30 seconds after the failure, still started no newer child as a retry, the plugin sends the parent a short notice with the child's id and error. The parent decides whether to retry; the child is never resumed directly. This runs in the server process, so it works even when the desktop window is closed.

切换会重建 provider 列表，正好在跑的会话可能停在 `Model unavailable: …`。服务端插件每 15 秒检查一次 30 分钟内因此失败的会话。一级会话等模型恢复可路由后发送「继续」，失败则按 30 秒到 5 分钟退避重试。子代理失败交给父会话：如果父会话已成功结束，且失败 30 秒后仍没有新建重试子会话，插件就给父会话发一条通知，带上子会话 id 和错误；由父会话决定要不要重试，插件不会直接补跑子会话。恢复逻辑在服务端进程里跑，桌面窗口关着也生效。

## Install / 安装

Requires OpenCode v2 with desktop GUI plugin support. Clone the repo into the global plugins directory; it loads automatically.

需要支持桌面 GUI 插件的 OpenCode v2。把仓库克隆到全局插件目录即可自动加载。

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

The GUI bundle `gui-experimental.cjs` is committed, so no build is needed to use the plugin. Rebuild after changing `src/gui.tsx`:

`gui-experimental.cjs` 已提交，直接用不需要构建。改完 `src/gui.tsx` 后重新构建：

```sh
npm install
npm run build
```

`vite.config.ts` uses the `gui()` preset from `@opencode/plugin/gui/vite`.

`vite.config.ts` 使用 `@opencode/plugin/gui/vite` 提供的 `gui()` 预设。

## How it works / 工作原理

The server part lists the `opencode` integration's connections and resolves each credential through the plugin API, then reads `https://opencode.ai/zen/go/v1/usage` per account. Keys never leave the server process and are not written to disk.

服务端读取 `opencode` 集成的连接列表，通过插件 API 解析每个连接凭据，再逐账号请求 `https://opencode.ai/zen/go/v1/usage`。key 不出服务端进程，也不落盘。

The GUI part polls the `quota-widget/accounts` RPC every 15 seconds and renders a `ComposerPill`. Switching calls `quota-widget/activate`, which uses the app's own `credential.activate`.

GUI 每 15 秒轮询 `quota-widget/accounts` RPC 并渲染 `ComposerPill`；切换调用 `quota-widget/activate`，走应用自己的 `credential.activate`。

The auto-switch preference is stored in `settings.json` next to the plugin, which git ignores.

自动切换开关保存在插件目录的 `settings.json`，该文件已被 gitignore。

For each window the ranking sums `remaining % ÷ (time left ÷ window length)`. A higher score means more allowance is about to expire unused, so that account is used first.

排序时对每个窗口计算 `剩余百分比 ÷（剩余时间 ÷ 窗口长度）` 再求和。分数越高说明越多额度快要作废，优先使用该账号。

## Files / 文件

`index.ts` is the server plugin: RPC methods, usage fetch, auto switch, the retry hook, and failed-session recovery.

`index.ts` 是服务端插件：RPC 方法、拉取用量、自动切换、失败重试钩子和中断会话恢复。

`rpc.ts` defines the RPC contract between the server and GUI parts.

`rpc.ts` 定义服务端与 GUI 之间的 RPC 契约。

`src/gui.tsx` renders the composer pill and the account table.

`src/gui.tsx` 渲染胶囊与账号表格。

`gui-experimental.cjs` is the built GUI bundle the desktop app loads.

`gui-experimental.cjs` 是桌面端加载的 GUI 构建产物。

`vite.config.ts` builds the GUI bundle.

`vite.config.ts` 是 GUI 构建配置。

## License / 许可

MIT
