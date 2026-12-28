/*
 * VICIO — the opening of the website and the apps (TV and phone, see layouts/main.astro).
 *
 * White on the app's background (zinc-950, the shadcn theme's --background). It paints with the page's
 * first frame, over the app while it starts underneath; its first frame is the
 * native splash (MainActivity: the "V" isotype, centred, 40.8% of the screen's
 * height), so the hand-over can't be seen.
 *
 * Only the logo and its letters move — no lines, rings or other shapes.
 *
 *   0.00 s  the V, still (= the native splash)
 *   0.25 s  it draws back (squeeze) …
 *   0.45 s  … and strikes: it springs out past its size and settles
 *   0.80 s  the V becomes the wordmark's V and glides to its place;
 *           I-C-I-O rise through the baseline, grey
 *   1.40 s  the white starts filling the name from the V through I-C-I-O: it is
 *           the loading bar. While the app loads it keeps advancing (slower and
 *           slower, never reaching the end on its own; on the TV, as far as the
 *           app has really loaded); once the app is ready
 *           (vicio:ready) it fills the rest, and only full does the name fly at
 *           the viewer, filling the screen and past it, and the black opens on
 *           the app — its first screen already painted, artwork included.
 *
 * Only transform and opacity animate (plus one SVG clip wipe). Shown once per
 * app start (sessionStorage).
 */
(function () {
  var root = document.documentElement

  // The TV app draws this same opening itself (Opening.kt), smooth whatever the page is
  // doing: the page only tells it how the loading goes. #vicio-intro stays while it's on,
  // for those who wait for it (tv.ts, TvHome).
  var app = window.VicioTV
  if (app && app.openingActive) {
    if (!app.openingActive()) return
    var held = document.createElement("div")
    held.id = "vicio-intro"
    held.hidden = true
    root.appendChild(held)
    // Under it nothing can be seen moving: the page's own animations are over at once
    // (global.css), instead of drawing it again and again while it loads.
    root.setAttribute("data-tv-covered", "")
    var told = 0
    var telling = setInterval(function () {
      var loaded = window.__vicioProgress
      if (typeof loaded === "number" && loaded !== told) app.openingProgress((told = loaded))
    }, 100)
    var done = function () {
      clearInterval(telling)
      app.openingReady()
    }
    if (window.__vicioReady) done()
    else window.addEventListener("vicio:ready", done, { once: true })
    window.__vicioOpened = function () {
      clearInterval(telling)
      held.remove()
      root.removeAttribute("data-tv-covered")
    }
    return
  }

  try {
    if (sessionStorage.getItem("vicio-intro")) return
    sessionStorage.setItem("vicio-intro", "1")
  } catch (_) {}

  var FILL_AT = 1400 // the white starts filling the name
  var FILL_TAU = 2600 // how fast the fill advances while loading (ms, exponential)
  var FILL_CAP = 0.9 // while loading it never passes this: the rest is "ready"
  var FILL_TICK = 200
  var FULL_PAUSE = 140 // the full name, still, before it flies
  var MAX_AT = 45000 // only if the app never answers
  var EXIT_MS = 820

  // The isotype (logo-v-sola.svg) and the wordmark (logo-v-completotodaslasletras.svg),
  // split into its letters.
  var ISO = "M 34 58 H 110 L 160 146 L 215 58 H 287 L 159 262 L 66 117 L 150 160 L 47 79 Z"
  var LETTERS = [
    "M 158,254 L 314,254 L 403,414 L 505,254 L 646,254 L 396,645 L 212,360 L 366,434 L 190,293 Z",
    "M 657,297 L 771,247 L 772,592 L 657,641 L 657,363 L 745,420 L 648,320 L 657,320 Z",
    "M 894,254 L 1142,254 L 1033,380 L 1040,350 L 939,350 L 913,376 L 913,508 L 934,534 L 1142,518 L 1033,629 L 869,629 L 803,562 L 803,422 L 894,474 L 794,379 L 806,379 L 806,342 Z",
    "M 1154,297 L 1268,249 L 1268,592 L 1154,640 L 1154,362 L 1242,419 L 1144,320 L 1154,320 Z",
    "M 1380,254 L 1552,254 L 1628,331 L 1628,449 L 1538,508 L 1537,372 L 1510,343 L 1418,343 L 1389,372 L 1389,515 L 1419,545 L 1507,545 L 1524,530 L 1628,478 L 1628,560 L 1555,633 L 1371,633 L 1298,558 L 1299,333 Z",
  ]

  var EASE_OUT = "cubic-bezier(.16,1,.3,1)" // expo-out: fast, then a long settle
  var EASE_IN_OUT = "cubic-bezier(.65,0,.35,1)"
  var EASE_IN = "cubic-bezier(.7,0,.84,0)" // expo-in: gathers, then goes
  var EASE_ZOOM = "cubic-bezier(.55,0,.9,.35)" // starts calm, ends rushing at the viewer
  var EASE_BACK = "cubic-bezier(.34,1.56,.64,1)" // overshoots, then settles

  // Geometry, in --u: 1vh on a 16:9 TV, less on a portrait phone (so the name
  // fits across it). The wordmark is 94.4u wide (its letters 78u), its V 20.8u tall.
  // The isotype's V is 26vh tall and centred; at the start the wordmark is scaled
  // 1.25x and shifted so its V sits exactly on it (checked to the pixel).
  var css =
    "#vicio-intro{--u:min(1vh,.95vw);position:fixed;inset:0;z-index:2147483000;background:#09090b;overflow:hidden;pointer-events:none;will-change:opacity}" +
    "#vicio-intro.out{animation:vi-out " + EXIT_MS + "ms linear forwards}" +
    "#vicio-intro svg{position:absolute;left:50%;top:50%;overflow:visible;color:#fafafa;will-change:transform,opacity}" +
    "#vicio-intro .vi-iso{width:calc(40.8*var(--u));height:calc(40.8*var(--u));margin:calc(-20.4*var(--u)) 0 0 calc(-20.4*var(--u));" +
    "  animation:vi-squeeze 200ms " + EASE_IN + " 250ms forwards,vi-strike 380ms " + EASE_BACK + " 450ms forwards,vi-fade 1ms linear 830ms forwards}" +
    "#vicio-intro .vi-word{width:calc(94.4*var(--u));height:calc(47.2*var(--u));margin:calc(-23.6*var(--u)) 0 0 calc(-47.2*var(--u));" +
    "  transform:translate(calc(32.25*var(--u)),calc(-.4*var(--u))) scale(1.25);" +
    "  animation:vi-word-move 800ms " + EASE_IN_OUT + " 830ms forwards}" +
    // The wordmark's V shows a little before the isotype goes (both in the same
    // place, to the pixel): switching both on the same frame left the TV a frame
    // with neither — the V blinked.
    "#vicio-intro .vi-v{opacity:0;animation:vi-show 1ms linear 760ms forwards}" +
    "#vicio-intro .vi-up{transform:translateY(430px);transform-box:view-box}" +
    "#vicio-intro .vi-grey{color:#52525b}" +
    // The white filling the name: a clip growing from the V's right edge, as far
    // as the loading has gone (set below).
    "#vicio-intro .vi-spread{transform-box:view-box;transform-origin:640px 0;transform:scaleX(0)}" +
    // Leaving: the name flies at the viewer, far past the screen's size.
    "#vicio-intro.out .vi-word{animation:vi-word-exit " + EXIT_MS + "ms " + EASE_ZOOM + " forwards}" +
    "@keyframes vi-fade{to{opacity:0}}" +
    "@keyframes vi-show{to{opacity:1}}" +
    "@keyframes vi-squeeze{to{transform:scale(.88)}}" +
    "@keyframes vi-strike{from{transform:scale(.88)}to{transform:none}}" +
    "@keyframes vi-word-move{from{transform:translate(calc(32.25*var(--u)),calc(-.4*var(--u))) scale(1.25)}to{transform:none}}" +
    "@keyframes vi-rise{from{transform:translateY(430px)}to{transform:none}}" +
    "@keyframes vi-word-exit{0%{opacity:1;transform:none}75%{opacity:1}100%{opacity:0;transform:scale(14)}}" +
    "@keyframes vi-out{0%,60%{opacity:1}100%{opacity:0}}"

  // I-C-I-O, each in a group that rises through the baseline; the clip cuts them
  // at the line (y 648) so they seem to come up through it. Drawn twice: grey,
  // and white inside the spreading clip.
  var rising = function () {
    return LETTERS.slice(1)
      .map(function (d, i) {
        return (
          '<g class="vi-up" style="animation:vi-rise 700ms ' + EASE_OUT + " " + (930 + i * 70) + 'ms forwards">' +
          '<path fill="currentColor" d="' + d + '"/></g>'
        )
      })
      .join("")
  }
  var html =
    '<svg class="vi-iso" viewBox="0 0 320 320" aria-hidden="true"><path fill="currentColor" d="' + ISO + '"/></svg>' +
    '<svg class="vi-word" viewBox="0 0 1774 887" aria-hidden="true">' +
    "<defs>" +
    '<clipPath id="vi-baseline"><rect x="0" y="0" width="1774" height="648"/></clipPath>' +
    '<clipPath id="vi-white"><rect class="vi-spread" x="640" y="0" width="1060" height="887"/></clipPath>' +
    "</defs>" +
    '<g clip-path="url(#vi-baseline)"><g class="vi-grey">' + rising() + "</g>" +
    '<g clip-path="url(#vi-white)">' + rising() + "</g></g>" +
    '<path class="vi-v" fill="currentColor" d="' + LETTERS[0] + '"/></svg>'

  var style = document.createElement("style")
  style.textContent = css
  var intro = document.createElement("div")
  intro.id = "vicio-intro"
  intro.setAttribute("aria-hidden", "true")
  intro.innerHTML = html
  root.appendChild(style)
  root.appendChild(intro)
  // The app's native splash (the same V, MainActivity) stays over the page until
  // this is on screen: then it goes, and the V carries on here.
  requestAnimationFrame(function () {
    requestAnimationFrame(function () {
      try {
        if (window.VicioTV && window.VicioTV.introShown) window.VicioTV.introShown()
        if (window.VicioApp && window.VicioApp.introShown) window.VicioApp.introShown()
      } catch (_) {}
    })
  })

  var start = Date.now()
  var ready = false
  var leaving = false
  var filling = false
  var finishing = false
  var fill = 0
  var fillTimer = 0
  var spread = intro.querySelector(".vi-spread")

  function setFill(to, ms, ease) {
    fill = to
    spread.style.transition = "transform " + ms + "ms " + ease
    spread.style.transform = "scaleX(" + to + ")"
  }
  // While the app loads: always forward, slower and slower (never full by itself).
  // The app tells how much it has loaded (__vicioProgress: src/lib/tv-preload.ts and
  // library-ahead.ts): from then on the name fills with that; the time only starts it.
  var onTv = root.hasAttribute("data-tv")
  function advance() {
    var t = Date.now() - start - FILL_AT
    var to = FILL_CAP * (1 - Math.exp(-t / FILL_TAU))
    var loaded = window.__vicioProgress
    if (onTv || typeof loaded === "number") {
      to = Math.min(to, 0.25)
      if (typeof loaded === "number") to = Math.max(to, FILL_CAP * loaded)
      to = Math.max(to, fill)
    }
    setFill(to, FILL_TICK, "linear")
  }
  // The app is ready: the rest fills, then the name flies at the viewer.
  function finish() {
    if (finishing) return
    finishing = true
    clearInterval(fillTimer)
    var ms = Math.round(250 + 450 * (1 - fill))
    setFill(1, ms, EASE_OUT)
    setTimeout(leave, ms + FULL_PAUSE)
  }

  function leave() {
    if (leaving) return
    leaving = true
    intro.classList.add("out")
    setTimeout(function () {
      intro.remove()
      style.remove()
      window.removeEventListener("keydown", swallow, true)
    }, EXIT_MS + 40)
  }
  function maybeFinish() {
    if (ready && filling) finish()
  }
  // The remote can't reach the app under the opening (an OK would press Play).
  // Once the app is ready, a key skips the rest.
  function swallow(event) {
    event.preventDefault()
    event.stopImmediatePropagation()
    if (ready && Date.now() - start > 900) leave()
  }

  window.addEventListener("keydown", swallow, true)
  window.addEventListener("vicio:ready", function () {
    ready = true
    maybeFinish()
  })
  if (window.__vicioReady) ready = true
  setTimeout(function () {
    filling = true
    if (ready) return finish()
    advance()
    fillTimer = setInterval(advance, FILL_TICK)
  }, FILL_AT)
  setTimeout(function () {
    filling = true
    finish()
  }, MAX_AT)
})()
