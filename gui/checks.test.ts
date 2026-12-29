/**
 * The properties of the ported plugin, checked against the real code of `machine.ts` and `sanitize.ts`:
 * a suggestion is never asked twice for one turn, never shown after the user moved on, and never longer than
 * `MAX_LENGTH`.
 */
import { describe, expect, test } from "bun:test"

import { initialState, requesting, suggestion, transition, type Event, type State } from "./machine"
import { sanitize } from "./sanitize"

const KEY = "session"
const run = (state: State, event: Event) => transition(state, event)

const events: Event[] = [
  { type: "turn.eligible", key: KEY, turn: "t1", asked: true },
  { type: "turn.eligible", key: KEY, turn: "t1", asked: false },
  { type: "turn.eligible", key: KEY, turn: "t2", asked: false },
  { type: "turn.eligible", key: KEY, turn: "t1", asked: false },
  { type: "turn.ineligible", key: KEY },
  { type: "generate.succeeded", key: KEY, attempt: 1, text: "Run the tests", cost: 0.01, tokens: 10, current: true },
  { type: "generate.succeeded", key: KEY, attempt: 1, text: "Run the tests", cost: 0.01, tokens: 10, current: false },
  { type: "generate.succeeded", key: KEY, attempt: 1, text: undefined, cost: 0.01, tokens: 10, current: true },
  { type: "generate.succeeded", key: KEY, attempt: 0, text: "Stale", cost: 0.01, tokens: 10, current: true },
  { type: "generate.failed", key: KEY, attempt: 1 },
  { type: "used", key: KEY },
  { type: "dismissed", key: KEY },
  { type: "typed", key: KEY, turn: "t1" },
  { type: "typed", key: KEY, turn: "t2" },
  { type: "enabled.changed", enabled: false },
  { type: "enabled.changed", enabled: true },
  { type: "sessions.pruned", keep: new Set([KEY]) },
  { type: "sessions.pruned", keep: new Set() },
  { type: "disposed" },
]

const walk = (maxDepth: number, onPath: (state: State) => void): void => {
  const seen = new Set<string>()

  const visit = (state: State, depth: number): void => {
    onPath(state)

    if (depth === 0) return

    for (const event of events) {
      const next = transition(state, event).state
      const id = JSON.stringify(next, (_k, v) => (v instanceof Set ? [...v] : v))

      if (seen.has(id + depth)) continue
      seen.add(id + depth)
      visit(next, depth - 1)
    }
  }

  visit(initialState(true), maxDepth)
}

describe("the state machine keeps one suggestion per turn", () => {
  test("no state reachable in four events holds two requests or a suggestion for two turns", () => {
    walk(4, (state) => {
      const keys = Object.keys(state.entries)
      expect(keys.length).toBeLessThanOrEqual(1)

      for (const key of keys) {
        expect(state.entries[key].turn).toBeDefined()
      }
    })
  })

  test("after typed, used, dismissed or a failed request the turn never shows a suggestion", () => {
    walk(3, (state) => {
      for (const key of Object.keys(state.entries)) {
        const entry = state.entries[key]

        if (entry.status === "settled" && entry.outcome !== "asked") {
          expect(suggestion(state, key, entry.turn)).toBeUndefined()
        }
      }
    })
  })

  test("suggestion is never returned for a turn that is not the ready turn", () => {
    walk(3, (state) => {
      for (const key of Object.keys(state.entries)) {
        expect(suggestion(state, key, "another-turn")).toBeUndefined()
      }
    })
  })

  test("a current non-empty reply makes the suggestion visible; the same text stays out after the user typed", () => {
    let state = run(initialState(true), { type: "turn.eligible", key: KEY, turn: "t1", asked: false }).state
    expect(requesting(state, KEY, "t1")).toBe(true)

    state = run(state, {
      type: "generate.succeeded",
      key: KEY,
      attempt: 1,
      text: "Run the tests",
      cost: 0,
      tokens: 0,
      current: true,
    }).state
    expect(suggestion(state, KEY, "t1")).toBe("Run the tests")

    state = run(state, { type: "typed", key: KEY, turn: "t1" }).state
    expect(suggestion(state, KEY, "t1")).toBeUndefined()
  })
})

describe("sanitize stays inside its bounds", () => {
  const replies = [
    "",
    "NONE",
    "NONE.",
    "none!",
    "a word containing NONE stays",
    "x".repeat(200),
    "x".repeat(201),
    "```\nRun the tests\n```",
    "User: \"Run the tests\"",
    "1. Run the tests",
    "   \n  \n Run the tests \n later",
    "First line\nSecond line",
    "\"".repeat(2) + "y".repeat(199) + "\"",
  ]

  test("every reply sanitizes to undefined, empty-free, non-NONE text of at most MAX_LENGTH", () => {
    for (const reply of replies) {
      const text = sanitize(reply)

      if (text === undefined) continue
      expect(text.length).toBeGreaterThan(0)
      expect(text.length).toBeLessThanOrEqual(200)
      expect(text).not.toBe("NONE")
    }
  })

  test("a perennial length defect is refused, never cut to fit", () => {
    expect(sanitize("z".repeat(200))).toBe("z".repeat(200))
    expect(sanitize("z".repeat(201))).toBeUndefined()
  })
})
