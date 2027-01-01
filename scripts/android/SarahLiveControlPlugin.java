package com.chargerpointnew.sarahlive;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.provider.Settings;
import android.text.TextUtils;
import android.view.accessibility.AccessibilityManager;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.getcapacitor.PermissionState;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.List;

@CapacitorPlugin(name = "SarahLiveControl", permissions = { @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO }) })
public class SarahLiveControlPlugin extends Plugin {
    static volatile SarahLiveControlPlugin instance;
    private static final String PREFS = "sarah_live_control";
    static final String KEY_SCOPE = "scope";
    static final String KEY_SESSION = "session_active";

    @Override public void load() {
        instance = this;
    }

    @Override protected void handleOnDestroy() {
        if (instance == this) instance = null;
        super.handleOnDestroy();
    }

    @PluginMethod
    public void requestMicrophonePermission(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            call.resolve();
            return;
        }
        requestPermissionForAlias("microphone", call, "microphonePermissionCallback");
    }

    @PermissionCallback
    private void microphonePermissionCallback(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            call.resolve();
        } else {
            call.reject("يلزم السماح بالميكروفون لتشغيل Sarah Live.");
        }
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        JSObject result = new JSObject();
        result.put("accessibilityEnabled", isServiceEnabled());
        result.put("sessionActive", getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_SESSION, false));
        result.put("scope", getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_SCOPE, "APP_ONLY"));
        result.put("serviceConnected", SarahLiveAccessibilityService.instance != null);
        call.resolve(result);
    }

    @PluginMethod
    public void openAccessibilitySettings(PluginCall call) {
        try {
            Intent intent = new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception error) {
            call.reject("تعذر فتح إعدادات إمكانية الوصول.");
        }
    }

    @PluginMethod
    public void startSession(PluginCall call) {
        String scope = call.getString("scope", "APP_ONLY");
        if (!"APP_ONLY".equals(scope) && !"DEVICE_WIDE".equals(scope)) {
            call.reject("نطاق التحكم غير صالح.");
            return;
        }
        if (!isServiceEnabled()) {
            call.reject("يلزم تفعيل خدمة Sarah Live من إعدادات إمكانية الوصول أولاً.");
            return;
        }
        SarahLiveAccessibilityService service = SarahLiveAccessibilityService.instance;
        if (service == null) {
            call.reject("خدمة Sarah Live لم تتصل بعد. ارجع للتطبيق وحاول مجدداً.");
            return;
        }
        getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(KEY_SCOPE, scope).putBoolean(KEY_SESSION, true).apply();
        service.startControlSession(scope);
        JSObject result = new JSObject();
        result.put("started", true);
        result.put("scope", scope);
        call.resolve(result);
    }

    @PluginMethod
    public void stopSession(PluginCall call) {
        getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY_SESSION, false).apply();
        SarahLiveAccessibilityService service = SarahLiveAccessibilityService.instance;
        if (service != null) service.stopControlSession();
        call.resolve();
    }

    @PluginMethod
    public void observeScreen(PluginCall call) {
        SarahLiveAccessibilityService service = SarahLiveAccessibilityService.instance;
        if (!isSessionActive() || service == null) {
            call.reject("جلسة Sarah Live غير نشطة.");
            return;
        }
        try { call.resolve(service.observeScreen()); }
        catch (Exception error) { call.reject("تعذر قراءة عناصر الشاشة."); }
    }

    @PluginMethod
    public void captureScreen(PluginCall call) {
        SarahLiveAccessibilityService service = activeService(call);
        if (service == null) return;
        service.captureScreen(call);
    }

    @PluginMethod
    public void tapText(PluginCall call) {
        String label = call.getString("label", "").trim();
        if (label.isEmpty() || label.length() > 160) { call.reject("اسم العنصر غير صالح."); return; }
        SarahLiveAccessibilityService service = activeService(call);
        if (service == null) return;
        SarahLiveAccessibilityService.ActionResult result = service.tapUniqueLabel(label);
        if (!result.ok) call.reject(result.reason); else call.resolve();
    }

    @PluginMethod
    public void typeText(PluginCall call) {
        String value = call.getString("text");
        if (value == null || value.length() > 2000) { call.reject("النص غير صالح أو طويل جداً."); return; }
        SarahLiveAccessibilityService service = activeService(call);
        if (service == null) return;
        SarahLiveAccessibilityService.ActionResult result = service.typeIntoFocusedField(value);
        if (!result.ok) call.reject(result.reason); else call.resolve();
    }

    @PluginMethod
    public void scroll(PluginCall call) {
        String direction = call.getString("direction", "forward");
        if (!"forward".equals(direction) && !"backward".equals(direction)) { call.reject("اتجاه التمرير غير صالح."); return; }
        SarahLiveAccessibilityService service = activeService(call);
        if (service == null) return;
        SarahLiveAccessibilityService.ActionResult result = service.scroll(direction);
        if (!result.ok) call.reject(result.reason); else call.resolve();
    }

    @PluginMethod
    public void navigate(PluginCall call) {
        String action = call.getString("action", "");
        if (!"BACK".equals(action) && !"HOME".equals(action) && !"RECENTS".equals(action)) {
            call.reject("أمر التنقل غير مدعوم."); return;
        }
        SarahLiveAccessibilityService service = activeService(call);
        if (service == null) return;
        if (!service.performNavigation(action)) call.reject("تعذر تنفيذ أمر التنقل."); else call.resolve();
    }

    private SarahLiveAccessibilityService activeService(PluginCall call) {
        if (!isSessionActive()) { call.reject("جلسة Sarah Live غير نشطة."); return null; }
        SarahLiveAccessibilityService service = SarahLiveAccessibilityService.instance;
        if (service == null) { call.reject("خدمة التحكم غير متصلة."); return null; }
        return service;
    }

    private boolean isSessionActive() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_SESSION, false);
    }

    private boolean isServiceEnabled() {
        AccessibilityManager manager = (AccessibilityManager) getContext().getSystemService(Context.ACCESSIBILITY_SERVICE);
        if (manager == null) return false;
        List<android.accessibilityservice.AccessibilityServiceInfo> services =
            manager.getEnabledAccessibilityServiceList(android.accessibilityservice.AccessibilityServiceInfo.FEEDBACK_ALL_MASK);
        for (android.accessibilityservice.AccessibilityServiceInfo info : services) {
            if (info.getId() != null && info.getId().contains("SarahLiveAccessibilityService")) return true;
        }
        return false;
    }

    static void emitOrbTap() {
        SarahLiveControlPlugin current = instance;
        if (current != null) {
            JSObject event = new JSObject();
            event.put("source", "floating_orb");
            current.notifyListeners("sarahLiveOrbTap", event);
        }
    }
}
