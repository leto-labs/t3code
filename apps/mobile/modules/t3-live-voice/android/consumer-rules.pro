# The AAR's native library resolves the Java API and callbacks by name.
-keep class org.webrtc.** { *; }
# WebRTC 144 JNI_OnLoad resolves org.jni_zero.JniInit via FindClass; R8 strips it without this rule.
-keep class org.jni_zero.JniInit { *; }
# Crash records are read on a phone, without a mapping file.
-keepattributes SourceFile,LineNumberTable
-keepnames class * extends java.lang.Throwable
-keepnames class expo.modules.t3livevoice.** { *; }
