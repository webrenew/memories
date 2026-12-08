// Detects pages that a translator (Chrome Translate, Edge's Microsoft Translator) or a
// dark-mode extension rewrote before React hydrated (MEMORIES-7). React 19 re-renders the
// root after a hydration mismatch and, in doing so, strips <html> attributes and replaces
// the <head>/<body> nodes it owns, so by the time the error reaches `beforeSend` most
// markers can be gone. The tracker therefore records the first sighting of a marker in a
// sticky flag, starting before hydration.

// Markers on <html>, watched through the attributes listed in WATCHED_HTML_ATTRIBUTES:
// Chrome Translate sets html.translated-*, Dark Reader html[data-darkreader-mode], Noir
// html[data-noir-*].
const HTML_MARKER_SELECTOR = [
  "html.translated-ltr",
  "html.translated-rtl",
  "html[data-darkreader-mode]",
  "html[data-noir-inline-color-scheme]",
].join(",")

// Markers these tools add to <head>: Translate's stylesheet, Dark Reader's meta and styles,
// Noir's styles.
const HEAD_MARKER_SELECTOR = ['link[href*="translate_http"]', 'meta[name="darkreader"]', "style.darkreader", "style.noir"].join(",")

// Microsoft Translator (Edge's built-in page translation) leaves no mark on <html>. It sets
// these attributes on each element it translates, <title> and <body> elements alike
// (_mstaria-label where it translated an aria-label). Its <font _mstmutation="1"> text
// wrappers lack the dir/style that Chrome Translate's carry; they match through _msthash.
const MICROSOFT_TRANSLATOR_ATTRIBUTES = ["_msttexthash", "_msthash", "_mstaria-label"]
const TRANSLATED_ELEMENT_SELECTOR = MICROSOFT_TRANSLATOR_ATTRIBUTES.map((name) => `[${name}]`).join(",")

// Markers an attribute change can add: the <html> markers, or a translated element anywhere.
const ATTRIBUTE_MARKER_SELECTOR = [HTML_MARKER_SELECTOR, TRANSLATED_ELEMENT_SELECTOR].join(",")

// Every marker seen in the MEMORIES-7 replay recordings, for the whole-document check at
// startup and at report time. Includes Translate's <font> text wrappers in <body>.
export const PAGE_MODIFIER_SELECTOR = [
  HTML_MARKER_SELECTOR,
  HEAD_MARKER_SELECTOR,
  'font[dir="auto"][style*="vertical-align: inherit"]',
  TRANSLATED_ELEMENT_SELECTOR,
].join(",")

// The <html> attributes the HTML markers live in.
const WATCHED_HTML_ATTRIBUTES = ["class", "data-darkreader-mode", "data-noir-inline-color-scheme"]

let pageModified = false
let observers: MutationObserver[] = []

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
 * True when a batch of mutations adds a marker. Checks only the mutated nodes: the changed
 * element for attribute changes, the added nodes for <head> child-list changes.
 */
function mutationsAddMarker(mutations: MutationRecord[]): boolean {
  return mutations.some((mutation) => {
    if (mutation.type === "attributes") {
      return elementMatches(mutation.target, ATTRIBUTE_MARKER_SELECTOR)
    }

    return Array.from(mutation.addedNodes).some((node) => elementMatches(node, HEAD_MARKER_SELECTOR))
  })
}

/** Records a marker sighting once and stops watching. */
function markModified(): void {
  pageModified = true
  observers.forEach((observer) => observer.disconnect())
  observers = []
}

/**
 * Starts watching for page-modifier markers. Checks the whole document once now, then checks
 * each change to a watched <html> attribute, to the <head> child list, or to a Microsoft
 * Translator attribute on any element, and keeps the result once a marker is seen. Call it
 * before hydration (from instrumentation-client).
 */
export function trackPageModifications(doc: Document | undefined = currentDocument()): void {
  if (!doc || pageModified || observers.length > 0) {
    return
  }

  if (hasPageModifierMarker(doc)) {
    markModified()
    return
  }

  if (typeof MutationObserver === "undefined" || !doc.documentElement) {
    return
  }

  const onMutations = (mutations: MutationRecord[]): void => {
    if (mutationsAddMarker(mutations)) {
      markModified()
    }
  }

  const rootObserver = new MutationObserver(onMutations)
  rootObserver.observe(doc.documentElement, { attributes: true, attributeFilter: WATCHED_HTML_ATTRIBUTES })
  if (doc.head) {
    rootObserver.observe(doc.head, { childList: true })
  }

  // A second observer, because one observer holds a single set of options per node. Microsoft
  // Translator marks elements anywhere in the document; the filter keeps every other attribute
  // change in the subtree out of the callback.
  const translatedElementObserver = new MutationObserver(onMutations)
  translatedElementObserver.observe(doc.documentElement, {
    attributes: true,
    attributeFilter: MICROSOFT_TRANSLATOR_ATTRIBUTES,
    subtree: true,
  })

  observers = [rootObserver, translatedElementObserver]
}

/** True while the tracker's observers are connected. */
export function isTrackingPageModifications(): boolean {
  return observers.length > 0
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
