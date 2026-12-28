// Android TV support: the VICIO TV app (android/) loads this same UI in a
// WebView whose user agent ends in "VicioTV". There is no mouse or touch, only
// a remote with arrows, OK and Back, so on TV:
//
// - <html data-tv> switches on the 10-foot styles in global.css (bigger type,
//   visible focus ring) — set by an inline script in main.astro, before paint.
// - Arrows move the focus to the nearest control in that direction (spatial
//   navigation), scrolling the page so the focused control stays in view.
// - OK clicks the focused control; on a text field it opens the keyboard.
//   Holding OK on a control marked `data-tv-longpress` (a movie card) does
//   what hovering does with a mouse, like MyOS's app options: after 500 ms it
//   fires `vicio:tv-longpress` on it instead of clicking.
// - Back (sent by the app) closes the open menu or dialog, else goes back a
//   page, and only leaves the app on the home screen.
//
// Nothing here runs in a normal browser.

interface VicioTVHost {
  showKeyboard?: () => void
  /** Closes the app (after "Leave Vicio?" — TvExitDialog). */
  exitApp?: () => void
  /** The title the app was opened on from the launcher ("/movie/123-…"), once. */
  takeLaunchPath?: () => string
  /** "pc": the page comes from the PC's library server; "app": the bundled UI. */
  source?: () => string
  /** The box's name in Android settings ("Sala"), for VICIO Cast. */
  deviceName?: () => string
  /** Artwork from the PC into the app's memory (Artwork.kt); told in __vicioArtwork. */
  loadArtwork?: (id: number, pathsJson: string, keep: boolean) => boolean
  nativePrewarm?: (url: string) => void
}

declare global {
  interface Window {
    VicioTV?: VicioTVHost
    /** The app has something to show: the TV opening can end (vicio-intro.js). */
    __vicioReady?: boolean
    /** How much of what the app loads is in (0–1): the opening fills with it. */
    __vicioProgress?: number
    /** Called by the app while it gets artwork (tv-preload.ts). */
    __vicioArtwork?: (id: number, settled: number, ended: boolean) => void
    /** Called by the app on Back; false lets the app close. */
    __vicioTvBack?: () => boolean
  }
}

/** The title path the TV app was opened on (vicio://…), or null. Read once. */
export function takeLaunchPath(): string | null {
  if (typeof window === "undefined") return null
  try {
    return window.VicioTV?.takeLaunchPath?.() || null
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

/** How much of what the app loads is in (0–1): the opening fills its name with it. */
export function reportVicioProgress(done: number) {
  window.__vicioProgress = done
}

/** VICIO's own apps (TV and phone), not VICIO WEB in a browser. */
export function isVicioApp(): boolean {
  return typeof document !== "undefined" && (isTV() || /VicioTV|VicioMobile/.test(navigator.userAgent))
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

interface Control {
  element: HTMLElement
  /** The data-tv-stop block it is in (TvHome's hero and rows). */
  stop: Element | null
}

/** What the remote works with, looked up again only once the page has changed: asking
 *  the whole page on every press took the TV box ~15 ms. (What can be *seen* of it is
 *  always checked live.) */
let known: { layers: Element[]; player: Element | null; controls: Control[] } | null = null

function onPage() {
  return (known ??= {
    layers: Array.from(document.querySelectorAll(LAYERS)),
    player: document.querySelector("[data-player-root][data-pseudo-fullscreen]"),
    controls: Array.from(document.body.querySelectorAll<HTMLElement>(FOCUSABLE))
      // The home, put away behind another screen (HomePage).
      .filter((element) => !element.closest(".tv-away"))
      .map((element) => ({ element, stop: element.closest("[data-tv-stop]") })),
  })
}

function watchPage() {
  new MutationObserver(() => (known = null)).observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    // Everything FOCUSABLE, LAYERS and the player's selector ask about.
    attributeFilter: ["class", "role", "tabindex", "disabled", "href", "type", "contenteditable", "aria-disabled", "aria-modal", "data-state", "data-tv-layer", "data-pseudo-fullscreen"],
  })
}

function fullScreenPlayer(): Element | null {
  const { player } = onPage()
  return player && isVisible(player) ? player : null
}

function openLayer(): Element | null {
  return onPage().layers.filter(isVisible).at(-1) ?? null
}

interface Candidate {
  element: HTMLElement
  rect: DOMRect
}

/**
 * Everything the remote could go to, with where it is. Whether it can really be seen
 * (isVisible: the computed style of it and of all its ancestors) is only checked for
 * the one picked — for every card of the home on every press it took the TV box
 * ~80 ms, before anything moved.
 */
function candidatesIn(scope: Element, current?: Element | null, direction?: Direction): Candidate[] {
  const found: Candidate[] = []
  const vertical = direction === "up" || direction === "down"
  const railOpen = Boolean(current?.closest(".tv-rail"))
  // From one of the home's blocks, the next two that way are enough: the ones further
  // on are always further. (And the rail, in no block.)
  const from = direction && current?.closest("[data-tv-stop]")
  const blocks = from && Array.from(document.querySelectorAll("[data-tv-stop]"))
  const at = blocks ? blocks.indexOf(from) : 0
  const near = blocks && new Set<Element | null>([null, ...blocks.slice(Math.max(0, at - (direction === "down" ? 0 : 2)), at + (direction === "up" ? 1 : 3))])
  // Rows far from the viewer aren't laid out (TvHome): they have no place to measure. The
  // next one that way usually is by now; pressing faster than that, it's shown here.
  if (blocks && vertical) blocks[at + (direction === "down" ? 1 : -1)]?.removeAttribute("data-tv-far")
  for (const { element, stop } of onPage().controls) {
    if (element === current || (near && !near.has(stop)) || stop?.hasAttribute("data-tv-far") || (scope !== document.body && !scope.contains(element))) continue
    const inRail = element.classList.contains("tv-rail-item")
    // Up and down stay in the open rail: it covers the page's own controls.
    if (railOpen && vertical && !inRail) continue
    let rect = element.getBoundingClientRect()
    // Closed, the rail shows its icons only: the rest of each entry is cut off.
    if (!railOpen && inRail) rect = new DOMRect(rect.left, rect.top, rect.height * 1.1, rect.height)
    if (rect.width >= 2 && rect.height >= 2) found.push({ element, rect })
  }
  return found
}

const reachable = (element: HTMLElement) => !element.closest("[data-tv-skip]") && isVisible(element)

/**
 * Sideways inside a row of cards the answer is the next card: the one beside it in the
 * page, no need to look at the rest. null: work it out the long way (the row's end…).
 */
function rowNeighbour(current: HTMLElement, direction: Direction): HTMLElement | null {
  if (direction !== "left" && direction !== "right") return null
  const row = current.closest("[data-tv-row]")
  if (!row || row === current) return null
  let cell: Element = current
  while (cell.parentElement && cell.parentElement !== row) cell = cell.parentElement
  if (cell !== current && cell.querySelectorAll(FOCUSABLE).length !== 1) return null
  let next = direction === "right" ? cell.nextElementSibling : cell.previousElementSibling
  while (next?.hasAttribute("data-tv-halo")) next = direction === "right" ? next.nextElementSibling : next.previousElementSibling
  if (!next) return null
  const inside = next.querySelectorAll<HTMLElement>(FOCUSABLE)
  const target = next.matches(FOCUSABLE) ? (next as HTMLElement) : inside.length === 1 ? inside[0] : null
  return target && reachable(target) ? target : null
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
function nearest(from: DOMRect, candidates: Candidate[], direction: Direction, inRow = false): Candidate | null {
  const horizontal = direction === "left" || direction === "right"
  type Pick = { candidate: Candidate; score: number; near: number; far: number }
  let ahead: Pick | null = null
  let aside: Pick | null = null
  for (const candidate of candidates) {
    const rect = candidate.rect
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
    const pick = { candidate, score: near + 3 * orthogonal, near, far }
    if (orthogonal === 0) {
      if (!ahead || pick.score < ahead.score) ahead = pick
    } else if (!aside || pick.score < aside.score) aside = pick
  }
  // At the end of a row of cards, sideways stays put (Google TV, MyOS) instead
  // of jumping diagonally to whatever is above or below.
  if (horizontal && !ahead && inRow) return null
  if (!ahead || !aside) return (ahead ?? aside)?.candidate ?? null
  if (horizontal || ahead.near < aside.far) return ahead.candidate
  return (ahead.score <= aside.score ? ahead : aside).candidate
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
    // data-tv-snap: this one stops at its data-tv-stop blocks (TvHome's hero and rows),
    // each lined up the same way, instead of scrolling just enough.
    if (parent.hasAttribute("data-tv-snap")) {
      const stop = element.closest<HTMLElement>("[data-tv-stop]")
      if (!stop) continue
      const margin = Number(stop.dataset.tvStop) * rootFontSize()
      const target = stop.dataset.tvStop ? Math.max(0, parent.scrollTop + stop.getBoundingClientRect().top - view.top - margin) : 0
      if (Math.abs(parent.scrollTop - target) > 1) parent.scrollTo({ top: target, behavior: "smooth" })
      // It fills the screen: nothing further out scrolls.
      break
    }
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

let rem = 0
function rootFontSize(): number {
  return (rem ||= parseFloat(getComputedStyle(document.documentElement).fontSize))
}

/* ---- The ring and shadow of the focused poster (components/TvHalo.tsx) ----
   One set per row, moved to the card under the remote. As the poster's own outline and
   shadow they repainted it — artwork included — on every press, both the card left and
   the one reached, and every card kept a hidden shadow in the box's graphics memory. */
const LIFT = 1.07
const LIFT_PRESSED = 1.02
const LIFT_MS = 300
const LIFT_EASE = "cubic-bezier(0.22, 1, 0.36, 1)"

interface Halo {
  element: HTMLElement
  ring: HTMLElement
  shadow: HTMLElement
  at: string
  scale: number
}
let halo: Halo | null = null

function haloAt(at: string, scale: number) {
  return `${at} scale(${scale})`
}

function dropHalo() {
  if (!halo) return
  const { ring, shadow, at, scale } = halo
  halo = null
  ring.style.opacity = "0"
  shadow.style.opacity = "0"
  shadow.animate(
    [{ opacity: 1, transform: haloAt(at, scale) }, { opacity: 0, transform: haloAt(at, 1) }],
    { duration: LIFT_MS, easing: LIFT_EASE }
  )
}

/** Where the halo goes for this element, or null (not a poster in a row that has one). */
function haloSpot(element: HTMLElement) {
  if (!element.hasAttribute("data-tv-longpress")) return null
  const set = element.closest("[data-tv-halo-host]")?.querySelector<HTMLElement>(":scope > [data-tv-halo]")
  const host = set?.offsetParent
  if (!set || !host) return null
  let x = 0
  let y = 0
  for (let box: HTMLElement | null = element; box && box !== host; box = box.offsetParent as HTMLElement | null) {
    x += box.offsetLeft
    y += box.offsetTop
  }
  return { element, set, x, y, width: element.offsetWidth, height: element.offsetHeight }
}

function raiseHalo({ element, set, x, y, width, height }: NonNullable<ReturnType<typeof haloSpot>>) {
  const [ring, first, second] = set.children as unknown as HTMLElement[]
  // Two shadows take turns: one leaves with the last card while the other arrives.
  const shadow = set.dataset.tvHalo === "1" ? second : first
  set.dataset.tvHalo = set.dataset.tvHalo === "1" ? "2" : "1"
  const size = `${width}x${height}`
  if (set.dataset.size !== size) {
    set.dataset.size = size
    for (const part of [ring, first, second]) {
      part.style.width = `${width}px`
      part.style.height = `${height}px`
    }
  }
  const at = `translate3d(${x}px, ${y}px, 0)`
  const timing = { duration: LIFT_MS, easing: LIFT_EASE }
  const lift = [{ transform: haloAt(at, 1) }, { transform: haloAt(at, LIFT) }]
  ring.style.transform = shadow.style.transform = haloAt(at, LIFT)
  ring.style.opacity = shadow.style.opacity = "1"
  ring.animate(lift, timing)
  shadow.animate([{ opacity: 0, ...lift[0] }, { opacity: 1, ...lift[1] }], timing)
  halo = { element, ring, shadow, at, scale: LIFT }
}

/** OK held down on the poster: it sinks back a little, its ring and shadow with it. */
function pressHalo(pressed: boolean) {
  if (!halo) return
  const scale = pressed ? LIFT_PRESSED : LIFT
  if (scale === halo.scale) return
  const frames = [{ transform: haloAt(halo.at, halo.scale) }, { transform: haloAt(halo.at, scale) }]
  halo.scale = scale
  for (const part of [halo.ring, halo.shadow]) {
    part.style.transform = frames[1].transform
    part.animate(frames, { duration: pressed ? 150 : LIFT_MS, easing: LIFT_EASE })
  }
}

let lastRect: DOMRect | null = null
/** The focus is being moved by focusElement, which looks after the halo itself. */
let moving = false
/** From a poster to another: only tv.ts has anything to do. Going through every focus
 *  handler of the page (React's: ~7 ms) was a third of what a press took. */
let quiet = false

/** Fired on what the remote got to, once the move is on screen (useReached). */
export const TV_REACHED = "vicio:tv-reached"
let reachedTimer = 0
function tellReached(element: HTMLElement) {
  cancelAnimationFrame(reachedTimer)
  // The frame that shows the move, and then the one after: this one's work is done.
  reachedTimer = requestAnimationFrame(() => {
    reachedTimer = requestAnimationFrame(() => {
      if (element.isConnected) element.dispatchEvent(new CustomEvent(TV_REACHED, { bubbles: true }))
    })
  })
}

const isPoster = (element: Element | null) => Boolean(element?.hasAttribute("data-tv-longpress") && element.closest("[data-tv-halo-host]"))

export function focusElement(element: HTMLElement) {
  if (element.tabIndex < 0 && !element.hasAttribute("tabindex")) element.tabIndex = -1
  // Measure first, then change things: each measurement after a change makes the box
  // work the page's styles out again on the spot.
  lastRect = element.getBoundingClientRect()
  const spot = haloSpot(element)
  if (pressTarget && pressTarget !== element) endPress()
  reveal(element)
  moving = true
  quiet = isPoster(element) && isPoster(document.activeElement)
  element.focus({ preventScroll: true })
  moving = quiet = false
  tellReached(element)
  if (halo?.element === element) return
  dropHalo()
  if (spot && document.activeElement === element) raiseHalo(spot)
}

function move(direction: Direction): boolean {
  // The full-screen player covers the page (the TV player always is): the page's
  // controls under it — its episode list — are out of sight and out of reach.
  // Not a layer: Back leaves the player rather than closing it like a menu.
  const scope = openLayer() ?? fullScreenPlayer() ?? document.body
  const active = document.activeElement
  const current =
    active instanceof HTMLElement && active !== document.body && scope.contains(active) && isVisible(active)
      ? active
      : null
  if (!current) {
    // Nothing focused yet (page just opened): start near where the focus
    // last was, else at the first control on screen.
    const candidates = candidatesIn(scope).filter(({ element }) => reachable(element))
    if (!candidates.length) return false
    const origin = lastRect
    const onScreen = candidates.filter(({ rect }) => rect.bottom > 0 && rect.top < innerHeight)
    const pool = onScreen.length ? onScreen : candidates
    const start = origin
      ? pool.reduce((best, candidate) => {
          const d = (r: DOMRect) => Math.hypot(r.left - origin.left, r.top - origin.top)
          return d(candidate.rect) < d(best.rect) ? candidate : best
        })
      : pool[0]
    focusElement(start.element)
    return true
  }
  const beside = rowNeighbour(current, direction)
  if (beside) {
    focusElement(beside)
    return true
  }
  const inRow = Boolean(current.closest("[data-tv-row],.overflow-x-auto"))
  const inRail = Boolean(current.closest(".tv-rail"))
  const from = current.getBoundingClientRect()
  let candidates = candidatesIn(scope, current, direction)
  for (;;) {
    const next = nearest(from, candidates, direction, inRow)
    // Staying at a row's end is handled: the arrow mustn't scroll the row instead.
    if (!next) return inRail || (inRow && (direction === "left" || direction === "right"))
    if (reachable(next.element)) {
      focusElement(next.element)
      return true
    }
    // Out of sight (a closed panel, under another layer): the next best one.
    candidates = candidates.filter((candidate) => candidate !== next)
  }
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

/** This remote sends a held key as key-down/key-up pairs: found out as it happens. */
let sendsPairs = false
/** No finger presses again this soon after letting go. */
const PAIR_GAP_MS = 60
let clickedAt = -Infinity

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
  if (pressTarget) pressHalo(false)
  pressTarget?.removeAttribute("data-tv-pressed")
  pressTarget = null
}

function fireLongPress(target: HTMLElement) {
  endPress()
  // The held key keeps sending Enter; it must not press what opens.
  suppressEnter = true
  window.clearTimeout(suppressTimer)
  target.dispatchEvent(new CustomEvent("vicio:tv-longpress", { bubbles: true }))
}

function armLongPress(target: HTMLElement, delay: number) {
  window.clearTimeout(pressTimer)
  pressTimer = window.setTimeout(() => fireLongPress(target), Math.max(0, delay))
}

/**
 * Short OK clicks, held OK long-presses. Remotes auto-repeat a held key,
 * some as key-down/key-up pairs: with one of those a key-up only clicks when
 * no key-down follows within REPEAT_GAP_MS; otherwise the hold keeps
 * counting. With the rest, letting go clicks at once — that wait was most of
 * what opening a title took. The OS only starts repeating after its own
 * long-press timeout, so a repeat is a long press.
 */
function pressDown(target: HTMLElement, repeat: boolean) {
  if (pressTarget !== target) {
    endPress()
    if (repeat) return
    pressTarget = target
    pressStart = performance.now()
    target.setAttribute("data-tv-pressed", "")
    pressHalo(true)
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
  const click = () => {
    endPress()
    clickedAt = event.timeStamp
    target.click()
  }
  if (sendsPairs) releaseTimer = window.setTimeout(click, REPEAT_GAP_MS)
  else click()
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
  if (!sendsPairs && event.timeStamp - clickedAt < PAIR_GAP_MS) {
    // Still held: the rest of this press mustn't press what it opened.
    sendsPairs = suppressEnter = true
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
      window.VicioTV?.showKeyboard?.()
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
  if (!window.dispatchEvent(new Event("vicio:tv-back", { cancelable: true }))) return true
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
  if (!window.dispatchEvent(new Event("vicio:tv-exit", { cancelable: true }))) return true
  return false
}

/** Closes the TV app. */
export function exitApp() {
  window.VicioTV?.exitApp?.()
}

let installed = false

export function installTV() {
  if (installed || !isTV()) return
  installed = true
  // Capture: the long-press must see OK before the page's own handlers.
  window.addEventListener("keydown", onEnterCapture, true)
  window.addEventListener("keyup", onKeyUp, true)
  window.addEventListener("keydown", onKeyDown)
  for (const type of ["focus", "blur", "focusin", "focusout"]) {
    window.addEventListener(type, (event) => quiet && event.stopImmediatePropagation(), true)
  }
  window.__vicioTvBack = back
  watchPage()
  // A control removed under the focus (page change) leaves it on <body>;
  // remember where it was so the next arrow starts nearby.
  document.addEventListener("focusout", (event) => {
    if (event.target === pressTarget) endPress()
    // focusElement already knows where it is going.
    if (moving) return
    if (event.target instanceof HTMLElement) lastRect = event.target.getBoundingClientRect()
    dropHalo()
  })
  // Focus given back by a closing dialog, or taken by the page itself.
  document.addEventListener("focusin", (event) => {
    if (moving || !(event.target instanceof HTMLElement)) return
    const spot = haloSpot(event.target)
    if (spot && halo?.element !== event.target && event.target.matches(":focus-visible")) {
      dropHalo()
      raiseHalo(spot)
    }
  })
  window.addEventListener("resize", () => (rem = 0))
}

/** When the remote was last used, for work that can wait until it rests. */
let lastKeyAt = 0
if (typeof window !== "undefined") {
  window.addEventListener("keydown", () => (lastKeyAt = performance.now()), { capture: true, passive: true })
}

/**
 * Runs `work` once the page has nothing better to do and the remote has been still for
 * a moment: building cards the viewer hasn't reached yet must not make a press wait.
 * At once while the app is still loading behind its opening (vicio-intro.js) — but not
 * while that one leaves, which would stutter.
 * Returns how to cancel it.
 */
export function whenResting(work: () => void, still = 350): () => void {
  let timer = 0
  let idle = 0
  const attempt = () => {
    const opening = document.getElementById("vicio-intro")
    const wait = opening ? (window.__vicioReady ? 200 : 0) : lastKeyAt ? lastKeyAt + still - performance.now() : 0
    if (wait > 0) {
      timer = window.setTimeout(attempt, wait)
      return
    }
    idle = window.requestIdleCallback(work, { timeout: 500 })
  }
  attempt()
  return () => {
    window.clearTimeout(timer)
    window.cancelIdleCallback(idle)
  }
}
