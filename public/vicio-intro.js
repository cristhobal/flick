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
 *           app has really loaded); once everything is in it fills the rest, the
 *           app is built and drawn under the full name, still, and then
 *           (vicio:ready) the name flies at the viewer, filling the screen and
 *           past it, and the black opens on the app, artwork included.
 *
 * Only transform and opacity animate. Shown once per app start (sessionStorage).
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

  // Where another page of VICIO's left off (`#vicio-intro=start,left,fill`, openingMark in
  // src/lib/opening.ts): the website leaving for the PC, or the PC for the website. The
  // opening goes on from there, instead of all over again.
  var carried = /(?:^#|&)vicio-intro=(\d+),(\d+),([\d.]+)/.exec(location.hash)
  if (carried) {
    var rest = location.hash.replace(carried[0].replace(/^#/, ""), "").replace(/^#&?/, "")
    history.replaceState(history.state, "", location.pathname + location.search + (rest ? "#" + rest : ""))
  }
  try {
    if (!carried && sessionStorage.getItem("vicio-intro")) return
    sessionStorage.setItem("vicio-intro", "1")
  } catch (_) {}

  var FILL_AT = 1400 // the white starts filling the name
  var RISEN_AT = 1900 // every letter is in its place
  var FILL_TAU = 2600 // how fast the fill advances while loading (ms, exponential)
  var FILL_CAP = 0.9 // while loading it never passes this: the rest is "ready"
  var FILL_TICK = 200
  var FULL_PAUSE = 140 // the full name, still, before it flies
  var CALM_MS = 1200 // at most, for the app to be drawn under it
  var HELD_MS = 3000 // at most, if nobody says whether this page stays (pc-link.ts)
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
  var EASE_FILL = "cubic-bezier(.4,.1,.2,1)" // takes the fill up from the pace it had

  // The website, on its way to the PC with the movies, as last time (pc-link.ts): the V
  // waits, still, for that answer. It takes a moment, and the opening then runs once,
  // in the page that stays.
  var held = false
  var letGo
  var released = new Promise(function (resolve) {
    letGo = resolve
  })
  try {
    held = !carried && !/[#&]back\b/.test(location.hash) && !!localStorage.getItem("vicio-pc-found") && localStorage.getItem("vicio-pc") !== "off"
  } catch (_) {}
  // Time went on while the page changed, but not much more than what could be seen.
  var from = carried && +carried[1] ? Math.max(0, Math.min(Date.now() - carried[1], +carried[2] + 300, RISEN_AT)) : 0
  var at = function (ms) {
    return ms - from + "ms"
  }

  // Geometry, in --u: 1vh on a 16:9 TV, less on a portrait phone (so the name
  // fits across it). The wordmark is 94.4u wide (its letters 78u), its V 20.8u tall.
  // The isotype's V is 26vh tall and centred; at the start the wordmark is scaled
  // 1.25x and shifted so its V sits exactly on it (checked to the pixel).
  //
  // Everything that moves is a box of its own, moved by the graphics card: what the app
  // is busy with underneath doesn't hold it back.
  var css =
    "#vicio-intro{--u:min(1vh,.95vw);position:fixed;inset:0;z-index:2147483000;background:#09090b;overflow:hidden;pointer-events:none;will-change:opacity;color:#fafafa}" +
    // Not quite opaque: the browser leaves for later whatever is covered, and "later" was
    // in the middle of the name's flight.
    "#vicio-intro.full{opacity:.999}" +
    // The frosted top bar, drawn once under here (too faint to see): the first time, the
    // graphics card takes a while to get it ready — and that was as one began to scroll.
    "html:has(>#vicio-intro.full:not(.out)) .header-glass{opacity:.01;transition:none}" +
    "#vicio-intro.out{animation:vi-out " + EXIT_MS + "ms linear forwards}" +
    "#vicio-intro.held *{animation-play-state:paused!important}" +
    "#vicio-intro .vi-iso,#vicio-intro .vi-word{position:absolute;left:50%;top:50%;will-change:transform,opacity}" +
    "#vicio-intro svg{overflow:visible}" +
    "#vicio-intro .vi-iso{width:calc(40.8*var(--u));height:calc(40.8*var(--u));margin:calc(-20.4*var(--u)) 0 0 calc(-20.4*var(--u));" +
    "  animation:vi-squeeze 200ms " + EASE_IN + " " + at(250) + " forwards,vi-strike 380ms " + EASE_BACK + " " + at(450) + " forwards,vi-fade 1ms linear " + at(830) + " forwards}" +
    "#vicio-intro .vi-word{width:calc(94.4*var(--u));height:calc(47.2*var(--u));margin:calc(-23.6*var(--u)) 0 0 calc(-47.2*var(--u));" +
    "  transform:translate(calc(32.25*var(--u)),calc(-.4*var(--u))) scale(1.25);" +
    "  animation:vi-word-move 800ms " + EASE_IN_OUT + " " + at(830) + " forwards}" +
    "#vicio-intro .vi-word svg{position:absolute;left:0;top:0;width:calc(94.4*var(--u));height:calc(47.2*var(--u))}" +
    // The wordmark's V shows a little before the isotype goes (both in the same
    // place, to the pixel): switching both on the same frame left the TV a frame
    // with neither — the V blinked.
    "#vicio-intro .vi-v{opacity:0;animation:vi-show 1ms linear " + at(760) + " forwards}" +
    // The letters come up through the baseline: cut at y 648 of 887.
    "#vicio-intro .vi-line{position:absolute;left:0;top:0;width:100%;height:73.055%;overflow:hidden}" +
    "#vicio-intro .vi-up{transform:translateY(48.48%);will-change:transform}" +
    "#vicio-intro .vi-grey{color:#52525b}" +
    // The white filling the name, from the V's right edge as far as the loading has gone:
    // a window sliding in over it, and its letters sliding back as much, so they stay put.
    "#vicio-intro .vi-white{position:absolute;top:0;height:100%;overflow:hidden;will-change:transform}" +
    "#vicio-intro .vi-back{position:absolute;top:0;width:100%;height:100%;will-change:transform}" +
    // Leaving: the name flies at the viewer, far past the screen's size. It's another
    // drawing of it, whole and twice as big (--k), there (unseen) from before it takes off:
    // the letters, enlarged one by one as they flew, held the first moments back.
    "#vicio-intro .vi-fly{position:absolute;left:50%;top:50%;display:none;opacity:.004;will-change:transform,opacity;" +
    "  width:calc(79.075*var(--u)*var(--k));height:calc(21.711*var(--u)*var(--k));" +
    "  margin:calc(-10.616*var(--u)*var(--k)) 0 0 calc(-39.218*var(--u)*var(--k));" +
    "  transform-origin:49.596% 48.897%;transform:scale(calc(1/var(--k)))}" +
    "#vicio-intro.full .vi-fly{display:block}" +
    "#vicio-intro.out .vi-word{visibility:hidden}" +
    "#vicio-intro.out .vi-fly{animation:vi-fly " + EXIT_MS + "ms " + EASE_ZOOM + " forwards}" +
    "@keyframes vi-fade{to{opacity:0}}" +
    "@keyframes vi-show{to{opacity:1}}" +
    "@keyframes vi-squeeze{to{transform:scale(.88)}}" +
    "@keyframes vi-strike{from{transform:scale(.88)}to{transform:none}}" +
    "@keyframes vi-word-move{from{transform:translate(calc(32.25*var(--u)),calc(-.4*var(--u))) scale(1.25)}to{transform:none}}" +
    "@keyframes vi-rise{from{transform:translateY(48.48%)}to{transform:none}}" +
    "@keyframes vi-fly{0%{opacity:1;transform:scale(calc(1/var(--k)))}75%{opacity:1}100%{opacity:0;transform:scale(calc(14/var(--k)))}}" +
    // A device that asks for less motion: the name goes where it is, it doesn't fly.
    "@keyframes vi-go{0%{opacity:1}75%,100%{opacity:0}}" +
    "@media (prefers-reduced-motion:reduce){#vicio-intro.out .vi-fly{animation-name:vi-go}}" +
    "@keyframes vi-out{0%,60%{opacity:.999}100%{opacity:0}}"

  // I-C-I-O, each a drawing of its own that rises. Drawn twice: grey, and white inside
  // the sliding window.
  var rising = function () {
    return LETTERS.slice(1)
      .map(function (d, i) {
        return (
          '<svg class="vi-up" viewBox="0 0 1774 887" style="animation:vi-rise 700ms ' + EASE_OUT + " " + at(930 + i * 70) + ' forwards">' +
          '<path fill="currentColor" d="' + d + '"/></svg>'
        )
      })
      .join("")
  }
  var html =
    '<svg class="vi-iso" viewBox="0 0 320 320"><path fill="currentColor" d="' + ISO + '"/></svg>' +
    '<div class="vi-word"><div class="vi-line"><div class="vi-grey">' + rising() + "</div>" +
    '<div class="vi-white"><div class="vi-back">' + rising() + "</div></div></div>" +
    '<svg class="vi-v" viewBox="0 0 1774 887"><path fill="currentColor" d="' + LETTERS[0] + '"/></svg></div>' +
    '<svg class="vi-fly" viewBox="150 244 1486 408"><path fill="currentColor" d="' + LETTERS.join(" ") + '"/></svg>'

  var style = document.createElement("style")
  style.textContent = css
  var intro = document.createElement("div")
  intro.id = "vicio-intro"
  intro.setAttribute("aria-hidden", "true")
  intro.innerHTML = html
  if (held) intro.className = "held"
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

  var start = Date.now() - from
  var ready = false
  var leaving = false
  var filling = false // on its way
  var fill = carried ? Math.min(FILL_CAP, +carried[3] || 0) : 0
  var fillFrom = fill
  var fillTimer = 0
  var full = null // the name, filling up to its end: almost there …
  var filled // … and there
  var white = intro.querySelector(".vi-white")
  var back = intro.querySelector(".vi-back")

  // The window starts at x 640 of 1774 and is 1060 wide: in whole pixels, for the white
  // letters to fall exactly on the grey ones.
  function place() {
    var unit = intro.querySelector(".vi-word").offsetWidth / 1774
    var left = Math.floor(640 * unit)
    // Twice as big: shown at half its size, its edges are as smooth as the letters' and the
    // change can't be seen (at four times they looked jagged). Less, on a huge screen.
    var pixels = 1486 * 408 * unit * unit * devicePixelRatio * devicePixelRatio
    intro.style.setProperty("--k", Math.max(1, Math.min(2, Math.sqrt(6e6 / pixels))).toFixed(3))
    white.style.left = left + "px"
    white.style.width = Math.ceil(1060 * unit) + "px"
    // (As wide as its window: both slides are a share of the same width.)
    back.style.left = -left + "px"
  }
  function setFill(to, ms, ease) {
    fill = to
    white.style.transition = back.style.transition = ms ? "transform " + ms + "ms " + ease : "none"
    white.style.transform = "translateX(" + (to - 1) * 100 + "%)"
    back.style.transform = "translateX(" + (1 - to) * 100 + "%)"
  }
  place()
  setFill(fill, 0)
  back.offsetWidth // where the fill starts from, for its first move to be one
  window.addEventListener("resize", place)

  /** How long until the name can start to fill. */
  var untilFill = function () {
    return Math.max(0, FILL_AT - (Date.now() - start))
  }
  /** How far the time alone takes it. */
  var expected = function () {
    return Math.max(0, FILL_CAP * (1 - Math.exp((FILL_AT - (Date.now() - start)) / FILL_TAU)))
  }
  // On the TV the app tells how much it has loaded (__vicioProgress, src/lib/tv-preload.ts):
  // the name fills with that, always forward; the time only starts it.
  function advance() {
    var loaded = window.__vicioProgress
    var to = Math.min(expected(), 0.25)
    if (typeof loaded === "number") to = Math.max(to, FILL_CAP * loaded)
    setFill(Math.max(to, fill), FILL_TICK, "linear")
  }
  // Elsewhere it's one single move, slower and slower, never full by itself.
  function startFill() {
    if (filling || full) return
    filling = true
    if (root.hasAttribute("data-tv")) {
      advance()
      fillTimer = setInterval(advance, FILL_TICK)
    } else setFill(FILL_CAP, 9000, "cubic-bezier(.2,.69,.35,1)")
  }

  var wait = function (ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms)
    })
  }
  /** Until the screen follows again: the app, drawn for the first time, takes a moment. */
  function calm() {
    return new Promise(function (resolve) {
      var began = performance.now()
      var last = began
      var steady = -2
      requestAnimationFrame(function frame(now) {
        // (50: a phone saving battery draws 30 a second.)
        steady = now - last < 50 ? steady + 1 : Math.min(steady, 0)
        last = now
        if (steady >= 4 || performance.now() - began > CALM_MS) resolve()
        else requestAnimationFrame(frame)
      })
    })
  }
  // Everything is in: the rest fills. The app is built from almost its end on, under the
  // full name, still — nothing on screen can stutter with it. (The first thing that would
  // hold the screen back comes a tenth of a second into it.)
  function fillUp() {
    if (full) return full
    full = released
      .then(function () {
        return wait(untilFill())
      })
      .then(function () {
        clearInterval(fillTimer)
        var ms = Math.round(200 + 320 * (1 - (fillTimer ? fill : Math.max(fillFrom, expected()))))
        setFill(1, ms, EASE_FILL)
        filled = wait(ms).then(function () {
          intro.classList.add("full")
        })
        return wait(ms * 0.7)
      })
    return full
  }
  // The app is ready: once drawn, the name flies at the viewer.
  function finish() {
    fillUp()
      .then(function () {
        return filled
      })
      .then(function () {
        return Promise.all([calm(), wait(FULL_PAUSE)])
      })
      .then(leave)
  }

  function leave() {
    if (leaving) return
    leaving = true
    intro.classList.add("full", "out")
    setTimeout(function () {
      intro.remove()
      style.remove()
      window.removeEventListener("keydown", swallow, true)
      window.removeEventListener("resize", place)
      window.dispatchEvent(new Event("vicio:opened"))
    }, EXIT_MS + 40)
  }
  // The remote can't reach the app under the opening (an OK would press Play).
  // Once the app is ready, a key skips the rest.
  function swallow(event) {
    event.preventDefault()
    event.stopImmediatePropagation()
    if (ready && Date.now() - start > 900) leave()
  }

  function release() {
    if (held) {
      held = false
      start = Date.now()
      intro.classList.remove("held")
    }
    letGo()
    setTimeout(startFill, untilFill())
  }

  // For the app (src/lib/opening.ts).
  window.__vicioOpening = {
    fillUp: fillUp,
    release: function () {
      if (held) release()
    },
    mark: function () {
      if (leaving) return ""
      if (held) return "vicio-intro=0,0,0"
      return "vicio-intro=" + start + "," + (Date.now() - start) + "," + Math.max(fillFrom, expected()).toFixed(3)
    },
  }

  window.addEventListener("keydown", swallow, true)
  window.addEventListener("vicio:ready", function () {
    ready = true
    finish()
  })
  if (window.__vicioReady) {
    ready = true
    finish()
  }
  if (!held) release()
  else
    setTimeout(function () {
      if (held) release()
    }, HELD_MS)
  setTimeout(finish, MAX_AT)
})()
