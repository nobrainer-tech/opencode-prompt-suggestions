import { expect, test } from "bun:test"
import { MAX_LENGTH, sanitize } from "./gui/sanitize"

test.each([
  ["Run the tests", "Run the tests"],
  ["  Run the tests  \n", "Run the tests"],
  ['"Run the tests"', "Run the tests"],
  ["„Run the tests”", "Run the tests"],
  ["User: Run the tests", "Run the tests"],
  ['User: "Run the tests"', "Run the tests"],
  ['"User: run the tests"', "run the tests"],
  ["- Run the tests", "Run the tests"],
  ["1. Run the tests", "Run the tests"],
  ["\n\nRun the tests\nThen deploy", "Run the tests"],
  ["```\nRun the tests\n```", "Run the tests"],
  ["Commit it and open a PR", "Commit it and open a PR"],
])("keeps the message in %p", (reply, expected) => {
  expect(sanitize(reply)).toBe(expected)
})

test.each([[""], ["   \n  "], ["NONE"], ["none."], ['"NONE"'], ["Suggestion: NONE"], ["x".repeat(MAX_LENGTH + 1)]])(
  "rejects %p",
  (reply) => {
    expect(sanitize(reply)).toBeUndefined()
  },
)

test("a message of exactly the limit is kept", () => {
  expect(sanitize("x".repeat(MAX_LENGTH))).toBe("x".repeat(MAX_LENGTH))
})

test("a word that only contains NONE is kept", () => {
  expect(sanitize("Nonetheless, ship it")).toBe("Nonetheless, ship it")
})
