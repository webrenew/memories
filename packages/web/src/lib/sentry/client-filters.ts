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
// Fetch failures surface through any extension that wraps window.fetch, even for our own requests.
const NETWORK_FAILURE_MESSAGE = /^(?:Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?)$/

/**
 * Returns the frame lines of a raw `Error.stack`. V8 frames start with "at " after a
 * message header; Gecko and JSC stacks have no header, so every non-empty line is a frame.
 */
function stackFrameLines(stack: string): string[] {
  const lines = stack
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  const v8Frames = lines.filter((line) => line.startsWith("at "))

  return v8Frames.length > 0 ? v8Frames : lines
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
  const originalException = hint.originalException
  if (!(originalException instanceof Error) || typeof originalException.stack !== "string") {
    return false
  }

  if (NETWORK_FAILURE_MESSAGE.test(originalException.message)) {
    return false
  }

  return isExtensionOnlyStack(originalException.stack)
}

export function filterClientSentryBreadcrumb(
  breadcrumb: Breadcrumb,
  _hint?: BreadcrumbHint
): Breadcrumb | null {
  return isInjectedHostBreadcrumb(breadcrumb) ? null : breadcrumb
}

export function filterClientSentryEvent(event: ErrorEvent, hint: EventHint): ErrorEvent | null {
  if (isInjectedHostNullTagNameError(event, hint) || isBrowserExtensionError(hint)) {
    return null
  }

  return event
}
