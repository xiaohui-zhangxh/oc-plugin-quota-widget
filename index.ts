import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Plugin } from "@opencode/plugin"
import { Usage } from "./rpc"

type Meter = { percent: number; limited: boolean; resetsAt: number }
type Meters = { rolling: Meter; weekly: Meter; monthly: Meter }
type Account = { id: string; label: string; active: boolean; meters?: Meters; error?: string }
type Settings = { auto: boolean }

const INTEGRATION = "opencode"
const ENDPOINT = "https://opencode.ai/zen/go/v1/usage"
const TTL = 10_000
const TIMEOUT = 8_000
const SOFT_LIMIT = 95
const HARD_LIMIT = 100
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

function readSettings(): Settings {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")) as { auto?: unknown }
    return { auto: raw.auto !== false }
  } catch {
    return { auto: true }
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

// The account's worst window decides whether it can still serve requests.
function pressure(account: Account) {
  const meters = account.meters
  if (!meters) return Number.POSITIVE_INFINITY
  const windows = [meters.rolling, meters.weekly, meters.monthly]
  return Math.max(...windows.map((item) => (item.limited ? HARD_LIMIT : item.percent)))
}

const WINDOW_HOURS = { rolling: 5, weekly: 168, monthly: 720 } as const

// Unused allowance that resets soon is allowance about to be wasted, so spend it first:
// remaining share of each window divided by the share of its cycle still left.
function urgency(account: Account) {
  if (!account.meters) return Number.NEGATIVE_INFINITY
  let score = 0
  for (const key of ["rolling", "weekly", "monthly"] as const) {
    const meter = account.meters[key]
    if (meter.limited) continue
    const remaining = 100 - meter.percent
    if (remaining <= 0) continue
    const hours = Math.max(0.5, (meter.resetsAt - Date.now()) / 3_600_000)
    score += remaining / (hours / WINDOW_HOURS[key])
  }
  return score
}

function preferred(candidate: Account, current: Account) {
  const left = urgency(candidate)
  const right = urgency(current)
  if (left !== right) return left > right
  return pressure(candidate) < pressure(current)
}

// At 95% move to an account with room; at 100% take the least-used account left.
async function autoSwitch(ctx: Plugin.Context, accounts: Account[]): Promise<Account[]> {
  if (!settings.auto) return accounts
  const current = accounts.find((item) => item.active)
  if (!current?.meters) return accounts

  const now = pressure(current)
  if (now < SOFT_LIMIT) return accounts

  const others = accounts.filter((item) => !item.active && item.meters)
  const roomy = others.filter((item) => pressure(item) < SOFT_LIMIT)
  const pool = roomy.length ? roomy : now >= HARD_LIMIT ? others.filter((item) => pressure(item) < HARD_LIMIT) : []
  if (!pool.length) return accounts

  const next = pool.reduce((best, item) => (preferred(item, best) ? item : best))
  try {
    await ctx.credential.activate({ credentialID: next.id })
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
  // A rejected request means the current credential is spent regardless of the last poll,
  // so fall back to whatever account still has any room, least used first.
  const pool = accounts.filter((item) => !item.active && item.meters && pressure(item) < HARD_LIMIT)
  if (!pool.length) return undefined
  return pool.reduce((best, item) => (preferred(item, best) ? item : best))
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
        const next = await pickNext(ctx)
        if (!next) return
        await ctx.credential.activate({ credentialID: next.id })
        state.at = Date.now()
        cache = undefined
        event.decision = { retry: true, delay: 2_000 }
      } catch {
        // Leave the failure to the provider when the switch itself fails.
      } finally {
        state.busy = false
      }
    })

    await ctx.rpc.register(Usage, {
      accounts: async () => {
        if (cache && Date.now() - cache.at < TTL) return { accounts: cache.accounts, auto: settings.auto }
        const accounts = await autoSwitch(ctx, await collect(ctx))
        cache = { at: Date.now(), accounts }
        return { accounts, auto: settings.auto }
      },
      auto: async (input) => {
        const { enabled } = input as { enabled: boolean }
        settings = { auto: enabled }
        writeSettings(settings)
        cache = undefined
        return { enabled: settings.auto }
      },
      activate: async (input) => {
        const { id } = input as { id: string }
        await ctx.credential.activate({ credentialID: id })
        cache = undefined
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
