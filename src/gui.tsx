import { For, Show, createSignal } from "solid-js"
import { ComposerPill, Plugin } from "@opencode/plugin/gui"
import { Usage } from "../rpc"

type Meter = { percent: number; limited: boolean; resetsAt: number }
type Meters = { rolling: Meter; weekly: Meter; monthly: Meter }
type Account = { id: string; label: string; active: boolean; meters?: Meters; error?: string }
type Mode = "auto" | "manual"
type SwitchLog = { at: number; from: string; to: string; reason: string }
type SettingsPatch = { auto?: boolean; mode?: Mode; threshold?: number; order?: string[] }
type Reply = {
  accounts: Account[]
  auto: boolean
  mode: Mode
  threshold: number
  order: string[]
  switches: SwitchLog[]
}

const left = (meter: Meter) => `${(100 - meter.percent).toFixed(0)}%`

// One spent window blocks the account, so show the smallest window as the usable allowance.
const capacity = (account: Account | undefined) => {
  if (!account?.meters) return undefined
  const meters = account.meters
  return Math.min(
    ...[meters.rolling, meters.weekly, meters.monthly].map((meter) =>
      meter.limited ? 0 : 100 - meter.percent,
    ),
  )
}

const usable = (account: Account) => {
  const value = capacity(account)
  return value !== undefined && value > 0
}

const clock = (resetsAt: number) => {
  const minutes = Math.max(0, Math.round((resetsAt - Date.now()) / 60_000))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const rest = Math.round(minutes % 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${rest}m`
  return `${rest}m`
}

const pad = (value: number) => String(value).padStart(2, "0")

const stamp = (at: number) => {
  const date = new Date(at)
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// The monthly window is the account's own cycle; its reset date is the closest thing to an
// expiry date the usage API exposes.
const expiry = (at: number) => {
  const date = new Date(at)
  const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  return date.getFullYear() === new Date().getFullYear() ? day : `${date.getFullYear()}-${day}`
}

const PAD = "4px 6px 2px"

// 8px is the common status-dot size: readable at a glance without competing with the label.
const DOT = {
  width: "8px",
  height: "8px",
  "border-radius": "50%",
  background: "#22c55e",
  "box-shadow": "0 0 0 2px rgba(34,197,94,0.18)",
  display: "inline-block",
  "flex-shrink": "0",
}

const SECTION = {
  padding: "14px 2px 6px",
  "font-size": "11px",
  "font-weight": "600",
  opacity: 0.6,
  "letter-spacing": "0.02em",
}

const CARD = {
  border: "1px solid rgba(128,128,128,0.18)",
  "border-radius": "8px",
  overflow: "hidden",
  background: "rgba(128,128,128,0.04)",
}

const ROW_TITLE = {
  "font-size": "13px",
  "font-weight": "500",
  "line-height": "1.35",
}

const ROW_DESC = {
  "font-size": "11.5px",
  opacity: 0.5,
  "line-height": "1.45",
  "margin-top": "3px",
}

const HAIRLINE = "1px solid rgba(128,128,128,0.12)"

export default Plugin.define({
  i18n: {
    en: { title: "OpenCode Go usage", current: "current", settings: "Settings", back: "Back" },
    zh: { title: "OpenCode Go 用量", current: "当前", settings: "设置", back: "返回" },
  },
  setup(ctx) {
    const [accounts, setAccounts] = createSignal<Account[]>([])
    const [auto, setAuto] = createSignal(true)
    const [mode, setMode] = createSignal<Mode>("auto")
    const [threshold, setThreshold] = createSignal(99)
    const [order, setOrder] = createSignal<string[]>([])
    const [switches, setSwitches] = createSignal<SwitchLog[]>([])
    const [view, setView] = createSignal<"list" | "settings">("list")
    const [dragging, setDragging] = createSignal<string | null>(null)
    const [over, setOver] = createSignal<string | null>(null)
    const [busy, setBusy] = createSignal<string | null>(null)
    let alive = true

    const load = async () => {
      try {
        const response = (await ctx.client.rpc(Usage).accounts({})) as Reply | undefined
        if (!alive) return
        setAccounts(response?.accounts ?? [])
        setAuto(response?.auto ?? true)
        setMode(response?.mode ?? "auto")
        setThreshold(response?.threshold ?? 99)
        setOrder(response?.order ?? [])
        setSwitches(response?.switches ?? [])
      } catch {
        // keep the last known values; the next poll retries
      }
    }

    // Serialize saves so rapid stepper clicks cannot land out of order.
    let saving = Promise.resolve()
    const save = (patch: SettingsPatch) => {
      saving = saving.then(async () => {
        try {
          await ctx.client.rpc(Usage).settings(patch)
        } catch {
          // the next poll restores the server's value
        }
        await load()
      })
      return saving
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
      setBusy(id)
      setAccounts((prev) => prev.map((item) => ({ ...item, active: item.id === id })))
      try {
        await ctx.client.rpc(Usage).activate({ id })
      } catch {
        // a failed switch falls back to the server's view on the next poll
      }
      await load()
      setBusy(null)
    }

    const changeMode = (value: string) => {
      const next = value === "manual" ? "manual" : "auto"
      setMode(next)
      void save({ mode: next })
    }

    const segment = (value: Mode, label: string) => (
      <button
        type="button"
        onClick={() => changeMode(value)}
        style={{
          appearance: "none",
          border: "none",
          padding: "3px 10px",
          "border-radius": "6px",
          background: mode() === value ? "#5b6cf6" : "transparent",
          color: mode() === value ? "#fff" : undefined,
          opacity: mode() === value ? 1 : 0.55,
          "font-size": "11.5px",
          "font-weight": "500",
          "font-family": "inherit",
          "line-height": "1.5",
          cursor: "pointer",
        }}
      >
        {label}
      </button>
    )

    const stepThreshold = (delta: number) => {
      const next = Math.min(100, Math.max(1, threshold() + delta))
      if (next === threshold()) return
      setThreshold(next)
      void save({ threshold: next })
    }

    const displayOrder = (list: Account[]) => {
      const position = new Map(order().map((id, index) => [id, index]))
      const known = list
        .filter((item) => position.has(item.id))
        .sort((a, b) => position.get(a.id)! - position.get(b.id)!)
      const rest = list
        .filter((item) => !position.has(item.id))
        .sort((a, b) => a.label.localeCompare(b.label, "zh"))
      return [...known, ...rest]
    }

    const dropOn = (target: string) => {
      const from = dragging()
      setDragging(null)
      setOver(null)
      if (!from || from === target) return
      const ids = displayOrder(accounts()).map((item) => item.id)
      const source = ids.indexOf(from)
      if (source < 0) return
      const [moved] = ids.splice(source, 1)
      const index = ids.indexOf(target)
      if (index < 0) return
      // Dropping downward places the row after the target; upward, before it.
      ids.splice(source <= index ? index + 1 : index, 0, moved)
      setOrder(ids)
      void save({ order: ids })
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

        const remaining = capacity(current)
        return {
          label: remaining === undefined ? "用量 —" : `剩余 ${Math.max(0, Math.round(remaining))}%`,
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

        const gear = (
          <ctx.ui.Tooltip value={ctx.t("settings")}>
            <ctx.ui.IconButton
              icon="settings-gear"
              label={ctx.t("settings")}
              variant="ghost-muted"
              size="small"
              onClick={() => setView("settings")}
            />
          </ctx.ui.Tooltip>
        )

        const list = (
          <div style={{ width: "100%", padding: PAD, "box-sizing": "border-box" }}>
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
              <For each={displayOrder(accounts())}>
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
                      <div style={{ display: "flex", "align-items": "center", gap: "6px", overflow: "hidden" }}>
                        <Show when={item.active} fallback={<span style={{ width: "8px", "flex-shrink": 0 }} />}>
                          <span style={DOT} />
                        </Show>
                        <span
                          style={{
                            overflow: "hidden",
                            "text-overflow": "ellipsis",
                            "white-space": "nowrap",
                          }}
                        >
                          {item.label.replace(/^OpenCode\s+/, "")}
                        </span>
                      </div>
                      <div
                        style={{
                          "font-size": "11px",
                          "line-height": "18px",
                          opacity: 0.4,
                          color: !item.error && !usable(item) ? "rgba(239,68,68,0.9)" : undefined,
                        }}
                      >
                        {busy() === item.id ? "切换中…" : item.error || usable(item) ? "" : "额度已用完"}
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
                {gear}
              </span>
            </div>
          </div>
        )

        const settings = (
          <div style={{ width: "100%", padding: PAD, "box-sizing": "border-box" }}>
            <div
              style={{
                display: "flex",
                "align-items": "center",
                gap: "2px",
                "padding-bottom": "8px",
                "border-bottom": HAIRLINE,
              }}
            >
              <ctx.ui.IconButton
                icon="arrow-left"
                label={ctx.t("back")}
                variant="ghost-muted"
                size="small"
                onClick={() => setView("list")}
              />
              <span style={{ "font-size": "15px", "font-weight": "600" }}>{ctx.t("settings")}</span>
            </div>

            <Show when={!auto()}>
              <div
                style={{
                  display: "flex",
                  "align-items": "center",
                  "min-height": "28px",
                  padding: "6px 8px",
                  "margin-top": "10px",
                  "border-radius": "6px",
                  background: "rgba(245,158,11,0.10)",
                  color: "rgba(245,158,11,0.9)",
                  "font-size": "11px",
                  "line-height": "16px",
                }}
              >
                自动切换已关闭，下面的规则不会生效
              </div>
            </Show>

            <div style={SECTION}>触发阈值</div>
            <div style={CARD}>
              <div style={{ padding: "10px 12px" }}>
                <div
                  style={{
                    display: "flex",
                    "align-items": "center",
                    "justify-content": "space-between",
                    gap: "14px",
                  }}
                >
                  <div style={ROW_TITLE}>达到该比例时切换</div>
                  <div
                    style={{
                      display: "flex",
                      "align-items": "center",
                      gap: "2px",
                      padding: "1px 2px",
                      "border-radius": "7px",
                      background: "rgba(128,128,128,0.08)",
                      "flex-shrink": 0,
                    }}
                  >
                    <ctx.ui.IconButton
                      icon="minus"
                      label="降低阈值"
                      variant="ghost"
                      size="small"
                      disabled={threshold() <= 1}
                      onClick={() => stepThreshold(-1)}
                    />
                    <span
                      style={{
                        "min-width": "40px",
                        "text-align": "center",
                        "font-size": "13px",
                        "font-weight": "600",
                        "font-variant-numeric": "tabular-nums",
                      }}
                    >
                      {threshold()}%
                    </span>
                    <ctx.ui.IconButton
                      icon="plus"
                      label="提高阈值"
                      variant="ghost"
                      size="small"
                      disabled={threshold() >= 100}
                      onClick={() => stepThreshold(1)}
                    />
                  </div>
                </div>
                <div style={ROW_DESC}>任一窗口用到该比例就切换；任一窗口用完则立即切换</div>
              </div>
            </div>

            <div style={SECTION}>切换规则</div>
            <div style={CARD}>
              <div style={{ padding: "10px 12px" }}>
                <div
                  style={{
                    display: "flex",
                    "align-items": "center",
                    "justify-content": "space-between",
                    gap: "14px",
                  }}
                >
                  <div style={ROW_TITLE}>切换方式</div>
                  <div
                    style={{
                      display: "flex",
                      gap: "2px",
                      padding: "2px",
                      "border-radius": "8px",
                      background: "rgba(128,128,128,0.12)",
                      "flex-shrink": 0,
                    }}
                  >
                    {segment("auto", "自动")}
                    {segment("manual", "手动")}
                  </div>
                </div>
                <div style={ROW_DESC}>
                  {mode() === "auto"
                    ? "优先使用最快到期、且三个窗口都还有余量的账号。"
                    : "从当前账号往下找第一个可用账号，到底后回到顶部。"}
                </div>
              </div>
            </div>

            <Show when={mode() === "manual"}>
              <div style={SECTION}>切换顺序</div>
              <div style={{ ...ROW_DESC, padding: "0 2px 8px", "margin-top": 0 }}>
                拖动账号调整顺序，切换时从当前账号往下选择，到底后回到顶部。
              </div>
              <div
                style={{
                  display: "flex",
                  "flex-direction": "column",
                  gap: "4px",
                  "max-height": "240px",
                  overflow: "auto",
                }}
              >
                <For each={displayOrder(accounts())}>
                  {(item) => (
                    <div
                      draggable={true}
                      onDragStart={(event) => {
                        setDragging(item.id)
                        event.dataTransfer?.setData("text/plain", item.id)
                        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move"
                      }}
                      onDragEnd={() => {
                        setDragging(null)
                        setOver(null)
                      }}
                      onDragOver={(event) => {
                        event.preventDefault()
                        if (event.dataTransfer) event.dataTransfer.dropEffect = "move"
                        setOver(item.id)
                      }}
                      onDragLeave={() => setOver((value) => (value === item.id ? null : value))}
                      onDrop={(event) => {
                        event.preventDefault()
                        dropOn(item.id)
                      }}
                      style={{
                        display: "grid",
                        "grid-template-columns": "16px 8px minmax(0, 1fr) auto",
                        "align-items": "center",
                        gap: "8px",
                        "min-height": "30px",
                        padding: "5px 8px",
                        border: "1px solid rgba(128,128,128,0.16)",
                        "border-radius": "6px",
                        background: over() === item.id ? "rgba(128,128,128,0.10)" : undefined,
                        opacity: dragging() === item.id ? 0.45 : 1,
                        cursor: "grab",
                      }}
                    >
                      <span style={{ display: "flex", opacity: 0.55 }}>
                        <ctx.ui.Icon name="chevron-grabber-vertical" size="small" />
                      </span>
                      <Show when={item.active} fallback={<span style={{ width: "8px" }} />}>
                        <span style={DOT} />
                      </Show>
                      <span
                        style={{
                          overflow: "hidden",
                          "text-overflow": "ellipsis",
                          "white-space": "nowrap",
                          "font-size": "12.5px",
                          "font-weight": "500",
                        }}
                      >
                        {item.label.replace(/^OpenCode\s+/, "")}
                      </span>
                      <span
                        style={{
                          display: "flex",
                          "align-items": "baseline",
                          gap: "5px",
                          "font-size": "10.5px",
                          "white-space": "nowrap",
                          "flex-shrink": 0,
                        }}
                      >
                        <span
                          title="月额度重置日期"
                          style={{ opacity: 0.6 }}
                        >
                          {item.meters ? `${expiry(item.meters.monthly.resetsAt)} 到期` : "到期 —"}
                        </span>
                        <span style={{ opacity: 0.3 }}>·</span>
                        <span
                          title={item.error}
                          style={{
                            "max-width": "120px",
                            overflow: "hidden",
                            "text-overflow": "ellipsis",
                            opacity: 0.5,
                            color: item.error || usable(item) ? undefined : "rgba(239,68,68,0.85)",
                          }}
                        >
                          {item.error
                            ? item.error
                            : usable(item)
                              ? `可用 ${Math.max(0, Math.round(capacity(item) ?? 0))}%`
                              : "已用完"}
                        </span>
                      </span>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            <div style={SECTION}>切换记录 · 最近两天</div>
            <Show
              when={switches().length > 0}
              fallback={
                <div
                  style={{
                    ...CARD,
                    "min-height": "48px",
                    display: "flex",
                    "align-items": "center",
                    "justify-content": "center",
                    "font-size": "11px",
                    opacity: 0.45,
                  }}
                >
                  最近两天没有切换记录
                </div>
              }
            >
              <div style={{ ...CARD, "max-height": "170px", overflow: "auto" }}>
                <For each={[...switches()].reverse()}>
                  {(entry, index) => (
                    <div
                      style={{
                        padding: "8px 12px",
                        "border-top": index() === 0 ? "none" : HAIRLINE,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          "justify-content": "space-between",
                          "align-items": "baseline",
                          gap: "10px",
                        }}
                      >
                        <span
                          style={{
                            "font-size": "12px",
                            "font-weight": "500",
                            overflow: "hidden",
                            "text-overflow": "ellipsis",
                            "white-space": "nowrap",
                          }}
                        >
                          {entry.from} <span style={{ opacity: 0.35 }}>→</span> {entry.to}
                        </span>
                        <span style={{ "font-size": "10px", opacity: 0.45, "flex-shrink": 0 }}>
                          {stamp(entry.at)}
                        </span>
                      </div>
                      <div style={{ "font-size": "11px", opacity: 0.55, "line-height": "1.45", "margin-top": "2px" }}>
                        {entry.reason}
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
        )

        return (
          <Show when={view() === "settings"} fallback={list}>
            {settings}
          </Show>
        )
      },
    })

    return () => {
      alive = false
      clearInterval(timer)
    }
  },
})
