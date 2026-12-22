# Keep JNI bridge and Android overlay/accessibility services intact under R8 optimization
-keep class com.ryanengine.app.OverlayBridge { *; }
-keep class com.ryanengine.app.FloatingWindowService { *; }
-keep class com.ryanengine.app.RyanAccessibilityService { *; }
-keep class com.ryanengine.app.MainActivity { *; }
