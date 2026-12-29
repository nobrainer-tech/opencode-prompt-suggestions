/**
 * The suggestion lifecycle as one explicit state machine.
 *
 * Every session the user looks at has at most one entry, tied to one finished assistant turn (`turn`, the id of its
 * last assistant message). A turn gets at most one model request; whatever happens to it (shown and used, dismissed,
 * typed over, empty, failed) settles that turn for good, so a suggestion never comes back once the user moved on.
 *
 * The machine is pure: the renderer feeds it events and runs the effects it returns.
 */

/** A request the renderer runs or cancels. `attempt` ties every reply to the request that asked for it. */
export type Effect =
  | { readonly type: "generate"; readonly key: string; readonly turn: string; readonly attempt: number }
  | { readonly type: "abort"; readonly attempt: number }
  | { readonly type: "insert"; readonly key: string; readonly text: string }
  /** What a reply cost. The request itself is counted when it is sent (`generate`), whether or not a reply comes. */
  | { readonly type: "usage"; readonly cost: number; readonly tokens: number; readonly shown: boolean }

/** Why a turn ended without a suggestion on screen. */
export type Outcome = "used" | "dismissed" | "typed" | "empty" | "failed" | "late" | "asked"

export type Entry =
  | { readonly status: "requesting"; readonly turn: string; readonly attempt: number }
  | { readonly status: "ready"; readonly turn: string; readonly text: string }
  | { readonly status: "settled"; readonly turn: string; readonly outcome: Outcome }

export interface State {
  readonly enabled: boolean
  readonly attempt: number
  readonly entries: Readonly<Record<string, Entry>>
}

export type Event =
  /**
   * The routed session is idle on a finished assistant turn and every other condition to suggest holds. `asked` is
   * true when this turn was already asked before, in this window or another one, or before a reload: it then settles
   * without a request, so one turn is never paid for twice.
   */
  | { readonly type: "turn.eligible"; readonly key: string; readonly turn: string; readonly asked: boolean }
  /** The session started working again, or its latest turn can no longer get a suggestion for now. */
  | { readonly type: "turn.ineligible"; readonly key: string }
  | {
      readonly type: "generate.succeeded"
      readonly key: string
      readonly attempt: number
      readonly text: string | undefined
      readonly cost: number
      readonly tokens: number
      /** The turn is still the latest, the session is still routed, and the composer is still empty. */
      readonly current: boolean
    }
  | { readonly type: "generate.failed"; readonly key: string; readonly attempt: number }
  | { readonly type: "used"; readonly key: string }
  | { readonly type: "dismissed"; readonly key: string }
  /** The composer holds text while `turn` is the latest turn: the user moved on, so this turn gets no suggestion. */
  | { readonly type: "typed"; readonly key: string; readonly turn: string }
  | { readonly type: "enabled.changed"; readonly enabled: boolean }
  /** Forget every session not in `keep`, such as sessions whose tab closed. */
  | { readonly type: "sessions.pruned"; readonly keep: ReadonlySet<string> }
  | { readonly type: "disposed" }

export interface Result {
  readonly state: State
  readonly effects: readonly Effect[]
}

export const initialState = (enabled: boolean): State => ({ enabled, attempt: 0, entries: {} })

const unchanged = (state: State): Result => ({ state, effects: [] })

const withEntry = (state: State, key: string, entry: Entry | undefined): State => {
  const entries = { ...state.entries }

  if (entry) entries[key] = entry
  else delete entries[key]

  return { ...state, entries }
}

const abortOf = (entry: Entry | undefined): Effect[] =>
  entry?.status === "requesting" ? [{ type: "abort", attempt: entry.attempt }] : []

export function transition(state: State, event: Event): Result {
  switch (event.type) {
    case "turn.eligible": {
      if (!state.enabled) return unchanged(state)
      const entry = state.entries[event.key]

      // One request per turn: a turn that is requesting, showing or settled is never asked again.
      if (entry?.turn === event.turn) return unchanged(state)

      if (event.asked)
        return {
          state: withEntry(state, event.key, { status: "settled", turn: event.turn, outcome: "asked" }),
          effects: abortOf(entry),
        }
      const attempt = state.attempt + 1

      return {
        state: withEntry({ ...state, attempt }, event.key, { status: "requesting", turn: event.turn, attempt }),
        effects: [...abortOf(entry), { type: "generate", key: event.key, turn: event.turn, attempt }],
      }
    }

    case "turn.ineligible": {
      const entry = state.entries[event.key]

      // Only a running request is dropped. A shown or settled turn keeps its entry, so a moment of ineligibility (a
      // reload of the session's data, a permission prompt) never lets the same turn be asked twice.
      if (entry?.status !== "requesting") return unchanged(state)

      return { state: withEntry(state, event.key, undefined), effects: abortOf(entry) }
    }

    case "generate.succeeded": {
      const entry = state.entries[event.key]

      // A reply to a cancelled or superseded request: its cost was still spent, so it is still counted.
      if (entry?.status !== "requesting" || entry.attempt !== event.attempt)
        return { state, effects: [{ type: "usage", cost: event.cost, tokens: event.tokens, shown: false }] }
      const outcome: Outcome | undefined = !event.current ? "late" : event.text ? undefined : "empty"
      const next: Entry = outcome
        ? { status: "settled", turn: entry.turn, outcome }
        : { status: "ready", turn: entry.turn, text: event.text ?? "" }

      return {
        state: withEntry(state, event.key, next),
        effects: [{ type: "usage", cost: event.cost, tokens: event.tokens, shown: next.status === "ready" }],
      }
    }

    case "generate.failed": {
      const entry = state.entries[event.key]

      // No automatic retry: a failed turn stays quiet until the next turn.
      if (entry?.status !== "requesting" || entry.attempt !== event.attempt) return unchanged(state)

      return unchanged(withEntry(state, event.key, { status: "settled", turn: entry.turn, outcome: "failed" }))
    }

    case "used": {
      const entry = state.entries[event.key]

      if (entry?.status !== "ready") return unchanged(state)

      return {
        state: withEntry(state, event.key, { status: "settled", turn: entry.turn, outcome: "used" }),
        effects: [{ type: "insert", key: event.key, text: entry.text }],
      }
    }

    case "dismissed": {
      const entry = state.entries[event.key]

      if (!entry || entry.status === "settled") return unchanged(state)

      return {
        state: withEntry(state, event.key, { status: "settled", turn: entry.turn, outcome: "dismissed" }),
        effects: abortOf(entry),
      }
    }

    case "typed": {
      const entry = state.entries[event.key]

      // Text typed before the request even started settles the turn too, so clearing it later asks nothing.
      if (entry?.status === "settled" && entry.turn === event.turn) return unchanged(state)

      return {
        state: withEntry(state, event.key, { status: "settled", turn: event.turn, outcome: "typed" }),
        effects: abortOf(entry),
      }
    }

    case "enabled.changed": {
      if (event.enabled === state.enabled) return unchanged(state)

      if (event.enabled) return unchanged({ ...state, enabled: true })

      return {
        state: { ...state, enabled: false, entries: {} },
        effects: Object.values(state.entries).flatMap(abortOf),
      }
    }

    case "sessions.pruned": {
      const gone = Object.keys(state.entries).filter((key) => !event.keep.has(key))

      if (gone.length === 0) return unchanged(state)
      const entries = { ...state.entries }

      gone.forEach((key) => delete entries[key])

      return { state: { ...state, entries }, effects: gone.flatMap((key) => abortOf(state.entries[key])) }
    }

    case "disposed":
      return { state: { ...state, entries: {} }, effects: Object.values(state.entries).flatMap(abortOf) }
  }
}

/** The suggestion to show for this session's latest turn, if there is one. */
export function suggestion(state: State, key: string, turn: string | undefined): string | undefined {
  const entry = state.entries[key]

  return entry?.status === "ready" && entry.turn === turn ? entry.text : undefined
}

/** A request for this turn is running. */
export function requesting(state: State, key: string, turn: string | undefined): boolean {
  const entry = state.entries[key]

  return entry?.status === "requesting" && entry.turn === turn
}
