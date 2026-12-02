// @vitest-environment happy-dom
import type { ErrorEvent } from "@sentry/nextjs"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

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

/** Replaces the test document with fresh markup, as a server render would deliver it. */
function loadPage(htmlAttributes: string, head: string, body: string): void {
  document.documentElement.getAttributeNames().forEach((name) => document.documentElement.removeAttribute(name))
  for (const pair of htmlAttributes.match(/[\w-]+="[^"]*"/g) ?? []) {
    const [name, value] = pair.split("=")
    document.documentElement.setAttribute(name, value.slice(1, -1))
  }
  document.head.innerHTML = head
  document.body.innerHTML = body
}

/** Lets MutationObserver callbacks run. */
async function flushMutations(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe("page modifier tracking (MEMORIES-7)", () => {
  let modifiers: PageModifiers
  let filters: ClientFilters

  beforeEach(async () => {
    vi.resetModules()
    loadPage('lang="en" class="dark"', '<meta charset="utf-8"><title>Memories</title>', '<div hidden=""></div><main><p>Get Started</p></main>')
    modifiers = await import("./page-modifiers")
    filters = await import("./client-filters")
  })

  afterEach(() => {
    loadPage("", "", "")
  })

  it("should parse the marker selector without throwing when used on a real document", () => {
    expect(() => document.querySelector(modifiers.PAGE_MODIFIER_SELECTOR)).not.toThrow()
  })

  it.each([
    ["Chrome Translate html class", 'lang="es" class="dark translated-ltr"', "", ""],
    ["Chrome Translate rtl html class", 'lang="ar" class="translated-rtl"', "", ""],
    ["Chrome Translate stylesheet", 'lang="en"', '<link type="text/css" charset="UTF-8" href="https://www.gstatic.com/_/translate_http/_/ss/k=translate_http.tr.abc">', ""],
    ["Chrome Translate font wrappers", 'lang="en"', "", '<p><font dir="auto" style="vertical-align: inherit;"><font dir="auto" style="vertical-align: inherit;">Empezar</font></font></p>'],
    ["Dark Reader html attribute", 'lang="en" data-darkreader-mode="dynamic" data-darkreader-scheme="dark"', "", ""],
    ["Dark Reader meta tag", 'lang="en"', '<meta name="darkreader" content="abc123">', ""],
    ["Dark Reader style", 'lang="en"', '<style class="darkreader darkreader--sync" media="screen"></style>', ""],
    ["Noir html attribute", 'lang="en" data-noir-inline-color-scheme=""', "", ""],
    ["Noir style", 'lang="en"', '<style class="noir noir-dynamic" media="screen"></style>', ""],
  ])("should drop a hydration mismatch when the page shows %s at startup", (_name, htmlAttributes, head, body) => {
    loadPage(htmlAttributes, `<meta charset="utf-8">${head}`, `<main>${body}</main>`)
    modifiers.trackPageModifications(document)
    const event = reactErrorEvent()

    expect(filters.filterClientSentryEvent(event, {})).toBeNull()
  })

  it("should keep a hydration mismatch when the page has no modifier marker", () => {
    modifiers.trackPageModifications(document)
    const event = reactErrorEvent()

    expect(filters.filterClientSentryEvent(event, {})).toBe(event)
  })

  it("should keep a hydration mismatch when our own markup has an unmarked extra node", () => {
    loadPage('lang="en"', '<meta charset="utf-8">', '<aside><style></style><style media="screen"></style></aside>')
    modifiers.trackPageModifications(document)
    const event = reactErrorEvent()

    expect(filters.filterClientSentryEvent(event, {})).toBe(event)
  })

  it("should drop a hydration mismatch when Translate marks the page after startup and React then strips the markers", async () => {
    modifiers.trackPageModifications(document)

    // Chrome Translate starts after our script ran: html class and lang change.
    document.documentElement.setAttribute("class", "dark translated-ltr")
    document.documentElement.setAttribute("lang", "es")
    await flushMutations()
    // React's root re-render after the mismatch removes every <html> attribute.
    document.documentElement.getAttributeNames().forEach((name) => document.documentElement.removeAttribute(name))
    const event = reactErrorEvent()

    expect(modifiers.hasPageModifierMarker(document)).toBe(false)
    expect(filters.filterClientSentryEvent(event, {})).toBeNull()
  })

  it("should drop a hydration mismatch when Dark Reader adds its head style after startup", async () => {
    modifiers.trackPageModifications(document)

    const style = document.createElement("style")
    style.className = "darkreader darkreader--fallback"
    document.head.appendChild(style)
    await flushMutations()
    style.remove()

    expect(filters.filterClientSentryEvent(reactErrorEvent(), {})).toBeNull()
  })

  it.each([
    ["#419 (server-aborted Suspense boundary)", "Minified React error #419; visit https://react.dev/errors/419 for the full message"],
    ["#423 (wrapped exception during hydration)", "Minified React error #423; visit https://react.dev/errors/423 for the full message"],
    ["#4180 (not #418)", "Minified React error #4180; visit https://react.dev/errors/4180 for the full message"],
    ["#310 (hooks error)", "Minified React error #310; visit https://react.dev/errors/310 for the full message"],
  ])("should keep React error %s when the page was translated", (_name, value) => {
    loadPage('lang="es" class="translated-ltr"', "", "")
    modifiers.trackPageModifications(document)
    const event = reactErrorEvent(value)

    expect(filters.filterClientSentryEvent(event, {})).toBe(event)
  })

  it.each([
    "Hydration failed because the server rendered text didn't match the client.",
    "Minified React error #418; visit https://reactjs.org/docs/error-decoder.html?invariant=418 for the full message",
  ])("should drop '%s' when Noir changed the page", (value) => {
    loadPage('lang="en" data-noir-inline-color-scheme=""', "", "")
    modifiers.trackPageModifications(document)

    expect(filters.filterClientSentryEvent(reactErrorEvent(value), {})).toBeNull()
  })
})
