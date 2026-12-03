import { Schema } from "effect"
import { batch, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { Command, ComposerPill, Plugin, SettingsPage, Store, createKeyed, type MountedSession } from "@opencode/plugin/gui"
import en from "./i18n/en"
import pl from "./i18n/pl"
import spark from "./icons/spark.svg?raw"
import { initialState, suggestion, transition, type Effect, type Event } from "./machine"
import { instructions } from "./prompt"
import { sanitize } from "./sanitize"

const Settings = Schema.Struct({
  enabled: Schema.Boolean,
  /** The user answered the in-place offer, either way; it is not shown again. */
  decided: Schema.Boolean,
})

const Usage = Schema.Struct({
  requests: Schema.Number,
  shown: Schema.Number,
  used: Schema.Number,
  tokens: Schema.Number,
  cost: Schema.Number,
})

const noUsage = { requests: 0, shown: 0, used: 0, tokens: 0, cost: 0 }

/** Turns already asked, as ids only, so no window and no reload pays twice for one turn. */
const Asked = Schema.Struct({ turns: Schema.Array(Schema.String) })
const ASKED_LIMIT = 500

const definition = Plugin.define({
  icons: { spark },
  stores: {
    settings: Store.global(Settings, { enabled: false, decided: false }),
    // Counts only: no prompt, suggestion or draft text is ever stored.
    usage: Store.global(Usage, noUsage),
    asked: Store.global(Asked, { turns: [] }),
  },
  i18n: { en, pl },
})

/** The latest finished assistant turn of the routed session, when the session is ready for a suggestion. */
interface Turn {
  readonly key: string
  readonly turn: string | undefined
}

const latestTurn = (session: MountedSession): string | undefined => {
  const data = session.server.data

  if (!session.id || data.session.get(session.id)?.parentID) return undefined

  if (data.session.status(session.id) !== "idle") return undefined
  const messages = data.session.message.list(session.id)
  const last = messages.findLast(
    (item) => item.type === "assistant" || item.type === "user" || item.type === "synthetic" || item.type === "shell",
  )

  // Only a turn that ended normally: not mid tool loop, not cut off, failed or filtered.
  if (last?.type !== "assistant" || !last.time.completed || last.finish !== "stop" || last.error) return undefined

  // The session is waiting on the user for something else. Each list is undefined until the session has had one.
  const waiting = [
    data.session.pending.list(session.id),
    data.session.permission.list(session.id),
    data.session.form.list(session.id),
  ].some((list) => (list?.length ?? 0) > 0)

  if (waiting) return undefined

  return last.id
}

// A session key is `<server>\n<session>`, so a turn's id joins its parts as JSON, never with a separator.
const turnID = (key: string, turn: string) => JSON.stringify([key, turn])

const parseTurnID = (id: string): { key: string; turn: string } => {
  const [key, turn] = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])))(id)

  return { key, turn }
}

export default Plugin.define({
  ...definition,
  setup(ctx) {
    const settings = ctx.stores.settings
    const usage = ctx.stores.usage
    const asked = ctx.stores.asked
    const [state, setState] = createSignal(initialState(settings.value.enabled))
    const inFlight = new Map<number, AbortController>()

    // Only the window the user is looking at asks, so two windows on one session never pay twice.
    const [attentive, setAttentive] = createSignal(document.visibilityState === "visible" && document.hasFocus())
    const watch = () => setAttentive(document.visibilityState === "visible" && document.hasFocus())

    window.addEventListener("focus", watch)
    window.addEventListener("blur", watch)
    document.addEventListener("visibilitychange", watch)
    onCleanup(() => {
      window.removeEventListener("focus", watch)
      window.removeEventListener("blur", watch)
      document.removeEventListener("visibilitychange", watch)
    })

    const routed = createMemo<Turn | undefined>(
      () => {
        const session = ctx.sessions.current()

        return session ? { key: session.key, turn: latestTurn(session) } : undefined
      },
      undefined,
      { equals: (a, b) => a?.key === b?.key && a?.turn === b?.turn },
    )

    const composerText = () => ctx.screen.current()?.composer.text() ?? ""
    // False in shell mode and in a subagent's session: the prompt is not a message to the agent there.
    const promptMode = () => ctx.screen.current()?.composer.quotable() ?? false

    const dispatch = (event: Event, session?: MountedSession) => {
      const previous = untrack(state)
      const result = transition(previous, event)

      batch(() => {
        if (result.state !== previous) setState(result.state)
        result.effects.forEach((effect) => run(effect, session))
      })
    }

    const run = (effect: Effect, session: MountedSession | undefined) => {
      if (effect.type === "abort") {
        inFlight.get(effect.attempt)?.abort()
        inFlight.delete(effect.attempt)

        return
      }

      if (effect.type === "usage") {
        usage.update((draft) => {
          draft.tokens += effect.tokens
          draft.cost += effect.cost

          if (effect.shown) draft.shown += 1

          return undefined
        })

        return
      }

      if (effect.type === "insert") {
        const composer = ctx.screen.current()?.composer

        // Checked again at the last moment, and inserted rather than set: a draft that loads or is typed meanwhile is
        // kept, never replaced.
        if (!composer || ctx.sessions.current()?.key !== effect.key || composer.text().trim()) return
        composer.insert(effect.text)
        composer.focus()
        usage.update((draft) => {
          draft.used += 1

          return undefined
        })

        return
      }

      if (session) generate(session, effect)
    }

    const generate = (session: MountedSession, effect: Extract<Effect, { type: "generate" }>) => {
      const controller = new AbortController()
      const id = turnID(effect.key, effect.turn)

      // Claimed and counted before the request leaves: an aborted request may still be billed.
      asked.update((draft) => {
        draft.turns = [...draft.turns.filter((item) => item !== id), id].slice(-ASKED_LIMIT)

        return undefined
      })
      usage.update((draft) => {
        draft.requests += 1

        return undefined
      })

      inFlight.set(effect.attempt, controller)
      session.server.client.session
        .generate(
          { sessionID: session.id, prompt: instructions },
          { signal: AbortSignal.any([ctx.signal, controller.signal]) },
        )
        .then(
          (reply) => {
            inFlight.delete(effect.attempt)

            if (ctx.signal.aborted) return
            const now = untrack(routed)
            const tokens = reply.tokens.input + reply.tokens.output + reply.tokens.reasoning

            dispatch({
              type: "generate.succeeded",
              key: effect.key,
              attempt: effect.attempt,
              text: sanitize(reply.text),
              cost: reply.cost,
              tokens,
              current: now?.key === effect.key && now.turn === effect.turn && !untrack(composerText).trim(),
            })
          },
          () => {
            inFlight.delete(effect.attempt)

            if (ctx.signal.aborted) return
            dispatch({ type: "generate.failed", key: effect.key, attempt: effect.attempt })
          },
        )
    }

    // Asks for the routed session's latest turn once it is idle, the composer is empty and this window has focus.
    createKeyed(
      () => {
        const target = routed()

        if (!target?.turn || !attentive() || !state().enabled || !promptMode()) return undefined

        return composerText().trim() ? undefined : turnID(target.key, target.turn)
      },
      (id) => {
        const session = untrack(() => ctx.sessions.current())
        const { key, turn } = parseTurnID(id)
        const before = untrack(() => asked.value.turns.includes(id))

        if (session?.key === key) dispatch({ type: "turn.eligible", key, turn, asked: before }, session)
      },
    )

    // A session that starts working again, or whose turn can no longer get a suggestion, drops its request.
    createKeyed(
      () => {
        const target = routed()

        return target && !target.turn ? target.key : undefined
      },
      (key) => dispatch({ type: "turn.ineligible", key }),
    )

    // Typing settles the turn: the user moved on, so the suggestion does not come back when the prompt is cleared.
    createKeyed(
      () => {
        const target = routed()

        return target?.turn && composerText().trim() ? turnID(target.key, target.turn) : undefined
      },
      (id) => dispatch({ type: "typed", ...parseTurnID(id) }),
    )

    createKeyed(
      () => String(settings.value.enabled),
      (enabled) => dispatch({ type: "enabled.changed", enabled: enabled === "true" }),
    )

    createKeyed(
      () => JSON.stringify(ctx.sessions.list().map((session) => session.key)),
      (keys) =>
        dispatch({
          type: "sessions.pruned",
          keep: new Set(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))(keys)),
        }),
    )

    onCleanup(() => dispatch({ type: "disposed" }))

    const visible = (session: MountedSession | undefined) => {
      if (!session) return undefined
      const target = routed()

      if (target?.key !== session.key || composerText().trim() || !promptMode()) return undefined

      return suggestion(state(), session.key, target.turn)
    }

    // The shortcuts as the user bound them, or nothing when a command is unbound.
    const shortcut = (command: string) => {
      const bind = ctx.keybinds.keybind(`${ctx.id}.${command}`)[0]

      return bind ? ctx.keybinds.keys(bind).join("") : undefined
    }

    const hint = () => {
      const use = shortcut("use")
      const dismiss = shortcut("dismiss")

      return [use && ctx.t("pill.use", { key: use }), dismiss && ctx.t("pill.dismiss", { key: dismiss })]
        .filter(Boolean)
        .join(" ")
    }

    const setEnabled = (enabled: boolean) => settings.set({ enabled, decided: true })

    // The offer shows once, in place, on the first turn that could get a suggestion.
    const offer = (session: MountedSession) => {
      if (settings.value.enabled || settings.value.decided) return false
      const target = routed()

      return target?.key === session.key && !!target.turn && !composerText().trim() && promptMode()
    }

    ctx.add(ComposerPill, {
      id: "suggestion",
      show: (input) => {
        const text = visible(input.session)

        if (text) {
          return {
            label: text,
            icon: ctx.icons.spark,
            title: [text, ctx.t("pill.title"), hint()].filter(Boolean).join("\n"),
            run: () => dispatch({ type: "used", key: input.session.key }),
          }
        }

        if (!offer(input.session)) return undefined

        return {
          label: ctx.t("offer.label"),
          icon: ctx.icons.spark,
          title: ctx.t("offer.title"),
          rows: [
            { id: "on", label: ctx.t("offer.on"), detail: ctx.t("offer.on.detail"), run: () => setEnabled(true) },
            { id: "off", label: ctx.t("offer.off"), run: () => setEnabled(false) },
          ],
        }
      },
    })

    ctx.add(Command, (): Command => {
      const text = visible(ctx.sessions.current())

      return {
        id: "use",
        title: ctx.t("command.use"),
        section: "prompt",
        bind: "tab",
        editable: true,
        enabled: !!text,
        run: () => {
          const session = ctx.sessions.current()
          const composer = ctx.screen.current()?.composer

          // Tab keeps its usual job unless the empty, focused prompt is showing a suggestion.
          if (!session || !composer?.focused() || composer.text().trim() || !visible(session)) return false
          dispatch({ type: "used", key: session.key })
        },
      }
    })

    ctx.add(Command, (): Command => {
      const text = visible(ctx.sessions.current())

      return {
        id: "dismiss",
        title: ctx.t("command.dismiss"),
        section: "prompt",
        bind: "escape",
        editable: true,
        enabled: !!text,
        run: () => {
          const session = ctx.sessions.current()

          // Esc outside the prompt, or with nothing shown, keeps its usual job.
          if (!session || !ctx.screen.current()?.composer.focused() || !visible(session)) return false
          dispatch({ type: "dismissed", key: session.key })
        },
      }
    })

    ctx.add(Command, (): Command => ({
      id: "toggle",
      title: ctx.t(settings.value.enabled ? "command.toggle.off" : "command.toggle.on"),
      section: "prompt",
      keywords: "suggestion autocomplete next prompt",
      run: () => setEnabled(!settings.value.enabled),
    }))

    const money = (value: number) =>
      new Intl.NumberFormat(ctx.locale.locale(), { style: "currency", currency: "USD", maximumFractionDigits: 4 }).format(
        value,
      )
    const count = (value: number) => new Intl.NumberFormat(ctx.locale.locale()).format(value)

    ctx.add(SettingsPage, {
      id: "prompt-suggestions",
      icon: ctx.icons.spark,
      get title() {
        return ctx.t("settings.title")
      },
      get entries() {
        return [
          { id: "enabled", title: ctx.t("settings.enabled"), keywords: "suggestion autocomplete next prompt tab" },
          { id: "usage", title: ctx.t("settings.usage"), keywords: "cost tokens" },
        ]
      },
      render: () => {
        const ui = ctx.ui
        const stats = () => usage.value

        return (
          <ui.SettingsLayout title={ctx.t("settings.title")} description={ctx.t("settings.description")}>
            <ui.SettingsSection>
              <ui.SettingsRow
                id="enabled"
                title={ctx.t("settings.enabled")}
                description={ctx.t("settings.enabled.description")}
              >
                <ui.Switch
                  label={ctx.t("settings.enabled")}
                  hideLabel
                  checked={settings.value.enabled}
                  onChange={setEnabled}
                />
              </ui.SettingsRow>
            </ui.SettingsSection>
            <ui.SettingsSection title={ctx.t("settings.usage")}>
              <ui.SettingsRow id="usage" title={ctx.t("settings.usage.requests")}>
                <span>{count(stats().requests)}</span>
              </ui.SettingsRow>
              <ui.SettingsRow title={ctx.t("settings.usage.shown")}>
                <span>{count(stats().shown)}</span>
              </ui.SettingsRow>
              <ui.SettingsRow title={ctx.t("settings.usage.used")}>
                <span>{count(stats().used)}</span>
              </ui.SettingsRow>
              <ui.SettingsRow title={ctx.t("settings.usage.tokens")}>
                <span>{count(stats().tokens)}</span>
              </ui.SettingsRow>
              <ui.SettingsRow title={ctx.t("settings.usage.cost")}>
                <span>{money(stats().cost)}</span>
              </ui.SettingsRow>
              <ui.SettingsRow title="">
                <ui.Button variant="neutral" onClick={() => usage.set(noUsage)}>
                  {ctx.t("settings.usage.reset")}
                </ui.Button>
              </ui.SettingsRow>
            </ui.SettingsSection>
          </ui.SettingsLayout>
        )
      },
    })
  },
})
