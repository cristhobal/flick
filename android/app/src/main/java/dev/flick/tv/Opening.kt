package dev.flick.tv

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.RectF
import android.opengl.GLES20
import android.opengl.GLSurfaceView
import android.opengl.GLUtils
import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import android.view.Choreographer
import android.view.animation.PathInterpolator
import androidx.core.graphics.PathParser
import java.nio.ByteBuffer
import java.nio.ByteOrder
import javax.microedition.khronos.egl.EGLConfig
import javax.microedition.khronos.opengles.GL10
import kotlin.math.ceil
import kotlin.math.exp
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * VICIO's opening on the TV: the same one as public/vicio-intro.js (its timeline, curves
 * and shapes), drawn by the app on a surface and a thread of its own.
 *
 * In the page it competed with the page itself, which loads and builds everything at that
 * very moment: the box drew four or five frames of the V turning into the name. Here it
 * starts as soon as the app is on screen, seconds before there is a page, and nothing the
 * page or the app's main thread does can hold it up. In turn it only draws while something
 * moves: a still name drawn at 60 frames a second took 3 s from the loading.
 *
 * Its first frame is the V the launcher (MyOS) shows while it opens the app, at the same
 * pixels: [isotypeSize], centred.
 *
 *   0.00 s  the V, still
 *   0.45 s  it draws back …
 *   0.65 s  … and strikes: it springs out past its size and settles
 *   1.03 s  it becomes the name's V and glides to its place; I-C-I-O rise, grey
 *   1.60 s  the white fills the name: as far as the page has loaded ([progress])
 *   ready   it fills the rest, and the name flies at the viewer, opening on the app
 */
@SuppressLint("ViewConstructor")
class Opening(context: Context, private val onEnd: () -> Unit) :
    GLSurfaceView(context), GLSurfaceView.Renderer, Choreographer.FrameCallback {

    /** How much of what the page loads is in (0–1). */
    @Volatile var progress = 0f

    @Volatile private var ready = false
    @Volatile private var skipped = false

    // What to draw: set by the clock's thread, on every refresh of the screen.
    @Volatile private var time = 0.0 // ms since its first frame
    @Volatile private var filled = 0f
    @Volatile private var leaving = 0f

    private val clock = HandlerThread("opening", Process.THREAD_PRIORITY_DISPLAY).apply { start() }

    init {
        setEGLContextClientVersion(2)
        setEGLConfigChooser(8, 8, 8, 8, 0, 0)
        // Over the app's window, and see-through once the name flies away.
        setZOrderOnTop(true)
        holder.setFormat(PixelFormat.TRANSLUCENT)
        isFocusable = false
        setRenderer(this)
        renderMode = RENDERMODE_WHEN_DIRTY
    }

    override fun onDetachedFromWindow() {
        clock.quit()
        super.onDetachedFromWindow()
    }

    /** The app is there, painted: the name fills up and opens on it. */
    fun finish() {
        ready = true
    }

    /** A key once the app is ready: no need to see the rest. */
    fun skip() {
        if (ready) skipped = true
    }

    // ---- The clock, on a thread of its own ----

    private var ticking = false
    private var firstTick = 0L
    private var lastTime = 0.0
    private var fullFrom = 0f
    private var fullAt = -1.0
    private var leaveAt = -1.0
    private var loadedAt = -1.0
    private var drawnFill = -1

    override fun doFrame(frameTimeNanos: Long) {
        if (firstTick == 0L) firstTick = frameTimeNanos
        val t = (frameTimeNanos - firstTick) / 1e6
        val step = t - lastTime
        lastTime = t
        if (skipped && leaveAt < 0 && t > SQUEEZE_AT) leaveAt = t
        if (t > MAX_MS) ready = true
        if (t >= FILL_AT && leaveAt < 0) fill(t, step)
        time = t
        if (leaveAt >= 0) leaving = ((t - leaveAt) / LEAVE_MS).toFloat().coerceIn(0f, 1f)

        // The white's edge, in pixels: a fraction of one can't be seen.
        val edge = (filled * WHITE_WIDTH * scale).roundToInt()
        if (t in SQUEEZE_AT..SETTLED_AT || edge != drawnFill || leaveAt >= 0) {
            drawnFill = edge
            requestRender()
        }
        when {
            leaving >= 1f -> post(onEnd)
            // Only the white creeping on: every other refresh is plenty, and leaves the
            // box's cores to the loading.
            t > SETTLED_AT && !ready -> Choreographer.getInstance().postFrameCallbackDelayed(this, 25)
            else -> Choreographer.getInstance().postFrameCallback(this)
        }
    }

    /** How far the white has got: always forward, never full until the app is ready. */
    private fun fill(t: Double, step: Double) {
        if (ready) {
            if (fullAt < 0) {
                fullAt = t
                fullFrom = filled
            }
            val length = 250 + 450 * (1 - fullFrom)
            filled = fullFrom + (1 - fullFrom) * EASE_OUT.getInterpolation(((t - fullAt) / length).toFloat().coerceIn(0f, 1f))
            if (t - fullAt >= length + FULL_PAUSE) leaveAt = t
            return
        }
        // The time only starts it; from there on, what the page has loaded.
        val started = FILL_START * (1 - exp(-(t - FILL_AT) / FILL_TAU)).toFloat()
        var target = max(started, FILL_CAP * progress.coerceIn(0f, 1f))
        // All in, the page still builds its first screen: it creeps on meanwhile.
        if (progress >= 1f) {
            if (loadedAt < 0) loadedAt = t
            target += FILL_BUILD * (1 - exp(-(t - loadedAt) / FILL_BUILD_TAU)).toFloat()
        }
        if (target > filled) filled += (target - filled) * (1 - exp(-step / FILL_SMOOTH)).toFloat()
    }

    // ---- The drawing, on the surface's own thread ----

    /** A shape as a texture, and where it goes: pixels from the screen's centre. */
    private class Sprite(val texture: Int, val box: RectF)

    private lateinit var isotype: Sprite
    private lateinit var bigV: Sprite // as large as at the start of its glide
    private lateinit var letters: List<Sprite> // V-I-C-I-O, in their place
    private var width = 1f
    private var height = 1f
    private var unit = 0f // 1 % of the screen's height
    @Volatile private var scale = 0f // the name's own units → pixels

    private var program = 0
    private var position = 0
    private var corner = 0
    private var tint = 0
    private val vertices = ByteBuffer.allocateDirect(4 * 4 * 4).order(ByteOrder.nativeOrder()).asFloatBuffer()

    override fun onSurfaceCreated(gl: GL10?, config: EGLConfig?) {
        program = GLES20.glCreateProgram()
        for ((type, source) in listOf(GLES20.GL_VERTEX_SHADER to VERTEX, GLES20.GL_FRAGMENT_SHADER to FRAGMENT)) {
            val shader = GLES20.glCreateShader(type)
            GLES20.glShaderSource(shader, source)
            GLES20.glCompileShader(shader)
            GLES20.glAttachShader(program, shader)
        }
        GLES20.glLinkProgram(program)
        GLES20.glUseProgram(program)
        position = GLES20.glGetAttribLocation(program, "position")
        corner = GLES20.glGetAttribLocation(program, "corner")
        tint = GLES20.glGetUniformLocation(program, "tint")
        GLES20.glEnable(GLES20.GL_BLEND)
        GLES20.glBlendFunc(GLES20.GL_ONE, GLES20.GL_ONE_MINUS_SRC_ALPHA) // premultiplied
        unit = 0f
    }

    override fun onSurfaceChanged(gl: GL10?, w: Int, h: Int) {
        GLES20.glViewport(0, 0, w, h)
        width = w.toFloat()
        height = h.toFloat()
        if (unit == h / 100f) return
        unit = h / 100f
        scale = WORD_WIDTH_U * unit / WORD_WIDTH
        val size = isotypeSize(h).toFloat()
        isotype = sprite(ISOTYPE, size / 320f, -size / 2, -size / 2, 1f)
        val left = -WORD_WIDTH * scale / 2
        val top = -WORD_HEIGHT * scale / 2
        letters = LETTERS.map { sprite(it, scale, left, top, 1f) }
        bigV = sprite(LETTERS[0], scale, left, top, START_SCALE)
    }

    /** Draws [data] at [size]× with its origin at ([x], [y]), [detail] times finer than on screen. */
    private fun sprite(data: String, size: Float, x: Float, y: Float, detail: Float): Sprite {
        val path = PathParser.createPathFromPathData(data)
        path.transform(android.graphics.Matrix().apply {
            setScale(size * detail, size * detail)
            postTranslate(x * detail, y * detail)
        })
        val bounds = RectF().also { @Suppress("DEPRECATION") path.computeBounds(it, true) }
        // On whole pixels, with one to spare around: at rest it is drawn texel for pixel.
        val l = floor(bounds.left + width / 2) - 1 - width / 2
        val t = floor(bounds.top + height / 2) - 1 - height / 2
        val w = ceil(bounds.right - l).toInt() + 1
        val h = ceil(bounds.bottom - t).toInt() + 1
        val bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        path.offset(-l, -t)
        Canvas(bitmap).drawPath(path, Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.WHITE })
        val texture = IntArray(1).also { GLES20.glGenTextures(1, it, 0) }[0]
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, texture)
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR)
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR)
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE)
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE)
        GLUtils.texImage2D(GLES20.GL_TEXTURE_2D, 0, bitmap, 0)
        bitmap.recycle()
        return Sprite(texture, RectF(l / detail, t / detail, (l + w) / detail, (t + h) / detail))
    }

    override fun onDrawFrame(gl: GL10?) {
        if (!ticking) {
            // The still V is about to be on screen: the time starts now.
            ticking = true
            Handler(clock.looper).post { Choreographer.getInstance().postFrameCallback(this) }
        }
        val t = time
        val leaving = leaving
        val cover = 1f - ((leaving - 0.6f) / 0.4f).coerceIn(0f, 1f)
        GLES20.glDisable(GLES20.GL_SCISSOR_TEST)
        GLES20.glClearColor(BACK_RED * cover, BACK_GREEN * cover, BACK_BLUE * cover, cover)
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT)

        when {
            leaving > 0f -> {
                val size = 1f + (LEAVE_SCALE - 1f) * ZOOM.getInterpolation(leaving)
                val fade = 1f - ZOOM.getInterpolation(((leaving - 0.75f) / 0.25f).coerceIn(0f, 1f))
                for (letter in letters) draw(letter, size, 0f, 0f, WHITE, fade * cover)
            }
            t < GLIDE_AT -> {
                val size = isotypeScale(t)
                draw(isotype, size, 0f, 0f, WHITE, 1f)
                // The name's V is not quite the isotype: it comes up over it as it settles.
                val over = ((t - NAME_V_AT) / (GLIDE_AT - NAME_V_AT)).toFloat()
                if (over > 0f) draw(bigV, START_SCALE * size, START_X_U * unit * size, START_Y_U * unit * size, WHITE, over)
            }
            else -> name(t)
        }
    }

    /** The V drawing back and striking. */
    private fun isotypeScale(t: Double): Float = when {
        t < SQUEEZE_AT -> 1f
        t < STRIKE_AT -> 1f - (1f - SQUEEZED) * EASE_IN.getInterpolation(((t - SQUEEZE_AT) / (STRIKE_AT - SQUEEZE_AT)).toFloat())
        else -> SQUEEZED + (1f - SQUEEZED) * SPRING.getInterpolation(((t - STRIKE_AT) / (GLIDE_AT - STRIKE_AT)).toFloat().coerceAtMost(1f))
    }

    /** The V gliding to its place in the name while the letters rise, and the white. */
    private fun name(t: Double) {
        val glide = EASE_IN_OUT.getInterpolation(((t - GLIDE_AT) / GLIDE_MS).toFloat().coerceIn(0f, 1f))
        val size = START_SCALE + (1f - START_SCALE) * glide
        val dx = START_X_U * unit * (1f - glide)
        val dy = START_Y_U * unit * (1f - glide)
        val baseline = height / 2 + dy + size * (BASELINE - WORD_HEIGHT / 2) * scale
        for (white in listOf(false, true)) {
            if (white && filled <= 0f) continue
            // Up through the baseline, and the white as far as it has got.
            val left = width / 2 + dx + size * (WHITE_FROM - WORD_WIDTH / 2) * scale
            val right = if (white) left + size * WHITE_WIDTH * scale * filled else width
            GLES20.glEnable(GLES20.GL_SCISSOR_TEST)
            GLES20.glScissor(
                left.roundToInt().coerceAtLeast(0), (height - baseline).roundToInt().coerceAtLeast(0),
                (right - left).roundToInt().coerceAtLeast(0), baseline.roundToInt().coerceAtLeast(0),
            )
            for (i in 1 until letters.size) {
                val rise = EASE_OUT.getInterpolation(((t - RISE_AT - (i - 1) * RISE_EACH) / RISE_MS).toFloat().coerceIn(0f, 1f))
                if (rise > 0f) draw(letters[i], size, dx, dy + size * RISE_FROM * scale * (1f - rise), if (white) WHITE else GREY, 1f)
            }
        }
        GLES20.glDisable(GLES20.GL_SCISSOR_TEST)
        draw(if (glide < 1f) bigV else letters[0], size, dx, dy, WHITE, 1f)
    }

    private fun draw(sprite: Sprite, size: Float, dx: Float, dy: Float, shade: Float, alpha: Float) {
        val box = sprite.box
        val l = (dx + box.left * size) / (width / 2)
        val r = (dx + box.right * size) / (width / 2)
        val t = -(dy + box.top * size) / (height / 2)
        val b = -(dy + box.bottom * size) / (height / 2)
        vertices.clear()
        vertices.put(l).put(t).put(0f).put(0f).put(r).put(t).put(1f).put(0f)
        vertices.put(l).put(b).put(0f).put(1f).put(r).put(b).put(1f).put(1f)
        vertices.position(0)
        GLES20.glVertexAttribPointer(position, 2, GLES20.GL_FLOAT, false, 16, vertices)
        vertices.position(2)
        GLES20.glVertexAttribPointer(corner, 2, GLES20.GL_FLOAT, false, 16, vertices)
        GLES20.glEnableVertexAttribArray(position)
        GLES20.glEnableVertexAttribArray(corner)
        val (red, blue) = if (shade == WHITE) WHITE to WHITE else GREY to GREY_BLUE
        GLES20.glUniform4f(tint, red * alpha, red * alpha, blue * alpha, alpha)
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, sprite.texture)
        GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
    }

    companion object {
        /** The still V's box, in pixels: 40.8 % of the screen's height, as in MyOS (ui/Launcher.kt). */
        fun isotypeSize(screenHeight: Int): Int = (screenHeight * 0.408f).toInt()

        // The isotype (320 × 320) and the name (1774 × 887) split into its letters.
        private const val ISOTYPE = "M 34 58 H 110 L 160 146 L 215 58 H 287 L 159 262 L 66 117 L 150 160 L 47 79 Z"
        private val LETTERS = listOf(
            "M 158,254 L 314,254 L 403,414 L 505,254 L 646,254 L 396,645 L 212,360 L 366,434 L 190,293 Z",
            "M 657,297 L 771,247 L 772,592 L 657,641 L 657,363 L 745,420 L 648,320 L 657,320 Z",
            "M 894,254 L 1142,254 L 1033,380 L 1040,350 L 939,350 L 913,376 L 913,508 L 934,534 L 1142,518 L 1033,629 L 869,629 L 803,562 L 803,422 L 894,474 L 794,379 L 806,379 L 806,342 Z",
            "M 1154,297 L 1268,249 L 1268,592 L 1154,640 L 1154,362 L 1242,419 L 1144,320 L 1154,320 Z",
            "M 1380,254 L 1552,254 L 1628,331 L 1628,449 L 1538,508 L 1537,372 L 1510,343 L 1418,343 L 1389,372 L 1389,515 L 1419,545 L 1507,545 L 1524,530 L 1628,478 L 1628,560 L 1555,633 L 1371,633 L 1298,558 L 1299,333 Z",
        )
        private const val WORD_WIDTH = 1774f
        private const val WORD_HEIGHT = 887f
        private const val WORD_WIDTH_U = 94.4f // % of the screen's height
        private const val BASELINE = 648f
        private const val WHITE_FROM = 640f
        private const val WHITE_WIDTH = 1060f
        private const val RISE_FROM = 430f

        // Where the name starts, so that its V is exactly on the isotype.
        private const val START_SCALE = 1.25f
        private const val START_X_U = 32.25f
        private const val START_Y_U = -0.4f

        // ms. The still V outlasts the launcher's fade into the app (300 ms).
        private const val SQUEEZE_AT = 450.0
        private const val STRIKE_AT = 650.0
        private const val GLIDE_AT = 1030.0
        private const val GLIDE_MS = 800.0
        private const val RISE_AT = 1130.0
        private const val RISE_EACH = 70.0
        private const val RISE_MS = 700.0
        private const val FILL_AT = 1600.0
        private const val FULL_PAUSE = 140.0
        private const val LEAVE_MS = 820.0
        private const val MAX_MS = 45_000.0 // only if the app never answers
        private const val NAME_V_AT = 880.0
        private const val SETTLED_AT = RISE_AT + 3 * RISE_EACH + RISE_MS + 50

        private const val SQUEEZED = 0.88f
        private const val LEAVE_SCALE = 14f
        private const val FILL_CAP = 0.84f // everything loaded
        private const val FILL_BUILD = 0.12f
        private const val FILL_BUILD_TAU = 1600.0
        private const val FILL_START = 0.35f
        private const val FILL_TAU = 4500.0
        private const val FILL_SMOOTH = 160.0

        private val EASE_OUT = PathInterpolator(.16f, 1f, .3f, 1f)
        private val EASE_IN_OUT = PathInterpolator(.65f, 0f, .35f, 1f)
        private val EASE_IN = PathInterpolator(.7f, 0f, .84f, 0f)
        private val ZOOM = PathInterpolator(.55f, 0f, .9f, .35f)
        private val SPRING = PathInterpolator(.34f, 1.56f, .64f, 1f)

        private const val WHITE = 0xFA / 255f
        private const val GREY = 0x52 / 255f // #52525b
        private const val GREY_BLUE = 0x5B / 255f
        private const val BACK_RED = 0x09 / 255f // MainActivity.BACKGROUND
        private const val BACK_GREEN = 0x09 / 255f
        private const val BACK_BLUE = 0x0B / 255f

        private const val VERTEX = """
            attribute vec2 position;
            attribute vec2 corner;
            varying vec2 at;
            void main() { gl_Position = vec4(position, 0.0, 1.0); at = corner; }"""
        private const val FRAGMENT = """
            precision mediump float;
            uniform sampler2D shape;
            uniform vec4 tint;
            varying vec2 at;
            void main() { gl_FragColor = tint * texture2D(shape, at).a; }"""
    }
}
