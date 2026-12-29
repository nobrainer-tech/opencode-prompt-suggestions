// OpenCode Desktop GUI plugin (Psychoscript, contract 1.23).
// Entry is loaded as CommonJS: `require("@opencode/plugin")` and `module.exports`. The `ui` helpers come from `@opencode/ui`.

const plugin: any = require("@opencode/plugin")

declare function require(id: string): any
const ui: UiLibrary = require("@opencode/ui")

import { initialState, suggestion, transition, type Effect, type Event, type State } from "./machine"
import { instructions } from "./prompt"
import { sanitize } from "./sanitize"

const Settings = { enabled: false, decided: false }
const noUsage = { requests: 0, shown: 0, used: 0, tokens: 0, cost: 0 }
const Usage = noUsage
const Asked = { turns: [] as string[] }
const ASKED_LIMIT = 500

type Usage = typeof noUsage
type Settings = typeof Settings
type Asked = { turns: string[] }

/** The latest finished assistant turn of the routed session, when the session is ready for a suggestion. */
const latestTurn = async (server: ServerService, session: Session, enc: (s: string) => string) => {
  if (session.parentId || session.status !== "idle") return undefined
  const id = enc(session.id)
  const [messages, permission, form] = await Promise.all([
    server.RequestAsync<any>("GET", `/api/session/${id}/message?order=desc&limit=6`, undefined, {
      server: session.serverId,
    }),
    server.RequestAsync<any>("GET", `/api/session/${id}/permission`, undefined, { server: session.serverId }),
    server.RequestAsync<any>("GET", `/api/session/${id}/form`, undefined, { server: session.serverId }),
  ])
  if (!messages.ok || !permission.ok || !form.ok) return undefined
  // The session is waiting on the user for something else.
  if ((permission.json?.data?.length ?? 0) > 0 || (form.json?.data?.length ?? 0) > 0) return undefined
  const list: any[] = messages.json?.data ?? []
  const last = list.find(
    (item) => item.type === "assistant" || item.type === "user" || item.type === "synthetic" || item.type === "shell",
  )
  // Only a turn that ended normally: not mid tool loop, not cut off, failed or filtered.
  if (last?.type !== "assistant" || !last.time?.completed || last.finish !== "stop" || last.error) return undefined
  return String(last.id)
}

// A session key is `<server>\n<session>`, so a turn's id joins its parts as JSON, never with a separator.
const turnID = (key: string, turn: string) => JSON.stringify([key, turn])
const parseTurnID = (id: string): { key: string; turn: string } => {
  const [key, turn] = JSON.parse(id)
  return { key, turn }
}
const sessionKey = (session: { serverId?: string; id: string }) => `${session.serverId ?? "local"}\n${session.id}`

module.exports = plugin.defineWindow((ctx: WindowContext) => {
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const Composer = ctx.GetService("Composer")
  const Store = ctx.GetService("Store")
  const Commands = ctx.GetService("Commands")
  const I18n = ctx.GetService("I18n")
  const Toast = ctx.GetService("Toast")

  const settings = Store.Value<Settings>("settings", Settings)
  const usage = Store.Value<Usage>("usage", noUsage)
  const asked = Store.Value<Asked>("asked", Asked)

  // Cached view of the routed session, its latest finished turn, and the composer. Render callbacks are
  // synchronous and read these; the signal tells the host when to ask again.
  const view = ctx.CreateSignal()
  const refresh = ctx.CreateSignal()
  let settingsPage: Contribution | undefined
  const signalSettings = () => {
    refresh.Fire()
    settingsPage?.Refresh()
  }
  const pill = ctx.AddComposerPill({
    id: "suggestion",
    order: 10,
    show: () => {
      void view.Version()
      const shown = visible()
      if (shown) {
        return {
          label: shown.text,
          icon: "spark",
          title: [shown.text, I18n.T("pill.title"), hint()].filter(Boolean).join("\n"),
          run: () => dispatch({ type: "used", key: shown.key }),
        }
      }
      if (!offer()) return undefined
      return {
        label: I18n.T("offer.label"),
        icon: "spark",
        title: I18n.T("offer.title"),
        rows: [
          { id: "on", label: I18n.T("offer.on"), detail: I18n.T("offer.on.detail"), run: () => setEnabled(true) },
          { id: "off", label: I18n.T("offer.off"), run: () => setEnabled(false) },
        ],
      }
    },
  })

  const refreshPill = () => {
    view.Fire()
    pill.Refresh()
  }

  let state: State = initialState(settings.Get().enabled)
  const inFlight = new Map<number, { abort: () => void }>()
  let disposed = false
  let lastFailureToastAt = 0

  const setState = (next: State) => {
    state = next
    refreshPill()
  }

  // --- routed session + latest turn ---------------------------------------------------------------

  type Target = { key: string; session: Session; turn?: string }

  let target: Target | undefined
  let focusToken = 0

  const composerText = () => Composer.Text()
  const promptMode = () => Composer.Quotable()
  const composerEmpty = () => !composerText().trim()

  const attentive = () => visibleWindow && focusedWindow
  let visibleWindow = true
  let focusedWindow = true

  ctx.GetService("App").VisibilityChanged.Connect((v: boolean) => {
    visibleWindow = v
    evaluate()
  })
  ctx.FocusChanged.Connect((f: boolean) => {
    focusedWindow = f
    evaluate()
  })

  const routed = (): Session | null | undefined => Sessions.Routed()

  const refreshTarget = async () => {
    const session = routed()
    if (!session) {
      target = undefined
      evaluate()
      return
    }
    const key = sessionKey(session)
    const token = ++focusToken
    const turn = await latestTurn(Server, session, (s) => Server.EncodeUri(s))
    if (token !== focusToken || disposed) return
    const current = routed()
    if (!current || sessionKey(current) !== key) return
    const changed = target?.key !== key || target?.turn !== turn
    target = { key, session, turn }
    if (!changed) return
    if (!session.parentId && turn && attentive() && state.enabled && promptMode() && composerEmpty()) {
      // The moment a fallback request is already running for the same turn, nothing new is started.
      dispatch({ type: "turn.eligible", key, turn, asked: asked.Get().turns.includes(turnID(key, turn)) })
    }
    if (!turn || session.parentId) dispatch({ type: "turn.ineligible", key })
    if (turn && composerText().trim()) dispatch({ type: "typed", key, turn })
    refreshPill()
  }

  const evaluate = () => {
    const t = target
    if (!t) {
      refreshPill()
      return
    }
    if (t.turn && attentive() && state.enabled && promptMode() && composerEmpty()) {
      dispatch({ type: "turn.eligible", key: t.key, turn: t.turn, asked: asked.Get().turns.includes(turnID(t.key, t.turn)) })
    } else if (t.turn) {
      // Nothing to drop for an ineligible turn that is not requesting.
      const entry = state.entries[t.key]
      if (entry?.status === "requesting" && entry.turn === t.turn) dispatch({ type: "turn.ineligible", key: t.key })
    }
    refreshPill()
  }

  Sessions.RoutedChanged.Connect(() => {
    void refreshTarget()
  })
  Sessions.Changed?.Connect?.(() => {
    const keep = new Set((Sessions.List?.() ?? []).map((s) => s.id))
    if (keep.size > 0) dispatch({ type: "sessions.pruned", keep })
    void refreshTarget()
  })
  Server.OnEvent("session.updated", { allServers: true }).Connect(() => {
    void refreshTarget()
  })
  Server.OnEvent("session.idle", { allServers: true }).Connect(() => {
    void refreshTarget()
  })
  Server.OnEvent("message.updated", { allServers: true }).Connect(() => {
    void refreshTarget()
  })
  Server.OnEvent("message.created", { allServers: true }).Connect(() => {
    void refreshTarget()
  })
  Composer.TextChanged.Connect(() => {
    const t = target
    if (t?.turn && composerText().trim()) dispatch({ type: "typed", key: t.key, turn: t.turn })
    refreshPill()
  })
  Composer.FocusChanged.Connect(() => {
    refreshPill()
  })
  if (settings.Changed?.Connect) {
    settings.Changed.Connect(() => {
      const enabled = settings.Get().enabled
      if (enabled !== state.enabled) {
        dispatch({ type: "enabled.changed", enabled })
        evaluate()
      }
    })
  }

  const visible = (): { key: string; text: string } | undefined => {
    const t = target
    if (!t?.turn) return undefined
    if (composerText().trim() || !promptMode()) return undefined
    const text = suggestion(state, t.key, t.turn)
    return text ? { key: t.key, text } : undefined
  }

  const offer = (): boolean => {
    const t = target
    if (!t?.turn || t.session.parentId) return false
    const s = settings.Get()
    if (s.enabled || s.decided) return false
    return composerEmpty() && promptMode()
  }

  // --- transitions and effects -------------------------------------------------------------------

  const dispatch = (event: Event) => {
    if (disposed) return
    const result = transition(state, event)
    const effects = result.effects
    state = result.state
    for (const effect of effects) run(effect)
    refreshPill()
  }

  const run = (effect: Effect) => {
    if (effect.type === "abort") {
      inFlight.get(effect.attempt)?.abort()
      inFlight.delete(effect.attempt)
      return
    }
    if (effect.type === "usage") {
      const u = usage.Get()
      usage.Set({
        ...u,
        tokens: u.tokens + effect.tokens,
        cost: u.cost + effect.cost,
        shown: u.shown + (effect.shown ? 1 : 0),
      })
      signalSettings()
      return
    }
    if (effect.type === "insert") {
      const t = target
      const session = routed()
      // Checked again at the last moment, and inserted rather than set: a draft that loads or is typed meanwhile is
      // kept, never replaced.
      if (!t || !session || sessionKey(session) !== effect.key || composerText().trim()) return
      Composer.InsertText(effect.text)
      Composer.Focus()
      const u = usage.Get()
      usage.Set({ ...u, used: u.used + 1 })
      signalSettings()
      return
    }
    if (effect.type === "generate") void generate(effect)
  }

  const generate = async (effect: Extract<Effect, { type: "generate" }>) => {
    const t = target
    if (!t || t.key !== effect.key || t.session.parentId) return
    const session = t.session
    const id = turnID(effect.key, effect.turn)

    // Claimed and counted before the request leaves: an aborted request may still be billed.
    const a = asked.Get()
    asked.Set({ turns: [...a.turns.filter((item) => item !== id), id].slice(-ASKED_LIMIT) })
    const u = usage.Get()
    usage.Set({ ...u, requests: u.requests + 1 })
    signalSettings()

    let cancelled = false
    const controller = { abort: () => { cancelled = true } }
    inFlight.set(effect.attempt, controller)

    const reply = await Server.RequestAsync<any>(
      "POST",
      `/api/session/${Server.EncodeUri(session.id)}/generate`,
      { prompt: instructions },
      { server: session.serverId },
    ).catch(() => ({ ok: false, status: 0, text: "", error: "request failed" }) as any)

    inFlight.delete(effect.attempt)
    if (disposed) return
    if (cancelled || !reply.ok || !reply.json?.data) {
      const message = reply.ok ? (reply.error ?? "failed") : (reply.error ?? reply.text ?? `HTTP ${reply.status}`)
      const nowMs = Date.now()
      if (!cancelled && message && nowMs - lastFailureToastAt > 60_000) {
        lastFailureToastAt = nowMs
        Toast.Error(I18n.T("toast.failed", { message: String(message).slice(0, 160) }))
      }
      dispatch({ type: "generate.failed", key: effect.key, attempt: effect.attempt })
      return
    }
    const data = reply.json.data
    const tokens = (data.tokens?.input ?? 0) + (data.tokens?.output ?? 0) + (data.tokens?.reasoning ?? 0)
    const now = target
    const current = !!now && now.key === effect.key && now.turn === effect.turn && !composerText().trim()
    dispatch({
      type: "generate.succeeded",
      key: effect.key,
      attempt: effect.attempt,
      text: sanitize(String(data.text ?? "")),
      cost: Number(data.cost ?? 0),
      tokens,
      current,
    })
  }

  const setEnabled = (enabled: boolean) => {
    settings.Set({ enabled, decided: true })
    if (enabled !== state.enabled) dispatch({ type: "enabled.changed", enabled })
    evaluate()
    signalSettings()
    toggleCommand?.Refresh()
  }

  // --- shortcuts, commands -----------------------------------------------------------------------

  // The effective keybind as the user bound it, or nothing when a command is unbound.
  const shortcut = (command: string): string | undefined =>
    Commands.Keybind(`${ctx.id}.${command}`) ?? undefined

  const hint = (): string => {
    const use = shortcut("use")
    const dismiss = shortcut("dismiss")
    return [use && I18n.T("pill.use", { key: use }), dismiss && I18n.T("pill.dismiss", { key: dismiss })]
      .filter(Boolean)
      .join(" ")
  }

  // The host asks command accessors when it lists commands or matches a key, and again when something
  // they read changes: reading the stores and routed session here keeps this state fresh.
  const canUse = () => {
    void settings.Get()
    void usage.Get()
    void asked.Get()
    if (!Sessions.Routed() || !Composer.Active() || !Composer.Quotable()) return false
    return !!visible()
  }

  ctx.AddCommand({
    id: "use",
    title: I18n.T("command.use"),
    section: "prompt",
    bind: "tab",
    editable: true,
    enabled: canUse,
    run: () => {
      // Tab keeps its usual job unless the empty, focused prompt is showing a suggestion.
      if (!Composer.Focused() || composerText().trim() || !visible()) return false
      dispatch({ type: "used", key: target!.key })
    },
  })
  ctx.AddCommand({
    id: "dismiss",
    title: I18n.T("command.dismiss"),
    section: "prompt",
    bind: "escape",
    editable: true,
    enabled: canUse,
    run: () => {
      // Esc outside the prompt, or with nothing shown, keeps its usual job.
      if (!Composer.Focused() || !visible()) return false
      dispatch({ type: "dismissed", key: target!.key })
    },
  })
  let toggleCommand: Contribution | undefined = undefined

  toggleCommand = ctx.AddCommand({
    id: "toggle",
    get title() {
      return settings.Get().enabled ? I18n.T("command.toggle.off") : I18n.T("command.toggle.on")
    },
    section: "prompt",
    keywords: "suggestion autocomplete next prompt",
    enabled: () => true,
    run: () => {
      setEnabled(!settings.Get().enabled)
      return true
    },
  })

  // --- settings page -----------------------------------------------------------------------------

  const money = (value: number) => {
    try {
      return new Intl.NumberFormat(I18n.Locale().tag, {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 4,
      }).format(value)
    } catch {
      return `$${value.toFixed(4)}`
    }
  }
  const count = (value: number) => {
    try {
      return new Intl.NumberFormat(I18n.Locale().tag).format(value)
    } catch {
      return String(value)
    }
  }

  settingsPage = ctx.AddSettingsPage({
    id: "prompt-suggestions",
    title: I18n.T("settings.title"),
    description: I18n.T("settings.description"),
    icon: "spark",
    entries: [
      { id: "enabled", title: I18n.T("settings.enabled"), keywords: "suggestion autocomplete next prompt tab" },
      { id: "usage", title: I18n.T("settings.usage"), keywords: "cost tokens" },
    ],
    render: (v: View) => {
      void refresh.Version()
      const stats = usage.Get()
      return ui.col({ w: "full", pad: 24, gap: 16, fill: "bg-base" }, [
        ui.settingsList({}, [
          ui.settingsRow(
            { id: "enabled", title: I18n.T("settings.enabled"), description: I18n.T("settings.enabled.description") },
            ui.switch({
              key: "prompt-suggestions-enabled",
              checked: settings.Get().enabled,
              label: I18n.T("settings.enabled"),
              onChange: v.Handler((e: UiEvent) => setEnabled(!!e.checked)),
            }),
          ),
        ]),
        ui.settingsList({ title: I18n.T("settings.usage") }, [
          ui.settingsRow({ id: "usage-requests", title: I18n.T("settings.usage.requests") }, ui.text(count(stats.requests), { size: 13, tabular: true })),
          ui.settingsRow({ id: "usage-shown", title: I18n.T("settings.usage.shown") }, ui.text(count(stats.shown), { size: 13, tabular: true })),
          ui.settingsRow({ id: "usage-used", title: I18n.T("settings.usage.used") }, ui.text(count(stats.used), { size: 13, tabular: true })),
          ui.settingsRow({ id: "usage-tokens", title: I18n.T("settings.usage.tokens") }, ui.text(count(stats.tokens), { size: 13, tabular: true })),
          ui.settingsRow({ id: "usage-cost", title: I18n.T("settings.usage.cost") }, ui.text(money(stats.cost), { size: 13, tabular: true })),
          ui.settingsRow(
            { key: "prompt-suggestions-reset", id: "usage-reset", title: "" },
            ui.button({
              key: "prompt-suggestions-reset-button",
              text: I18n.T("settings.usage.reset"),
              variant: "neutral",
              onPress: v.Handler(() => {
                usage.Set(noUsage)
                signalSettings()
              }),
            }),
          ),
        ]),
      ])
    },
  })

  // Initial read of the routed session, then watch for changes.
  void refreshTarget()
})
