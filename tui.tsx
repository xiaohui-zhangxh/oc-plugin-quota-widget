import { For, Show, createSignal } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import type { PanelInput } from "@opencode/plugin/tui/context"
import { Usage } from "./rpc"

type Meter = { percent: number; limited: boolean; resetsAt: number }
type Meters = { rolling: Meter; weekly: Meter; monthly: Meter }
type Account = { id: string; label: string; active: boolean; meters?: Meters; error?: string }

const PANEL = "quota-widget.quota"
const POLL = 30_000
const NAME_WIDTH = 24

const percent = (meter: Meter) => `${Math.max(0, Math.round(100 - meter.percent))}%`

const reset = (at: number) => {
  const minutes = Math.max(0, Math.round((at - Date.now()) / 60_000))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const rest = Math.round(minutes % 60)
  if (days > 0) return `${days}d`
  if (hours > 0) return `${hours}h`
  return `${rest}m`
}

const cell = (meter: Meter | undefined) => (meter ? `${percent(meter)} ${reset(meter.resetsAt)}` : "—")

const pad = (value: string, width: number) => (value.length >= width ? value : value + " ".repeat(width - value.length))

export default Plugin.define({
  id: "quota-widget.tui",
  setup(ctx) {
    const rpc = ctx.client.rpc(Usage)
    const [accounts, setAccounts] = createSignal<Account[]>([])
    const [auto, setAuto] = createSignal(true)
    const [cursor, setCursor] = createSignal(0)
    const [busy, setBusy] = createSignal<string>()
    const [error, setError] = createSignal<string>()

    let alive = true
    let seeded = false

    const load = async () => {
      try {
        const response = (await rpc.accounts({})) as { accounts?: Account[]; auto?: boolean }
        if (!alive) return
        const list = response.accounts ?? []
        setAccounts(list)
        setAuto(response.auto ?? true)
        setError(undefined)
        if (!seeded) {
          seeded = true
          const active = list.findIndex((item) => item.active)
          if (active >= 0) setCursor(active)
        }
      } catch (cause) {
        if (alive) setError(cause instanceof Error ? cause.message : String(cause))
      }
    }

    const activate = async (account: Account) => {
      if (busy() || account.active) return
      setBusy(account.id)
      try {
        await rpc.activate({ id: account.id })
        await load()
        const index = accounts().findIndex((item) => item.id === account.id)
        if (index >= 0) setCursor(index)
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        if (alive) setBusy(undefined)
      }
    }

    const toggle = async () => {
      const enabled = !auto()
      setAuto(enabled)
      try {
        await rpc.auto({ enabled })
        await load()
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause))
      }
    }

    const move = (delta: number) => {
      const list = accounts()
      if (list.length === 0) return
      setCursor((index) => (index + delta + list.length) % list.length)
    }

    void load()
    const timer = setInterval(() => void load(), POLL)
    const stop = ctx.data.on("credential.switched", () => void load())

    // The panel is the TUI's right-side session panel. The host owns its width, focus and
    // full-screen presentation; this component only owns the account list and its keys.
    const Panel = (props: { panel: PanelInput }) => {
      const choose = () => {
        const account = accounts()[cursor()]
        if (account) void activate(account)
      }

      ctx.keymap.layer(() => ({
        commands: [
          { id: "quota-widget.tui.panel.up", bind: "up", run: () => move(-1) },
          { id: "quota-widget.tui.panel.down", bind: "down", run: () => move(1) },
          { id: "quota-widget.tui.panel.switch", bind: "return", run: choose },
          { id: "quota-widget.tui.panel.refresh", bind: "r", run: () => void load() },
          { id: "quota-widget.tui.panel.auto", bind: "a", run: () => void toggle() },
          { id: "quota-widget.tui.panel.fullscreen", bind: "f", run: props.panel.toggleFullscreen },
          { id: "quota-widget.tui.panel.close", bind: "escape", run: props.panel.close },
          { id: "quota-widget.tui.panel.close-q", bind: "q", run: props.panel.close },
        ],
      }))

      return (
        <box flexDirection="column" padding={1} gap={1}>
          <text fg={ctx.theme.text.base}>OpenCode Go 用量</text>

          <Show when={accounts().length > 0} fallback={<text fg={ctx.theme.text.muted}>读取额度…</text>}>
            <box flexDirection="column">
              <box flexDirection="row">
                <box width={NAME_WIDTH}>
                  <text fg={ctx.theme.text.muted}>账号</text>
                </box>
                <text fg={ctx.theme.text.muted}>{pad("5h", 12) + pad("wk", 12) + "mo"}</text>
              </box>
              <For each={accounts()}>
                {(account, index) => (
                  <box flexDirection="row" onMouseUp={() => void activate(account)}>
                    <box width={NAME_WIDTH}>
                      <text
                        fg={
                          index() === cursor()
                            ? ctx.theme.text.action.primary.base
                            : account.active
                              ? ctx.theme.text.base
                              : ctx.theme.text.muted
                        }
                      >
                        {(index() === cursor() ? "› " : "  ") + account.label + (account.active ? " · 当前" : "")}
                      </text>
                    </box>
                    <text
                      fg={account.error ? ctx.theme.text.feedback.error.base : ctx.theme.text.base}
                    >
                      {account.meters
                        ? `${pad(cell(account.meters.rolling), 12)}${pad(cell(account.meters.weekly), 12)}${cell(account.meters.monthly)}`
                        : account.error ?? "—"}
                    </text>
                  </box>
                )}
              </For>
            </box>
          </Show>

          <text fg={ctx.theme.text.muted}>
            自动切换：{auto() ? "开" : "关"} · ↑↓ 选择 · Enter 切换 · a 开关 · r 刷新 · f 全屏 · Esc 关闭
          </text>
          <Show when={busy()}>
            <text fg={ctx.theme.text.muted}>切换中…</text>
          </Show>
          <Show when={error()}>
            <text fg={ctx.theme.text.feedback.error.base}>{error()}</text>
          </Show>
        </box>
      )
    }

    ctx.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === PANEL}>
          <Panel panel={panel} />
        </Show>
      ),
    })

    ctx.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "quota-widget.tui.open",
          title: "OpenCode Go 用量",
          group: "OpenCode Go",
          bind: "alt+q",
          palette: true,
          slash: { name: "quota", aliases: ["go"] },
          run: () => {
            if (ctx.ui.panel.current()?.name === PANEL) {
              ctx.ui.panel.close()
              return
            }
            if (!ctx.ui.panel.open(PANEL)) {
              ctx.ui.toast.show({ message: "先在会话中打开额度面板", variant: "info" })
            }
          },
        },
      ],
      bindings: ["quota-widget.tui.open"],
    }))

    return () => {
      alive = false
      clearInterval(timer)
      stop()
    }
  },
})
