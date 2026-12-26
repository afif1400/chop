import { setTheme } from "./theme-smoke.mjs"
import { _electron as electron, expect } from "@playwright/test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

delete process.env.ELECTRON_RUN_AS_NODE
const profile = mkdtempSync(join(tmpdir(), "chop-agy-"))
let app, p, entry, replies
async function launch() {
  app = await electron.launch({
    cwd: import.meta.dirname,
    executablePath: process.env.CHOP_APP || (await import("electron")).default,
    args: [
      ...(process.env.CHOP_APP ? [] : ["."]),
      "--chop-test",
      "--user-data-dir=" + profile,
    ],
  })
  p = await app.firstWindow()
  p.setDefaultTimeout(8000)
  await app.evaluate(({ BrowserWindow, Menu }) => {
    const [w] = BrowserWindow.getAllWindows()
    w.setSize(940, 620)
    w.webContents.focus()
    // Choose from the real menu templates without displaying native UI.
    Menu.prototype.popup = function ({ callback }) {
      const flatten = (menu) =>
        menu.items.flatMap((item) => [
          item,
          ...(item.submenu ? flatten(item.submenu) : []),
        ])
      const items = flatten(this)
      globalThis.menuShown = items.map((i) => i.id).filter(Boolean)
      items.find((i) => i.id === globalThis.menuPick)?.click()
      callback?.()
    }
  })
  entry = p.locator(".entry")
  replies = p.locator(".answer .reply")
}
const key = (name) => p.keyboard.press(name)
const button = (name) => p.getByRole("button", { name, exact: true })
const control = (name) =>
  p
    .locator(`[data-control=${name}]:visible, [data-control=combined]:visible`)
    .first()
async function choose(trigger, id) {
  await app.evaluate((_, id) => {
    globalThis.menuPick = id
    globalThis.menuShown = undefined
  }, id)
  await trigger.click()
  await expect
    .poll(() => app.evaluate(() => globalThis.menuShown ?? []))
    .toContain(id)
  return app.evaluate(() => globalThis.menuShown)
}
const pick = (id) => choose(control(id.split(":")[0]), id)
async function send(text) {
  await entry.click()
  await p.keyboard.type(text)
  await key("Enter")
}
async function shot(name) {
  if (!process.env.CHOP_SHOTS) return
  for (const theme of ["dark", "light"]) {
    await setTheme(app, p, theme)
    await p.waitForTimeout(400)
    await p.screenshot({
      path: join(process.env.CHOP_SHOTS, `antigravity-${name}-${theme}.png`),
      scale: "css",
    })
  }
  await setTheme(app, p, "dark")
}
const prefs = (...args) =>
  app.evaluate((_, args) => globalThis.testSettings(...args), args)

try {
  await launch()
  await button("Skip setup").click()
  await entry.waitFor()

  // Each model lists only the reasoning levels it supports.
  await pick("agent:agy")
  await expect(control("agent")).toHaveAccessibleName(/Antigravity/)
  await pick("model:gemini-pro-orchestrator")
  expect(
    (await pick("effort:")).filter((id) => id.startsWith("effort:"))
  ).toEqual(["effort:"])
  await pick("model:gemini-4-hydrogen")
  expect(
    (await pick("effort:low")).filter((id) => id.startsWith("effort:"))
  ).toEqual([
    "effort:",
    "effort:low",
    "effort:medium",
    "effort:high",
    "effort:xhigh",
  ])
  await shot("draft")
  await send("What can you do?")
  await expect(replies).toHaveCount(1)
  await expect(replies.last()).toContainText("Antigravity · Gemini Hydrogen")
  await expect(replies.last()).toContainText("Connected with agy")
  await expect(replies.last()).toContainText("gemini-4-hydrogen low")
  await expect(replies.last().locator(".token-usage")).toContainText(
    "1% context"
  )

  // Allow a command once, then decline one and let the agent carry on.
  const summary = p.locator(".turn summary")
  await send("Permission test")
  await expect(summary).toContainText("Waiting for permission")
  await expect(p.locator(".permission")).toContainText(
    "Antigravity requests permission"
  )
  await expect(button("Allow for this thread")).toHaveCount(0)
  await summary.click()
  const activity = p.locator(".activity-log")
  await expect(activity).toContainText("Inspecting media")
  await expect(activity).toContainText("Running FFmpeg")
  await expect(activity).not.toContainText("token")
  await shot("permission")
  await button("Allow once").click()
  await expect(replies).toHaveCount(2)
  await expect(replies.last()).toContainText("Resumed with agy")
  await expect(replies.last().locator(".token-usage")).toContainText(
    /25% of 5h limit.*10% of weekly limit/
  )
  await send("Permission test")
  await button("Decline").click()
  await expect(replies).toHaveCount(3)
  await expect(p.locator(".turn")).toHaveCount(0)

  // Steer the running turn from the keyboard, with another message queued.
  await send("Steering test")
  await expect(summary).toContainText("Adjust caption timing")
  const mode = p.locator(".mini .send-mode")
  await choose(mode, "queue")
  await send("After that")
  await expect(p.locator(".queued")).toHaveCount(1)
  await shot("steer")
  await entry.click()
  await p.keyboard.type("Make them larger")
  await key("Meta+Enter")
  await expect(replies).toHaveCount(6)
  await expect(p.locator(".queued")).toHaveCount(0)
  await expect(replies.nth(3)).toContainText("I’ll adjust the captions.")
  await expect(p.locator(".sent > .sent-bubble").nth(-2)).toHaveText(
    "Make them larger"
  )
  await expect(p.locator(".sent > .sent-bubble").last()).toHaveText(
    "After that"
  )

  // Stopping keeps the message, ready to send again.
  await send("Please wait")
  await button("Stop").click()
  await expect(p.locator(".turn")).toContainText("Stopped")
  await expect(button("Send to Antigravity")).toBeVisible()

  // A new launch keeps the thread's agent, model and session choices.
  await app.close()
  await launch()
  await p.locator("aside").getByText("What can you do?").first().click()
  await expect(control("agent")).toHaveAccessibleName(/Antigravity/)
  await expect(control("model")).toHaveAccessibleName(/Gemini Hydrogen/)
  await expect(replies).toHaveCount(6)

  // Settings offers it for new threads.
  await p.getByTitle("Settings", { exact: true }).click()
  await expect.poll(async () => (await prefs())?.page).toBe("General")
  await prefs("visit", "Agents")
  await prefs("set", "provider", "agy")
  await expect.poll(async () => (await prefs()).state.provider).toBe("agy")
  await prefs("set", "model", "gemini-4-neon")
  await expect
    .poll(async () => (await prefs()).state.model)
    .toBe("gemini-4-neon")
  expect((await prefs()).state.labels["gemini-4-neon"]).toBe("Gemini Neon")
  await prefs("close")
  await key("Meta+n")
  await expect(control("agent")).toHaveAccessibleName(/Antigravity/)
  await expect(control("model")).toHaveAccessibleName(/Gemini Neon/)
  console.log("Passed Antigravity models, permissions, steering and restart")
} finally {
  await app?.close().catch(() => {})
  rmSync(profile, { recursive: true, force: true })
}
