// Detects pages that a translator or dark-mode extension rewrote before React hydrated
// (MEMORIES-7). React 19 re-renders the root after a hydration mismatch and, in doing so,
// strips <html> attributes and replaces the <head>/<body> nodes it owns, so by the time
// the error reaches `beforeSend` most markers can be gone. The tracker therefore records
// the first sighting of a marker in a sticky flag, starting before hydration.

// Markers on <html>. These are the signal the observer relies on: Chrome Translate always
// sets html.translated-*, Dark Reader html[data-darkreader-mode], Noir html[data-noir-*].
const HTML_MARKER_SELECTOR = [
  "html.translated-ltr",
  "html.translated-rtl",
  "html[data-darkreader-mode]",
  "html[data-noir-inline-color-scheme]",
].join(",")

// Markers these tools add to <head>: Translate's stylesheet, Dark Reader's meta and styles,
// Noir's styles.
const HEAD_MARKER_SELECTOR = ['link[href*="translate_http"]', 'meta[name="darkreader"]', "style.darkreader", "style.noir"].join(",")

// Every marker seen in the MEMORIES-7 replay recordings, for the whole-document check at
// startup and at report time. Includes Translate's <font> text wrappers in <body>.
export const PAGE_MODIFIER_SELECTOR = [
  HTML_MARKER_SELECTOR,
  HEAD_MARKER_SELECTOR,
  'font[dir="auto"][style*="vertical-align: inherit"]',
].join(",")

// The <html> attributes the HTML markers live in.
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

/** True when an element matches the selector. Never throws. */
function elementMatches(node: Node, selector: string): boolean {
  if (!(node instanceof Element)) {
    return false
  }

  try {
    return node.matches(selector)
  } catch {
    return false
  }
}

/**
 * True when a batch of mutations adds a marker. Checks only the mutated nodes: the <html>
 * element for attribute changes, the added nodes for <head> child-list changes.
 */
function mutationsAddMarker(mutations: MutationRecord[]): boolean {
  return mutations.some((mutation) => {
    if (mutation.type === "attributes") {
      return elementMatches(mutation.target, HTML_MARKER_SELECTOR)
    }

    return Array.from(mutation.addedNodes).some((node) => elementMatches(node, HEAD_MARKER_SELECTOR))
  })
}

/** Records a marker sighting once and stops watching. */
function markModified(): void {
  pageModified = true
  observer?.disconnect()
  observer = null
}

/**
 * Starts watching for page-modifier markers. Checks the whole document once now, then checks
 * each change to a watched <html> attribute or to the <head> child list, and keeps the result
 * once a marker is seen. Call it before hydration (from instrumentation-client).
 */
export function trackPageModifications(doc: Document | undefined = currentDocument()): void {
  if (!doc || pageModified || observer) {
    return
  }

  if (hasPageModifierMarker(doc)) {
    markModified()
    return
  }

  if (typeof MutationObserver === "undefined" || !doc.documentElement) {
    return
  }

  observer = new MutationObserver((mutations) => {
    if (mutationsAddMarker(mutations)) {
      markModified()
    }
  })
  observer.observe(doc.documentElement, { attributes: true, attributeFilter: WATCHED_HTML_ATTRIBUTES })
  if (doc.head) {
    observer.observe(doc.head, { childList: true })
  }
}

/** True while the tracker's observer is connected. */
export function isTrackingPageModifications(): boolean {
  return observer !== null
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
