/** The longest suggestion shown; a longer reply is not a next message but an essay, so it is dropped. */
export const MAX_LENGTH = 200

/** What the model writes when it has no clear next step. Silence beats a weak guess. */
export const NONE = "NONE"

const SPEAKER = /^(?:user|me|you|next message|suggestion|suggested reply|prompt)\s*[:：]\s*/i
const BULLET = /^(?:[-*•]|\d+[.)])\s+/
const QUOTES: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
  ["“", "”"],
  ["„", "”"],
  ["„", "“"],
  ["«", "»"],
  ["‘", "’"],
]

const unquote = (text: string): string => {
  const pair = QUOTES.find(([open, close]) => text.length >= 2 && text.startsWith(open) && text.endsWith(close))

  return pair ? text.slice(pair[0].length, -pair[1].length).trim() : text
}

/**
 * Turns a model reply into one suggestion, or `undefined` when the reply holds none.
 *
 * Keeps the first non-empty line, drops a speaker label, list marker or wrapping quotes, and rejects `NONE`, empty
 * replies and replies longer than {@link MAX_LENGTH}.
 */
export function sanitize(reply: string): string | undefined {
  const line = reply
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.length > 0 && !/^```/.test(item))

  if (!line) return undefined
  let text = line

  // Labels and quotes can nest either way round ("User: \"Run it\"" or "\"User: run it\"").
  for (let pass = 0; pass < 3; pass++) {
    const next = unquote(text.replace(BULLET, "").replace(SPEAKER, "").trim())

    if (next === text) break
    text = next
  }

  if (!text || text.replace(/[.!\s]/g, "").toUpperCase() === NONE) return undefined

  if (text.length > MAX_LENGTH) return undefined

  return text
}
