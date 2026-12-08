// @vitest-environment happy-dom
import type { ErrorEvent } from "@sentry/nextjs"
import { beforeEach, describe, expect, it, vi } from "vitest"

type PageModifiers = typeof import("./page-modifiers")
type ClientFilters = typeof import("./client-filters")

const mismatchValue =
  "Minified React error #418; visit https://react.dev/errors/418?args[]=text&args[]= for the full message or use the non-minified dev environment for full errors and additional helpful warnings."

function reactErrorEvent(value: string = mismatchValue): ErrorEvent {
  return {
    type: undefined,
    exception: {
      values: [{ type: "Error", value, stacktrace: { frames: [{ function: "rL", filename: "app:///_next/static/chunks/4bd1b696-1.js" }] } }],
    },
  }
}

/**
 * Builds a fresh document with the given <html> attributes, <head> and <body> markup, as a
 * server render (plus any extension edits) would deliver it. Each test gets its own document,
 * so no observer from an earlier test is attached to it.
 */
function buildPage(htmlAttributes: string, head: string, body: string): Document {
  const page = document.implementation.createHTMLDocument("Memories")
  for (const pair of htmlAttributes.match(/[\w-]+="[^"]*"/g) ?? []) {
    const [name, value] = pair.split("=")
    page.documentElement.setAttribute(name, value.slice(1, -1))
  }
  page.head.innerHTML = head
  page.body.innerHTML = body
  return page
}

/** Lets MutationObserver callbacks run. */
async function flushMutations(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

const cleanPage = (): Document =>
  buildPage('lang="en" class="dark"', '<meta charset="utf-8">', '<div hidden=""></div><main><p>Get Started</p></main>')

describe("page modifier tracking (MEMORIES-7)", () => {
  let modifiers: PageModifiers
  let filters: ClientFilters

  beforeEach(async () => {
    vi.resetModules()
    modifiers = await import("./page-modifiers")
    filters = await import("./client-filters")
  })

  it("should parse the marker selector without throwing when used on a real document", () => {
    expect(() => cleanPage().querySelector(modifiers.PAGE_MODIFIER_SELECTOR)).not.toThrow()
  })

  it.each([
    ["Chrome Translate html class", 'lang="es" class="dark translated-ltr"', "", ""],
    ["Chrome Translate rtl html class", 'lang="ar" class="translated-rtl"', "", ""],
    ["Chrome Translate stylesheet", 'lang="en"', '<link type="text/css" rel="stylesheet" charset="UTF-8" href="https://www.gstatic.com/_/translate_http/_/ss/k=translate_http.tr.abc">', ""],
    ["Chrome Translate font wrappers", 'lang="en"', "", '<p><font dir="auto" style="vertical-align: inherit;"><font dir="auto" style="vertical-align: inherit;">Empezar</font></font></p>'],
    ["Dark Reader html attribute", 'lang="en" data-darkreader-mode="dynamic" data-darkreader-scheme="dark"', "", ""],
    ["Dark Reader meta tag", 'lang="en"', '<meta name="darkreader" content="abc123">', ""],
    ["Dark Reader style", 'lang="en"', '<style class="darkreader darkreader--sync" media="screen"></style>', ""],
    ["Noir html attribute", 'lang="en" data-noir-inline-color-scheme=""', "", ""],
    ["Noir style", 'lang="en"', '<style class="noir noir-dynamic" media="screen"></style>', ""],
    ["Edge translator title", 'lang="zh-CN"', '<title _msttexthash="10767809" _msthash="0">工具</title>', ""],
    ["Edge translator body element", 'lang="en"', "", '<button _msthash="6" _mstaria-label="150657" aria-label="搜索"></button>'],
  ])("should drop a hydration mismatch when the page shows %s at startup", (_name, htmlAttributes, head, body) => {
    modifiers.trackPageModifications(buildPage(htmlAttributes, `<meta charset="utf-8">${head}`, `<main>${body}</main>`))
    const event = reactErrorEvent()

    expect(filters.filterClientSentryEvent(event, {})).toBeNull()
  })

  // Microsoft Translator (Edge's built-in translation), as recorded in MEMORIES-7 replay
  // 023f84c4 (Edge 158, zh-CN): no <html> class, _msttexthash/_msthash on <title> and on the
  // translated <body> elements, text wrapped in <font _mstmutation="1"> without dir or style.
  it("should drop a hydration mismatch when Edge's translator marked the page before startup", () => {
    const page = buildPage(
      'lang="zh-CN" class="light"',
      '<meta charset="utf-8"><title _msttexthash="10767809" _msthash="0">工具</title>',
      '<p _msttexthash="5663684" _msthash="8"><font _mstmutation="1" _msttexthash="5663684" _msthash="8">开始使用</font></p>'
    )
    modifiers.trackPageModifications(page)

    expect(filters.filterClientSentryEvent(reactErrorEvent(), {})).toBeNull()
  })

  it("should drop a hydration mismatch when Edge's translator marks the title after startup and React then replaces it", async () => {
    const page = cleanPage()
    const title = page.createElement("title")
    page.head.appendChild(title)
    modifiers.trackPageModifications(page)

    title.setAttribute("_msttexthash", "10767809")
    title.setAttribute("_msthash", "0")
    await flushMutations()
    // React's root re-render after the mismatch replaces the <title> it owns.
    title.remove()

    expect(modifiers.hasPageModifierMarker(page)).toBe(false)
    expect(filters.filterClientSentryEvent(reactErrorEvent(), {})).toBeNull()
  })

  it("should drop a hydration mismatch when Edge's translator marks a body element after startup", async () => {
    const page = cleanPage()
    modifiers.trackPageModifications(page)

    const paragraph = page.querySelector("main p")
    paragraph?.setAttribute("_msthash", "8")
    await flushMutations()
    paragraph?.removeAttribute("_msthash")

    expect(modifiers.isTrackingPageModifications()).toBe(false)
    expect(filters.filterClientSentryEvent(reactErrorEvent(), {})).toBeNull()
  })

  it.each(["_msttexthash", "_mstaria-label"])(
    "should drop a hydration mismatch when Edge's translator sets only %s after startup",
    async (attribute) => {
      const page = cleanPage()
      modifiers.trackPageModifications(page)

      page.querySelector("main p")?.setAttribute(attribute, "150657")
      await flushMutations()

      expect(modifiers.isTrackingPageModifications()).toBe(false)
      expect(filters.filterClientSentryEvent(reactErrorEvent(), {})).toBeNull()
    }
  )

  it("should keep watching and keep a hydration mismatch when only unmarked body attributes change", async () => {
    const page = cleanPage()
    modifiers.trackPageModifications(page)

    page.querySelector("main p")?.setAttribute("data-state", "open")
    page.documentElement.setAttribute("lang", "zh-CN")
    await flushMutations()
    const event = reactErrorEvent()

    expect(modifiers.isTrackingPageModifications()).toBe(true)
    expect(filters.filterClientSentryEvent(event, {})).toBe(event)
  })

  it("should keep a hydration mismatch when the page has no modifier marker", () => {
    modifiers.trackPageModifications(cleanPage())
    const event = reactErrorEvent()

    expect(filters.filterClientSentryEvent(event, {})).toBe(event)
  })

  it("should keep a hydration mismatch when our own markup has an unmarked extra node", () => {
    modifiers.trackPageModifications(buildPage('lang="en"', '<meta charset="utf-8">', '<aside><style></style><style media="screen"></style></aside>'))
    const event = reactErrorEvent()

    expect(filters.filterClientSentryEvent(event, {})).toBe(event)
  })

  it("should drop a hydration mismatch when Translate marks the page after startup and React then strips the markers", async () => {
    const page = cleanPage()
    modifiers.trackPageModifications(page)

    // Chrome Translate starts after our script ran: html class and lang change.
    page.documentElement.setAttribute("class", "dark translated-ltr")
    page.documentElement.setAttribute("lang", "es")
    await flushMutations()
    // React's root re-render after the mismatch removes every <html> attribute.
    page.documentElement.getAttributeNames().forEach((name) => page.documentElement.removeAttribute(name))

    expect(modifiers.hasPageModifierMarker(page)).toBe(false)
    expect(filters.filterClientSentryEvent(reactErrorEvent(), {})).toBeNull()
  })

  it("should drop a hydration mismatch when Dark Reader adds its head style after startup", async () => {
    const page = cleanPage()
    modifiers.trackPageModifications(page)

    const style = page.createElement("style")
    style.className = "darkreader darkreader--fallback"
    page.head.appendChild(style)
    await flushMutations()
    style.remove()

    expect(filters.filterClientSentryEvent(reactErrorEvent(), {})).toBeNull()
  })

  it("should stay modified and stop watching when the first marker is seen", async () => {
    const page = cleanPage()
    modifiers.trackPageModifications(page)
    expect(modifiers.isTrackingPageModifications()).toBe(true)

    page.documentElement.setAttribute("data-darkreader-mode", "dynamic")
    await flushMutations()
    page.documentElement.removeAttribute("data-darkreader-mode")
    page.documentElement.setAttribute("class", "light")
    await flushMutations()

    expect(modifiers.isTrackingPageModifications()).toBe(false)
    expect(modifiers.isPageModified(cleanPage())).toBe(true)
  })

  it("should keep watching when only unmarked html classes and head nodes change", async () => {
    const page = cleanPage()
    modifiers.trackPageModifications(page)

    page.documentElement.setAttribute("class", "light")
    page.head.appendChild(page.createElement("style"))
    await flushMutations()

    expect(modifiers.isTrackingPageModifications()).toBe(true)
    expect(modifiers.isPageModified(page)).toBe(false)
  })

  it("should not throw when the document has no root element", () => {
    const page = cleanPage()
    page.removeChild(page.documentElement)

    expect(() => modifiers.trackPageModifications(page)).not.toThrow()
    expect(modifiers.isTrackingPageModifications()).toBe(false)
  })

  it("should use the live document when tracking never started", () => {
    expect(modifiers.isPageModified(buildPage('class="translated-ltr"', "", ""))).toBe(true)
    expect(modifiers.isPageModified(cleanPage())).toBe(false)
  })

  it.each([
    ["#419 (server-aborted Suspense boundary)", "Minified React error #419; visit https://react.dev/errors/419 for the full message"],
    ["#423 (wrapped exception during hydration)", "Minified React error #423; visit https://react.dev/errors/423 for the full message"],
    ["#4180 (not #418)", "Minified React error #4180; visit https://react.dev/errors/4180 for the full message"],
    ["#310 (hooks error)", "Minified React error #310; visit https://react.dev/errors/310 for the full message"],
  ])("should keep React error %s when the page was translated", (_name, value) => {
    modifiers.trackPageModifications(buildPage('lang="es" class="translated-ltr"', "", ""))
    const event = reactErrorEvent(value)

    expect(filters.filterClientSentryEvent(event, {})).toBe(event)
  })

  it.each([
    "Hydration failed because the server rendered text didn't match the client.",
    "Minified React error #418; visit https://reactjs.org/docs/error-decoder.html?invariant=418 for the full message",
  ])("should drop '%s' when Noir changed the page", (value) => {
    modifiers.trackPageModifications(buildPage('lang="en" data-noir-inline-color-scheme=""', "", ""))

    expect(filters.filterClientSentryEvent(reactErrorEvent(value), {})).toBeNull()
  })
})
