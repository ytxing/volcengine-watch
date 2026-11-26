// Volcengine credit and TTFT for the OpenCode prompt footer and session sidebar.
// Credit comes from /v1/usage/by-model; TTFT from /v1/usage/performance. Each
// window is shown against the plan's ban threshold, the credit it may not pass.
// The session line prices the open session's own token usage with per-token
// rates read off the same /usage/by-model response.
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { ModelInfo, ModelRef, SessionInfo, SessionMessageInfo, TokenUsageInfo } from "@opencode/client"
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"

const BASE = "https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com/v1"
const WINDOWS = [
  ["d", "today", "daily"],
  ["w", "week", "weekly"],
  ["m", "month", "monthly"],
] as const
const REFRESH_MS = 15 * 60_000
// The credits the server plugin keeps free under a cap before it refuses
// Volcengine requests. Keep in step with MARGIN in server.ts.
const MARGIN = 30
// The sidebar owns the lock file and reads the guard state the server writes.
// Keep in step with server.ts.
const STATE_DIR = `${process.env.XDG_STATE_HOME ?? `${process.env.HOME}/.local/state`}/opencode`
const LOCK_FILE = `${STATE_DIR}/volc-credit-lock.json`
const GUARD_FILE = `${STATE_DIR}/volc-credit-guard.json`
// How long a click on a locked guard keeps requests going.
const UNLOCK_MS = 10 * 60_000

type Label = (typeof WINDOWS)[number][0]
type Credit = Record<Label, number>
// The plan's ban thresholds (封禁值 on its Credit 用量 page), in credits:
// reaching one blocks the key until the window resets.
const CAPS: Credit = { d: 600, w: 2500, m: 6000 }
// Credits per token, as the gateway bills them. A category it has never billed
// for a model (no cached tokens yet) stays undefined.
type Rate = { input?: number; cached?: number; output?: number }
type TtftRow = { model: string; ms: number; samples: number }
type Usage = { credit: Credit; rates: Record<string, Rate>; ttft: TtftRow[] }
// A TTFT request the gateway fails leaves it undefined so the last list stays.
type Fetched = Omit<Usage, "ttft"> & { ttft?: TtftRow[] }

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

async function api(key: string, path: string): Promise<any> {
  const response = await fetch(`${BASE}${path}`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}

// The gateway reports what it billed next to the tokens it billed them for, so
// their ratio is the model's price per token.
function learnRates(rates: Record<string, Rate>, row: any) {
  const billed = row.credit_breakdown ?? {}
  const rate = (rates[row.model] ??= {})
  const uncached = (row.req_tokens ?? 0) - (row.cached_tokens ?? 0)
  if (rate.input === undefined && uncached > 0 && typeof billed.input === "number") {
    rate.input = billed.input / uncached
  }
  if (rate.cached === undefined && row.cached_tokens > 0 && typeof billed.cached === "number") {
    rate.cached = billed.cached / row.cached_tokens
  }
  if (rate.output === undefined && row.rsp_tokens > 0 && typeof billed.output === "number") {
    rate.output = billed.output / row.rsp_tokens
  }
}

async function fetchUsage(key: string): Promise<Fetched> {
  const credit: Partial<Credit> = {}
  const rates: Record<string, Rate> = {}
  // The windows run shortest first, so a model keeps the price its most recent
  // traffic shows and longer windows only fill in models today has not seen.
  for (const [label, window] of WINDOWS) {
    const body = await api(key, `/usage/by-model?window=${window}`)
    const rows: any[] = body.data ?? []
    credit[label] = rows.reduce((sum, model) => sum + (model.credit ?? 0), 0)
    for (const row of rows) learnRates(rates, row)
  }

  let ttft: TtftRow[] | undefined
  try {
    // The last hour first; the day fills in models it has no samples for.
    const rows: TtftRow[] = []
    const seen = new Set<string>()
    for (const hours of [1, 24]) {
      const body = await api(key, `/usage/performance?hours=${hours}&group_by=model`)
      for (const row of body.data ?? []) {
        const model = String(row.model)
        if (seen.has(model)) continue
        if (typeof row.ttft_avg_ms !== "number" || (row.samples_min ?? 0) <= 0) continue
        seen.add(model)
        rows.push({ model, ms: row.ttft_avg_ms, samples: row.samples_min })
      }
    }
    ttft = rows.sort((a, b) => b.samples - a.samples)
  } catch {
    // TTFT is optional; keep the credit numbers and the last list.
  }

  return { credit: credit as Credit, rates, ttft }
}

// Whole credits to two decimals everywhere they are shown.
const shortText = (value: number) => value.toFixed(2)
const duration = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`)

// Remaining credit as a colour: green with room to spare, amber as the window
// fills, red at the cap.
const mix = (from: number[], to: number[], t: number) =>
  from.map((value, index) => Math.round(value + (to[index] - value) * t))
function leftColor(ratio: number) {
  const clamped = Math.max(0, Math.min(1, ratio))
  const from = clamped >= 0.5 ? [234, 179, 8] : [220, 38, 38]
  const to = clamped >= 0.5 ? [34, 197, 94] : [234, 179, 8]
  const t = clamped >= 0.5 ? (clamped - 0.5) * 2 : clamped * 2
  const [r, g, b] = mix(from, to, t)
  return `#${[r, g, b].map((value) => value.toString(16).padStart(2, "0")).join("")}`
}

// The gateway's three billing categories. OpenCode lists reasoning apart from
// output and cache writes apart from input; the gateway bills the first two as
// completion tokens and the last two as uncached input.
type Tokens = { input: number; cached: number; output: number }
type Priced = { model: string; credit: number; known: boolean }

const zero = (): Tokens => ({ input: 0, cached: 0, output: 0 })

function add(target: Tokens, tokens: TokenUsageInfo) {
  target.input += tokens.input + tokens.cache.write
  target.cached += tokens.cache.read
  target.output += tokens.output + tokens.reasoning
}

// Assistant and compaction messages are the ones that spent tokens.
type Metered = { type: string; tokens?: TokenUsageInfo; model?: ModelRef }
const spent = (message: Metered): Metered | undefined =>
  message.type === "assistant" || message.type === "compaction" ? message : undefined

// Splits one session's cumulative usage by model. Its loaded messages carry
// their own model and token counts; whatever they do not cover (older pages,
// retried steps, title generation, reverted turns) is billed to the session's
// current model.
function splitSession(info: SessionInfo, messages: SessionMessageInfo[]) {
  const parts = new Map<string, Tokens>()
  const covered = zero()
  const part = (model: ModelRef | undefined) => {
    const key = model?.id ?? ""
    const tokens = parts.get(key) ?? zero()
    parts.set(key, tokens)
    return tokens
  }
  for (const message of messages) {
    const metered = spent(message)
    if (!metered?.tokens) continue
    const model = metered.model ?? info.model
    add(covered, metered.tokens)
    add(part(model), metered.tokens)
  }
  // The session's cumulative total is the amount that was really spent. Top
  // up what the loaded messages leave out, or scale them down when they hold
  // more than the session ever spent (a fork copies its parent's turns).
  const total = zero()
  add(total, info.tokens)
  for (const category of ["input", "cached", "output"] as const) {
    if (covered[category] > total[category]) {
      const scale = total[category] / covered[category]
      for (const tokens of parts.values()) tokens[category] *= scale
    } else if (covered[category] < total[category]) {
      part(info.model)[category] += total[category] - covered[category]
    }
  }
  return parts
}

// Sums several sessions' usage by model.
function familyParts(
  ids: string[],
  get: (id: string) => SessionInfo | undefined,
  list: (id: string) => SessionMessageInfo[],
) {
  const parts = new Map<string, Tokens>()
  for (const id of ids) {
    const info = get(id)
    if (!info) continue
    for (const [model, tokens] of splitSession(info, list(id))) {
      const sum = parts.get(model) ?? zero()
      sum.input += tokens.input
      sum.cached += tokens.cached
      sum.output += tokens.output
      parts.set(model, sum)
    }
  }
  return parts
}

// The gateway names models as they were requested; fall back to the bare name
// when a provider's config prefixes it with a vendor.
const rateFor = (rates: Record<string, Rate>, model: string) =>
  rates[model] ?? rates[model.slice(model.lastIndexOf("/") + 1)]

// `known` is false when a non-empty category has no rate to go by, so the
// caller can show the credit as a lower bound.
function price(tokens: Tokens, rate: Rate | undefined) {
  const cached = rate?.cached ?? rate?.input
  const known =
    (!tokens.input || rate?.input !== undefined) &&
    (!tokens.cached || cached !== undefined) &&
    (!tokens.output || rate?.output !== undefined)
  return {
    credit: tokens.input * (rate?.input ?? 0) + tokens.cached * (cached ?? 0) + tokens.output * (rate?.output ?? 0),
    known,
  }
}

function priceSession(rates: Record<string, Rate>, parts: Map<string, Tokens>) {
  const models: Priced[] = []
  for (const [model, tokens] of parts) {
    const { credit, known } = price(tokens, rateFor(rates, model))
    models.push({ model, credit, known })
  }
  models.sort((a, b) => Number(b.known) - Number(a.known) || b.credit - a.credit)
  return {
    models,
    credit: models.reduce((sum, part) => sum + part.credit, 0),
    unpriced: models.some((part) => !part.known),
  }
}

type LockState = { locked?: boolean; unlockUntil?: number; models?: Record<string, boolean> }
type GuardState = { locked?: boolean; reason?: string }

type CreditRow = { id: string; modelID: string; name: string; credit?: string; enabled: boolean }

// The picker's names carry the credit after the name, so the rows read it back
// from there. Most expensive first; models the gateway has no credit for last.
const creditRows = (models: ModelInfo[] | undefined): CreditRow[] =>
  (models ?? [])
    .filter((model) => model.providerID === "volcengine")
    .map((model) => {
      const label = model.name ?? model.id
      return {
        id: model.id,
        modelID: model.modelID,
        name: label.replace(/ \(\d+(?:\.\d+)?\)$/, ""),
        credit: /\((\d+(?:\.\d+)?)\)$/.exec(label)?.[1],
        enabled: model.enabled !== false,
      }
    })
    .sort(
      (a, b) =>
        Number(b.credit ?? Number.NEGATIVE_INFINITY) - Number(a.credit ?? Number.NEGATIVE_INFINITY) ||
        a.name.localeCompare(b.name),
    )

// The model one price tier cheaper than `requested` that is enabled and not
// locked. Mirrors fallbackFor in server.ts: a model that cannot be priced falls
// back to the cheapest priced one.
const cheaperOf = (rows: CreditRow[], locked: Set<string>, requested: string) => {
  const price = (row: CreditRow) => (row.credit === undefined ? undefined : Number(row.credit))
  const target = rows.find((row) => row.id === requested)
  const targetCredit = target ? price(target) : undefined
  const usable = rows.filter((row) => row.enabled && !locked.has(row.id) && row.id !== requested)
  if (targetCredit === undefined) {
    const priced = usable.filter((row) => price(row) !== undefined).sort((a, b) => price(a)! - price(b)!)
    return priced[0] ?? usable.at(-1)
  }
  return usable
    .filter((row) => price(row) !== undefined && price(row)! < targetCredit)
    .sort((a, b) => price(b)! - price(a)!)[0]
}

const lockedIds = (state: LockState) => new Set(Object.entries(state.models ?? {}).flatMap(([id, on]) => (on ? [id] : [])))

const stateText = (file: string) => {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

const parseState = <T,>(text: string): T | undefined => {
  if (!text) return undefined
  try {
    return JSON.parse(text) as T
  } catch {
    return undefined
  }
}

const saveLock = (state: LockState): string => {
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    writeFileSync(`${LOCK_FILE}.tmp`, JSON.stringify(state))
    renameSync(`${LOCK_FILE}.tmp`, LOCK_FILE)
  } catch {
    // A lock that cannot be written stays as it was.
  }
  return stateText(LOCK_FILE)
}

const [usage, setUsage] = createSignal<Usage | null>(null)
let mounted = 0
let timer: ReturnType<typeof setInterval> | undefined
let retry: ReturnType<typeof setInterval> | undefined

let attemptedAt = Date.now()

async function refresh() {
  attemptedAt = Date.now()
  const key = gatewayKey()
  if (!key) return
  try {
    const next = await fetchUsage(key)
    setUsage({ ...next, ttft: next.ttft ?? usage()?.ttft ?? [] })
  } catch {
    // Keep the last good numbers; the gateway occasionally times out.
  }
}

function useUsage() {
  onMount(() => {
    mounted++
    if (timer) return
    void refresh()
    timer = setInterval(refresh, REFRESH_MS)
    retry = setInterval(() => {
      if (!usage()) void refresh()
    }, 20_000)
  })
  onCleanup(() => {
    mounted--
    if (mounted > 0) return
    if (timer) clearInterval(timer)
    if (retry) clearInterval(retry)
    timer = undefined
    retry = undefined
  })
  return usage
}

function CreditBar(props: { sessionID: () => string | undefined }) {
  const context = usePlugin()
  const data = useUsage()
  let announced = ""

  // A locked model is served by the model one tier below it, so say so when one
  // is selected; the server switches the session there on its next request.
  createEffect(() => {
    const info = context.data.session.get(props.sessionID() ?? "")
    const id = context.ui.model.current()?.modelID ?? info?.model?.id ?? ""
    if (!id || id === announced) return
    announced = id
    const locked = lockedIds(parseState<LockState>(stateText(LOCK_FILE)) ?? {})
    if (!locked.has(id)) return
    const target = cheaperOf(creditRows(context.data.location.model.list(info?.location)), locked, id)
    context.ui.toast.show({
      message: target ? `${id} is locked; requests use ${target.name}.` : `${id} is locked; no cheaper model is unlocked.`,
      variant: "warning",
    })
  })

  // Percent of each window's ban threshold used, coloured by how much room is
  // left: green with plenty, amber as it fills, red at the cap. The "crd" label
  // and the "/" separators keep the footer's muted colour.
  const segments = () => {
    const credit = data()?.credit
    if (!credit) return [{ text: "crd --", color: context.theme.text.muted }]
    return WINDOWS.flatMap(([key], index) => {
      const ratio = Math.max(0, credit[key]) / CAPS[key]
      return [
        { text: index === 0 ? "crd " : "/", color: context.theme.text.muted },
        { text: `${Math.round(ratio * 100)}%`, color: leftColor(1 - ratio) },
      ]
    })
  }

  return (
    <text fg={context.theme.text.muted}>
      <For each={segments()}>{(segment) => <span style={{ fg: segment.color }}>{segment.text}</span>}</For>
    </text>
  )
}

// The slot hands `render` a new sessionID on every switch, so it arrives as an
// accessor and is read where it is tracked.
function CreditPanel(props: { sessionID: () => string }) {
  const context = usePlugin()
  const data = useUsage()
  const [clock, setClock] = createSignal(Date.now())
  const [lockText, setLockText] = createSignal(stateText(LOCK_FILE))
  const [guardText, setGuardText] = createSignal(stateText(GUARD_FILE))
  // Which clickable row the pointer is over, so it can light up as a whole.
  const [hoverLock, setHoverLock] = createSignal(false)
  const [hoverRefresh, setHoverRefresh] = createSignal(false)
  const [hoverAdjust, setHoverAdjust] = createSignal<"plus" | "minus" | null>(null)
  const [hoverModel, setHoverModel] = createSignal<string | null>(null)

  onMount(() => {
    const tick = setInterval(() => {
      setClock(Date.now())
      const lock = stateText(LOCK_FILE)
      if (lock !== lockText()) setLockText(lock)
      const guard = stateText(GUARD_FILE)
      if (guard !== guardText()) setGuardText(guard)
    }, 1000)
    onCleanup(() => clearInterval(tick))
  })

  const countdown = () => {
    const left = Math.max(0, REFRESH_MS - (clock() - attemptedAt))
    const minutes = Math.floor(left / 60_000)
    const seconds = Math.floor((left % 60_000) / 1000)
    return `${minutes}:${String(seconds).padStart(2, "0")}`
  }

  const margin = () => (typeof context.options.margin === "number" ? context.options.margin : MARGIN)

  const rows = () => {
    const credit = data()?.credit
    return WINDOWS.map(([key, , name]) => {
      const used = credit?.[key]
      // Percent of the window's ban threshold still free; undefined until the
      // gateway has answered.
      const left = used === undefined ? undefined : Math.max(0, Math.min(1, (CAPS[key] - used) / CAPS[key]))
      return {
        name,
        value: used === undefined ? "--" : shortText(used),
        cap: String(CAPS[key]),
        near: (used ?? 0) >= CAPS[key] - margin(),
        pct: left === undefined ? "--% left" : `${Math.round(left * 100)}% left`,
        color: left === undefined ? context.theme.text.muted : leftColor(left),
      }
    })
  }


  // Whose usage the session line counts. It follows OpenCode's own session
  // cost(): a root session counts its sub-agents, a sub-agent only itself.
  const family = createMemo(() => {
    const sessions = context.data.session
    const sessionID = props.sessionID()
    const info = sessions.get(sessionID)
    if (!info) return []
    return [...new Set([sessionID, ...(info.parentID ? [] : sessions.family(sessionID))])]
  })

  // Undefined until the gateway has answered, and without a session to show.
  const session = createMemo(() => {
    const rates = data()?.rates
    const ids = family()
    if (!rates || ids.length === 0) return undefined
    const sessions = context.data.session
    return priceSession(
      rates,
      familyParts(ids, (id) => sessions.get(id), (id) => sessions.message.list(id)),
    )
  })

  // "--" until the gateway has answered, or when none of the session's models
  // has a known price; "+" when some of its tokens do.
  const sessionText = () => {
    const current = session()
    if (!current || (current.unpriced && current.credit === 0)) return "--"
    return shortText(current.credit) + (current.unpriced ? "+" : "")
  }

  // A single-model session needs no breakdown.
  const breakdown = () => {
    const models = session()?.models ?? []
    return models.length > 1 ? models : []
  }

  const lock = createMemo(() => parseState<LockState>(lockText()) ?? {})
  const unlockLeft = () => Math.max(0, (lock().unlockUntil ?? 0) - clock())

  // What the server counts as past the margin, from its own reading; the
  // panel's numbers stand in until the server has written one.
  const auto = () => {
    const state = parseState<GuardState>(guardText())
    if (state) return state.locked ? state.reason ?? "locked" : undefined
    const credit = data()?.credit
    if (!credit) return undefined
    const near = WINDOWS.filter(([key]) => credit[key] >= CAPS[key] - margin())
    return near.length === 0
      ? undefined
      : near.map(([key, name]) => `${name} ${shortText(credit[key])}/${CAPS[key]}`).join(", ")
  }

  // The guard is shut when a lock is in force and no temporary unlock is
  // running; the title and the icon both turn red then.
  const shut = () => unlockLeft() <= 0 && Boolean(lock().locked || auto())

  const lockShow = () => {
    const left = unlockLeft()
    if (left > 0) {
      const label = `${Math.floor(left / 60_000)}:${String(Math.floor((left % 60_000) / 1000)).padStart(2, "0")}`
      return { icon: "🔓", suffix: ` (${label})`, color: context.theme.text.feedback.success.base }
    }
    if (shut()) return { icon: "🔒", suffix: "", color: context.theme.text.feedback.error.base }
    return { icon: "🔓", suffix: "", color: context.theme.text.muted }
  }

  // A temporary unlock ends on the next click; a lock the person set is
  // cleared; an automatic one is lent time; otherwise the lock is set.
  const toggleLock = () => {
    const state = parseState<LockState>(stateText(LOCK_FILE)) ?? {}
    const now = Date.now()
    if ((state.unlockUntil ?? 0) > now) state.unlockUntil = 0
    else if (state.locked) state.locked = false
    else if (auto()) state.unlockUntil = now + UNLOCK_MS
    else state.locked = true
    setLockText(saveLock(state))
  }

  // The + and - beside a running temporary unlock move it by one step; taking
  // it to the present or past ends the unlock.
  const extendUnlock = (delta: number) => {
    const state = parseState<LockState>(stateText(LOCK_FILE)) ?? {}
    const now = Date.now()
    const until = state.unlockUntil ?? 0
    if (until <= now) return
    const next = until + delta
    state.unlockUntil = next > now ? next : 0
    setLockText(saveLock(state))
  }

  // Lock rows carry the model's average time to first token over the last
  // hour, or the last day when the hour has no samples; "-" only when both
  // are empty. A locked row says which cheaper model serves it instead.
  const modelRows = () => {
    const info = context.data.session.get(props.sessionID())
    const rows = creditRows(context.data.location.model.list(info?.location))
    const ttft = new Map((data()?.ttft ?? []).map((row) => [row.model, row.ms]))
    return rows.map((row) => {
      const ms = ttft.get(row.id) ?? ttft.get(row.modelID) ?? ttft.get(row.modelID.replace(/^.*\//, ""))
      // The picker carries the credit as text, so reformat it here with the
      // same two decimals as every other credit on the panel.
      const credit = row.credit === undefined ? "--" : Number(row.credit).toFixed(2)
      return { ...row, credit, ttft: ms === undefined ? "-" : duration(ms) }
    })
  }

  const lockedModels = createMemo(() => lockedIds(lock()))

  // Rows that locked models fall back to carry a *: with every locked model
  // going one price tier down, several can share one target.
  const fallbackIds = createMemo(() => {
    const locked = lockedModels()
    const rows = modelRows()
    const ids = new Set<string>()
    for (const row of rows) {
      if (!locked.has(row.id)) continue
      const target = cheaperOf(rows, locked, row.id)
      if (target) ids.add(target.id)
    }
    return ids
  })

  const toggleModel = (id: string) => {
    const state = parseState<LockState>(stateText(LOCK_FILE)) ?? {}
    const models = { ...(state.models ?? {}) }
    if (models[id]) delete models[id]
    else models[id] = true
    state.models = models
    setLockText(saveLock(state))
  }

  // The fill a clickable row takes while the pointer is over it.
  const hoverFill = (on: boolean) => (on ? context.theme.background.raised.max : undefined)

  return (
    <box flexDirection="column" gap={0}>
      <box flexDirection="row" justifyContent="space-between">
        <box flexDirection="row">
          <text fg={shut() ? context.theme.text.feedback.error.base : context.theme.text.base} selectable={false}>Volcengine credit</text>
          <box
            id="guard-lock"
            flexDirection="row"
            paddingX={1}
            backgroundColor={hoverFill(hoverLock())}
            onMouseOver={() => setHoverLock(true)}
            onMouseOut={() => setHoverLock(false)}
            onMouseUp={() => toggleLock()}
          >
            <text fg={lockShow().color} selectable={false}>{lockShow().icon}</text>
          </box>
          <Show when={lockShow().suffix}>
            <text fg={lockShow().color}>{lockShow().suffix}</text>
          </Show>
          <Show when={unlockLeft() > 0}>
            <box
              id="unlock-plus"
              flexDirection="row"
              paddingX={1}
              backgroundColor={hoverFill(hoverAdjust() === "plus")}
              onMouseOver={() => setHoverAdjust("plus")}
              onMouseOut={() => setHoverAdjust(null)}
              onMouseUp={() => extendUnlock(UNLOCK_MS)}
            >
              <text fg={context.theme.text.muted} selectable={false}>+</text>
            </box>
            <box
              id="unlock-minus"
              flexDirection="row"
              paddingX={1}
              backgroundColor={hoverFill(hoverAdjust() === "minus")}
              onMouseOver={() => setHoverAdjust("minus")}
              onMouseOut={() => setHoverAdjust(null)}
              onMouseUp={() => extendUnlock(-UNLOCK_MS)}
            >
              <text fg={context.theme.text.muted} selectable={false}>-</text>
            </box>
          </Show>
        </box>
        <box
          id="credit-refresh"
          flexDirection="row"
          backgroundColor={hoverFill(hoverRefresh())}
          onMouseOver={() => setHoverRefresh(true)}
          onMouseOut={() => setHoverRefresh(false)}
          onMouseUp={() => void refresh()}
        >
          <text fg={context.theme.text.muted} selectable={false}>{countdown()}</text>
        </box>
      </box>
      {rows().map((row) => (
        <box flexDirection="row" justifyContent="space-between">
          <text fg={row.near ? context.theme.text.feedback.error.base : context.theme.text.muted}>
            {`${row.name.padEnd(8)}${row.value}/${row.cap}`}
          </text>
          <text fg={row.color}>{row.pct}</text>
        </box>
      ))}
      <Show when={session()}>
        <text fg={context.theme.text.muted}> </text>
        <box flexDirection="row">
          <text fg={context.theme.text.muted}>{"session".padEnd(8)}</text>
          <text fg={context.theme.text.base}>{sessionText()}</text>
        </box>
        <For each={breakdown()}>
          {(part) => (
            <text fg={context.theme.text.muted}>
              {`  ${part.model.padEnd(20)}${part.known ? shortText(part.credit) : "--"}`}
            </text>
          )}
        </For>
      </Show>
      <text fg={context.theme.text.muted}> </text>
      <text fg={context.theme.text.muted}>{`    ${"Models".padEnd(20)} ${"Crd".padStart(5)} TTFT`}</text>
      <For each={modelRows()}>
        {(model) => (
          <box flexDirection="row">
            <box
              id={`model-lock-${model.id}`}
              flexDirection="row"
              paddingX={1}
              backgroundColor={hoverFill(hoverModel() === model.id)}
              onMouseOver={() => setHoverModel(model.id)}
              onMouseOut={() => setHoverModel(null)}
              onMouseUp={() => toggleModel(model.id)}
            >
              <text fg={lockedModels().has(model.id) ? context.theme.text.feedback.error.base : context.theme.text.muted} selectable={false}>
                {lockedModels().has(model.id) ? "🔒" : "🔓"}
              </text>
            </box>
            <text fg={lockedModels().has(model.id) ? context.theme.text.feedback.error.base : context.theme.text.muted}>
              {`${model.name.padEnd(20)}${fallbackIds().has(model.id) ? "*" : " "}${(model.credit ?? "--").padStart(5)} ${model.ttft}`}
            </text>
          </box>
        )}
      </For>
    </box>
  )
}

export default Plugin.define({
  id: "volc-credit",
  setup(context) {
    const bar = context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => <CreditBar sessionID={() => input.sessionID} />,
    })
    const panel = context.ui.slot({
      append: "sidebar.content",
      render: (input) => <CreditPanel sessionID={() => input.sessionID} />,
    })
    return () => {
      bar()
      panel()
    }
  },
})
