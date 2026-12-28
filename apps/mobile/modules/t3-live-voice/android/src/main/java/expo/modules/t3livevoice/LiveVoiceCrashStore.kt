package expo.modules.t3livevoice

import android.content.Context
import android.os.Build
import android.util.AtomicFile
import java.io.File
import java.io.IOException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONArray
import org.json.JSONObject

/**
 * Keeps the last uncaught exception for the next launch. An exception's message can quote paths,
 * tokens or speech, so none of it is stored. `LiveVoiceClientCrash` in contracts has the same limits.
 */
internal object LiveVoiceCrashStore {
  private const val FILE_NAME = "t3-fork-last-crash.json"
  private const val MAX_BYTES = 4096
  private const val MAX_FRAMES = 12
  private const val MAX_FRAME_LENGTH = 200
  private const val MAX_CAUSES = 16

  private const val JS_EXCEPTION = "com.facebook.react.common.JavascriptException"
  private const val JS_STACK_SEPARATOR = ", stack:\n"
  private val JS_LINE = Regex("""(.*)@(?:(?:seg-)?[0-9_]+\.js:)?([0-9]{1,9}):([0-9]{1,9})""")
  private val JS_NAME = Regex("""[A-Za-z_$][A-Za-z0-9_$.]{0,99}""")
  private val SOURCE_NAME = Regex("""[A-Za-z_$][A-Za-z0-9_$]*\.(?:kt|java)""")
  private val JVM_CALL = Regex("""(?:[A-Za-z_$][A-Za-z0-9_$]*\.)+(?:[A-Za-z_$][A-Za-z0-9_$]*|<init>|<clinit>)""")

  private val installed = AtomicBoolean()

  fun install(context: Context) {
    if (!installed.compareAndSet(false, true)) return
    val file = file(context)
    val previous = Thread.getDefaultUncaughtExceptionHandler()
    Thread.setDefaultUncaughtExceptionHandler { thread, error ->
      try {
        write(file, describe(error))
      } catch (_: Throwable) {
        // The app is already going down, and the previous handler has to run.
      } finally {
        previous?.uncaughtException(thread, error)
      }
    }
  }

  fun read(context: Context): String? = try {
    file(context).readFully().takeIf { it.size <= MAX_BYTES }?.toString(Charsets.UTF_8)
  } catch (_: IOException) {
    null
  }

  fun clear(context: Context) = file(context).delete()

  private fun file(context: Context) = AtomicFile(File(context.filesDir, FILE_NAME))

  @Synchronized
  private fun write(file: AtomicFile, record: String) {
    val bytes = record.toByteArray(Charsets.UTF_8)
    if (bytes.size > MAX_BYTES) return
    val output = file.startWrite()
    try {
      output.write(bytes)
      file.finishWrite(output)
    } catch (error: Throwable) {
      file.failWrite(output)
      throw error
    }
  }

  private fun describe(error: Throwable): String {
    val chain = generateSequence(error) { it.cause }.take(MAX_CAUSES).toList()
    val root = chain.last()
    val js = chain.firstOrNull { it.javaClass.name == JS_EXCEPTION }
    val frames = js?.let(::jsFrames)?.ifEmpty { null } ?: jvmFrames(root)
    return JSONObject()
      .put("id", UUID.randomUUID().toString())
      .put("occurredAt", timestamp())
      .put("source", if (js == null) "android_native" else "mobile_js")
      .put("androidSdk", Build.VERSION.SDK_INT)
      .put("deviceModel", Build.MODEL.clean(" ()+-", 64).ifEmpty { "unknown" })
      .put("exceptionClass", error.javaClass.name.clean("$", 128))
      .apply { if (root !== error) put("causeClass", root.javaClass.name.clean("$", 128)) }
      .put("frames", JSONArray(frames))
      .toString()
  }

  private fun jvmFrames(error: Throwable): List<String> = error.stackTrace.asSequence()
    .mapNotNull { frame ->
      // Kotlin puts hyphens in the names of some generated functions.
      val call = "${frame.className}.${frame.methodName}".replace('-', '_')
      val file = frame.fileName
      val source = when {
        frame.isNativeMethod -> "Native Method"
        file == null || frame.lineNumber < 0 -> "Unknown Source"
        // R8 puts its own names in release builds.
        else -> "${if (SOURCE_NAME.matches(file)) file else "SourceFile"}:${frame.lineNumber}"
      }
      "$call($source)".takeIf { JVM_CALL.matches(call) && it.length <= MAX_FRAME_LENGTH }
    }
    .take(MAX_FRAMES)
    .toList()

  /** React Native has the JavaScript stack only in the message. Takes function names and positions. */
  private fun jsFrames(error: Throwable): List<String> =
    error.message.orEmpty().substringAfterLast(JS_STACK_SEPARATOR, "")
      .lineSequence()
      .mapNotNull(JS_LINE::matchEntire)
      .take(MAX_FRAMES)
      .map { match ->
        val (name, line, column) = match.destructured
        "${if (JS_NAME.matches(name)) name else "<anonymous>"}@$line:$column"
      }
      .toList()

  private fun String.clean(extra: String, max: Int): String = take(max)
    .map { if (it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it in "_.$extra") it else '_' }
    .joinToString("")

  private fun timestamp() = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
    .apply { timeZone = TimeZone.getTimeZone("UTC") }
    .format(Date())
}
