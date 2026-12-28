# The bridge looks up native method names at runtime.
-keep @com.getcapacitor.annotation.CapacitorPlugin class xyz.herspace.app.** {
    @com.getcapacitor.PluginMethod <methods>;
    @com.getcapacitor.annotation.PermissionCallback <methods>;
    @com.getcapacitor.annotation.ActivityCallback <methods>;
}
