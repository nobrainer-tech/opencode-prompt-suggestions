/**
 * End-to-end test in a real OpenCode Desktop window.
 *
 * Third-party GUI plugins run only in the desktop app, and release builds strip remote debugging, so this drives the
 * desktop app built from an OpenCode source checkout (`bun run dev`) with its server downloaded at a fixed version.
 * The app runs in an isolated test root (`OPENCODE_DESKTOP_TEST_ROOT`) with the deterministic mock model and this
 * plugin; the developer's own sessions and settings are never touched.
 *
 *   OPENCODE_SOURCE=/path/to/opencode bun e2e/desktop.ts
 *
 * Optional: OPENCODE_SERVER_VERSION (default 2.4.4), OPENCODE_BIN (a CLI to create the test session; default: the one in
 * OpenCode Desktop on macOS), E2E_SCREENSHOTS=<dir> to keep screenshots, E2E_DEMO=1 to switch
 * the app to English and a compact window first (for the README images).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { chromium, type Page } from "playwright"
import { REPLY, SUGGESTION, startMockLlm } from "./mock-llm"
import en from "../src/i18n/en"
import pl from "../src/i18n/pl"

const source = process.env.OPENCODE_SOURCE
const version = process.env.OPENCODE_SERVER_VERSION ?? "2.4.4"
// Creates the test session before the app starts; any OpenCode CLI of the same major version works.
const cli = process.env.OPENCODE_BIN ?? "/Applications/OpenCode.app/Contents/Resources/opencode-cli"
const shots = process.env.E2E_SCREENSHOTS
const demo = process.env.E2E_DEMO === "1"
const port = 9300 + Math.floor(Math.random() * 500)

if (!source) throw new Error("Set OPENCODE_SOURCE to an OpenCode source checkout with `bun install` done")

const either = (key: keyof typeof en) => new RegExp(`^(?:${[en[key], pl[key]].map(RegExp.escape).join("|")})$`)

/** Every process below `pid`, from one `ps` snapshot. */
function descendants(pid: number): number[] {
  const children = new Map<number, number[]>()

  for (const line of Bun.spawnSync(["ps", "-axo", "pid=,ppid="]).stdout.toString().split("\n")) {
    const [child, parent] = line.trim().split(/\s+/).map(Number)

    if (child && parent) children.set(parent, [...(children.get(parent) ?? []), child])
  }
  const found: number[] = []
  const queue = [pid]

  while (queue.length) {
    const next = children.get(queue.shift() ?? 0) ?? []

    found.push(...next)
    queue.push(...next)
  }

  return found
}

const failures: string[] = []
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`)

  if (!ok) failures.push(name)
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms
  let value = await read()

  while (!done(value) && Date.now() < deadline) {
    await Bun.sleep(200)
    value = await read()
  }

  return value
}

const root = mkdtempSync(join(tmpdir(), "prompt-suggestions-desktop-"))
const project = join(root, "project")
const llm = startMockLlm()
const isolated = {
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_STATE_HOME: join(root, "state"),
  XDG_CACHE_HOME: join(root, "cache"),
}

mkdirSync(join(root, "config", "opencode"), { recursive: true })
mkdirSync(join(root, "desktop"), { recursive: true })
mkdirSync(project)
writeFileSync(join(project, "README.md"), "# Parser\n")
// Onboarding counts as done, so the app never creates a default project in the user's Documents folder.
writeFileSync(join(root, "desktop", "opencode.settings"), JSON.stringify({ firstLaunchOnboardingComplete: true }))
writeFileSync(
  join(root, "config", "opencode", "opencode.json"),
  JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    model: "mock/mock-1",
    small_model: "mock/mock-1",
    autoupdate: false,
    share: "disabled",
    plugins: [resolve(import.meta.dir, "..")],
    provider: {
      mock: {
        npm: "@ai-sdk/openai-compatible",
        name: "Demo",
        options: { baseURL: llm.url, apiKey: "test" },
        models: { "mock-1": { name: "Demo model", limit: { context: 100000, output: 4096 } } },
      },
    },
  }),
)

// The test session lives in the isolated profile; a short-lived private server creates it before the app starts.
async function createSession() {
  const serverPort = 4300 + Math.floor(Math.random() * 600)
  const password = "e2e"
  const server = Bun.spawn([cli, "serve", "--port", String(serverPort)], {
    cwd: project,
    env: { ...process.env, ...isolated, OPENCODE_PASSWORD: password },
    stdout: "ignore",
    stderr: "ignore",
  })
  const headers = { authorization: `Basic ${btoa(`opencode:${password}`)}`, "content-type": "application/json" }
  const url = `http://127.0.0.1:${serverPort}`

  try {
    await until(() => fetch(`${url}/api/info`, { headers }).then((response) => response.ok, () => false), Boolean, 60_000)
    const created = await fetch(`${url}/api/session`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Parser session", location: { directory: project } }),
    })

    if (!created.ok) throw new Error(`Could not create the test session: ${created.status}`)
  } finally {
    server.kill()
    await server.exited
  }
}

await createSession()

const desktop = Bun.spawn(["bun", "run", "dev", "--download-server", version], {
  cwd: join(source, "packages", "desktop"),
  env: { ...process.env, OPENCODE_DESKTOP_TEST_ROOT: root, OPENCODE_DESKTOP_REMOTE_DEBUGGING_PORT: String(port) },
  stdout: "ignore",
  stderr: "ignore",
})

const calls = () => llm.calls().suggestions

try {
  await until(
    () => fetch(`http://127.0.0.1:${port}/json/version`).then((response) => response.ok, () => false),
    Boolean,
    180_000,
  )
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const page: Page = await until(
    async () => browser.contexts().flatMap((context) => context.pages())[0],
    (value) => value !== undefined,
    60_000,
  ).then((value) => {
    if (!value) throw new Error("The desktop window never opened")

    return value
  })
  // The plugin asks only from a focused window; a window driven over CDP has no OS focus.
  const cdp = await page.context().newCDPSession(page)

  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true })
  const shot = async (name: string) => {
    if (shots) await page.screenshot({ path: join(shots, `${name}.png`) })
  }
  const composer = page.locator('[contenteditable="true"]').first()
  const send = async (text: string) => {
    await composer.click()
    await page.keyboard.type(text)
    await page.keyboard.press("Enter")
  }
  const replies = () => page.getByText(REPLY, { exact: true }).count()

  await page.getByText("Parser session").first().click({ timeout: 60_000 })
  await composer.waitFor({ timeout: 30_000 })
  await page.waitForTimeout(2000)

  if (demo) {
    await page.keyboard.press("Meta+Comma")
    const select = page.locator('[data-action="settings-language"]')

    await select.waitFor({ timeout: 10_000 })
    await select.click()
    await page.getByRole("option", { name: "English" }).click()
    // The language list closes with an animation; Escape before it ends would only close the list.
    await page.waitForTimeout(800)
    await page.keyboard.press("Escape")
    await composer.waitFor({ timeout: 10_000 })
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 900, height: 560, deviceScaleFactor: 2, mobile: false })
  }

  // 1. Off by default: the first finished turn offers the feature and asks nothing.
  await send("Fix the parser")
  const offer = page.getByText(either("offer.label"))

  await offer.waitFor({ timeout: 30_000 })
  check("the first finished turn offers the feature in place", true)
  check("nothing is requested before the user turns it on", calls() === 0, `requests ${calls()}`)
  await shot("1-offer")

  // 2. Turning it on asks once for the waiting turn and shows the suggestion.
  await offer.click()
  await page.getByText(either("offer.on")).click()
  // The pill, not the same words in the prompt or in a sent message.
  const suggestion = page.locator('[data-slot="session-plugin-pill"]').filter({ hasText: SUGGESTION })

  await suggestion.waitFor({ timeout: 15_000 })
  check("turning it on suggests for the waiting turn", true)
  check("one request for that turn", calls() === 1, `requests ${calls()}`)
  await shot("2-suggestion")

  // 3. Tab puts it in the prompt and nothing is sent.
  await composer.click()
  await page.keyboard.press("Tab")
  const typed = await until(() => composer.innerText(), (text) => text.trim() === SUGGESTION, 5000)

  check("Tab puts the suggestion in the prompt", typed.trim() === SUGGESTION, JSON.stringify(typed))
  check("the pill is gone once used", (await suggestion.count()) === 0)
  check("nothing was sent", (await replies()) === 1)
  await shot("3-used")

  // 4. Sending it starts a new turn, which gets its own suggestion; Esc dismisses that one for good.
  await page.keyboard.press("Enter")
  await until(replies, (count) => count === 2, 15_000)
  await until(async () => calls(), (count) => count === 2, 15_000)
  await suggestion.waitFor({ timeout: 15_000 })
  check("the next turn gets its own single request", calls() === 2, `requests ${calls()}`)
  await composer.click()
  await page.keyboard.press("Escape")
  await page.waitForTimeout(1500)
  check("Esc dismisses the suggestion", (await suggestion.count()) === 0)
  check("a dismissed turn is not asked again", calls() === 2, `requests ${calls()}`)

  // 5. Typing hides it, and clearing the prompt does not bring it back or ask again.
  await send("Looks good")
  await until(replies, (count) => count === 3, 15_000)
  await suggestion.waitFor({ timeout: 15_000 })
  await composer.click()
  await page.keyboard.type("My own")
  await page.waitForTimeout(500)
  check("typing hides the suggestion", (await suggestion.count()) === 0)
  await page.keyboard.press("Meta+A")
  await page.keyboard.press("Backspace")
  await page.waitForTimeout(1500)
  check("clearing the prompt does not bring it back", (await suggestion.count()) === 0)
  check("nor ask again", calls() === 3, `requests ${calls()}`)

  // 6. Shell mode is not a message to the agent: the pill hides and Tab inserts nothing. A reload asks nothing again.
  await send("Next")
  await until(replies, (count) => count === 4, 15_000)
  await suggestion.waitFor({ timeout: 15_000 })
  await composer.click()
  await page.keyboard.type("!")
  await page.waitForTimeout(500)
  check("shell mode hides the suggestion", (await suggestion.count()) === 0)
  await page.keyboard.press("Tab")
  await page.waitForTimeout(300)
  check("Tab in shell mode inserts nothing", !(await composer.innerText()).includes(SUGGESTION))
  // Tab moved focus on, as it should with no suggestion shown. Esc in the prompt leaves shell mode: the plugin leaves
  // Esc to the app there too.
  check("Tab in shell mode keeps its usual job", !(await composer.evaluate((element) => element === document.activeElement)))
  await composer.click()
  await page.keyboard.press("Escape")
  await page.waitForTimeout(300)
  await page.keyboard.press("Meta+Comma")
  await page.getByText(either("settings.title")).first().click()
  const toggle = page.locator('[data-component="settings-row"][data-action="enabled"] [data-slot="switch-control"]')

  await toggle.click()
  await page.waitForTimeout(500)
  await toggle.click()
  await page.keyboard.press("Escape")
  await composer.waitFor({ timeout: 10_000 })
  await page.waitForTimeout(3000)
  check("turning it off and on never asks for the same turn again", calls() === 4, `requests ${calls()}`)

  // 7. NONE shows nothing, and Tab then keeps its usual job.
  await fetch(llm.url.replace(/\/v1$/, "/control/none"))
  await send("Thanks")
  await until(replies, (count) => count === 5, 15_000)
  await until(async () => calls(), (count) => count === 5, 15_000)
  await page.waitForTimeout(1000)
  check("a turn with no clear next step shows nothing", (await suggestion.count()) === 0 && calls() === 5)
  await composer.click()
  await page.keyboard.press("Tab")
  await page.waitForTimeout(300)
  const focusStayed = await composer.evaluate((element) => element === document.activeElement)

  check("Tab without a suggestion moves focus as usual", !focusStayed && (await composer.innerText()).trim() === "")
  // A compact demo window renders only the latest messages; count them at full size.
  if (demo) {
    await cdp.send("Emulation.clearDeviceMetricsOverride")
    await page.waitForTimeout(800)
  }

  check(
    "suggestion requests never add to the conversation",
    (await replies()) === 5 && (await page.getByText(SUGGESTION, { exact: true }).count()) === 1,
  )
  await shot("4-none")

  // 8. The settings page counts every request, shown or not.
  await page.keyboard.press("Meta+Comma")
  await page.getByText(either("settings.title")).first().click()
  const requests = page.getByText(either("settings.usage.requests")).locator("xpath=ancestor::*[2]")

  await requests.waitFor({ timeout: 10_000 })
  const row = await requests.innerText()

  check("settings count every request", /\b5\b/.test(row), row.replace(/\s+/g, " "))
  await shot("5-settings")
  await browser.close()
} catch (error) {
  failures.push(error instanceof Error ? error.message.split("\n")[0] ?? "error" : String(error))
  console.log(`FAIL  ${failures.at(-1)}`)

  if (shots) {
    const page = (await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => undefined))
      ?.contexts()
      .flatMap((context) => context.pages())[0]

    await page?.screenshot({ path: join(shots, "failure.png") }).catch(() => undefined)
  }
} finally {
  // `bun run dev` does not take Electron, its helpers or the app's server down with it, and once it exits they are
  // reparented, so the whole tree is collected first. Helpers and the server also name the test root in their
  // command lines, which catches anything started after the snapshot.
  const tree = descendants(desktop.pid)

  desktop.kill()
  await desktop.exited
  for (const signal of ["TERM", "KILL"]) {
    tree.forEach((pid) => Bun.spawnSync(["kill", `-${signal}`, String(pid)]))
    Bun.spawnSync(["pkill", `-${signal}`, "-f", root])
    await Bun.sleep(1000)
  }
  llm.server.stop(true)
  rmSync(root, { recursive: true, force: true })

}

console.log(failures.length ? `\n${failures.length} failed` : "\nall passed")
process.exit(failures.length ? 1 : 0)
