# The AAR's native library resolves the Java API and callbacks by name.
-keep class org.webrtc.** { *; }
# WebRTC 144 JNI_OnLoad resolves org.jni_zero.JniInit via FindClass; R8 strips it without this rule.
-keep class org.jni_zero.JniInit { *; }
