import { For, createSignal } from "solid-js"
import { ComposerPill, Plugin } from "@opencode/plugin/gui"
import { Usage } from "../rpc"

type Meter = { percent: number; limited: boolean; resetsAt: number }
type Meters = { rolling: Meter; weekly: Meter; monthly: Meter }
type Account = { id: string; label: string; active: boolean; meters?: Meters; error?: string }

const left = (meter: Meter) => `${(100 - meter.percent).toFixed(0)}%`

const clock = (resetsAt: number) => {
  const minutes = Math.max(0, Math.round((resetsAt - Date.now()) / 60_000))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const rest = Math.round(minutes % 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${rest}m`
  return `${rest}m`
}

const COLUMNS = "minmax(0, 1fr) 56px 56px 56px"

export default Plugin.define({
  i18n: {
    en: { title: "OpenCode Go usage", current: "current" },
    zh: { title: "OpenCode Go 用量", current: "当前" },
  },
  setup(ctx) {
    const [accounts, setAccounts] = createSignal<Account[]>([])
    const [auto, setAuto] = createSignal(true)
    const [busy, setBusy] = createSignal<string | null>(null)
    let alive = true

    let lastActiveID: string | undefined
    let skipRecover = false
    const recovered = new Map<string, number>()

    const runningNow = async () => {
      try {
        return new Set(Object.keys((await ctx.client.session.active()) ?? {}))
      } catch {
        return new Set<string>()
      }
    }

    // A switch can leave a session stopped on "Model unavailable"; send it a continue
    // so the turn resumes on the new credential.
    const recoverAfterSwitch = async (before: Set<string>) => {
      try {
        const candidates = new Set(before)
        const page = await ctx.client.session.list({ limit: 50, order: "desc" })
        const recent = Date.now() - 30 * 60_000
        for (const item of page?.data ?? []) {
          if (!item.parentID && (item.time?.updated ?? 0) >= recent && !item.time?.archived) {
            candidates.add(item.id)
          }
        }
        if (!candidates.size) return

        await new Promise((resolve) => setTimeout(resolve, 2_500))
        const running = await runningNow()
        let sent = 0
        for (const sessionID of candidates) {
          if (running.has(sessionID)) continue
          if (Date.now() - (recovered.get(sessionID) ?? 0) < 120_000) continue
          try {
            const messages = await ctx.client.message.list({ sessionID, limit: 4, order: "desc" })
            const newest = (messages?.data ?? []).slice(0, 3)
            const failure = newest
              .map((item) => (item.type === "assistant" || item.type === "idle" ? item : undefined))
              .find((item) => item?.error)
            const error = JSON.stringify(failure?.error ?? "")
            if (!/model unavailable|no model is available|not available in this session|provider\.no-route/i.test(error)) continue
            recovered.set(sessionID, Date.now())
            await ctx.client.session.prompt({ sessionID, text: "继续" })
            sent += 1
          } catch {
            // one session failing to resume must not stop the others
          }
        }
        if (sent) ctx.toast.show({ title: `已向 ${sent} 个会话发送「继续」`, variant: "success" })
      } catch {
        // recovery is best effort
      }
    }

    const load = async () => {
      const before = await runningNow()
      try {
        const response = await ctx.client.rpc(Usage).accounts({})
        if (!alive) return
        const list = response?.accounts ?? []
        setAccounts(list)
        setAuto(response?.auto ?? true)
        const activeID = list.find((item) => item.active)?.id
        if (!skipRecover && activeID && lastActiveID && activeID !== lastActiveID) {
          void recoverAfterSwitch(before)
        }
        lastActiveID = activeID
      } catch {
        // keep the last known values; the next poll retries
      }
    }

    const toggleAuto = async (enabled: boolean) => {
      setAuto(enabled)
      try {
        await ctx.client.rpc(Usage).auto({ enabled })
      } catch {
        // the next poll restores the server's value
      }
      await load()
    }

    const switchTo = async (id: string) => {
      const before = await runningNow()
      setBusy(id)
      setAccounts((prev) => prev.map((item) => ({ ...item, active: item.id === id })))
      try {
        await ctx.client.rpc(Usage).activate({ id })
      } catch {
        // a failed switch falls back to the server's view on the next poll
      }
      skipRecover = true
      await load()
      skipRecover = false
      setBusy(null)
      void recoverAfterSwitch(before)
    }

    void load()
    const timer = setInterval(load, 15_000)

    ctx.add(ComposerPill, {
      id: "quota",
      order: 10,
      show() {
        const list = accounts()
        const current = list.find((item) => item.active) ?? list[0]
        if (!list.length) return undefined

        const remaining = current?.meters ? 100 - current.meters.rolling.percent : undefined
        return {
          label: remaining === undefined ? "用量 —" : `剩余 ${remaining.toFixed(0)}%`,
          tone: remaining === undefined ? undefined : remaining < 15 ? "danger" : remaining < 35 ? "warning" : "success",
          title: current ? `${current.label} · ${ctx.t("title")}` : ctx.t("title"),
        }
      },
      menu(input) {
        const head = (text: string, align: "left" | "right") => (
          <div
            style={{
              "text-align": align,
              padding: "2px 2px 6px",
              "font-size": "11px",
              "font-weight": "500",
              opacity: 0.55,
              "white-space": "nowrap",
              "border-bottom": "1px solid rgba(128,128,128,0.18)",
            }}
          >
            {text}
          </div>
        )

        const metric = (meter: Meter | undefined, error?: string) => (
          <div
            title={error}
            style={{
              "text-align": "right",
              padding: "6px 2px",
              "font-variant-numeric": "tabular-nums",
              "white-space": "nowrap",
              "border-top": "1px solid rgba(128,128,128,0.10)",
            }}
          >
            <div>{meter ? left(meter) : "—"}</div>
            <div style={{ "font-size": "10px", opacity: 0.45, "line-height": "1.3" }}>
              {meter ? clock(meter.resetsAt) : ""}
            </div>
          </div>
        )

        return (
          <div style={{ width: "100%", padding: "4px 2px 2px", "box-sizing": "border-box" }}>
            <div
              style={{
                display: "grid",
                "grid-template-columns": "104px 52px 52px 52px",
                "justify-content": "space-between",
                "column-gap": "8px",
                "align-items": "start",
              }}
            >
              {head("账号", "left")}
              {head("5h", "right")}
              {head("周", "right")}
              {head("月", "right")}
              <For each={[...accounts()].sort((a, b) => a.label.localeCompare(b.label, "zh"))}>
                {(item) => (
                  <>
                    <div
                      title={
                        item.active
                          ? item.label
                          : `切换到 ${item.label}${item.error ? ` · ${item.error}` : ""}`
                      }
                      onClick={item.active ? undefined : () => void switchTo(item.id).then(() => input.close())}
                      style={{
                        padding: "6px 2px",
                        opacity: item.error ? 0.55 : 1,
                        cursor: item.active ? "default" : "pointer",
                        "border-top": "1px solid rgba(128,128,128,0.10)",
                      }}
                    >
                      <div
                        style={{
                          overflow: "hidden",
                          "text-overflow": "ellipsis",
                          "white-space": "nowrap",
                        }}
                      >
                        {item.label.replace(/^OpenCode\s+/, "")}
                      </div>
                      <div style={{ "font-size": "11px", opacity: 0.4, "line-height": "18px" }}>
                        {busy() === item.id ? "切换中…" : item.active ? ctx.t("current") : ""}
                      </div>
                    </div>
                    {metric(item.meters?.rolling, item.error)}
                    {metric(item.meters?.weekly, item.error)}
                    {metric(item.meters?.monthly, item.error)}
                  </>
                )}
              </For>
            </div>
            <div
              style={{
                display: "flex",
                "justify-content": "space-between",
                "align-items": "center",
                "column-gap": "16px",
                padding: "6px 2px 2px",
              }}
            >
              <span style={{ "font-size": "10px", opacity: 0.45, "white-space": "nowrap" }}>数字为剩余额度</span>
              <span style={{ display: "flex", "align-items": "center", gap: "6px" }}>
                <span style={{ "font-size": "11px", opacity: 0.6, "white-space": "nowrap" }}>自动切换</span>
                <ctx.ui.Switch
                  label="自动切换"
                  hideLabel
                  checked={auto()}
                  onChange={(enabled) => void toggleAuto(enabled)}
                />
              </span>
            </div>
          </div>
        )
      },
    })

    return () => {
      alive = false
      clearInterval(timer)
    }
  },
})
