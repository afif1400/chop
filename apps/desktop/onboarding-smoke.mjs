import { setTheme } from "./theme-smoke.mjs"
import { _electron as electron, expect } from "@playwright/test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

delete process.env.ELECTRON_RUN_AS_NODE
const profile = mkdtempSync(join(tmpdir(), "chop-guide-"))
const app = await electron.launch({
  cwd: import.meta.dirname,
  executablePath: process.env.CHOP_APP || (await import("electron")).default,
  args: [
    ...(process.env.CHOP_APP ? [] : ["."]),
    "--chop-test",
    "--user-data-dir=" + profile,
  ],
})
const p = await app.firstWindow()
const shot = async (name) => {
  if (!process.env.CHOP_SHOTS) return
  await p.waitForTimeout(500)
  await p.screenshot({
    path: join(process.env.CHOP_SHOTS, name + ".png"),
    scale: "css",
  })
}
const button = (name) => p.getByRole("button", { name, exact: true })
const key = (key) => p.keyboard.press(key)
const entry = p.locator(".entry")
const scene = p.locator(".guide-scene")
const welcome = button("Set up Chop")
const fixture = async (tools, status = "Signed in") =>
  app.evaluate(
    ({ ipcMain }, [tools, status]) => {
      for (const [key, value] of Object.entries({
        tools,
        authStatus: status,
      })) {
        ipcMain.removeHandler("chop:" + key)
        ipcMain.handle("chop:" + key, () => value)
      }
    },
    [tools, status]
  )
try {
  p.setDefaultTimeout(5000)
  p.on("pageerror", console.error)
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].webContents.focus()
  )
  await expect(welcome).toBeFocused()
  await expect(scene).toBeEmpty()
  await expect(scene).toHaveCSS("background-image", /meadow|dusk/)
  await expect(p.locator(".guide video")).toHaveCount(0)
  await shot("welcome-full")
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(940, 620)
  )
  await fixture({
    Codex: false,
    "Claude Code": false,
    Antigravity: false,
    FFmpeg: false,
    FFprobe: false,
    Chrome: false,
  })
  for (const theme of ["light", "dark"]) {
    await setTheme(app, p, theme)
    await expect(scene).toHaveCSS(
      "background-image",
      theme === "dark" ? /dusk/ : /meadow/
    )
    await expect(scene).toBeInViewport({ ratio: 1 })
    await expect(button("Open sample project")).toBeInViewport({ ratio: 1 })
    await shot("welcome-" + theme)
    await welcome.press("Enter")
    await button("Codex").click()
    await button("Check again").click()
    await expect(p.getByText(/chatgpt.com\/codex\/install/)).toBeVisible()
    await expect(p.locator(".guide")).not.toContainText(
      /brew|FFmpeg|Chrome|Whisper/i
    )
    await expect(p.locator(".guide-command")).toHaveCount(1)
    expect(
      await p
        .locator(".guide-command span")
        .evaluate((el) => el.scrollWidth <= el.clientWidth)
    ).toBe(true)
    await expect(button("Continue for now")).toBeInViewport({ ratio: 1 })
    await expect(scene).toBeEmpty()
    await shot("guide-missing-" + theme)
    // All three agents share one row, without clipped or wrapped names.
    const tabs = p.locator(".agent-tabs button")
    await expect(tabs).toHaveText(["Codex", "Claude Code", "Antigravity"])
    expect(
      await tabs.evaluateAll((els) => {
        const row = els[0].parentElement.getBoundingClientRect()
        return els.every((el) => {
          const box = el.getBoundingClientRect()
          const range = document.createRange()
          range.selectNodeContents(el)
          const text = range.getBoundingClientRect()
          return (
            box.top === els[0].getBoundingClientRect().top &&
            box.right <= row.right &&
            text.left >= box.left &&
            text.right <= box.right &&
            range.getClientRects().length === 2
          )
        })
      })
    ).toBe(true)
    await button("Claude Code").focus()
    await key("Tab")
    await expect(button("Antigravity")).toBeFocused()
    await key("Enter")
    await expect(button("Antigravity")).toHaveAttribute("aria-pressed", "true")
    await expect(button("Antigravity CLI")).toBeVisible()
    await expect(p.getByText("Not installed")).toBeVisible()
    await expect(
      button("Copy curl -fsSL https://antigravity.google/cli/install.sh | bash")
    ).toBeInViewport({ ratio: 1 })
    await expect(button("Continue for now")).toBeInViewport({ ratio: 1 })
    await shot("guide-antigravity-missing-" + theme)
    await key("Shift+Tab")
    await key("Shift+Tab")
    await expect(button("Codex")).toBeFocused()
    await key("Space")
    await expect(button("Codex")).toHaveAttribute("aria-pressed", "true")
    await expect(p.getByText(/chatgpt.com\/codex\/install/)).toBeVisible()
    await key("Escape")
    await expect(welcome).toBeFocused()
  }
  await welcome.click()
  await p.evaluate(() => {
    Object.defineProperty(navigator.clipboard, "writeText", {
      value: async (value) => {
        globalThis.copiedCommand = value
      },
    })
  })
  await fixture({ Codex: true }, "Sign in")
  await button("Check again").click()
  await expect(button("Copy codex login")).toBeVisible()
  await shot("guide-sign-in")
  await button("Terminal").press("Enter")
  await button("Copy codex login").press("Enter")
  await expect(p.getByText("Copied")).toBeVisible()
  expect(await p.evaluate(() => globalThis.copiedCommand)).toBe("codex login")
  // Antigravity: signed out, then signed in, kept across a reload.
  await fixture({ Codex: true, Antigravity: true }, "Sign in")
  await button("Check again").click()
  await button("Antigravity").press("Enter")
  await expect(p.getByText("Sign in", { exact: true })).toBeVisible()
  await button("Copy agy login").press("Enter")
  await expect(p.getByText("Copied")).toBeVisible()
  expect(await p.evaluate(() => globalThis.copiedCommand)).toBe("agy login")
  await shot("guide-antigravity-sign-in")
  await fixture({ Codex: true, Antigravity: true })
  await p.evaluate(() => window.dispatchEvent(new Event("focus")))
  await expect(
    p.getByText("You’re ready to edit with Antigravity.")
  ).toBeVisible()
  await expect(p.locator(".guide-command")).toHaveCount(0)
  for (const theme of ["light", "dark"]) {
    await setTheme(app, p, theme)
    await shot("guide-antigravity-ready-" + theme)
  }
  await p.reload()
  await expect(button("Antigravity")).toHaveAttribute("aria-pressed", "true")
  await button("Codex").press("Enter")
  await expect(p.getByText("You’re ready to edit with Codex.")).toBeVisible()
  await fixture({ Codex: true }, "Sign in")
  await key("Meta+[")
  await expect(welcome).toBeFocused()
  await key("Enter")
  await button("Claude Code").click()
  await expect(p.getByText(/claude.ai\/install/)).toBeVisible()
  await p.reload()
  await expect(scene).toBeEmpty()
  await expect(button("Claude Code")).toHaveAttribute("aria-pressed", "true")
  const tools = {
    Codex: true,
    "Claude Code": true,
    FFmpeg: true,
    FFprobe: true,
    Chrome: true,
    Whisper: true,
  }
  await fixture(tools, "Sign in")
  await button("Check again").click()
  await expect(p.getByText("Sign in", { exact: true })).toBeVisible()
  await expect(p.getByText("claude auth login")).toBeVisible()
  await fixture(tools)
  await p.evaluate(() => window.dispatchEvent(new Event("focus")))
  await expect(p.getByText("Signed in")).toBeVisible()
  await expect(p.locator(".guide-command")).toHaveCount(0)
  await shot("guide-ready")
  await button("Start editing").press("Enter")
  await expect(entry).toBeFocused()
  await expect(p.locator(".agent-controls")).toContainText("Claude")
  await p.reload()
  await expect(entry).toBeFocused()
  // Antigravity's picker follows its model list. An unknown agent is ignored.
  await app.evaluate(({ ipcMain }) => {
    globalThis.agyModels = []
    globalThis.menus = []
    ipcMain.removeHandler("chop:models")
    ipcMain.handle("chop:models", () => ({
      models: [],
      codex: { model: "", effort: "" },
      claude: { model: "", effort: "" },
      agy: { model: "", effort: "" },
      agyModels: globalThis.agyModels,
    }))
    ipcMain.removeHandler("chop:menu")
    ipcMain.handle("chop:menu", (_, options) => {
      globalThis.menus.push(options)
      return globalThis.pick
    })
  })
  const agent = p.locator('.agent-controls [data-control="combined"]')
  const pick = async (id) => {
    const count = await app.evaluate((_, id) => {
      globalThis.pick = id
      return globalThis.menus.length
    }, id)
    await agent.evaluate((el) => el.click())
    await expect
      .poll(() => app.evaluate(() => globalThis.menus.length))
      .toBe(count + 1)
    return app.evaluate(() => globalThis.menus.at(-1).map((o) => o.label))
  }
  const levels = async () => {
    const labels = await pick()
    return labels.slice(labels.indexOf("Reasoning effort") + 1)
  }
  const automatic = "Antigravity chooses"
  await pick("agent:agy")
  await expect(agent).toContainText("Antigravity")
  // Without a list, offer the common levels.
  await p.evaluate(() => window.dispatchEvent(new Event("focus")))
  await expect
    .poll(levels)
    .toEqual([automatic, "Low", "Medium", "High", "Extra high"])
  await app.evaluate(() => {
    globalThis.agyModels = [
      { slug: "gemini-4-neon", label: "Gemini Neon", levels: ["low", "high"] },
      { slug: "conductor", label: "Conductor", levels: [] },
    ]
  })
  await p.evaluate(() => window.dispatchEvent(new Event("focus")))
  await expect.poll(() => pick()).toContain("Gemini Neon")
  await pick("model:gemini-4-neon")
  await expect(agent).toContainText("Gemini Neon")
  expect(await levels()).toEqual([automatic, "Low", "High"])
  await pick("effort:high")
  await expect(agent).toContainText("High")
  await pick("model:conductor")
  await expect(agent).toContainText("Conductor")
  await expect(agent).not.toContainText("High")
  expect(await levels()).toEqual([automatic])
  await shot("picker-antigravity")
  await p.evaluate(() => {
    for (const key of Object.keys(localStorage).filter((k) =>
      k.includes("agentPicks")
    )) {
      const picks = JSON.parse(localStorage.getItem(key))
      for (const thread of Object.values(picks)) thread.agent = "unknown"
      localStorage.setItem(key, JSON.stringify(picks))
    }
    localStorage.setItem("agent", "unknown")
  })
  await p.reload()
  await expect(entry).toBeFocused()
  await expect(agent).toContainText("Codex")
  await expect(p.getByText("Start with a prompt")).toHaveCount(0)
  await expect(button("Try a title card")).toHaveCount(0)
  await expect(entry).toBeEmpty()
  for (const theme of ["dark", "light"]) {
    await setTheme(app, p, theme)
    await expect(p.locator(".bin")).toHaveCount(2)
    await expect(p.locator(".bins")).toBeInViewport({ ratio: 1 })
    await shot("empty-editor-" + theme)
  }
  await p.keyboard.type("My unsent idea")
  await app.evaluate(({ Menu }) =>
    Menu.getApplicationMenu().getMenuItemById("welcome").click()
  )
  await expect(welcome).toBeFocused()
  await key("Tab")
  await expect(button("Open sample project")).toBeFocused()
  await key("Enter")
  await expect(button("Edit timeline")).toBeVisible()
  const film = p.frameLocator(".composition").frameLocator("iframe")
  await expect(film.locator("#title")).toHaveText("Orbit")
  await key("Meta+k")
  await p.keyboard.type("Set up Chop")
  await key("Enter")
  await expect(button("Back to video")).toBeInViewport()
  await key("Escape")
  await expect(button("Edit timeline")).toBeVisible()
  await key("Meta+[")
  await expect(entry).toHaveText("My unsent idea")
  await p.reload()
  await expect(entry).toHaveText("My unsent idea")
  expect(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every((w) => !w.isVisible())
    )
  ).toBe(true)
  console.log(
    "Passed onboarding, tool checks, empty editor, optional sample and draft recovery"
  )
} catch (e) {
  console.error((await p.locator("body").innerText()).slice(0, 800))
  await shot("guide-failure")
  throw e
} finally {
  await app.close()
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
}
