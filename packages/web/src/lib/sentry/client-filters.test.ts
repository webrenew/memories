import type { Breadcrumb, ErrorEvent } from "@sentry/nextjs"
import { describe, expect, it } from "vitest"

import { filterClientSentryBreadcrumb, filterClientSentryEvent } from "./client-filters"

const nullTagNameValue = "Cannot read properties of null (reading 'tagName')"

function errorEvent(event: Omit<ErrorEvent, "type">): ErrorEvent {
  return { type: undefined, ...event }
}

describe("client Sentry filters", () => {
  it("drops null tagName errors thrown by the injected browser host listener hook", () => {
    const event = errorEvent({
      exception: {
        values: [
          {
            type: "TypeError",
            value: nullTagNameValue,
            stacktrace: {
              frames: [
                { function: "tw._handleVisibilityChange", filename: "https://memories.sh/_next/static/chunks/app.js" },
                { function: "top.addEventListener", filename: "<anonymous>" },
                { function: "addEL_hook", filename: "<anonymous>" },
              ],
            },
          },
        ],
      },
    })

    expect(filterClientSentryEvent(event, {})).toBeNull()
  })

  it("drops null tagName errors when the injected host only appears in breadcrumbs", () => {
    const event = errorEvent({
      exception: {
        values: [{ type: "TypeError", value: nullTagNameValue }],
      },
      breadcrumbs: [
        {
          category: "console",
          message: "[jshost]\twindow.onpopstate\tencoded\t\tencoded",
          data: { logger: "console" },
        },
      ],
    })

    expect(filterClientSentryEvent(event, {})).toBeNull()
  })

  it("drops null tagName errors when injected host evidence is only in the Sentry hint", () => {
    const event = errorEvent({
      exception: {
        values: [{ type: "TypeError", value: nullTagNameValue }],
      },
    })
    const originalException = new TypeError(nullTagNameValue)
    originalException.stack = `TypeError: ${nullTagNameValue}
    at addEL_hook (<anonymous>:675:29)
    at top.addEventListener (<anonymous>:695:9)`

    expect(filterClientSentryEvent(event, { originalException })).toBeNull()
  })

  it("keeps same-message app errors without injected host evidence", () => {
    const event = errorEvent({
      exception: {
        values: [
          {
            type: "TypeError",
            value: nullTagNameValue,
            stacktrace: {
              frames: [
                { function: "renderLabel", filename: "https://memories.sh/_next/static/chunks/app.js" },
              ],
            },
          },
        ],
      },
    })

    expect(filterClientSentryEvent(event, {})).toBe(event)
  })

  it("drops GETJSURL null tagName errors from stack frames", () => {
    const event = errorEvent({
      exception: {
        values: [
          {
            type: "TypeError",
            value: nullTagNameValue,
            stacktrace: {
              frames: [
                { function: "scriptPath", filename: "<anonymous>" },
                { function: "GETJSURL", filename: "<anonymous>" },
              ],
            },
          },
        ],
      },
    })

    expect(filterClientSentryEvent(event, {})).toBeNull()
  })

  it("drops GETJSURL null tagName errors from Sentry hint evidence", () => {
    const event = errorEvent({
      exception: {
        values: [{ type: "TypeError", value: nullTagNameValue }],
      },
    })
    const originalException = new TypeError(nullTagNameValue)
    originalException.stack = `Error: GETJSURL
    at scriptPath (<anonymous>:174:17)`

    expect(filterClientSentryEvent(event, { originalException })).toBeNull()
  })

  describe("browser extension errors", () => {
    // Sentry's Next.js frame normalizer rewrites every frame origin to app://, so the stored
    // event only shows app:///executors/200.js. The raw extension URL survives in the hint.
    function rewrittenEvent(type: string, value: string, filename: string): ErrorEvent {
      return errorEvent({
        exception: {
          values: [{ type, value, stacktrace: { frames: [{ function: "E", filename }] } }],
        },
      })
    }

    function errorWithStack(error: Error, stack: string): Error {
      error.stack = stack
      return error
    }

    it("should drop the event when an extension's fetch hook reads M_ID of undefined (MEMORIES-P, MEMORIES-S)", () => {
      const value = "Cannot read properties of undefined (reading 'M_ID')"
      const event = rewrittenEvent("TypeError", value, "app:///executors/200.js")
      const originalException = errorWithStack(
        new TypeError(value),
        `TypeError: ${value}
    at E (chrome-extension://abcdefghijklmnopabcdefghijklmnop/executors/200.js:1:1442)
    at Y (chrome-extension://abcdefghijklmnopabcdefghijklmnop/executors/200.js:1:761)`
      )

      expect(filterClientSentryEvent(event, { originalException })).toBeNull()
    })

    it("should drop the event when two wallet extensions fight over window.ethereum (MEMORIES-T)", () => {
      const value = "Cannot set property ethereum of #<Window> which has only a getter"
      const event = rewrittenEvent("TypeError", value, "app:///js/inpage.bundle.js")
      const originalException = errorWithStack(
        new TypeError(value),
        `TypeError: ${value}
    at chrome-extension://dmkamcknogkgcdfhhbddcghachkejeap/js/inpage.bundle.js:1:23861
    at chrome-extension://dmkamcknogkgcdfhhbddcghachkejeap/js/inpage.bundle.js:1:23019`
      )

      expect(filterClientSentryEvent(event, { originalException })).toBeNull()
    })

    it("should drop the event when MetaMask's inpage script fails to connect (MEMORIES-R)", () => {
      const event = rewrittenEvent("i", "Failed to connect to MetaMask", "app:///scripts/inpage.js")
      const cause = errorWithStack(
        new Error("MetaMask extension not found"),
        `Error: MetaMask extension not found
    at chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn/scripts/inpage.js:9:3049`
      )
      const originalException = errorWithStack(
        new Error("Failed to connect to MetaMask", { cause }),
        `i: Failed to connect to MetaMask
    at Object.connect (chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn/scripts/inpage.js:9:6166)
    at async new Promise (<anonymous>)`
      )

      expect(filterClientSentryEvent(event, { originalException })).toBeNull()
    })

    it.each([
      ["Firefox", "connect@moz-extension://0b1c2d3e-aaaa-bbbb-cccc-1234567890ab/content.js:4:10\n"],
      ["Safari", "connect@safari-web-extension://ABCDEF12-3456-7890-ABCD-EF1234567890/content.js:4:10"],
      ["Safari masked", "connect@webkit-masked-url://hidden/:4:10\nforEach@[native code]"],
    ])("should drop the event when every frame is a %s extension frame", (_browser, stack) => {
      const event = rewrittenEvent("Error", "Extension failure", "app:///content.js")
      const originalException = errorWithStack(new Error("Extension failure"), stack)

      expect(filterClientSentryEvent(event, { originalException })).toBeNull()
    })

    it.each([
      ["a V8 frame from our bundle", "    at loadKeys (https://memories.sh/_next/static/chunks/app/api-keys/page-0123abcd.js:1:2048)"],
      ["a route-group chunk URL with parentheses", "    at f (https://memories.sh/_next/static/chunks/app/(dash)/page-1.js:1:2)"],
      ["a V8 eval frame", "    at eval (eval at f (https://memories.sh/_next/static/chunks/a.js:1:2), <anonymous>:1:1)"],
      ["a blob frame", "    at w (blob:https://memories.sh/0b1c2d3e-aaaa-bbbb-cccc-1234567890ab:1:2)"],
    ])("should keep the event when a V8 extension stack also has %s", (_frame, ownFrame) => {
      const value = "Cannot read properties of undefined (reading 'M_ID')"
      const event = rewrittenEvent("TypeError", value, "app:///executors/200.js")
      const originalException = errorWithStack(
        new TypeError(value),
        `TypeError: ${value}
    at E (chrome-extension://abcdefghijklmnopabcdefghijklmnop/executors/200.js:1:1442)
${ownFrame}`
      )

      expect(filterClientSentryEvent(event, { originalException })).toBe(event)
    })

    it.each([
      ["a Safari inline page script frame", "global code@https://memories.sh/docs/getting-started:12:3"],
      ["a Safari bare URL frame", "https://memories.sh/_next/static/chunks/a.js:1:2"],
      ["a Firefox eval frame", "f@https://memories.sh/_next/static/chunks/a.js line 2 > eval:1:1"],
      ["a Firefox bundle frame", "loadKeys@https://memories.sh/_next/static/chunks/a.js:1:2"],
    ])("should keep the event when a Gecko or JSC extension stack also has %s", (_frame, ownFrame) => {
      const event = rewrittenEvent("Error", "Extension failure", "app:///content.js")
      const originalException = errorWithStack(
        new Error("Extension failure"),
        `connect@moz-extension://0b1c2d3e-aaaa-bbbb-cccc-1234567890ab/content.js:4:10
${ownFrame}`
      )

      expect(filterClientSentryEvent(event, { originalException })).toBe(event)
    })

    it.each([
      "Failed to fetch",
      "Load failed",
      "Load failed (memories.sh)",
      "NetworkError when attempting to fetch resource.",
      "The user aborted a request.",
      "The operation was aborted.",
    ])("should keep the event when a fetch-wrapping extension is the only frame of '%s'", (message) => {
      const event = rewrittenEvent("TypeError", message, "app:///executors/200.js")
      const originalException = errorWithStack(
        new TypeError(message),
        `TypeError: ${message}
    at window.fetch (chrome-extension://abcdefghijklmnopabcdefghijklmnop/executors/200.js:1:300)`
      )

      expect(filterClientSentryEvent(event, { originalException })).toBe(event)
    })

    it("should drop the event when a JSC stack has a message header before extension frames", () => {
      const event = rewrittenEvent("Error", "Extension failure", "app:///content.js")
      const originalException = errorWithStack(
        new Error("Extension failure"),
        `Error: Extension failure
connect@safari-web-extension://ABCDEF12-3456-7890-ABCD-EF1234567890/content.js:4:10`
      )

      expect(filterClientSentryEvent(event, { originalException })).toBeNull()
    })

    it("should keep the event when the stack is only a header that mentions an extension URL", () => {
      const message = "see chrome-extension://abcdefghijklmnopabcdefghijklmnop/x.js:1:1"
      const event = rewrittenEvent("Error", message, "<anonymous>")
      const originalException = errorWithStack(new Error(message), `Error: ${message}`)

      expect(filterClientSentryEvent(event, { originalException })).toBe(event)
    })

    it("should drop the event when an error from another realm has an extension-only stack", () => {
      const value = "Cannot read properties of undefined (reading 'M_ID')"
      const event = rewrittenEvent("TypeError", value, "app:///executors/200.js")
      // Errors from another realm fail `instanceof Error` but still carry message and stack.
      const originalException = {
        name: "TypeError",
        message: value,
        stack: `TypeError: ${value}
    at E (chrome-extension://abcdefghijklmnopabcdefghijklmnop/executors/200.js:1:1442)`,
      }

      expect(filterClientSentryEvent(event, { originalException })).toBeNull()
    })

    it("should keep the event when the stack also runs through our own bundle", () => {
      const value = "Cannot read properties of undefined (reading 'M_ID')"
      const event = rewrittenEvent("TypeError", value, "app:///executors/200.js")
      const originalException = errorWithStack(
        new TypeError(value),
        `TypeError: ${value}
    at E (chrome-extension://abcdefghijklmnopabcdefghijklmnop/executors/200.js:1:1442)
    at loadKeys (https://memories.sh/_next/static/chunks/app/api-keys/page-0123abcd.js:1:2048)`
      )

      expect(filterClientSentryEvent(event, { originalException })).toBe(event)
    })

    it("should keep the event when the stack has only our own frames", () => {
      const value = "Cannot read properties of undefined (reading 'M_ID')"
      const event = rewrittenEvent("TypeError", value, "app:///_next/static/chunks/app.js")
      const originalException = errorWithStack(
        new TypeError(value),
        `TypeError: ${value}
    at loadKeys (https://memories.sh/_next/static/chunks/app.js:1:2048)`
      )

      expect(filterClientSentryEvent(event, { originalException })).toBe(event)
    })

    it("should keep the event when the error has only native frames", () => {
      const event = rewrittenEvent("Error", "chrome-extension://abc/x.js:1:1 failed", "<anonymous>")
      const originalException = errorWithStack(
        new Error("chrome-extension://abc/x.js:1:1 failed"),
        `Error: chrome-extension://abc/x.js:1:1 failed
    at new Promise (<anonymous>)`
      )

      expect(filterClientSentryEvent(event, { originalException })).toBe(event)
    })

    it("should keep the event when originalException has no stack", () => {
      const event = rewrittenEvent("Error", "Non-Error rejection", "<anonymous>")

      expect(filterClientSentryEvent(event, { originalException: { reason: "not an error" } })).toBe(event)
    })

    it("should keep the event when the hint has no originalException", () => {
      const event = rewrittenEvent("Error", "No hint", "app:///executors/200.js")

      expect(filterClientSentryEvent(event, {})).toBe(event)
    })
  })

  describe("hydration errors on pages changed by a translator or dark-mode extension", () => {
    const hydrationValue =
      "Minified React error #418; visit https://react.dev/errors/418?args[]=text&args[]= for the full message or use the non-minified dev environment for full errors and additional helpful warnings."

    function hydrationEvent(value: string = hydrationValue): ErrorEvent {
      return errorEvent({
        exception: {
          values: [
            {
              type: "Error",
              value,
              stacktrace: { frames: [{ function: "rL", filename: "app:///_next/static/chunks/4bd1b696-1.js" }] },
            },
          ],
        },
      })
    }

    /** A document stand-in whose querySelector matches when any listed marker appears in the selector list. */
    function documentWith(...markers: string[]): { querySelector: (selectors: string) => object | null } {
      return {
        querySelector: (selectors: string) =>
          markers.some((marker) => selectors.split(",").map((s) => s.trim()).includes(marker)) ? {} : null,
      }
    }

    it.each([
      ["Chrome Translate font wrappers", 'font[dir="auto"][style*="vertical-align: inherit"]'],
      ["Chrome Translate html class", "html.translated-ltr"],
      ["Chrome Translate stylesheet", 'link[href*="translate_http"]'],
      ["Dark Reader html attribute", "html[data-darkreader-mode]"],
      ["Dark Reader sync style", "style.darkreader"],
      ["Noir html attribute", "html[data-noir-inline-color-scheme]"],
      ["Noir style", "style.noir"],
    ])("should drop a React hydration error when the page shows %s (MEMORIES-7)", (_name, marker) => {
      const event = hydrationEvent()

      expect(filterClientSentryEvent(event, {}, documentWith(marker))).toBeNull()
    })

    it.each([
      "Minified React error #423; visit https://react.dev/errors/423 for the full message",
      "Hydration failed because the server rendered HTML didn't match the client.",
    ])("should drop '%s' when Dark Reader changed the page", (value) => {
      expect(filterClientSentryEvent(hydrationEvent(value), {}, documentWith("style.darkreader"))).toBeNull()
    })

    it("should keep a React hydration error when the page shows no translator or extension marker", () => {
      const event = hydrationEvent()

      expect(filterClientSentryEvent(event, {}, documentWith())).toBe(event)
    })

    it("should keep a React hydration error when there is no document", () => {
      const event = hydrationEvent()

      expect(filterClientSentryEvent(event, {}, undefined)).toBe(event)
    })

    it("should keep a non-hydration error when the page was translated", () => {
      const event = hydrationEvent("Minified React error #310; visit https://react.dev/errors/310 for the full message")

      expect(filterClientSentryEvent(event, {}, documentWith("html.translated-ltr"))).toBe(event)
    })

    it("should keep the event when reading the document throws", () => {
      const event = hydrationEvent()
      const throwingDocument = {
        querySelector: (): object | null => {
          throw new Error("SecurityError")
        },
      }

      expect(filterClientSentryEvent(event, {}, throwingDocument)).toBe(event)
    })
  })

  it("drops injected host console breadcrumbs", () => {
    const breadcrumb: Breadcrumb = {
      category: "console",
      message: "[jshost]\teval\tZG9jdW1lbnQuYm9keQ==\tMjU1NDMy",
      data: { logger: "console" },
    }

    expect(filterClientSentryBreadcrumb(breadcrumb)).toBeNull()
  })

  it("drops rrweb console breadcrumbs caused by the same listener hook", () => {
    const breadcrumb: Breadcrumb = {
      category: "console",
      message: "TypeError: Cannot read properties of null (reading 'tagName')",
      data: {
        logger: "console",
        arguments: [
          {
            message: nullTagNameValue,
            stack: `TypeError: ${nullTagNameValue}
    at addEL_hook (<anonymous>:675:29)
    at top.addEventListener (<anonymous>:695:9)
    at rK.startRecording (https://memories.sh/_next/static/chunks/replay.js:2:5903)`,
          },
        ],
      },
    }

    expect(filterClientSentryBreadcrumb(breadcrumb)).toBeNull()
  })

  it("drops GETJSURL console breadcrumbs", () => {
    const breadcrumb: Breadcrumb = {
      category: "console",
      message: "Error: GETJSURL at addEL_hook",
      data: { logger: "console" },
    }

    expect(filterClientSentryBreadcrumb(breadcrumb)).toBeNull()
  })

  it("keeps ordinary console breadcrumbs", () => {
    const breadcrumb: Breadcrumb = {
      category: "console",
      message: "Loaded dashboard",
      data: { logger: "console" },
    }

    expect(filterClientSentryBreadcrumb(breadcrumb)).toBe(breadcrumb)
  })
})
