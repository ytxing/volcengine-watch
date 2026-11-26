// Server entry of the volc-credit plugin. It refuses Volcengine model requests
// once any usage window has fewer than MARGIN credits left under the plan's ban
// threshold, or while the sidebar lock is on, and serves a locked model's
// requests with the cheapest unlocked one instead. It also puts each model's
// credit from /v1/models after the model's name in the global config, which is
// what the /model picker shows, and refreshes those names once a day.
import { Model, Plugin } from "@opencode/plugin"
import type { LocationRef } from "@opencode/client"
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"

const BASE = "https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com/v1"
const PROVIDER = "volcengine"
// The plan's ban thresholds (封禁值 on its Credit 用量 page), in credits.
// Keep in step with CAPS in src/tui.tsx.
const WINDOWS = [
  ["today", "daily", 600],
  ["week", "weekly", 2500],
  ["month", "monthly", 6000],
] as const
// Stop this many credits before a ban threshold.
const MARGIN = 30
const MARK = "Volcengine credit guard: "
// Readings are checked at most this often, and awaited when this old: the
// gateway's own numbers trail live usage by a few minutes.
const REFRESH_MS = 30_000
const STALE_MS = 2 * 60_000
// Model credits are kept for a day and looked at hourly.
const CREDITS_KEY = "model-credits"
const DAY_MS = 24 * 60 * 60_000
const CHECK_MS = 60 * 60_000
// The global config carries the model names the picker shows.
const CONFIG_FILE = `${process.env.XDG_CONFIG_HOME ?? `${process.env.HOME}/.config`}/opencode/opencode.json`
// The sidebar writes the lock; the server writes what it sees of the guard and
// reads both. Keep in step with src/tui.tsx.
const STATE_DIR = `${process.env.XDG_STATE_HOME ?? `${process.env.HOME}/.local/state`}/opencode`
const LOCK_FILE = `${STATE_DIR}/volc-credit-lock.json`
const GUARD_FILE = `${STATE_DIR}/volc-credit-guard.json`
// Bare names the gateway serves from one vendor: several routes share the name,
// so the credit has to name the route it uses (read from a bare request's
// provider headers).
const ROUTES: Record<string, string> = {
  "kimi-k3.1-pro": "dashscope/kimi-k3.1-pro",
}

type Credit = { today?: number; week?: number; month?: number }
type CreditEntry = { credit: number; since?: string }
type CreditCache = { at: number; models: Record<string, CreditEntry> }
type LockState = { locked?: boolean; unlockUntil?: number; models?: Record<string, boolean> }
type ModelInfo = { id: string; modelID: string; enabled?: boolean }

function gatewayKey(): string {
  // Prefer the process environment. Set VOLCENGINE_KEY_FILE to load the
  // credential from a file instead of passing it through the environment.
  const keyFile = process.env.VOLCENGINE_KEY_FILE
  if (keyFile) {
    try {
      const env = readFileSync(keyFile, "utf8")
      for (const line of env.split("\n")) {
        const m = line.match(/^\s*(?:export\s+)?VOLCENGINE_API_KEY\s*=\s*(.*?)\s*$/)
        if (m) return m[1].replace(/^['"]|['"]$/g, "")
      }
    } catch {
      // Fall back to the process environment below.
    }
  }
  return process.env.VOLCENGINE_API_KEY ?? ""
}

async function fetchWindow(key: string, window: string): Promise<number | undefined> {
  try {
    const response = await fetch(`${BASE}/usage/by-model?window=${window}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return undefined
    const body: any = await response.json()
    return (body.data ?? []).reduce((sum: number, row: any) => sum + (row.credit ?? 0), 0)
  } catch {
    // The gateway occasionally times out; a window keeps its last number.
    return undefined
  }
}

// Shared by every guard instance: the last answered windows, the request in
// flight, the margin in use, and what was last written to the state file.
const guard = {
  reading: undefined as { at: number; credit: Credit } | undefined,
  pending: undefined as Promise<void> | undefined,
  attemptedAt: 0,
  margin: MARGIN,
  written: "",
}

// What the sidebar shows of the guard, written only when it changes.
function writeGuard(): void {
  const reason = guardNumbers(guard.reading?.credit, guard.margin)
  const text = JSON.stringify({ locked: Boolean(reason), reason })
  if (text === guard.written) return
  guard.written = text
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    writeFileSync(`${GUARD_FILE}.tmp`, text)
    renameSync(`${GUARD_FILE}.tmp`, GUARD_FILE)
  } catch {
    // A state file the sidebar cannot read is only a display problem.
  }
}

// Refreshes the three windows, sharing one request with every caller in flight.
// A window the gateway fails to answer keeps its last number.
function refresh(): Promise<void> {
  if (guard.pending) return guard.pending
  if (Date.now() - guard.attemptedAt < REFRESH_MS) return Promise.resolve()
  guard.attemptedAt = Date.now()
  const key = gatewayKey()
  if (!key) return Promise.resolve()
  guard.pending = Promise.all(WINDOWS.map(([window]) => fetchWindow(key, window)))
    .then((values) => {
      const credit: Credit = { ...guard.reading?.credit }
      WINDOWS.forEach(([window], index) => {
        const value = values[index]
        if (value !== undefined) credit[window] = value
      })
      guard.reading = { at: Date.now(), credit }
      writeGuard()
    })
    .finally(() => {
      guard.pending = undefined
    })
  return guard.pending
}

// The windows inside the margin, as "daily 571.20/600" lines.
function nearWindows(credit: Credit | undefined, margin: number): string[] {
  if (!credit) return []
  return WINDOWS.filter(([window, , cap]) => (credit[window] ?? 0) >= cap - margin).map(
    ([window, name, cap]) => `${name} ${(credit[window] ?? 0).toFixed(2)}/${cap}`,
  )
}

export function guardNumbers(credit: Credit | undefined, margin: number): string | undefined {
  const near = nearWindows(credit, margin)
  return near.length === 0 ? undefined : near.join(", ")
}

// The reason to refuse a request, or undefined while every window keeps more
// than the margin under its cap.
export function guardMessage(credit: Credit | undefined, margin: number): string | undefined {
  const near = nearWindows(credit, margin)
  if (near.length === 0) return undefined
  const of = near.length === 1 ? "its cap" : "their caps"
  return `${MARK}${near.join(", ")} ${near.length === 1 ? "is" : "are"} within ${margin} credits of ${of}. Volcengine requests are blocked until the window resets.`
}

function readLock(): LockState {
  try {
    const state = JSON.parse(readFileSync(LOCK_FILE, "utf8"))
    return state && typeof state === "object" ? state : {}
  } catch {
    return {}
  }
}

// A temporary unlock from the sidebar lifts the overall guard until it runs
// out; per-model locks stay in place.
export function unlocked(lock: LockState, now = Date.now()): boolean {
  return typeof lock.unlockUntil === "number" && lock.unlockUntil > now
}

export function lockedModels(lock: LockState): Set<string> {
  return new Set(Object.entries(lock.models ?? {}).flatMap(([id, on]) => (on ? [id] : [])))
}

async function refuse(margin: number): Promise<void> {
  const lock = readLock()
  if (unlocked(lock)) return
  if (Date.now() - (guard.reading?.at ?? 0) > STALE_MS) await refresh()
  else void refresh()
  const auto = guardMessage(guard.reading?.credit, margin)
  if (auto) throw new Error(auto)
  if (lock.locked) {
    throw new Error(`${MARK}requests are locked in the sidebar. Unlock for a while to keep going.`)
  }
}

async function fetchModelCredits(key: string): Promise<Record<string, CreditEntry> | undefined> {
  try {
    const response = await fetch(`${BASE}/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return undefined
    const body: any = await response.json()
    const models: Record<string, CreditEntry> = {}
    for (const row of body.data ?? []) {
      if (typeof row.credit !== "number") continue
      const history: Array<{ from?: string }> = row.credit_history ?? []
      models[String(row.id)] = { credit: row.credit, since: history.at(-1)?.from }
    }
    return models
  } catch {
    return undefined
  }
}

// The gateway lists the vendor routes ("volcengine/deepseek-v4.1-flash") but
// also answers their bare names, so a bare model falls back to the route it
// uses, the default route, or its bare name.
export function creditFor(credits: Record<string, CreditEntry>, modelID: string): CreditEntry | undefined {
  const route = ROUTES[modelID]
  return (
    credits[modelID] ??
    (route ? credits[route] : undefined) ??
    credits[`volcengine/${modelID}`] ??
    credits[modelID.replace(/^volcengine\//, "")]
  )
}

// "GLM 5.4" + 2.02 → "GLM 5.4 (2.02)", and idempotent when a name already
// carries a credit.
export function creditName(name: string, entry: CreditEntry | undefined): string {
  const plain = name.replace(/ \(\d+(?:\.\d+)?\)$/, "")
  return entry ? `${plain} (${entry.credit.toFixed(2)})` : plain
}

// A locked model's requests are served by the nearest cheaper model that is
// enabled and unlocked; nothing cheaper means the request is refused. When the
// requested model cannot be priced (missing, or not in the gateway's list) the
// cheapest priced model serves instead, since no comparison is possible.
export function fallbackFor(
  models: ModelInfo[],
  locked: Set<string>,
  credits: Record<string, CreditEntry>,
  requested: string,
): string | undefined {
  const price = (model: ModelInfo) => creditFor(credits, model.modelID)?.credit
  const usable = models
    .filter((model) => model.enabled !== false && !locked.has(model.id) && model.id !== requested)
    .map((model) => ({ id: model.id, credit: price(model) }))
  const target = models.find((model) => model.id === requested)
  const targetCredit = target ? price(target) : undefined
  if (targetCredit === undefined) {
    const priced = usable.filter((row) => row.credit !== undefined).sort((a, b) => a.credit! - b.credit!)
    return (priced[0] ?? usable.at(-1))?.id
  }
  return usable
    .filter((row) => row.credit !== undefined && row.credit < targetCredit)
    .sort((a, b) => b.credit! - a.credit!)[0]?.id
}

// Writes the credits into the model names of the global config, which is what
// the model picker shows. Only the name strings change, so the file keeps its
// formatting; a name the file does not hold once exactly is left alone. Returns
// the names that changed.
export function labelConfig(credits: Record<string, CreditEntry>, file = CONFIG_FILE): string[] {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return []
  }
  let config: any
  try {
    config = JSON.parse(text)
  } catch {
    return []
  }
  const changes: string[] = []
  for (const [key, model] of Object.entries<any>(config?.providers?.[PROVIDER]?.models ?? {})) {
    if (!model || typeof model.name !== "string") continue
    const modelID = typeof model.modelID === "string" ? model.modelID : key
    const name = creditName(model.name, creditFor(credits, modelID))
    if (name === model.name) continue
    const old = JSON.stringify(model.name)
    const index = text.indexOf(old)
    if (index === -1 || text.indexOf(old, index + old.length) !== -1) continue
    text = `${text.slice(0, index)}${JSON.stringify(name)}${text.slice(index + old.length)}`
    changes.push(`${key}: ${model.name} -> ${name}`)
  }
  if (changes.length === 0) return []
  try {
    JSON.parse(text) // never write a file we cannot read back
    copyFileSync(file, `${file}.bak-volc-credit`)
    const temporary = `${file}.volc-credit.tmp`
    writeFileSync(temporary, text)
    renameSync(temporary, file)
  } catch {
    return []
  }
  return changes
}

export default Plugin.define({
  id: "volc-credit",
  async setup(context) {
    // "margin" in the plugin options moves the stop point, e.g. 0 to run into the cap.
    const margin = typeof context.options.margin === "number" ? context.options.margin : MARGIN
    guard.margin = margin
    writeGuard()

    let credits: Record<string, CreditEntry> = {}
    let creditsAt = 0
    // One log line per model explains a downgrade; repeats say nothing new.
    const announced = new Set<string>()
    let closing = false

    // The models a location serves; undefined when the list cannot be read,
    // which is not the same as a location that serves none.
    const modelsAt = async (location: LocationRef | undefined): Promise<ModelInfo[] | undefined> => {
      if (!location) return undefined
      const listed = await context.model.list({ location }).catch(() => undefined)
      if (!listed) return undefined
      return listed.data
        .filter((row) => row.providerID === PROVIDER)
        .map((row) => ({ id: row.id, modelID: row.modelID, enabled: row.enabled }))
    }
    const modelsFor = async (sessionID: string): Promise<ModelInfo[] | undefined> =>
      modelsAt((await context.session.get({ sessionID }).catch(() => undefined))?.location)

    // Puts the session on a model it can use: a selection that is locked, or
    // that this location does not serve, becomes its unlocked fallback right
    // away, so the session runs on the model it shows from then on.
    const align = async (sessionID: string): Promise<void> => {
      const info = await context.session.get({ sessionID }).catch(() => undefined)
      const model = info?.model
      if (!model || model.providerID !== PROVIDER) return
      const available = await modelsAt(info.location)
      if (!available) return
      const locked = lockedModels(readLock())
      const served = available.some((row) => row.id === model.id && row.enabled !== false)
      if (served && !locked.has(model.id)) return
      const next = fallbackFor(available, locked, credits, served ? model.id : "")
      if (!next || closing) return
      // A pick made while the list was reading wins over this one.
      const current = await context.session.get({ sessionID }).catch(() => undefined)
      if (current?.model?.id !== model.id) return
      console.log(`volc-credit: ${model.id} ${served ? "is locked" : "is not served here"}, switching the session to ${next}`)
      await context.session
        .switchModel({ sessionID, model: { providerID: PROVIDER, id: Model.ID.make(next) } })
        .catch(() => {})
    }

    const hooks = await Promise.all([
      context.session.hook("context", () => refuse(margin), { providerID: PROVIDER }),
      context.session.hook("compaction", () => refuse(margin), { providerID: PROVIDER }),
      context.session.hook("generate", () => refuse(margin), { providerID: PROVIDER }),
      context.session.hook("title", () => refuse(margin), { providerID: PROVIDER }),
      // A selection this location no longer serves would fail every prompt;
      // keep the session on a model that runs.
      context.session.hook("prompt", (event) => align(event.sessionID)),
      context.session.hook(
        "retry",
        (event) => {
          if (event.error.message.startsWith(MARK)) event.decision = { retry: false }
        },
        { providerID: PROVIDER },
      ),
      context.session.hook(
        "experimental.model.resolve",
        async (event) => {
          const requested = event.model.id
          if (!lockedModels(readLock()).has(requested)) return
          const available = await modelsFor(event.sessionID)
          if (!available) return
          const locked = lockedModels(readLock())
          if (!locked.has(requested)) return
          const fallback = fallbackFor(available, locked, credits, requested)
          if (!fallback) {
            throw new Error(`${MARK}${requested} is locked and no cheaper model is unlocked. Unlock a model in the sidebar.`)
          }
          if (!announced.has(requested)) {
            announced.add(requested)
            console.log(`volc-credit: ${requested} is locked, ${fallback} serves the request`)
          }
          event.model = { providerID: event.model.providerID, id: Model.ID.make(fallback) }
          // The session keeps using the fallback, so every model indicator shows
          // what actually runs. Auxiliary requests only borrow it.
          if (event.kind === "primary") {
            void context.session
              .switchModel({
                sessionID: event.sessionID,
                model: { providerID: event.model.providerID, id: Model.ID.make(fallback) },
              })
              .catch(() => {})
          }
        },
        { providerID: PROVIDER },
      ),
    ])

    // The same alignment runs whenever a session picks a model, so choosing a
    // locked model lands on the one that serves it.
    const selected = new AbortController()
    void (async () => {
      try {
        for await (const event of context.event.subscribe({
          types: ["session.model.selected"],
          signal: selected.signal,
        })) {
          if (event.location && event.location.directory !== context.location.directory) continue
          await align(event.data.sessionID).catch(() => {})
        }
      } catch (error) {
        if (!closing) console.log(`volc-credit: model selection watch ended: ${String(error)}`)
      }
    })()

    const cached = (await context.storage.get(CREDITS_KEY)) as CreditCache | undefined
    if (cached?.models) {
      credits = cached.models
      creditsAt = cached.at ?? 0
    }
    if (context.options.labels !== false && Object.keys(credits).length > 0) {
      for (const change of labelConfig(credits)) console.log(`volc-credit: model name ${change}`)
    }
    // Catalog models the config does not name still get their credit here.
    const models = await context.model.transform((editor) => {
      for (const model of editor.list(PROVIDER)) {
        const name = creditName(model.name ?? model.modelID, creditFor(credits, model.modelID))
        editor.update(model.providerID, model.id, (draft) => {
          draft.name = name
        })
      }
    })
    const updateCredits = async () => {
      if (Date.now() - creditsAt < DAY_MS) return
      const key = gatewayKey()
      const next = key ? await fetchModelCredits(key) : undefined
      if (!next) return
      for (const [id, entry] of Object.entries(next)) {
        const before = credits[id]
        if (before && before.credit !== entry.credit) {
          console.log(`volc-credit: ${id} credit ${before.credit} -> ${entry.credit}${entry.since ? ` (since ${entry.since})` : ""}`)
        }
      }
      credits = next
      creditsAt = Date.now()
      await context.storage.set(CREDITS_KEY, { at: creditsAt, models: credits })
      if (context.options.labels !== false) {
        for (const change of labelConfig(next)) console.log(`volc-credit: model name ${change}`)
      }
      await context.model.reload()
    }
    await updateCredits().catch(() => {})
    const timer = setInterval(() => void updateCredits().catch(() => {}), CHECK_MS)

    return async () => {
      closing = true
      selected.abort()
      clearInterval(timer)
      await models.dispose()
      await Promise.all(hooks.map((hook) => hook.dispose()))
    }
  },
})
