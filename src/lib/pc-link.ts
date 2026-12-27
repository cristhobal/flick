// VICIO WEB ↔ the PC with the movies' disk, over Tailscale.
//
// The website shows TMDB's catalog to anyone, and asks the PC whether its disk is
// connected. If it is, the same page opens there: scripts/tv-server.mjs, published in the
// tailnet with `tailscale serve`, has the library and its player. When the disk goes, the
// PC's page comes back here (openWebCatalog).
//
// The PC is the one the website was built with (PUBLIC_VICIO_PC, set in Vercel and never in
// this public repository), or the one a browser was linked to with `#pc=<equipo>.<red>.ts.net`.
// `#pc=off` stops a browser from looking for either. Outside the tailnet its name leads
// nowhere, so any other visitor just gets the catalog.
import { isVicioApp } from "@/lib/tv"

const WEB_URL = (import.meta.env.PUBLIC_VICIO_WEB_URL as string | undefined) || "https://playvicio.vercel.app"
const HOME_PC = ((import.meta.env.PUBLIC_VICIO_PC as string | undefined) ?? "").trim().toLowerCase()
const LINK_KEY = "vicio-pc"
const UNLINKED = "off"
// Only names of a tailnet: a crafted link can't send the browser just anywhere.
const PC_HOST = /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/
// Long: the first time, the browser asks the viewer whether this website may reach
// a private address. The catalog is on screen meanwhile, nothing waits for this.
const ASK_TIMEOUT_MS = 30_000
const ASK_EVERY_MS = 30_000
// Never from under the viewer's hands: they have to have been still this long.
const QUIET_MS = 15_000

function linkedPc(): string | null {
  let host: string | null = null
  try {
    host = localStorage.getItem(LINK_KEY)
  } catch {
    // Storage disabled: the website's own PC.
  }
  if (host === UNLINKED) return null
  return [host, HOME_PC].find((name) => name && PC_HOST.test(name)) ?? null
}

/** The link in the address (`#pc=…`), taken out of it. `back`: the PC sent the viewer here. */
function takeLink(): { back: boolean } {
  const link = new URLSearchParams(location.hash.slice(1))
  const host = link.get("pc")?.toLowerCase()
  if (!host) return { back: false }
  history.replaceState(history.state, "", location.pathname + location.search)
  try {
    if (host === UNLINKED) localStorage.setItem(LINK_KEY, UNLINKED)
    else if (
      PC_HOST.test(host) &&
      host !== linkedPc() &&
      window.confirm(`¿Vincular este navegador con ${host}?\n\nCuando su disco esté conectado, VICIO WEB mostrará sus películas.`)
    ) {
      localStorage.setItem(LINK_KEY, host)
    }
  } catch {
    // Storage disabled: the website works as for anyone else.
  }
  return { back: link.has("back") }
}

/** On the website: looks for the linked PC now, when the viewer comes back and every so often. */
export function startPcLink() {
  if (import.meta.env.DEV || __VICIO_LOCAL__ || isVicioApp()) return
  const { back } = takeLink()
  if (!linkedPc()) return

  let lastInput = -Infinity
  const touched = () => (lastInput = performance.now())
  for (const type of ["pointerdown", "keydown", "wheel", "touchmove"]) {
    window.addEventListener(type, touched, { passive: true, capture: true })
  }
  const watching = () => document.hidden || location.pathname.startsWith("/watch/")
  const busy = () => watching() || performance.now() - lastInput < QUIET_MS

  let asking = false
  // `opening`: the viewer has just arrived (or just told the browser to allow it), so the
  // library is what they are waiting for even if they have started to look around.
  const ask = async (opening = false) => {
    const host = linkedPc()
    if (!host || asking || busy()) return
    asking = true
    try {
      const response = await fetch(`https://${host}/api/library-status`, {
        cache: "no-store",
        signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
      })
      const { disk } = (await response.json()) as { disk?: boolean }
      if (disk === true && !(opening ? watching() : busy())) location.replace(`https://${host}${location.pathname}${location.search}`)
    } catch {
      // The PC is off, or this device isn't on the tailnet: the catalog, as always.
    } finally {
      asking = false
    }
  }

  // Just sent here by the PC: its disk is gone, no need to ask straight away.
  if (!back) void ask(true)
  document.addEventListener("visibilitychange", () => void ask())
  window.addEventListener("online", () => void ask())
  window.setInterval(() => void ask(), ASK_EVERY_MS)
}

/** On the PC's page, in a browser: without the disk there's the website's catalog. The apps have their own screen. */
export function hasWebCatalog(): boolean {
  return __VICIO_LOCAL__ && !isVicioApp()
}

/** Leaves for the website, on the same page. False if it can't be reached either. */
export async function openWebCatalog(): Promise<boolean> {
  try {
    await fetch(WEB_URL, { mode: "no-cors", cache: "no-store", signal: AbortSignal.timeout(5000) })
  } catch {
    return false
  }
  // It looks for this PC again from there, if the viewer came in through Tailscale.
  const link = PC_HOST.test(location.hostname) ? `#pc=${location.hostname}&back` : ""
  location.replace(WEB_URL + location.pathname + location.search + link)
  return true
}
