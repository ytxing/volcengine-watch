import { memo as _$memo } from "@opentui/solid";
import { createTextNode as _$createTextNode } from "@opentui/solid";
import { insertNode as _$insertNode } from "@opentui/solid";
import { setProp as _$setProp } from "@opentui/solid";
import { effect as _$effect } from "@opentui/solid";
import { insert as _$insert } from "@opentui/solid";
import { createComponent as _$createComponent } from "@opentui/solid";
import { createElement as _$createElement } from "@opentui/solid";
// Volcengine credit and TTFT for the OpenCode prompt footer and session sidebar.
// Credit comes from /v1/usage/by-model; TTFT from /v1/usage/performance. Each
// window is shown against the plan's ban threshold, the credit it may not pass.
// The session line prices the open session's own token usage with per-token
// rates read off the same /usage/by-model response.
import { Plugin, usePlugin } from "@opencode/plugin/tui";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
const BASE = "https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com/v1";
const WINDOWS = [["d", "today", "daily"], ["w", "week", "weekly"], ["m", "month", "monthly"]];
const REFRESH_MS = 15 * 60_000;
// The credits the server plugin keeps free under a cap before it refuses
// Volcengine requests. Keep in step with MARGIN in server.ts.
const MARGIN = 30;
// The sidebar owns the lock file and reads the guard state the server writes.
// Keep in step with server.ts.
const STATE_DIR = `${process.env.XDG_STATE_HOME ?? `${process.env.HOME}/.local/state`}/opencode`;
const LOCK_FILE = `${STATE_DIR}/volc-credit-lock.json`;
const GUARD_FILE = `${STATE_DIR}/volc-credit-guard.json`;
// How long a click on a locked guard keeps requests going.
const UNLOCK_MS = 10 * 60_000;
// The plan's ban thresholds (封禁值 on its Credit 用量 page), in credits:
// reaching one blocks the key until the window resets.
const CAPS = {
  d: 600,
  w: 2500,
  m: 6000
};
// Credits per token, as the gateway bills them. A category it has never billed
// for a model (no cached tokens yet) stays undefined.

// A TTFT request the gateway fails leaves it undefined so the last list stays.

function gatewayKey() {
  // Prefer the process environment. Set VOLCENGINE_KEY_FILE to load the
  // credential from a file instead of passing it through the environment.
  const keyFile = process.env.VOLCENGINE_KEY_FILE;
  if (keyFile) {
    try {
      const env = readFileSync(keyFile, "utf8");
      for (const line of env.split("\n")) {
        const m = line.match(/^\s*(?:export\s+)?VOLCENGINE_API_KEY\s*=\s*(.*?)\s*$/);
        if (m) return m[1].replace(/^['"]|['"]$/g, "");
      }
    } catch {
      // Fall back to the process environment below.
    }
  }
  return process.env.VOLCENGINE_API_KEY ?? "";
}
async function api(key, path) {
  const response = await fetch(`${BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${key}`
    },
    signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// The gateway reports what it billed next to the tokens it billed them for, so
// their ratio is the model's price per token.
function learnRates(rates, row) {
  const billed = row.credit_breakdown ?? {};
  const rate = rates[row.model] ??= {};
  const uncached = (row.req_tokens ?? 0) - (row.cached_tokens ?? 0);
  if (rate.input === undefined && uncached > 0 && typeof billed.input === "number") {
    rate.input = billed.input / uncached;
  }
  if (rate.cached === undefined && row.cached_tokens > 0 && typeof billed.cached === "number") {
    rate.cached = billed.cached / row.cached_tokens;
  }
  if (rate.output === undefined && row.rsp_tokens > 0 && typeof billed.output === "number") {
    rate.output = billed.output / row.rsp_tokens;
  }
}
async function fetchUsage(key) {
  const credit = {};
  const rates = {};
  // The windows run shortest first, so a model keeps the price its most recent
  // traffic shows and longer windows only fill in models today has not seen.
  for (const [label, window] of WINDOWS) {
    const body = await api(key, `/usage/by-model?window=${window}`);
    const rows = body.data ?? [];
    credit[label] = rows.reduce((sum, model) => sum + (model.credit ?? 0), 0);
    for (const row of rows) learnRates(rates, row);
  }
  let ttft;
  try {
    // The last hour first; the day fills in models it has no samples for.
    const rows = [];
    const seen = new Set();
    for (const hours of [1, 24]) {
      const body = await api(key, `/usage/performance?hours=${hours}&group_by=model`);
      for (const row of body.data ?? []) {
        const model = String(row.model);
        if (seen.has(model)) continue;
        if (typeof row.ttft_avg_ms !== "number" || (row.samples_min ?? 0) <= 0) continue;
        seen.add(model);
        rows.push({
          model,
          ms: row.ttft_avg_ms,
          samples: row.samples_min
        });
      }
    }
    ttft = rows.sort((a, b) => b.samples - a.samples);
  } catch {
    // TTFT is optional; keep the credit numbers and the last list.
  }
  return {
    credit: credit,
    rates,
    ttft
  };
}

// Whole credits to two decimals everywhere they are shown.
const shortText = value => value.toFixed(2);
const duration = ms => ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;

// Remaining credit as a colour: green with room to spare, amber as the window
// fills, red at the cap.
const mix = (from, to, t) => from.map((value, index) => Math.round(value + (to[index] - value) * t));
function leftColor(ratio) {
  const clamped = Math.max(0, Math.min(1, ratio));
  const from = clamped >= 0.5 ? [234, 179, 8] : [220, 38, 38];
  const to = clamped >= 0.5 ? [34, 197, 94] : [234, 179, 8];
  const t = clamped >= 0.5 ? (clamped - 0.5) * 2 : clamped * 2;
  const [r, g, b] = mix(from, to, t);
  return `#${[r, g, b].map(value => value.toString(16).padStart(2, "0")).join("")}`;
}

// The gateway's three billing categories. OpenCode lists reasoning apart from
// output and cache writes apart from input; the gateway bills the first two as
// completion tokens and the last two as uncached input.

const zero = () => ({
  input: 0,
  cached: 0,
  output: 0
});
function add(target, tokens) {
  target.input += tokens.input + tokens.cache.write;
  target.cached += tokens.cache.read;
  target.output += tokens.output + tokens.reasoning;
}

// Assistant and compaction messages are the ones that spent tokens.

const spent = message => message.type === "assistant" || message.type === "compaction" ? message : undefined;

// Splits one session's cumulative usage by model. Its loaded messages carry
// their own model and token counts; whatever they do not cover (older pages,
// retried steps, title generation, reverted turns) is billed to the session's
// current model.
function splitSession(info, messages) {
  const parts = new Map();
  const covered = zero();
  const part = model => {
    const key = model?.id ?? "";
    const tokens = parts.get(key) ?? zero();
    parts.set(key, tokens);
    return tokens;
  };
  for (const message of messages) {
    const metered = spent(message);
    if (!metered?.tokens) continue;
    const model = metered.model ?? info.model;
    add(covered, metered.tokens);
    add(part(model), metered.tokens);
  }
  // The session's cumulative total is the amount that was really spent. Top
  // up what the loaded messages leave out, or scale them down when they hold
  // more than the session ever spent (a fork copies its parent's turns).
  const total = zero();
  add(total, info.tokens);
  for (const category of ["input", "cached", "output"]) {
    if (covered[category] > total[category]) {
      const scale = total[category] / covered[category];
      for (const tokens of parts.values()) tokens[category] *= scale;
    } else if (covered[category] < total[category]) {
      part(info.model)[category] += total[category] - covered[category];
    }
  }
  return parts;
}

// Sums several sessions' usage by model.
function familyParts(ids, get, list) {
  const parts = new Map();
  for (const id of ids) {
    const info = get(id);
    if (!info) continue;
    for (const [model, tokens] of splitSession(info, list(id))) {
      const sum = parts.get(model) ?? zero();
      sum.input += tokens.input;
      sum.cached += tokens.cached;
      sum.output += tokens.output;
      parts.set(model, sum);
    }
  }
  return parts;
}

// The gateway names models as they were requested; fall back to the bare name
// when a provider's config prefixes it with a vendor.
const rateFor = (rates, model) => rates[model] ?? rates[model.slice(model.lastIndexOf("/") + 1)];

// `known` is false when a non-empty category has no rate to go by, so the
// caller can show the credit as a lower bound.
function price(tokens, rate) {
  const cached = rate?.cached ?? rate?.input;
  const known = (!tokens.input || rate?.input !== undefined) && (!tokens.cached || cached !== undefined) && (!tokens.output || rate?.output !== undefined);
  return {
    credit: tokens.input * (rate?.input ?? 0) + tokens.cached * (cached ?? 0) + tokens.output * (rate?.output ?? 0),
    known
  };
}
function priceSession(rates, parts) {
  const models = [];
  for (const [model, tokens] of parts) {
    const {
      credit,
      known
    } = price(tokens, rateFor(rates, model));
    models.push({
      model,
      credit,
      known
    });
  }
  models.sort((a, b) => Number(b.known) - Number(a.known) || b.credit - a.credit);
  return {
    models,
    credit: models.reduce((sum, part) => sum + part.credit, 0),
    unpriced: models.some(part => !part.known)
  };
}
// The picker's names carry the credit after the name, so the rows read it back
// from there. Most expensive first; models the gateway has no credit for last.
const creditRows = models => (models ?? []).filter(model => model.providerID === "volcengine").map(model => {
  const label = model.name ?? model.id;
  return {
    id: model.id,
    modelID: model.modelID,
    name: label.replace(/ \(\d+(?:\.\d+)?\)$/, ""),
    credit: /\((\d+(?:\.\d+)?)\)$/.exec(label)?.[1],
    enabled: model.enabled !== false
  };
}).sort((a, b) => Number(b.credit ?? Number.NEGATIVE_INFINITY) - Number(a.credit ?? Number.NEGATIVE_INFINITY) || a.name.localeCompare(b.name));

// The model one price tier cheaper than `requested` that is enabled and not
// locked. Mirrors fallbackFor in server.ts: a model that cannot be priced falls
// back to the cheapest priced one.
const cheaperOf = (rows, locked, requested) => {
  const price = row => row.credit === undefined ? undefined : Number(row.credit);
  const target = rows.find(row => row.id === requested);
  const targetCredit = target ? price(target) : undefined;
  const usable = rows.filter(row => row.enabled && !locked.has(row.id) && row.id !== requested);
  if (targetCredit === undefined) {
    const priced = usable.filter(row => price(row) !== undefined).sort((a, b) => price(a) - price(b));
    return priced[0] ?? usable.at(-1);
  }
  return usable.filter(row => price(row) !== undefined && price(row) < targetCredit).sort((a, b) => price(b) - price(a))[0];
};
const lockedIds = state => new Set(Object.entries(state.models ?? {}).flatMap(([id, on]) => on ? [id] : []));
const stateText = file => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};
const parseState = text => {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
const saveLock = state => {
  try {
    mkdirSync(STATE_DIR, {
      recursive: true
    });
    writeFileSync(`${LOCK_FILE}.tmp`, JSON.stringify(state));
    renameSync(`${LOCK_FILE}.tmp`, LOCK_FILE);
  } catch {
    // A lock that cannot be written stays as it was.
  }
  return stateText(LOCK_FILE);
};
const [usage, setUsage] = createSignal(null);
let mounted = 0;
let timer;
let retry;
let attemptedAt = Date.now();
async function refresh() {
  attemptedAt = Date.now();
  const key = gatewayKey();
  if (!key) return;
  try {
    const next = await fetchUsage(key);
    setUsage({
      ...next,
      ttft: next.ttft ?? usage()?.ttft ?? []
    });
  } catch {
    // Keep the last good numbers; the gateway occasionally times out.
  }
}
function useUsage() {
  onMount(() => {
    mounted++;
    if (timer) return;
    void refresh();
    timer = setInterval(refresh, REFRESH_MS);
    retry = setInterval(() => {
      if (!usage()) void refresh();
    }, 20_000);
  });
  onCleanup(() => {
    mounted--;
    if (mounted > 0) return;
    if (timer) clearInterval(timer);
    if (retry) clearInterval(retry);
    timer = undefined;
    retry = undefined;
  });
  return usage;
}
function CreditBar(props) {
  const context = usePlugin();
  const data = useUsage();
  let announced = "";

  // A locked model is served by the model one tier below it, so say so when one
  // is selected; the server switches the session there on its next request.
  createEffect(() => {
    const info = context.data.session.get(props.sessionID() ?? "");
    const id = context.ui.model.current()?.modelID ?? info?.model?.id ?? "";
    if (!id || id === announced) return;
    announced = id;
    const locked = lockedIds(parseState(stateText(LOCK_FILE)) ?? {});
    if (!locked.has(id)) return;
    const target = cheaperOf(creditRows(context.data.location.model.list(info?.location)), locked, id);
    context.ui.toast.show({
      message: target ? `${id} is locked; requests use ${target.name}.` : `${id} is locked; no cheaper model is unlocked.`,
      variant: "warning"
    });
  });

  // Percent of each window's ban threshold used, coloured by how much room is
  // left: green with plenty, amber as it fills, red at the cap. The "crd" label
  // and the "/" separators keep the footer's muted colour.
  const segments = () => {
    const credit = data()?.credit;
    if (!credit) return [{
      text: "crd --",
      color: context.theme.text.muted
    }];
    return WINDOWS.flatMap(([key], index) => {
      const ratio = Math.max(0, credit[key]) / CAPS[key];
      return [{
        text: index === 0 ? "crd " : "/",
        color: context.theme.text.muted
      }, {
        text: `${Math.round(ratio * 100)}%`,
        color: leftColor(1 - ratio)
      }];
    });
  };
  return (() => {
    var _el$ = _$createElement("text");
    _$insert(_el$, _$createComponent(For, {
      get each() {
        return segments();
      },
      children: segment => (() => {
        var _el$2 = _$createElement("span");
        _$insert(_el$2, () => segment.text);
        _$effect(_$p => _$setProp(_el$2, "style", {
          fg: segment.color
        }, _$p));
        return _el$2;
      })()
    }));
    _$effect(_$p => _$setProp(_el$, "fg", context.theme.text.muted, _$p));
    return _el$;
  })();
}

// The slot hands `render` a new sessionID on every switch, so it arrives as an
// accessor and is read where it is tracked.
function CreditPanel(props) {
  const context = usePlugin();
  const data = useUsage();
  const [clock, setClock] = createSignal(Date.now());
  const [lockText, setLockText] = createSignal(stateText(LOCK_FILE));
  const [guardText, setGuardText] = createSignal(stateText(GUARD_FILE));
  // Which clickable row the pointer is over, so it can light up as a whole.
  const [hoverLock, setHoverLock] = createSignal(false);
  const [hoverRefresh, setHoverRefresh] = createSignal(false);
  const [hoverAdjust, setHoverAdjust] = createSignal(null);
  const [hoverModel, setHoverModel] = createSignal(null);
  onMount(() => {
    const tick = setInterval(() => {
      setClock(Date.now());
      const lock = stateText(LOCK_FILE);
      if (lock !== lockText()) setLockText(lock);
      const guard = stateText(GUARD_FILE);
      if (guard !== guardText()) setGuardText(guard);
    }, 1000);
    onCleanup(() => clearInterval(tick));
  });
  const countdown = () => {
    const left = Math.max(0, REFRESH_MS - (clock() - attemptedAt));
    const minutes = Math.floor(left / 60_000);
    const seconds = Math.floor(left % 60_000 / 1000);
    return `${minutes}:${String(seconds).padStart(2, "0")}`;
  };
  const margin = () => typeof context.options.margin === "number" ? context.options.margin : MARGIN;
  const rows = () => {
    const credit = data()?.credit;
    return WINDOWS.map(([key,, name]) => {
      const used = credit?.[key];
      // Percent of the window's ban threshold still free; undefined until the
      // gateway has answered.
      const left = used === undefined ? undefined : Math.max(0, Math.min(1, (CAPS[key] - used) / CAPS[key]));
      return {
        name,
        value: used === undefined ? "--" : shortText(used),
        cap: String(CAPS[key]),
        near: (used ?? 0) >= CAPS[key] - margin(),
        pct: left === undefined ? "--% left" : `${Math.round(left * 100)}% left`,
        color: left === undefined ? context.theme.text.muted : leftColor(left)
      };
    });
  };

  // Whose usage the session line counts. It follows OpenCode's own session
  // cost(): a root session counts its sub-agents, a sub-agent only itself.
  const family = createMemo(() => {
    const sessions = context.data.session;
    const sessionID = props.sessionID();
    const info = sessions.get(sessionID);
    if (!info) return [];
    return [...new Set([sessionID, ...(info.parentID ? [] : sessions.family(sessionID))])];
  });

  // Undefined until the gateway has answered, and without a session to show.
  const session = createMemo(() => {
    const rates = data()?.rates;
    const ids = family();
    if (!rates || ids.length === 0) return undefined;
    const sessions = context.data.session;
    return priceSession(rates, familyParts(ids, id => sessions.get(id), id => sessions.message.list(id)));
  });

  // "--" until the gateway has answered, or when none of the session's models
  // has a known price; "+" when some of its tokens do.
  const sessionText = () => {
    const current = session();
    if (!current || current.unpriced && current.credit === 0) return "--";
    return shortText(current.credit) + (current.unpriced ? "+" : "");
  };

  // A single-model session needs no breakdown.
  const breakdown = () => {
    const models = session()?.models ?? [];
    return models.length > 1 ? models : [];
  };
  const lock = createMemo(() => parseState(lockText()) ?? {});
  const unlockLeft = () => Math.max(0, (lock().unlockUntil ?? 0) - clock());

  // What the server counts as past the margin, from its own reading; the
  // panel's numbers stand in until the server has written one.
  const auto = () => {
    const state = parseState(guardText());
    if (state) return state.locked ? state.reason ?? "locked" : undefined;
    const credit = data()?.credit;
    if (!credit) return undefined;
    const near = WINDOWS.filter(([key]) => credit[key] >= CAPS[key] - margin());
    return near.length === 0 ? undefined : near.map(([key, name]) => `${name} ${shortText(credit[key])}/${CAPS[key]}`).join(", ");
  };

  // The guard is shut when a lock is in force and no temporary unlock is
  // running; the title and the icon both turn red then.
  const shut = () => unlockLeft() <= 0 && Boolean(lock().locked || auto());
  const lockShow = () => {
    const left = unlockLeft();
    if (left > 0) {
      const label = `${Math.floor(left / 60_000)}:${String(Math.floor(left % 60_000 / 1000)).padStart(2, "0")}`;
      return {
        icon: "🔓",
        suffix: ` (${label})`,
        color: context.theme.text.feedback.success.base
      };
    }
    if (shut()) return {
      icon: "🔒",
      suffix: "",
      color: context.theme.text.feedback.error.base
    };
    return {
      icon: "🔓",
      suffix: "",
      color: context.theme.text.muted
    };
  };

  // A temporary unlock ends on the next click; a lock the person set is
  // cleared; an automatic one is lent time; otherwise the lock is set.
  const toggleLock = () => {
    const state = parseState(stateText(LOCK_FILE)) ?? {};
    const now = Date.now();
    if ((state.unlockUntil ?? 0) > now) state.unlockUntil = 0;else if (state.locked) state.locked = false;else if (auto()) state.unlockUntil = now + UNLOCK_MS;else state.locked = true;
    setLockText(saveLock(state));
  };

  // The + and - beside a running temporary unlock move it by one step; taking
  // it to the present or past ends the unlock.
  const extendUnlock = delta => {
    const state = parseState(stateText(LOCK_FILE)) ?? {};
    const now = Date.now();
    const until = state.unlockUntil ?? 0;
    if (until <= now) return;
    const next = until + delta;
    state.unlockUntil = next > now ? next : 0;
    setLockText(saveLock(state));
  };

  // Lock rows carry the model's average time to first token over the last
  // hour, or the last day when the hour has no samples; "-" only when both
  // are empty. A locked row says which cheaper model serves it instead.
  const modelRows = () => {
    const info = context.data.session.get(props.sessionID());
    const rows = creditRows(context.data.location.model.list(info?.location));
    const ttft = new Map((data()?.ttft ?? []).map(row => [row.model, row.ms]));
    return rows.map(row => {
      const ms = ttft.get(row.id) ?? ttft.get(row.modelID) ?? ttft.get(row.modelID.replace(/^.*\//, ""));
      // The picker carries the credit as text, so reformat it here with the
      // same two decimals as every other credit on the panel.
      const credit = row.credit === undefined ? "--" : Number(row.credit).toFixed(2);
      return {
        ...row,
        credit,
        ttft: ms === undefined ? "-" : duration(ms)
      };
    });
  };
  const lockedModels = createMemo(() => lockedIds(lock()));

  // Rows that locked models fall back to carry a *: with every locked model
  // going one price tier down, several can share one target.
  const fallbackIds = createMemo(() => {
    const locked = lockedModels();
    const rows = modelRows();
    const ids = new Set();
    for (const row of rows) {
      if (!locked.has(row.id)) continue;
      const target = cheaperOf(rows, locked, row.id);
      if (target) ids.add(target.id);
    }
    return ids;
  });
  const toggleModel = id => {
    const state = parseState(stateText(LOCK_FILE)) ?? {};
    const models = {
      ...(state.models ?? {})
    };
    if (models[id]) delete models[id];else models[id] = true;
    state.models = models;
    setLockText(saveLock(state));
  };

  // The fill a clickable row takes while the pointer is over it.
  const hoverFill = on => on ? context.theme.background.raised.max : undefined;
  return (() => {
    var _el$3 = _$createElement("box"),
      _el$4 = _$createElement("box"),
      _el$5 = _$createElement("box"),
      _el$6 = _$createElement("text"),
      _el$8 = _$createElement("box"),
      _el$9 = _$createElement("text"),
      _el$15 = _$createElement("box"),
      _el$16 = _$createElement("text"),
      _el$23 = _$createElement("text"),
      _el$25 = _$createElement("text");
    _$insertNode(_el$3, _el$4);
    _$insertNode(_el$3, _el$23);
    _$insertNode(_el$3, _el$25);
    _$setProp(_el$3, "flexDirection", "column");
    _$setProp(_el$3, "gap", 0);
    _$insertNode(_el$4, _el$5);
    _$insertNode(_el$4, _el$15);
    _$setProp(_el$4, "flexDirection", "row");
    _$setProp(_el$4, "justifyContent", "space-between");
    _$insertNode(_el$5, _el$6);
    _$insertNode(_el$5, _el$8);
    _$setProp(_el$5, "flexDirection", "row");
    _$insertNode(_el$6, _$createTextNode(`Volcengine credit`));
    _$setProp(_el$6, "selectable", false);
    _$insertNode(_el$8, _el$9);
    _$setProp(_el$8, "id", "guard-lock");
    _$setProp(_el$8, "flexDirection", "row");
    _$setProp(_el$8, "paddingX", 1);
    _$setProp(_el$8, "onMouseOver", () => setHoverLock(true));
    _$setProp(_el$8, "onMouseOut", () => setHoverLock(false));
    _$setProp(_el$8, "onMouseUp", () => toggleLock());
    _$setProp(_el$9, "selectable", false);
    _$insert(_el$9, () => lockShow().icon);
    _$insert(_el$5, _$createComponent(Show, {
      get when() {
        return lockShow().suffix;
      },
      get children() {
        var _el$0 = _$createElement("text");
        _$insert(_el$0, () => lockShow().suffix);
        _$effect(_$p => _$setProp(_el$0, "fg", lockShow().color, _$p));
        return _el$0;
      }
    }), null);
    _$insert(_el$5, _$createComponent(Show, {
      get when() {
        return unlockLeft() > 0;
      },
      get children() {
        return [(() => {
          var _el$1 = _$createElement("box"),
            _el$10 = _$createElement("text");
          _$insertNode(_el$1, _el$10);
          _$setProp(_el$1, "id", "unlock-plus");
          _$setProp(_el$1, "flexDirection", "row");
          _$setProp(_el$1, "paddingX", 1);
          _$setProp(_el$1, "onMouseOver", () => setHoverAdjust("plus"));
          _$setProp(_el$1, "onMouseOut", () => setHoverAdjust(null));
          _$setProp(_el$1, "onMouseUp", () => extendUnlock(UNLOCK_MS));
          _$insertNode(_el$10, _$createTextNode(`+`));
          _$setProp(_el$10, "selectable", false);
          _$effect(_p$ => {
            var _v$ = hoverFill(hoverAdjust() === "plus"),
              _v$2 = context.theme.text.muted;
            _v$ !== _p$.e && (_p$.e = _$setProp(_el$1, "backgroundColor", _v$, _p$.e));
            _v$2 !== _p$.t && (_p$.t = _$setProp(_el$10, "fg", _v$2, _p$.t));
            return _p$;
          }, {
            e: undefined,
            t: undefined
          });
          return _el$1;
        })(), (() => {
          var _el$12 = _$createElement("box"),
            _el$13 = _$createElement("text");
          _$insertNode(_el$12, _el$13);
          _$setProp(_el$12, "id", "unlock-minus");
          _$setProp(_el$12, "flexDirection", "row");
          _$setProp(_el$12, "paddingX", 1);
          _$setProp(_el$12, "onMouseOver", () => setHoverAdjust("minus"));
          _$setProp(_el$12, "onMouseOut", () => setHoverAdjust(null));
          _$setProp(_el$12, "onMouseUp", () => extendUnlock(-UNLOCK_MS));
          _$insertNode(_el$13, _$createTextNode(`-`));
          _$setProp(_el$13, "selectable", false);
          _$effect(_p$ => {
            var _v$3 = hoverFill(hoverAdjust() === "minus"),
              _v$4 = context.theme.text.muted;
            _v$3 !== _p$.e && (_p$.e = _$setProp(_el$12, "backgroundColor", _v$3, _p$.e));
            _v$4 !== _p$.t && (_p$.t = _$setProp(_el$13, "fg", _v$4, _p$.t));
            return _p$;
          }, {
            e: undefined,
            t: undefined
          });
          return _el$12;
        })()];
      }
    }), null);
    _$insertNode(_el$15, _el$16);
    _$setProp(_el$15, "id", "credit-refresh");
    _$setProp(_el$15, "flexDirection", "row");
    _$setProp(_el$15, "onMouseOver", () => setHoverRefresh(true));
    _$setProp(_el$15, "onMouseOut", () => setHoverRefresh(false));
    _$setProp(_el$15, "onMouseUp", () => void refresh());
    _$setProp(_el$16, "selectable", false);
    _$insert(_el$16, countdown);
    _$insert(_el$3, () => rows().map(row => (() => {
      var _el$27 = _$createElement("box"),
        _el$28 = _$createElement("text"),
        _el$29 = _$createElement("text");
      _$insertNode(_el$27, _el$28);
      _$insertNode(_el$27, _el$29);
      _$setProp(_el$27, "flexDirection", "row");
      _$setProp(_el$27, "justifyContent", "space-between");
      _$insert(_el$28, () => `${row.name.padEnd(8)}${row.value}/${row.cap}`);
      _$insert(_el$29, () => row.pct);
      _$effect(_p$ => {
        var _v$12 = row.near ? context.theme.text.feedback.error.base : context.theme.text.muted,
          _v$13 = row.color;
        _v$12 !== _p$.e && (_p$.e = _$setProp(_el$28, "fg", _v$12, _p$.e));
        _v$13 !== _p$.t && (_p$.t = _$setProp(_el$29, "fg", _v$13, _p$.t));
        return _p$;
      }, {
        e: undefined,
        t: undefined
      });
      return _el$27;
    })()), _el$23);
    _$insert(_el$3, _$createComponent(Show, {
      get when() {
        return session();
      },
      get children() {
        return [(() => {
          var _el$17 = _$createElement("text");
          _$insertNode(_el$17, _$createTextNode(` `));
          _$effect(_$p => _$setProp(_el$17, "fg", context.theme.text.muted, _$p));
          return _el$17;
        })(), (() => {
          var _el$19 = _$createElement("box"),
            _el$20 = _$createElement("text"),
            _el$22 = _$createElement("text");
          _$insertNode(_el$19, _el$20);
          _$insertNode(_el$19, _el$22);
          _$setProp(_el$19, "flexDirection", "row");
          _$insertNode(_el$20, _$createTextNode(`session `));
          _$insert(_el$22, sessionText);
          _$effect(_p$ => {
            var _v$5 = context.theme.text.muted,
              _v$6 = context.theme.text.base;
            _v$5 !== _p$.e && (_p$.e = _$setProp(_el$20, "fg", _v$5, _p$.e));
            _v$6 !== _p$.t && (_p$.t = _$setProp(_el$22, "fg", _v$6, _p$.t));
            return _p$;
          }, {
            e: undefined,
            t: undefined
          });
          return _el$19;
        })(), _$createComponent(For, {
          get each() {
            return breakdown();
          },
          children: part => (() => {
            var _el$30 = _$createElement("text");
            _$insert(_el$30, () => `  ${part.model.padEnd(20)}${part.known ? shortText(part.credit) : "--"}`);
            _$effect(_$p => _$setProp(_el$30, "fg", context.theme.text.muted, _$p));
            return _el$30;
          })()
        })];
      }
    }), _el$23);
    _$insertNode(_el$23, _$createTextNode(` `));
    _$insertNode(_el$25, _$createTextNode(`    Models                 Crd TTFT`));
    _$insert(_el$3, _$createComponent(For, {
      get each() {
        return modelRows();
      },
      children: model => (() => {
        var _el$31 = _$createElement("box"),
          _el$32 = _$createElement("box"),
          _el$33 = _$createElement("text"),
          _el$34 = _$createElement("text");
        _$insertNode(_el$31, _el$32);
        _$insertNode(_el$31, _el$34);
        _$setProp(_el$31, "flexDirection", "row");
        _$insertNode(_el$32, _el$33);
        _$setProp(_el$32, "flexDirection", "row");
        _$setProp(_el$32, "paddingX", 1);
        _$setProp(_el$32, "onMouseOver", () => setHoverModel(model.id));
        _$setProp(_el$32, "onMouseOut", () => setHoverModel(null));
        _$setProp(_el$32, "onMouseUp", () => toggleModel(model.id));
        _$setProp(_el$33, "selectable", false);
        _$insert(_el$33, () => lockedModels().has(model.id) ? "🔒" : "🔓");
        _$insert(_el$34, () => `${model.name.padEnd(20)}${fallbackIds().has(model.id) ? "*" : " "}${(model.credit ?? "--").padStart(5)} ${model.ttft}`);
        _$effect(_p$ => {
          var _v$14 = `model-lock-${model.id}`,
            _v$15 = hoverFill(hoverModel() === model.id),
            _v$16 = lockedModels().has(model.id) ? context.theme.text.feedback.error.base : context.theme.text.muted,
            _v$17 = lockedModels().has(model.id) ? context.theme.text.feedback.error.base : context.theme.text.muted;
          _v$14 !== _p$.e && (_p$.e = _$setProp(_el$32, "id", _v$14, _p$.e));
          _v$15 !== _p$.t && (_p$.t = _$setProp(_el$32, "backgroundColor", _v$15, _p$.t));
          _v$16 !== _p$.a && (_p$.a = _$setProp(_el$33, "fg", _v$16, _p$.a));
          _v$17 !== _p$.o && (_p$.o = _$setProp(_el$34, "fg", _v$17, _p$.o));
          return _p$;
        }, {
          e: undefined,
          t: undefined,
          a: undefined,
          o: undefined
        });
        return _el$31;
      })()
    }), null);
    _$effect(_p$ => {
      var _v$7 = shut() ? context.theme.text.feedback.error.base : context.theme.text.base,
        _v$8 = hoverFill(hoverLock()),
        _v$9 = lockShow().color,
        _v$0 = hoverFill(hoverRefresh()),
        _v$1 = context.theme.text.muted,
        _v$10 = context.theme.text.muted,
        _v$11 = context.theme.text.muted;
      _v$7 !== _p$.e && (_p$.e = _$setProp(_el$6, "fg", _v$7, _p$.e));
      _v$8 !== _p$.t && (_p$.t = _$setProp(_el$8, "backgroundColor", _v$8, _p$.t));
      _v$9 !== _p$.a && (_p$.a = _$setProp(_el$9, "fg", _v$9, _p$.a));
      _v$0 !== _p$.o && (_p$.o = _$setProp(_el$15, "backgroundColor", _v$0, _p$.o));
      _v$1 !== _p$.i && (_p$.i = _$setProp(_el$16, "fg", _v$1, _p$.i));
      _v$10 !== _p$.n && (_p$.n = _$setProp(_el$23, "fg", _v$10, _p$.n));
      _v$11 !== _p$.s && (_p$.s = _$setProp(_el$25, "fg", _v$11, _p$.s));
      return _p$;
    }, {
      e: undefined,
      t: undefined,
      a: undefined,
      o: undefined,
      i: undefined,
      n: undefined,
      s: undefined
    });
    return _el$3;
  })();
}
export default Plugin.define({
  id: "volc-credit",
  setup(context) {
    const bar = context.ui.slot({
      append: "prompt.footer.status",
      render: input => _$createComponent(CreditBar, {
        sessionID: () => input.sessionID
      })
    });
    const panel = context.ui.slot({
      append: "sidebar.content",
      render: input => _$createComponent(CreditPanel, {
        sessionID: () => input.sessionID
      })
    });
    return () => {
      bar();
      panel();
    };
  }
});