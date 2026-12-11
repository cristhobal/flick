// Android TV support: the Flick TV app (android/) loads this same UI in a
// WebView whose user agent ends in "FlickTV". There is no mouse or touch, only
// a remote with arrows, OK and Back, so on TV:
//
// - <html data-tv> switches on the 10-foot styles in global.css (bigger type,
//   visible focus ring) — set by an inline script in main.astro, before paint.
// - Arrows move the focus to the nearest control in that direction (spatial
//   navigation), scrolling the page so the focused control stays in view.
// - OK clicks the focused control; on a text field it opens the keyboard.
//   Holding OK on a control marked `data-tv-longpress` (a movie card) does
//   what hovering does with a mouse, like MyOS's app options: after 500 ms it
//   fires `flick:tv-longpress` on it instead of clicking.
// - Back (sent by the app) closes the open menu or dialog, else goes back a
//   page, and only leaves the app on the home screen.
//
// Nothing here runs in a normal browser.

interface FlickTVHost {
  showKeyboard?: () => void
  /** Closes the app (after "Leave Vicio?" — TvExitDialog). */
  exitApp?: () => void
  /** The title the app was opened on from the launcher ("/movie/123-…"), once. */
  takeLaunchPath?: () => string
  /** "pc": the page comes from the PC's library server; "app": the bundled UI. */
  source?: () => string
  /** The box's name in Android settings ("Sala"), for VICIO Cast. */
  deviceName?: () => string
}

declare global {
  interface Window {
    FlickTV?: FlickTVHost
    /** The app has something to show: the TV opening can end (vicio-intro.js). */
    __vicioReady?: boolean
    /** Called by the app on Back; false lets the app close. */
    __flickTvBack?: () => boolean
  }
}

/** The title path the TV app was opened on (flick://…), or null. Read once. */
export function takeLaunchPath(): string | null {
  if (typeof window === "undefined") return null
  try {
    return window.FlickTV?.takeLaunchPath?.() || null
  } catch {
    return null
  }
}

/** The app has its first screen painted: the TV opening (vicio-intro.js) can end. */
export function signalVicioReady() {
  if (typeof window === "undefined" || window.__vicioReady) return
  window.__vicioReady = true
  window.dispatchEvent(new Event("vicio:ready"))
}

/** VICIO's own apps (TV and phone): VICIO's name and logo; the website stays flick. */
export function isVicioApp(): boolean {
  return typeof document !== "undefined" && document.documentElement.hasAttribute("data-vicio")
}

export function isTV(): boolean {
  return typeof document !== "undefined" && document.documentElement.hasAttribute("data-tv")
}

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type=hidden])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
  "[role=button]:not([aria-disabled=true])",
  "[role=tab]",
  "[role=menuitem]",
  "[role=menuitemradio]",
  "[role=menuitemcheckbox]",
  "[role=option]",
  // Clickable divs (movie cards, episode rows…) aren't focusable in the
  // markup; on TV they get a tabindex when the remote reaches them.
  ".cursor-pointer",
].join(",")

/** Open layers that trap the remote, topmost last in the DOM. */
const LAYERS = [
  "[role=menu][data-state=open]",
  "[role=listbox][data-state=open]",
  "[role=dialog][data-state=open]",
  "[role=alertdialog][data-state=open]",
  "[aria-modal=true]",
  "[data-tv-layer]",
].join(",")

type Direction = "up" | "down" | "left" | "right"

const DIRECTIONS: Record<string, Direction> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
}

/**
 * Clipped out of sight: an ancestor that clips (overflow hidden/clip) leaves
 * the control no visible area — a slider tucked in a collapsed (w-0) box until
 * hover, a closed panel. getBoundingClientRect doesn't know about clipping, so
 * the remote used to land on it, unseen, and the arrows got stuck there. Only
 * up to the nearest scroll container: what a list or row has scrolled out of
 * view is still reachable (focusing it scrolls it in).
 */
function clippedAway(element: Element, rect: DOMRect, styleOf: (element: Element) => CSSStyleDeclaration): boolean {
  for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    const style = styleOf(parent)
    const clipsX = style.overflowX === "hidden" || style.overflowX === "clip"
    const clipsY = style.overflowY === "hidden" || style.overflowY === "clip"
    if (clipsX || clipsY) {
      const box = parent.getBoundingClientRect()
      if (clipsX && Math.min(rect.right, box.right) - Math.max(rect.left, box.left) < 2) return true
      if (clipsY && Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top) < 2) return true
    }
    if (/(auto|scroll)/.test(style.overflowX + style.overflowY)) return false
  }
  return false
}

function isVisible(element: Element): boolean {
  const rect = element.getBoundingClientRect()
  if (rect.width < 2 || rect.height < 2) return false
  if (element.closest("[inert],[aria-hidden=true]")) return false
  const style = getComputedStyle(element)
  if (style.visibility === "hidden" || style.display === "none" || style.pointerEvents === "none") return false
  return !clippedAway(element, rect, getComputedStyle)
}

function fullScreenPlayer(): Element | null {
  const player = document.querySelector("[data-player-root][data-pseudo-fullscreen]")
  return player && isVisible(player) ? player : null
}

function openLayer(): Element | null {
  const layers = Array.from(document.querySelectorAll(LAYERS)).filter(isVisible)
  return layers.at(-1) ?? null
}

function focusables(scope: ParentNode): HTMLElement[] {
  return Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (element) => !element.closest("[data-tv-skip]") && isVisible(element)
  )
}

/** Text fields keep left/right for the caret, sliders for their value. */
function ownsArrow(element: Element | null, direction: Direction): boolean {
  if (!(element instanceof HTMLElement)) return false
  const horizontal = direction === "left" || direction === "right"
  if (element instanceof HTMLInputElement) {
    if (element.type === "range") return horizontal
    const text = !["checkbox", "radio", "button", "submit", "reset", "color", "file"].includes(element.type)
    if (text && horizontal) {
      const at = element.selectionStart ?? 0
      const length = element.value.length
      // At either end the arrow leaves the field.
      return direction === "left" ? at > 0 : at < length
    }
    return false
  }
  if (element instanceof HTMLTextAreaElement || element.isContentEditable) return true
  if (element.getAttribute("role") === "slider") return horizontal
  return false
}

/**
 * Nearest candidate in the direction, the way Android TV's own focus search
 * (FocusFinder) picks it: what lies straight ahead — overlapping the current
 * control's row (left/right) or column (up/down), its "beam" — comes first.
 * Sideways, anything in the same row always wins, however far: the remote goes
 * where the viewer is looking. Up/down, the one ahead wins unless one off to the
 * side is entirely nearer. Among the rest: distance along the direction plus
 * three times the sideways offset. Overlap tolerance absorbs the scale-up of a
 * focused card.
 */
function nearest(from: DOMRect, candidates: HTMLElement[], direction: Direction, inRow = false): HTMLElement | null {
  const horizontal = direction === "left" || direction === "right"
  type Pick = { element: HTMLElement; score: number; near: number; far: number }
  let ahead: Pick | null = null
  let aside: Pick | null = null
  for (const candidate of candidates) {
    const rect = candidate.getBoundingClientRect()
    let primary: number
    let orthogonal: number
    const tolerance = 0.3 * Math.min(
      direction === "left" || direction === "right" ? from.width : from.height,
      direction === "left" || direction === "right" ? rect.width : rect.height
    )
    switch (direction) {
      case "right":
        primary = rect.left - from.right
        orthogonal = Math.max(0, rect.top - from.bottom, from.top - rect.bottom)
        if (rect.left + rect.width / 2 <= from.left + from.width / 2) continue
        break
      case "left":
        primary = from.left - rect.right
        orthogonal = Math.max(0, rect.top - from.bottom, from.top - rect.bottom)
        if (rect.left + rect.width / 2 >= from.left + from.width / 2) continue
        break
      case "down":
        primary = rect.top - from.bottom
        orthogonal = Math.max(0, rect.left - from.right, from.left - rect.right)
        if (rect.top + rect.height / 2 <= from.top + from.height / 2) continue
        break
      case "up":
        primary = from.top - rect.bottom
        orthogonal = Math.max(0, rect.left - from.right, from.left - rect.right)
        if (rect.top + rect.height / 2 >= from.top + from.height / 2) continue
        break
    }
    if (primary < -tolerance) continue
    const near = Math.max(0, primary)
    const far = horizontal ? (direction === "right" ? rect.right - from.right : from.left - rect.left)
      : direction === "down" ? rect.bottom - from.bottom : from.top - rect.top
    const pick = { element: candidate, score: near + 3 * orthogonal, near, far }
    if (orthogonal === 0) {
      if (!ahead || pick.score < ahead.score) ahead = pick
    } else if (!aside || pick.score < aside.score) aside = pick
  }
  // At the end of a row of cards, sideways stays put (Google TV, MyOS) instead
  // of jumping diagonally to whatever is above or below.
  if (horizontal && !ahead && inRow) return null
  if (!ahead || !aside) return (ahead ?? aside)?.element ?? null
  if (horizontal || ahead.near < aside.far) return ahead.element
  return (ahead.score <= aside.score ? ahead : aside).element
}

function scrollable(element: Element, axis: "x" | "y"): boolean {
  const style = getComputedStyle(element)
  const overflow = axis === "y" ? style.overflowY : style.overflowX
  if (overflow !== "auto" && overflow !== "scroll") return false
  return axis === "y"
    ? element.scrollHeight > element.clientHeight + 1
    : element.scrollWidth > element.clientWidth + 1
}

/**
 * Keeps the focused control in view with a margin, in every scrolling
 * ancestor. Carousels that move by transform (overflow: hidden) are left to
 * their own focus handling.
 */
function reveal(element: HTMLElement) {
  // data-tv-section: a screen stop. The section the focus is in lines up at the top
  // of the screen (its scroll-margin-top), instead of scrolling just enough.
  const section = element.closest<HTMLElement>("[data-tv-section]")
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const view = parent.getBoundingClientRect()
    const rect = element.getBoundingClientRect()
    // data-tv-snap: the page scrolls this one itself (TvHome's rows). Any scrollBy on
    // it, even sideways, would cancel the page's smooth scroll, so it's left alone.
    if (parent.hasAttribute("data-tv-snap")) continue
    // Like MyOS (spatial-navigation.ts ensureVisible there): each container glides
    // to its new position with one smooth scroll, instead of jumping. The target
    // is worked out from where it is now, so a press during a glide continues it.
    let left = parent.scrollLeft
    let top = parent.scrollTop
    if (!section && scrollable(parent, "y")) {
      const margin = Math.min(view.height * 0.18, 160)
      if (rect.top < view.top + margin) top += rect.top - view.top - margin
      else if (rect.bottom > view.bottom - margin) top += rect.bottom - view.bottom + margin
    }
    if (scrollable(parent, "x")) {
      const margin = Math.min(view.width * 0.08, 96)
      if (rect.left < view.left + margin) left += rect.left - view.left - margin
      else if (rect.right > view.right - margin) left += rect.right - view.right + margin
    }
    if (left !== parent.scrollLeft || top !== parent.scrollTop) parent.scrollTo({ left, top, behavior: "smooth" })
  }
  if (section) section.scrollIntoView({ block: "start", inline: "nearest", behavior: "smooth" })
}

let lastRect: DOMRect | null = null

export function focusElement(element: HTMLElement) {
  if (element.tabIndex < 0 && !element.hasAttribute("tabindex")) element.tabIndex = -1
  element.focus({ preventScroll: true })
  reveal(element)
  lastRect = element.getBoundingClientRect()
}

function move(direction: Direction): boolean {
  // The full-screen player covers the page (the TV player always is): the page's
  // controls under it — its episode list — are out of sight and out of reach.
  // Not a layer: Back leaves the player rather than closing it like a menu.
  const scope = openLayer() ?? fullScreenPlayer() ?? document.body
  const candidates = focusables(scope)
  if (!candidates.length) return false
  const active = document.activeElement
  const current =
    active instanceof HTMLElement && active !== document.body && scope.contains(active) && isVisible(active)
      ? active
      : null
  if (!current) {
    // Nothing focused yet (page just opened): start near where the focus
    // last was, else at the first control on screen.
    const origin = lastRect
    const onScreen = candidates.filter((candidate) => {
      const rect = candidate.getBoundingClientRect()
      return rect.bottom > 0 && rect.top < innerHeight
    })
    const pool = onScreen.length ? onScreen : candidates
    const start = origin
      ? pool.reduce((best, candidate) => {
          const a = candidate.getBoundingClientRect()
          const b = best.getBoundingClientRect()
          const d = (r: DOMRect) => Math.hypot(r.left - origin.left, r.top - origin.top)
          return d(a) < d(b) ? candidate : best
        })
      : pool[0]
    focusElement(start)
    return true
  }
  const inRow = Boolean(current.closest("[data-tv-row],.overflow-x-auto"))
  const next = nearest(current.getBoundingClientRect(), candidates.filter((c) => c !== current), direction, inRow)
  // Staying at a row's end is handled: the arrow mustn't scroll the row instead.
  if (!next) return inRow && (direction === "left" || direction === "right")
  focusElement(next)
  return true
}

function isTextField(element: Element | null): element is HTMLInputElement | HTMLTextAreaElement {
  if (element instanceof HTMLTextAreaElement) return true
  return (
    element instanceof HTMLInputElement &&
    !["checkbox", "radio", "button", "submit", "reset", "range", "color", "file"].includes(element.type)
  )
}

/** Android's long-press timeout (ViewConfiguration), as in MyOS. */
const LONG_PRESS_MS = 500
/** Gap after a key-up that still counts as the same (auto-repeated) press. */
const REPEAT_GAP_MS = 180

let pressTarget: HTMLElement | null = null
let pressStart = 0
let pressTimer: number | undefined
let releaseTimer: number | undefined
let suppressEnter = false
let suppressTimer: number | undefined

function endPress() {
  window.clearTimeout(pressTimer)
  window.clearTimeout(releaseTimer)
  pressTimer = releaseTimer = undefined
  pressTarget?.removeAttribute("data-tv-pressed")
  pressTarget = null
}

function fireLongPress(target: HTMLElement) {
  endPress()
  // The held key keeps sending Enter; it must not press what opens.
  suppressEnter = true
  window.clearTimeout(suppressTimer)
  target.dispatchEvent(new CustomEvent("flick:tv-longpress", { bubbles: true }))
}

function armLongPress(target: HTMLElement, delay: number) {
  window.clearTimeout(pressTimer)
  pressTimer = window.setTimeout(() => fireLongPress(target), Math.max(0, delay))
}

/**
 * Short OK clicks, held OK long-presses. Remotes auto-repeat a held key,
 * some as key-down/key-up pairs, so a key-up only clicks when no key-down
 * follows within REPEAT_GAP_MS; otherwise the hold keeps counting. The OS
 * only starts repeating after its own long-press timeout, so a repeat is a
 * long press.
 */
function pressDown(target: HTMLElement, repeat: boolean) {
  if (pressTarget !== target) {
    endPress()
    if (repeat) return
    pressTarget = target
    pressStart = performance.now()
    target.setAttribute("data-tv-pressed", "")
    armLongPress(target, LONG_PRESS_MS)
    return
  }
  if (repeat) {
    fireLongPress(target)
    return
  }
  if (releaseTimer !== undefined) {
    window.clearTimeout(releaseTimer)
    releaseTimer = undefined
    armLongPress(target, LONG_PRESS_MS - (performance.now() - pressStart))
  }
}

function onKeyUp(event: KeyboardEvent) {
  if (event.key !== "Enter") return
  if (suppressEnter) {
    // Released for real once no key-down follows right away.
    event.preventDefault()
    window.clearTimeout(suppressTimer)
    suppressTimer = window.setTimeout(() => (suppressEnter = false), REPEAT_GAP_MS)
    return
  }
  const target = pressTarget
  if (!target) return
  event.preventDefault()
  window.clearTimeout(pressTimer)
  pressTimer = undefined
  window.clearTimeout(releaseTimer)
  releaseTimer = window.setTimeout(() => {
    endPress()
    target.click()
  }, REPEAT_GAP_MS)
}

/** OK on a long-press control, seen before the page's own handlers. */
function onEnterCapture(event: KeyboardEvent) {
  if (event.key !== "Enter") return
  if (suppressEnter) {
    // Still the press that opened a long-press layer: don't select in it.
    window.clearTimeout(suppressTimer)
    event.preventDefault()
    event.stopImmediatePropagation()
    return
  }
  const active = document.activeElement
  const target = active instanceof HTMLElement ? active.closest<HTMLElement>("[data-tv-longpress]") : null
  if (!target || event.altKey || event.ctrlKey || event.metaKey) return
  event.preventDefault()
  event.stopImmediatePropagation()
  pressDown(target, event.repeat)
}

function onKeyDown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
  const direction = DIRECTIONS[event.key]
  const active = document.activeElement
  if (direction) {
    if (ownsArrow(active, direction)) return
    if (move(direction)) event.preventDefault()
    return
  }
  if (event.key === "Enter" && active instanceof HTMLElement && active !== document.body) {
    if (isTextField(active)) {
      window.FlickTV?.showKeyboard?.()
      return
    }
    // Buttons and links click on Enter by themselves; other focusable
    // elements (cards with role=button, tabindex divs) don't.
    if (active instanceof HTMLButtonElement || active instanceof HTMLAnchorElement) return
    if (active instanceof HTMLInputElement || active instanceof HTMLSelectElement) return
    event.preventDefault()
    active.click()
  }
}

function back(): boolean {
  if (document.fullscreenElement) {
    void document.exitFullscreen()
    return true
  }
  if (openLayer()) {
    // Radix menus and dialogs close on Escape.
    const target = document.activeElement ?? document.body
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true }))
    return true
  }
  // The player is always full screen on the TV: Back leaves it (below), like the
  // streaming apps, instead of shrinking it into the page.
  // A screen without its own URL (the search) handles Back itself.
  if (!window.dispatchEvent(new Event("flick:tv-back", { cancelable: true }))) return true
  if (location.pathname !== "/" && history.length > 1) {
    history.back()
    return true
  }
  if (location.pathname !== "/") {
    history.pushState(null, "", "/")
    window.dispatchEvent(new PopStateEvent("popstate"))
    return true
  }
  // Home screen: ask before leaving (TvExitDialog); without it, the app closes.
  if (!window.dispatchEvent(new Event("flick:tv-exit", { cancelable: true }))) return true
  return false
}

/** Closes the TV app. */
export function exitApp() {
  window.FlickTV?.exitApp?.()
}

let installed = false

export function installTV() {
  if (installed || !isTV()) return
  installed = true
  // Capture: the long-press must see OK before the page's own handlers.
  window.addEventListener("keydown", onEnterCapture, true)
  window.addEventListener("keyup", onKeyUp, true)
  window.addEventListener("keydown", onKeyDown)
  window.__flickTvBack = back
  // A control removed under the focus (page change) leaves it on <body>;
  // remember where it was so the next arrow starts nearby.
  document.addEventListener("focusout", (event) => {
    if (event.target === pressTarget) endPress()
    if (event.target instanceof HTMLElement) lastRect = event.target.getBoundingClientRect()
  })
}
