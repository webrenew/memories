import type { Breadcrumb, BreadcrumbHint, ErrorEvent, EventHint, StackFrame } from "@sentry/nextjs"

const INJECTED_HOST_PREFIX = "[jshost]"
const NULL_TAG_NAME_MESSAGE = "Cannot read properties of null (reading 'tagName')"

function valueToSearchText(value: unknown): string {
  if (typeof value === "string") {
    return value
  }

  if (value instanceof Error) {
    return `${value.name} ${value.message} ${value.stack ?? ""}`
  }

  if (value && typeof value === "object") {
    const errorLike = value as { message?: unknown; name?: unknown; stack?: unknown }
    return [errorLike.name, errorLike.message, errorLike.stack].filter(Boolean).join(" ")
  }

  return ""
}

function breadcrumbText(breadcrumb: Breadcrumb): string {
  const args = breadcrumb.data?.arguments
  const argText = Array.isArray(args) ? args.map(valueToSearchText).join(" ") : valueToSearchText(args)

  return [breadcrumb.message, argText, valueToSearchText(breadcrumb.data?.logger)].filter(Boolean).join(" ")
}

function isInjectedHostBreadcrumb(breadcrumb: Breadcrumb): boolean {
  const text = breadcrumbText(breadcrumb)

  return (
    breadcrumb.category === "console" &&
    (text.includes(INJECTED_HOST_PREFIX) ||
      (text.includes(NULL_TAG_NAME_MESSAGE) && text.includes("addEL_hook")) ||
      text.includes("GETJSURL"))
  )
}

function frameText(frame: StackFrame): string {
  return [frame.function, frame.filename, frame.abs_path].filter(Boolean).join(" ")
}

function hasInjectedHostFrame(event: ErrorEvent): boolean {
  const frames =
    event.exception?.values?.flatMap((exception) => exception.stacktrace?.frames ?? []) ?? []
  const text = frames.map(frameText).join(" ")

  return text.includes("addEL_hook") || text.includes("scriptPath (<anonymous>") || text.includes("GETJSURL")
}

function hasInjectedHostHint(hint: EventHint): boolean {
  const text = valueToSearchText(hint.originalException)

  return text.includes("addEL_hook") || text.includes(INJECTED_HOST_PREFIX) || text.includes("GETJSURL")
}

function exceptionText(event: ErrorEvent, hint: EventHint): string {
  const exceptionValues = event.exception?.values ?? []
  const eventText = [
    event.message,
    ...exceptionValues.flatMap((exception) => [exception.type, exception.value]),
  ]
    .filter(Boolean)
    .join(" ")

  return [eventText, valueToSearchText(hint.originalException)].filter(Boolean).join(" ")
}

function isInjectedHostNullTagNameError(event: ErrorEvent, hint: EventHint): boolean {
  const text = exceptionText(event, hint)

  if (!text.includes(NULL_TAG_NAME_MESSAGE)) {
    return false
  }

  // exceptionText gates on the normalized event/originalException message.
  // The checks below separately prove the stack or breadcrumb came from the injected host hook.
  return (
    hasInjectedHostFrame(event) ||
    hasInjectedHostHint(hint) ||
    event.breadcrumbs?.some(isInjectedHostBreadcrumb) === true
  )
}

// A frame line that ends in a browser extension script location, in V8 ("at fn (url:1:2)",
// "at url:1:2") or Gecko/JSC ("fn@url:1:2") form. Safari masks extension script URLs as
// webkit-masked-url://hidden/.
const EXTENSION_FRAME =
  /(?:^|[\s(@])(?:(?:chrome|moz|safari|safari-web|ms-browser)-extension:\/\/|webkit-masked-url:\/\/hidden\/)\S*?:\d+(?::\d+)?\)?$/i
// A frame line with no script URL, such as "at new Promise (<anonymous>)" or "forEach@[native code]".
const NATIVE_FRAME = /(?:\((?:<anonymous>|native|index \d+)\)|^at <anonymous>|\[native code\])$/
// Fetch failures and aborts surface through any extension that wraps window.fetch, even for
// our own requests. Prefix match, so engine suffixes such as "Load failed (host)" still match.
const NETWORK_FAILURE_MESSAGE =
  /^(?:failed to fetch|load failed|networkerror\b|network request failed|the user aborted a request|the operation was aborted)/i
// A "Name: message" header line, as V8 (and some JSC builds) put before the frames.
const MESSAGE_HEADER = /^[\w$.]+: /

/**
 * Returns the frame lines of a raw `Error.stack`. V8 frames start with "at " after a
 * message header. Gecko and JSC stacks have no "at " prefix: every non-empty line is a
 * frame, except a leading "Name: message" header, which is dropped so that a stack with
 * no frames yields none.
 */
function stackFrameLines(stack: string): string[] {
  const lines = stack
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  const v8Frames = lines.filter((line) => line.startsWith("at "))
  if (v8Frames.length > 0) {
    return v8Frames
  }

  const [firstLine, ...rest] = lines
  return firstLine !== undefined && MESSAGE_HEADER.test(firstLine) ? rest : lines
}

/**
 * Reads `stack` and `message` from a thrown value. Duck-typed rather than
 * `instanceof Error`, so errors created in another realm (an iframe or an extension's
 * isolated world) are read too. Returns null when there is no string stack.
 */
function readErrorStack(value: unknown): { stack: string; message: string } | null {
  if (typeof value !== "object" || value === null || !("stack" in value)) {
    return null
  }

  if (typeof value.stack !== "string") {
    return null
  }

  const message = "message" in value && typeof value.message === "string" ? value.message : ""
  return { stack: value.stack, message }
}

/**
 * True when every frame line is an extension script frame or a native frame, and at least
 * one is an extension frame. Any line it cannot classify (our bundle, inline page scripts,
 * eval or blob frames) means the stack is not extension-only, so the event is kept.
 */
function isExtensionOnlyStack(stack: string): boolean {
  const frames = stackFrameLines(stack)

  return (
    frames.some((line) => EXTENSION_FRAME.test(line)) &&
    frames.every((line) => EXTENSION_FRAME.test(line) || NATIVE_FRAME.test(line))
  )
}

/**
 * True when the original error was thrown entirely inside browser extension scripts.
 *
 * The Next.js SDK rewrites every frame origin to `app://` before `beforeSend` runs, so an
 * extension frame such as `chrome-extension://<id>/scripts/inpage.js` reaches us as
 * `app:///scripts/inpage.js`. The raw `Error.stack` on the hint still holds the real URL,
 * so the check reads that. Network failures are never dropped here, because an extension
 * that wraps `fetch` puts only its own frames on the stack of our failed requests.
 */
function isBrowserExtensionError(hint: EventHint): boolean {
  const error = readErrorStack(hint.originalException)
  if (!error) {
    return false
  }

  if (NETWORK_FAILURE_MESSAGE.test(error.message)) {
    return false
  }

  return isExtensionOnlyStack(error.stack)
}

// React's hydration mismatch errors, matched the way Sentry Replay matches them before it
// raises a "Hydration Error" issue (production codes 418/419/422/423/425 and dev messages).
const REACT_HYDRATION_ERROR =
  /(?:react\.dev\/errors\/|reactjs\.org\/docs\/error-decoder\.html\?invariant=)(?:418|419|422|423|425)\b|does not match server-rendered HTML|Hydration failed because/i

// Markers that a translator or dark-mode extension rewrote the page's DOM. Their edits land
// before React hydrates, so React sees markup it did not render (MEMORIES-7 replays).
const PAGE_MODIFIER_SELECTOR = [
  // Chrome / Google Translate: <font> text wrappers, html class, injected stylesheet.
  'font[dir="auto"][style*="vertical-align: inherit"]',
  "html.translated-ltr",
  "html.translated-rtl",
  'link[href*="translate_http"]',
  // Dark Reader: html attributes, meta tag, and the sync <style> it inserts beside page styles.
  "html[data-darkreader-mode]",
  'meta[name="darkreader"]',
  "style.darkreader",
  // Noir (Safari dark mode): html attribute and its <style> elements.
  "html[data-noir-inline-color-scheme]",
  "style.noir",
].join(",")

/** The part of `Document` the hydration check reads; injectable for tests. */
interface SelectorRoot {
  querySelector(selectors: string): unknown
}

/** True when any exception value on the event is a React hydration mismatch error. */
function isReactHydrationError(event: ErrorEvent): boolean {
  return (event.exception?.values ?? []).some(
    (exception) => typeof exception.value === "string" && REACT_HYDRATION_ERROR.test(exception.value)
  )
}

/**
 * True when the document carries a translator or dark-mode extension marker. Any failure to
 * read the document counts as "not modified", so the event is kept.
 */
function isPageModifiedBeforeHydration(root: SelectorRoot | undefined): boolean {
  if (!root) {
    return false
  }

  try {
    return root.querySelector(PAGE_MODIFIER_SELECTOR) !== null
  } catch {
    return false
  }
}

/** The live document in the browser; undefined where there is none (server, tests). */
function currentDocument(): SelectorRoot | undefined {
  return typeof document === "undefined" ? undefined : document
}

export function filterClientSentryBreadcrumb(
  breadcrumb: Breadcrumb,
  _hint?: BreadcrumbHint
): Breadcrumb | null {
  return isInjectedHostBreadcrumb(breadcrumb) ? null : breadcrumb
}

/**
 * Client `beforeSend`. Drops injected-host errors, errors thrown only by extension scripts,
 * and React hydration errors on pages a translator or dark-mode extension rewrote.
 * Dropping the hydration error here also stops Sentry Replay from raising a "Hydration Error"
 * issue, because Replay adds that marker only to events that survive `beforeSend`.
 * `root` defaults to the live document; tests pass a stand-in.
 */
export function filterClientSentryEvent(
  event: ErrorEvent,
  hint: EventHint,
  root: SelectorRoot | undefined = currentDocument()
): ErrorEvent | null {
  if (isInjectedHostNullTagNameError(event, hint) || isBrowserExtensionError(hint)) {
    return null
  }

  if (isReactHydrationError(event) && isPageModifiedBeforeHydration(root)) {
    return null
  }

  return event
}
