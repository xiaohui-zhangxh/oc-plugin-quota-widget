import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Plugin } from "@opencode/plugin"
import { Usage } from "./rpc"

type Meter = { percent: number; limited: boolean; resetsAt: number }
type Meters = { rolling: Meter; weekly: Meter; monthly: Meter }
type Account = { id: string; label: string; active: boolean; meters?: Meters; error?: string }
type Mode = "auto" | "manual"
type SwitchLog = { at: number; from: string; to: string; reason: string }
type Settings = { auto: boolean; mode: Mode; threshold: number; order: string[]; switches: SwitchLog[] }

const INTEGRATION = "opencode"
const ENDPOINT = "https://opencode.ai/zen/go/v1/usage"
const TTL = 10_000
const TIMEOUT = 8_000
const HARD_LIMIT = 100
const DEFAULT_THRESHOLD = 99
const LOG_RETENTION = 2 * 24 * 3_600_000
const LOG_LIMIT = 200
const COOLDOWN = 15_000
const SWEEP = 15_000
const RECOVER_WINDOW = 30 * 60_000
const RECOVER_TRIES = 10
const NOTICE_DELAY = 30_000
const NUDGE = "继续"
const SETTINGS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "settings.json")

type Nudge = { at: number; attempts: number; error?: unknown }
type Guard = typeof globalThis & {
  __quotaWidgetRetry?: { at: number; busy: boolean }
  // Shared across plugin instances: every location's instance sweeps the same sessions.
  __quotaWidgetNudge?: Map<string, Nudge>
  __quotaWidgetPrompting?: Set<string>
  __quotaWidgetProbe?: Map<string, number>
  __quotaWidgetNotice?: Map<string, number>
}

const guard = globalThis as Guard
guard.__quotaWidgetRetry ??= { at: 0, busy: false }

let cache: { at: number; accounts: Account[] } | undefined

function clampThreshold(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_THRESHOLD
  return Math.min(HARD_LIMIT, Math.max(1, Math.round(value)))
}

function readLogs(value: unknown) {
  if (!Array.isArray(value)) return []
  const cutoff = Date.now() - LOG_RETENTION
  return value
    .filter((item): item is SwitchLog => {
      if (!item || typeof item !== "object") return false
      const log = item as Partial<SwitchLog>
      return (
        typeof log.at === "number" &&
        Number.isFinite(log.at) &&
        typeof log.from === "string" &&
        typeof log.to === "string" &&
        typeof log.reason === "string"
      )
    })
    .filter((item) => item.at >= cutoff)
    .slice(-LOG_LIMIT)
}

function readSettings(): Settings {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")) as {
      auto?: unknown
      mode?: unknown
      threshold?: unknown
      order?: unknown
      switches?: unknown
    }
    return {
      auto: raw.auto !== false,
      mode: raw.mode === "manual" ? "manual" : "auto",
      threshold: clampThreshold(raw.threshold),
      order: Array.isArray(raw.order)
        ? [...new Set(raw.order.filter((id): id is string => typeof id === "string"))]
        : [],
      switches: readLogs(raw.switches),
    }
  } catch {
    return { auto: true, mode: "auto", threshold: DEFAULT_THRESHOLD, order: [], switches: [] }
  }
}

function writeSettings(settings: Settings) {
  try {
    fs.writeFileSync(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`)
  } catch {
    // A failed write only loses the preference, never a switch.
  }
}

let settings = readSettings()
// Persist the normalized view so entries older than two days do not stay in the file.
writeSettings(settings)

function recentSwitches() {
  const cutoff = Date.now() - LOG_RETENTION
  return settings.switches.filter((item) => item.at >= cutoff)
}

function record(from: Account | undefined, to: Account, reason: string) {
  const clean = (label: string) => label.replace(/^OpenCode\s+/, "")
  settings.switches = [
    ...recentSwitches(),
    { at: Date.now(), from: from ? clean(from.label) : "—", to: clean(to.label), reason },
  ].slice(-LOG_LIMIT)
  writeSettings(settings)
}

// The connection's credential is either an API key or an OAuth access token.
function token(value: unknown) {
  if (!value || typeof value !== "object") return undefined
  const credential = value as { type?: unknown; key?: unknown; access?: unknown }
  if (credential.type === "oauth" && typeof credential.access === "string") return credential.access
  if (typeof credential.key === "string") return credential.key
  return undefined
}

function meter(input: unknown): Meter | undefined {
  if (!input || typeof input !== "object") return undefined
  const value = input as { percent?: unknown; status?: unknown; limited?: unknown; resetsAt?: unknown }
  const percent = typeof value.percent === "number" ? Math.min(100, Math.max(0, value.percent)) : undefined
  const resets = value.resetsAt
  const resetsAt =
    typeof resets === "number" ? resets : typeof resets === "string" ? Date.parse(resets) : Number.NaN
  if (percent === undefined || !Number.isFinite(resetsAt)) return undefined
  return {
    percent,
    limited: value.limited === true || value.status === "rate-limited",
    resetsAt,
  }
}

async function usage(key: string): Promise<{ meters: Meters } | { error: string }> {
  const headers = {
    Authorization: `Bearer ${key}`,
    Accept: "application/json",
    "User-Agent": "opencode-quota-widget",
  }
  try {
    const response = await fetch(ENDPOINT, { headers, signal: AbortSignal.timeout(TIMEOUT) })
    // 403 means the credential is valid but the account has no Go plan.
    if (!response.ok) return { error: response.status === 403 ? "无 Go 额度" : `HTTP ${response.status}` }
    const body = (await response.json()) as { usage?: Record<string, unknown> }
    const rolling = meter(body.usage?.rolling)
    const weekly = meter(body.usage?.weekly)
    const monthly = meter(body.usage?.monthly)
    if (!rolling || !weekly || !monthly) return { error: "返回格式异常" }
    return { meters: { rolling, weekly, monthly } }
  } catch (error) {
    return { error: error instanceof Error ? error.message : "请求失败" }
  }
}

async function collect(ctx: Plugin.Context): Promise<Account[]> {
  const response = await ctx.integration.get({ integrationID: INTEGRATION }).catch(() => undefined)
  const integration = response && typeof response === "object" && "data" in response ? response.data : response
  const connections = (integration?.connections ?? []).filter((item) => item.type === "credential")
  const active = await ctx.integration.connection.active(INTEGRATION).catch(() => undefined)

  return Promise.all(
    connections.map(async (connection) => {
      const base = {
        id: connection.id,
        label: connection.label,
        active: connection.id === active?.id,
      }
      const value = await ctx.integration.connection.resolve(connection).catch(() => undefined)
      const key = token(value)
      if (!key) return { ...base, error: "无凭据" }
      const result = await usage(key)
      return "meters" in result ? { ...base, meters: result.meters } : { ...base, error: result.error }
    }),
  )
}

// The account's worst window decides how close it is to the switching threshold.
function pressure(account: Account) {
  const meters = account.meters
  if (!meters) return Number.POSITIVE_INFINITY
  const windows = [meters.rolling, meters.weekly, meters.monthly]
  return Math.max(...windows.map((item) => (item.limited ? HARD_LIMIT : item.percent)))
}

const WINDOW_HOURS = { rolling: 5, weekly: 168, monthly: 720 } as const

// Monthly quota takes longest to build back once it expires, so it is compared first, then
// weekly, then the 5-hour window; a lower window only decides when the higher ones tie.
const WINDOW_ORDER = ["monthly", "weekly", "rolling"] as const
const WINDOW_LABEL = { rolling: "5 小时", weekly: "周", monthly: "月" } as const

// One exhausted window blocks the account even when the others still have room, so the usable
// allowance is the smallest window, not the 5-hour one. Undefined means the quota is unknown.
function capacity(account: Account) {
  const meters = account.meters
  if (!meters) return undefined
  return Math.min(...WINDOW_ORDER.map((key) => (meters[key].limited ? 0 : 100 - meters[key].percent)))
}

function usable(account: Account) {
  const left = capacity(account)
  return left !== undefined && left > 0
}

function bindingWindow(account: Account) {
  const meters = account.meters
  if (!meters) return undefined
  let key: keyof Meters | undefined
  let used = -1
  for (const name of WINDOW_ORDER) {
    const value = meters[name].limited ? HARD_LIMIT : meters[name].percent
    if (value > used) {
      used = value
      key = name
    }
  }
  return key
}

// Unused allowance that resets soon is allowance about to be wasted, so spend it first:
// remaining share of the window divided by the share of its cycle still left.
function urgency(account: Account, key: keyof Meters) {
  const meter = account.meters?.[key]
  if (!meter || meter.limited) return Number.NEGATIVE_INFINITY
  const remaining = 100 - meter.percent
  if (remaining <= 0) return Number.NEGATIVE_INFINITY
  const hours = Math.max(0.5, (meter.resetsAt - Date.now()) / 3_600_000)
  return remaining / (hours / WINDOW_HOURS[key])
}

function preferred(candidate: Account, current: Account) {
  for (const key of WINDOW_ORDER) {
    const left = urgency(candidate, key)
    const right = urgency(current, key)
    if (left !== right) return left > right
  }
  return pressure(candidate) < pressure(current)
}

// Manual mode follows the dragged order and wraps at the end, so a recovered account at the
// top is used again instead of stopping at the bottom of the list.
function ordered(accounts: Account[]) {
  const byID = new Map(accounts.map((item) => [item.id, item]))
  const listed = settings.order.flatMap((id) => {
    const account = byID.get(id)
    return account ? [account] : []
  })
  const seen = new Set(listed.map((item) => item.id))
  const rest = accounts
    .filter((item) => !seen.has(item.id))
    .sort((a, b) => a.label.localeCompare(b.label, "zh"))
  return [...listed, ...rest]
}

function nextInOrder(pool: Account[], accounts: Account[], current: Account | undefined) {
  const listed = ordered(accounts)
  const start = current ? listed.findIndex((item) => item.id === current.id) : -1
  for (let step = 1; step <= listed.length; step++) {
    const item = listed[(start + step + listed.length) % listed.length]
    if (pool.some((candidate) => candidate.id === item.id)) return item
  }
  return undefined
}

function chooseAccount(pool: Account[], accounts: Account[], current: Account | undefined) {
  if (settings.mode === "manual") return nextInOrder(pool, accounts, current)
  return pool.reduce((best, item) => (preferred(item, best) ? item : best))
}

function switchReason(account: Account, threshold: number) {
  const key = bindingWindow(account)
  if (!key) return `达到阈值 ${threshold}%`
  const meter = account.meters![key]
  if (meter.limited || meter.percent >= HARD_LIMIT) return `${WINDOW_LABEL[key]}额度已用完`
  return `${WINDOW_LABEL[key]}额度已用 ${Math.round(meter.percent)}%，达到阈值 ${threshold}%`
}

// Switch at the configured threshold, or as soon as any window is exhausted. A candidate must
// have room in every window; one spent window makes it unable to serve requests.
async function autoSwitch(ctx: Plugin.Context, accounts: Account[]): Promise<Account[]> {
  if (!settings.auto) return accounts
  const current = accounts.find((item) => item.active)
  if (!current?.meters) return accounts

  const now = pressure(current)
  const left = capacity(current) ?? 0
  if (now < settings.threshold && left > 0) return accounts

  const others = accounts.filter((item) => item.id !== current.id && usable(item))
  const roomy = others.filter((item) => pressure(item) < settings.threshold)
  const pool = roomy.length ? roomy : now >= HARD_LIMIT ? others : []
  if (!pool.length) return accounts

  const next = chooseAccount(pool, accounts, current)
  if (!next) return accounts
  try {
    await ctx.credential.activate({ credentialID: next.id })
    const reason = switchReason(current, settings.threshold)
    record(current, next, settings.mode === "manual" ? `${reason}，按手动顺序切换` : reason)
    return accounts.map((item) => ({ ...item, active: item.id === next.id }))
  } catch {
    return accounts
  }
}

// A quota rejection means the pooled credential is spent before the next poll notices.
function isQuotaError(error: { status?: number; message?: string }) {
  if (error.status === 402 || error.status === 429) return true
  const message = error.message ?? ""
  if (error.status === 403 && /quota|credit|usage|limit|exhaust|balance|余额|配额/i.test(message)) return true
  return /quota|credit|balance|usage|rate.?limit|too many requests|exhaust|限额|配额|余额/i.test(message)
}

// `credential.activate` rebuilds the provider list, and for a few seconds the model a running
// turn asked for has no route. Those turns stop with "Model unavailable" and never retry on their
// own, so the server sweeps them and sends one continue once the model is routable again.
function isModelUnavailable(error: unknown) {
  const text = typeof error === "string" ? error : JSON.stringify(error ?? "")
  return /model unavailable|no model is available|not available in this session|provider\.no-route/i.test(text)
}

function modelRef(value: unknown) {
  if (!value || typeof value !== "object") return undefined
  const ref = value as { id?: unknown; providerID?: unknown }
  if (typeof ref.id !== "string" || typeof ref.providerID !== "string") return undefined
  return { id: ref.id, providerID: ref.providerID }
}

function parseModel(text: string) {
  const match = text.match(/model unavailable:\s*([\w.-]+)\/([\w.-]+)/i)
  return match ? { providerID: match[1], id: match[2] } : undefined
}

// Session times arrive as epoch numbers from the promise client, but tolerate Date/DateTime.
function millis(value: unknown) {
  if (typeof value === "number") return value
  if (value instanceof Date) return value.getTime()
  if (value && typeof value === "object") {
    const time = value as { epochMillis?: unknown; epochMilliseconds?: unknown }
    if (typeof time.epochMillis === "number") return time.epochMillis
    if (typeof time.epochMilliseconds === "number") return time.epochMilliseconds
  }
  return 0
}

function busy(session: { time?: { busy?: unknown; idle?: unknown } }) {
  const start = millis(session.time?.busy)
  return start > 0 && start > millis(session.time?.idle)
}

function pause(attempts: number) {
  return [0, 30_000, 60_000, 120_000, 300_000][Math.min(attempts, 4)]
}

async function sweep(ctx: Plugin.Context) {
  const nudges = (guard.__quotaWidgetNudge ??= new Map())
  const prompting = (guard.__quotaWidgetPrompting ??= new Set())
  const probes = (guard.__quotaWidgetProbe ??= new Map())
  const notices = (guard.__quotaWidgetNotice ??= new Map())
  const page = await ctx.session.list({ limit: 50, order: "desc" })
  const cutoff = Date.now() - RECOVER_WINDOW

  // The model can stay listed while its provider is rebuilding, so this is a best-effort gate;
  // a continue that fails anyway is picked up again by the next sweep. One list per sweep.
  let models: Array<{ id: string; providerID: string }> | undefined
  let looked = false
  const routable = async (ref: { id: string; providerID: string } | undefined) => {
    if (!ref) return true
    if (!looked) {
      looked = true
      try {
        models = (await ctx.model.list())?.data ?? []
      } catch {
        models = []
      }
    }
    return (models ?? []).some((item) => item.providerID === ref.providerID && item.id === ref.id)
  }

  const rows = page?.data ?? []
  const byID = new Map(rows.map((item) => [item.id, item]))

  const failure = async (id: string, pending: Nudge | undefined) => {
    if (pending?.error) return pending.error
    // Sessions that failed before this instance subscribed have no event; read the last idle
    // marker instead. A context without one leaves the session alone.
    try {
      const messages = (await ctx.session.context({ sessionID: id })) as unknown as Array<{
        type?: string
        error?: unknown
      }>
      const tail = [...messages].reverse()
      return (
        tail.find((item) => item.type === "idle" && item.error) ??
        tail.find((item) => item.type === "assistant" && item.error)
      )?.error
    } catch {
      return undefined
    }
  }

  // A failed subagent stays its parent's business. Once the parent finished successfully, waited
  // 30 seconds and started no newer child as a retry, send it a factual notice and let the parent
  // decide what to do; the child is never resumed behind the parent's back.
  const notice = async (session: (typeof rows)[number]) => {
    if (notices.has(session.id) || !session.parentID) return
    const parent =
      byID.get(session.parentID) ??
      (await ctx.session.get({ sessionID: session.parentID }).catch(() => undefined))
    if (!parent || parent.time?.archived || busy(parent) || parent.outcome !== "succeeded") return

    const failedAt = millis(session.time?.idle) || millis(session.time?.updated)
    const settled = Math.max(failedAt, millis(parent.time?.idle))
    if (Date.now() - settled < NOTICE_DELAY) return

    const children = await ctx.session.list({ parentID: parent.id, limit: 50, order: "desc" }).catch(() => undefined)
    if ((children?.data ?? []).some((item) => item.id !== session.id && millis(item.time?.created) > failedAt)) return

    const error = await failure(session.id, nudges.get(session.id))
    if (!isModelUnavailable(error)) return
    if (!(await routable(modelRef(session.model) ?? parseModel(JSON.stringify(error ?? ""))))) return

    const detail =
      error && typeof error === "object" && "message" in error
        ? String((error as { message?: unknown }).message)
        : String(error ?? "")
    const when = new Date(failedAt).toLocaleString("zh-CN", { hour12: false })
    const text = `子会话 ${session.id}${session.title ? `「${session.title}」` : ""} 在 ${when} 因 ${detail || "模型不可用"} 中断，之后没有看到重试。`
    notices.set(session.id, Date.now())
    try {
      await ctx.session.prompt({ sessionID: parent.id, text })
    } catch {
      // Allow the next sweep to deliver the notice again.
      notices.delete(session.id)
    }
  }

  for (const session of rows) {
    const id = session.id
    if (session.time?.archived) {
      nudges.delete(id)
      continue
    }
    if (session.outcome !== "failed") {
      nudges.delete(id)
      continue
    }
    if (millis(session.time?.updated) < cutoff) {
      nudges.delete(id)
      continue
    }
    if (busy(session) || prompting.has(id)) continue
    // Several location instances can list the same session; only one probes it per round.
    if (Date.now() - (probes.get(id) ?? 0) < SWEEP / 2) continue
    probes.set(id, Date.now())

    // Never resume a failed child directly; its parent owns the task and gets the notice.
    if (session.parentID) {
      await notice(session)
      continue
    }

    const previous = nudges.get(id)
    if (previous && (previous.attempts >= RECOVER_TRIES || Date.now() - previous.at < pause(previous.attempts))) {
      continue
    }

    // Claim the session before the first await: other location instances share these maps.
    prompting.add(id)
    try {
      const error = await failure(id, previous)
      if (!isModelUnavailable(error)) {
        nudges.delete(id)
        continue
      }
      const pending: Nudge = previous ?? { at: 0, attempts: 0, error }
      if (!previous) nudges.set(id, pending)

      const ref = modelRef(session.model) ?? parseModel(JSON.stringify(error ?? ""))
      if (!(await routable(ref))) continue

      const now = Date.now()
      nudges.set(id, { at: now, attempts: pending.attempts + 1, error })
      try {
        await ctx.session.prompt({ sessionID: id, text: NUDGE })
      } catch {
        // The next sweep retries after the backoff; a rejected prompt does not lose the session.
      }
    } finally {
      prompting.delete(id)
    }
  }
}

async function pickNext(ctx: Plugin.Context) {
  const accounts = cache?.accounts ?? (await collect(ctx))
  const current = accounts.find((item) => item.active)
  // A rejected request means the current credential is spent regardless of the last poll,
  // so fall back to whatever account still has room in every window, using the configured rule.
  const pool = accounts.filter((item) => item.id !== current?.id && usable(item) && pressure(item) < HARD_LIMIT)
  if (!pool.length) return undefined
  const next = chooseAccount(pool, accounts, current)
  return next ? { from: current, to: next } : undefined
}

export default Plugin.define({
  id: "quota-widget",
  async setup(ctx) {
    settings = readSettings()

    await ctx.session.hook("retry", async (event) => {
      const state = guard.__quotaWidgetRetry!
      if (event.model.providerID !== INTEGRATION && event.model.providerID !== "opencode-go") return

      // A credential switch briefly drops the provider's model route. Retry the request a few
      // times instead of ending the turn; the sweep below handles turns that still stop.
      if (isModelUnavailable(event.error) && event.attempt <= 3) {
        event.decision = { retry: true, delay: 2_000 * Math.max(1, event.attempt) }
        return
      }

      if (!settings.auto) return
      if (!isQuotaError(event.error)) return

      // Another location already switched for this failure: retry on the new credential.
      if (state.busy || Date.now() - state.at < COOLDOWN) {
        event.decision = { retry: true, delay: 1_500 }
        return
      }

      state.busy = true
      try {
        const picked = await pickNext(ctx)
        if (!picked) return
        await ctx.credential.activate({ credentialID: picked.to.id })
        const status = event.error.status
        record(picked.from, picked.to, `请求被拒${status ? `（${status}）` : ""}，立即切换`)
        state.at = Date.now()
        cache = undefined
        event.decision = { retry: true, delay: 2_000 }
      } catch {
        // Leave the failure to the provider when the switch itself fails.
      } finally {
        state.busy = false
      }
    })

    const publicSettings = () => ({
      auto: settings.auto,
      mode: settings.mode,
      threshold: settings.threshold,
      order: settings.order,
    })

    await ctx.rpc.register(Usage, {
      accounts: async () => {
        const reply = { ...publicSettings(), switches: recentSwitches() }
        if (cache && Date.now() - cache.at < TTL) return { ...reply, accounts: cache.accounts }
        const accounts = ordered(await autoSwitch(ctx, await collect(ctx)))
        cache = { at: Date.now(), accounts }
        return { ...reply, accounts, switches: recentSwitches() }
      },
      settings: async (input) => {
        const patch = input as { auto?: boolean; mode?: Mode; threshold?: number; order?: string[] }
        if (typeof patch.auto === "boolean") settings = { ...settings, auto: patch.auto }
        if (patch.mode === "auto" || patch.mode === "manual") settings = { ...settings, mode: patch.mode }
        if (patch.threshold !== undefined) settings = { ...settings, threshold: clampThreshold(patch.threshold) }
        if (Array.isArray(patch.order)) {
          const order = patch.order.filter((id): id is string => typeof id === "string")
          settings = { ...settings, order: [...new Set(order)] }
        }
        writeSettings(settings)
        cache = undefined
        return publicSettings()
      },
      auto: async (input) => {
        const { enabled } = input as { enabled: boolean }
        settings = { ...settings, auto: enabled }
        writeSettings(settings)
        cache = undefined
        return { enabled: settings.auto }
      },
      activate: async (input) => {
        const { id } = input as { id: string }
        const accounts = cache?.accounts ?? []
        const from = accounts.find((item) => item.active)
        const to = accounts.find((item) => item.id === id)
        await ctx.credential.activate({ credentialID: id })
        cache = undefined
        if (to) record(from, to, "手动切换")
        return { ok: true }
      },
    })

    // The event carries the exact failure; the sweep below also covers sessions that stopped
    // before this instance was listening. Both share the per-process nudge map.
    const abort = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.execution.failed"],
          signal: abort.signal,
        })) {
          if (event.type !== "session.execution.failed") continue
          const nudges = (guard.__quotaWidgetNudge ??= new Map())
          if (!isModelUnavailable(event.data.error)) {
            // The session failed again for another reason; stop resuming it.
            nudges.delete(event.data.sessionID)
            continue
          }
          const seen = nudges.get(event.data.sessionID)
          nudges.set(event.data.sessionID, {
            at: seen?.at ?? 0,
            attempts: seen?.attempts ?? 0,
            error: event.data.error,
          })
        }
      } catch {
        // The sweep's context check still covers failures when the stream is unavailable.
      }
    })()

    // Keep the guard per server process instead of per location: one sweep at a time is enough.
    let alive = true
    let sweeping = false
    const tick = () => {
      if (!alive || sweeping) return
      sweeping = true
      void sweep(ctx)
        .catch(() => undefined)
        .finally(() => {
          sweeping = false
        })
    }
    const first = setTimeout(tick, 1_500)
    const timer = setInterval(tick, SWEEP)
    return () => {
      alive = false
      abort.abort()
      clearTimeout(first)
      clearInterval(timer)
    }
  },
})
