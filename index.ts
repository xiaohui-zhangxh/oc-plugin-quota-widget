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
const SETTINGS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "settings.json")

const guard = globalThis as typeof globalThis & { __quotaWidgetRetry?: { at: number; busy: boolean } }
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
      if (!settings.auto) return
      if (event.model.providerID !== INTEGRATION && event.model.providerID !== "opencode-go") return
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
  },
})
