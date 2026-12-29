import { MAX_LENGTH, NONE } from "./sanitize"

/**
 * The request sent with the session's own context and model through `session.generate`. It adds nothing to the
 * session's history and runs no tools.
 */
export const instructions = [
  "Predict the single message the user is most likely to send next in this conversation.",
  "Write it exactly as the user would type it: same language, tone and level of detail as the user's own earlier messages.",
  "Make it a concrete next step that follows from your last reply, for example running the check you did not run, applying the fix you proposed, or answering the question you asked.",
  `Answer with that message only, on one line, at most ${MAX_LENGTH} characters, with no quotes, label or explanation.`,
  `If the work looks finished, the next step depends on something only the user knows, or no next step is clearly more likely than the others, answer with ${NONE}.`,
  "Do not call any tools and do not take any actions.",
].join("\n")
