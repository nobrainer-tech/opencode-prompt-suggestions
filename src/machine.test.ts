import { describe, expect, test } from "bun:test"
import { initialState, requesting, suggestion, transition, type Event, type State } from "./machine"

const run = (state: State, ...events: Event[]) =>
  events.reduce<{ state: State; effects: ReturnType<typeof transition>["effects"][number][] }>(
    (acc, event) => {
      const result = transition(acc.state, event)

      return { state: result.state, effects: [...acc.effects, ...result.effects] }
    },
    { state, effects: [] },
  )

const reply = (attempt: number, text: string | undefined, current = true): Event => ({
  type: "generate.succeeded",
  key: "s1",
  attempt,
  text,
  cost: 0.002,
  tokens: 900,
  current,
})

describe("one request per finished turn", () => {
  test("an eligible turn asks once, even when the condition is reported again", () => {
    const { state, effects } = run(
      initialState(true),
      { type: "turn.eligible", key: "s1", turn: "m1" },
      { type: "turn.eligible", key: "s1", turn: "m1" },
    )

    expect(effects).toEqual([{ type: "generate", key: "s1", turn: "m1", attempt: 1 }])
    expect(requesting(state, "s1", "m1")).toBe(true)
  })

  test("a disabled plugin never asks", () => {
    const { effects } = run(initialState(false), { type: "turn.eligible", key: "s1", turn: "m1" })

    expect(effects).toEqual([])
  })

  test("the reply shows for its own turn only", () => {
    const { state } = run(initialState(true), { type: "turn.eligible", key: "s1", turn: "m1" }, reply(1, "Run the tests"))

    expect(suggestion(state, "s1", "m1")).toBe("Run the tests")
    expect(suggestion(state, "s1", "m2")).toBeUndefined()
    expect(suggestion(state, "s2", "m1")).toBeUndefined()
  })

  test("a new turn cancels the old request and asks for the new one", () => {
    const { effects } = run(
      initialState(true),
      { type: "turn.eligible", key: "s1", turn: "m1" },
      { type: "turn.eligible", key: "s1", turn: "m2" },
    )

    expect(effects).toEqual([
      { type: "generate", key: "s1", turn: "m1", attempt: 1 },
      { type: "abort", attempt: 1 },
      { type: "generate", key: "s1", turn: "m2", attempt: 2 },
    ])
  })
})

describe("a settled turn stays quiet", () => {
  for (const [name, event] of [
    ["dismissed", { type: "dismissed", key: "s1" }],
    ["typed over", { type: "typed", key: "s1", turn: "m1" }],
  ] as const) {
    test(`${name} while showing: hidden and never asked again for that turn`, () => {
      const { state, effects } = run(
        initialState(true),
        { type: "turn.eligible", key: "s1", turn: "m1" },
        reply(1, "Run the tests"),
        event,
        { type: "turn.eligible", key: "s1", turn: "m1" },
      )

      expect(suggestion(state, "s1", "m1")).toBeUndefined()
      expect(effects.filter((effect) => effect.type === "generate")).toHaveLength(1)
    })

    test(`${name} while requesting: the request is cancelled and its late reply is not shown`, () => {
      const { state, effects } = run(
        initialState(true),
        { type: "turn.eligible", key: "s1", turn: "m1" },
        event,
        reply(1, "Run the tests"),
      )

      expect(effects).toContainEqual({ type: "abort", attempt: 1 })
      expect(suggestion(state, "s1", "m1")).toBeUndefined()
    })
  }

  test("text typed before the turn asked anything settles it, so clearing the composer asks nothing", () => {
    const { effects } = run(
      initialState(true),
      { type: "typed", key: "s1", turn: "m1" },
      { type: "turn.eligible", key: "s1", turn: "m1" },
    )

    expect(effects).toEqual([])
  })

  test("NONE, an empty reply and a failure end the turn without a retry", () => {
    for (const end of [reply(1, undefined), { type: "generate.failed", key: "s1", attempt: 1 } as const]) {
      const { state, effects } = run(
        initialState(true),
        { type: "turn.eligible", key: "s1", turn: "m1" },
        end,
        { type: "turn.eligible", key: "s1", turn: "m1" },
      )

      expect(suggestion(state, "s1", "m1")).toBeUndefined()
      expect(effects.filter((effect) => effect.type === "generate")).toHaveLength(1)
    }
  })

  test("a reply that arrives after the user moved on is not shown", () => {
    const { state } = run(initialState(true), { type: "turn.eligible", key: "s1", turn: "m1" }, reply(1, "Run it", false))

    expect(suggestion(state, "s1", "m1")).toBeUndefined()
    expect(state.entries.s1).toEqual({ status: "settled", turn: "m1", outcome: "late" })
  })
})

describe("using a suggestion", () => {
  test("inserts the text once and settles the turn", () => {
    const { state, effects } = run(
      initialState(true),
      { type: "turn.eligible", key: "s1", turn: "m1" },
      reply(1, "Run the tests"),
      { type: "used", key: "s1" },
      { type: "used", key: "s1" },
    )

    expect(effects.filter((effect) => effect.type === "insert")).toEqual([
      { type: "insert", key: "s1", text: "Run the tests" },
    ])
    expect(suggestion(state, "s1", "m1")).toBeUndefined()
  })

  test("nothing is inserted while no suggestion shows", () => {
    const { effects } = run(initialState(true), { type: "turn.eligible", key: "s1", turn: "m1" }, { type: "used", key: "s1" })

    expect(effects.some((effect) => effect.type === "insert")).toBe(false)
  })
})

describe("usage is counted for every reply", () => {
  test("shown, empty and superseded replies all report their cost", () => {
    const { effects } = run(
      initialState(true),
      { type: "turn.eligible", key: "s1", turn: "m1" },
      { type: "turn.eligible", key: "s1", turn: "m2" },
      reply(1, "stale"),
      reply(2, undefined),
    )

    expect(effects.filter((effect) => effect.type === "usage")).toEqual([
      { type: "usage", cost: 0.002, tokens: 900, shown: false },
      { type: "usage", cost: 0.002, tokens: 900, shown: false },
    ])
  })

  test("a shown reply is reported as shown", () => {
    const { effects } = run(initialState(true), { type: "turn.eligible", key: "s1", turn: "m1" }, reply(1, "Run it"))

    expect(effects).toContainEqual({ type: "usage", cost: 0.002, tokens: 900, shown: true })
  })
})

describe("lifecycle", () => {
  test("turning the plugin off cancels every request and forgets every suggestion", () => {
    const { state, effects } = run(
      initialState(true),
      { type: "turn.eligible", key: "s1", turn: "m1" },
      { type: "turn.eligible", key: "s2", turn: "m9" },
      reply(1, "Run it"),
      { type: "enabled.changed", enabled: false },
      { type: "turn.eligible", key: "s3", turn: "m3" },
    )

    expect(effects).toContainEqual({ type: "abort", attempt: 2 })
    expect(state.entries).toEqual({})
    expect(effects.filter((effect) => effect.type === "generate")).toHaveLength(2)
  })

  test("a session that starts working again drops its request", () => {
    const { state, effects } = run(
      initialState(true),
      { type: "turn.eligible", key: "s1", turn: "m1" },
      { type: "turn.ineligible", key: "s1" },
    )

    expect(effects).toContainEqual({ type: "abort", attempt: 1 })
    expect(state.entries).toEqual({})
  })

  test("a moment of ineligibility never lets a settled turn be asked again", () => {
    const { effects } = run(
      initialState(true),
      { type: "turn.eligible", key: "s1", turn: "m1" },
      reply(1, "Run it"),
      { type: "dismissed", key: "s1" },
      { type: "turn.ineligible", key: "s1" },
      { type: "turn.eligible", key: "s1", turn: "m1" },
    )

    expect(effects.filter((effect) => effect.type === "generate")).toHaveLength(1)
  })

  test("pruning and disposal cancel only what is running", () => {
    const pruned = run(
      initialState(true),
      { type: "turn.eligible", key: "s1", turn: "m1" },
      { type: "turn.eligible", key: "s2", turn: "m2" },
      { type: "sessions.pruned", keep: new Set(["s2"]) },
    )

    expect(pruned.effects).toContainEqual({ type: "abort", attempt: 1 })
    expect(Object.keys(pruned.state.entries)).toEqual(["s2"])

    const disposed = transition(pruned.state, { type: "disposed" })

    expect(disposed.effects).toEqual([{ type: "abort", attempt: 2 }])
    expect(disposed.state.entries).toEqual({})
  })
})
