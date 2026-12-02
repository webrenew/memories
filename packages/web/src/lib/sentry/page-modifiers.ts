// Detects pages that a translator or dark-mode extension rewrote before React hydrated
// (MEMORIES-7). React 19 re-renders the root after a hydration mismatch and, in doing so,
// strips <html> attributes and replaces the <head>/<body> nodes it owns, so by the time
// the error reaches `beforeSend` most markers can be gone. The tracker therefore records
// the first sighting of a marker in a sticky flag, starting before hydration.

// Markers seen in the MEMORIES-7 replay recordings.
export const PAGE_MODIFIER_SELECTOR = [
  // Chrome / Google Translate: html class, its stylesheet, and the <font> text wrappers.
  "html.translated-ltr",
  "html.translated-rtl",
  'link[href*="translate_http"]',
  'font[dir="auto"][style*="vertical-align: inherit"]',
  // Dark Reader: html attribute, meta tag, and its <style> elements.
  "html[data-darkreader-mode]",
  'meta[name="darkreader"]',
  "style.darkreader",
  // Noir (Safari dark mode): html attribute and its <style> elements.
  "html[data-noir-inline-color-scheme]",
  "style.noir",
].join(",")

// The <html> attributes the markers above live in.
const WATCHED_HTML_ATTRIBUTES = ["class", "data-darkreader-mode", "data-noir-inline-color-scheme"]

let pageModified = false
let observer: MutationObserver | null = null

/** True when the document carries a page-modifier marker right now. Never throws. */
export function hasPageModifierMarker(doc: Document): boolean {
  try {
    return doc.querySelector(PAGE_MODIFIER_SELECTOR) !== null
  } catch {
    return false
  }
}

/** Records a marker sighting once and stops watching. */
function markModified(): void {
  pageModified = true
  observer?.disconnect()
  observer = null
}

/**
 * Starts watching for page-modifier markers. Checks once now, then re-checks whenever an
 * <html> attribute in `WATCHED_HTML_ATTRIBUTES` or the <head> child list changes, and keeps
 * the result once a marker is seen. Call it before hydration (from instrumentation-client).
 */
export function trackPageModifications(doc: Document | undefined = currentDocument()): void {
  if (!doc || pageModified || observer) {
    return
  }

  if (hasPageModifierMarker(doc)) {
    markModified()
    return
  }

  if (typeof MutationObserver === "undefined") {
    return
  }

  observer = new MutationObserver(() => {
    if (hasPageModifierMarker(doc)) {
      markModified()
    }
  })
  observer.observe(doc.documentElement, { attributes: true, attributeFilter: WATCHED_HTML_ATTRIBUTES })
  if (doc.head) {
    observer.observe(doc.head, { childList: true })
  }
}

/**
 * True when a page-modifier marker was seen since tracking started, or is present now.
 * False where there is no document (server, node tests without a DOM).
 */
export function isPageModified(doc: Document | undefined = currentDocument()): boolean {
  if (pageModified) {
    return true
  }

  return doc !== undefined && hasPageModifierMarker(doc)
}

/** The live document in the browser; undefined where there is none. */
function currentDocument(): Document | undefined {
  return typeof document === "undefined" ? undefined : document
}
