package com.chargerpointnew.sarahlive;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.content.Context;
import android.graphics.PixelFormat;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.hardware.HardwareBuffer;
import android.os.Build;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import android.graphics.Rect;
import android.os.Bundle;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.TextView;

import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

public class SarahLiveAccessibilityService extends AccessibilityService {
    public static volatile SarahLiveAccessibilityService instance;
    private static final String PREFS = "sarah_live_control";
    private WindowManager windowManager;
    private View orb;
    private WindowManager.LayoutParams orbParams;
    private String activeScope = "APP_ONLY";
    private long lastWindowChangeAt = 0L;
    private static final java.util.regex.Pattern SENSITIVE_SCREEN_HINT = java.util.regex.Pattern.compile("(?:\\\\b(?:password|passwd|passcode|otp|verification|one.?time|pin|bin|secret|token|recovery)\\\\b|كلمة.?المرور|رمز.?التحقق|رمز.?الدخول|الرقم.?السري|رمز.?الاستعادة)", java.util.regex.Pattern.CASE_INSENSITIVE);

    @Override public void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
        windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        // Never resume a control session after Android reconnects the service.
        // Every session must be started again by an explicit in-app user action.
        getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean("session_active", false).apply();
        removeOrb();
    }

    @Override public void onAccessibilityEvent(AccessibilityEvent event) {
        if (!isSessionActive() || event == null) return;
        CharSequence pkg = event.getPackageName();
        if (pkg != null && !isPackageAllowed(pkg.toString())) return;
        lastWindowChangeAt = android.os.SystemClock.uptimeMillis();
    }

    @Override public void onInterrupt() {
        getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean("session_active", false).apply();
        stopControlSession();
    }

    @Override public void onDestroy() {
        getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean("session_active", false).apply();
        stopControlSession();
        if (instance == this) instance = null;
        super.onDestroy();
    }

    public void startControlSession(String scope) {
        if (!"APP_ONLY".equals(scope) && !"DEVICE_WIDE".equals(scope)) return;
        activeScope = scope;
        AccessibilityServiceInfo info = getServiceInfo();
        if (info != null) {
            info.packageNames = "APP_ONLY".equals(scope) ? new String[]{getPackageName()} : null;
            info.eventTypes = AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED |
                AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED |
                AccessibilityEvent.TYPE_WINDOWS_CHANGED |
                AccessibilityEvent.TYPE_VIEW_SCROLLED |
                AccessibilityEvent.TYPE_VIEW_CLICKED |
                AccessibilityEvent.TYPE_VIEW_FOCUSED |
                AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED;
            info.flags |= AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS |
                AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS |
                AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
            info.notificationTimeout = 50;
            setServiceInfo(info);
        }
        showOrb();
    }

    public void stopControlSession() {
        removeOrb();
    }

    private boolean isSessionActive() {
        return getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean("session_active", false);
    }

    private boolean isPackageAllowed(String packageName) {
        return "DEVICE_WIDE".equals(activeScope) || getPackageName().equals(packageName);
    }

    public void captureScreen(PluginCall call) {
        if (!isSessionActive()) {
            call.reject("جلسة Sarah Live غير نشطة.");
            return;
        }
        AccessibilityNodeInfo activeRoot = getRootInActiveWindow();
        String activePackage = activeRoot == null || activeRoot.getPackageName() == null ? "" : activeRoot.getPackageName().toString();
        if (!isPackageAllowed(activePackage)) {
            call.reject("التقاط الشاشة خارج نطاق التحكم المختار.");
            return;
        }
        Rect appBounds = null;
        if ("APP_ONLY".equals(activeScope)) {
            Rect bounds = new Rect();
            activeRoot.getBoundsInScreen(bounds);
            if (bounds.width() < 1 || bounds.height() < 1) {
                call.reject("تعذر تحديد حدود نافذة التطبيق لالتقاطها بأمان.");
                return;
            }
            appBounds = bounds;
        }
        final Rect cropBounds = appBounds;
        final List<Rect> sensitiveBounds = new ArrayList<>();
        collectSensitiveBounds(activeRoot, sensitiveBounds, 0);
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            call.reject("التقاط الشاشة يتطلب Android 11 أو أحدث.");
            return;
        }
        takeScreenshot(android.view.Display.DEFAULT_DISPLAY, getMainExecutor(), new TakeScreenshotCallback() {
            @Override public void onSuccess(ScreenshotResult screenshot) {
                HardwareBuffer hardwareBuffer = screenshot.getHardwareBuffer();
                Bitmap wrapped = null;
                Bitmap cropped = null;
                Bitmap masked = null;
                Bitmap scaled = null;
                try {
                    wrapped = Bitmap.wrapHardwareBuffer(hardwareBuffer, screenshot.getColorSpace());
                    if (wrapped == null) throw new IllegalStateException("SCREENSHOT_BITMAP_UNAVAILABLE");
                    Bitmap source = wrapped;
                    if (cropBounds != null) {
                        int left = Math.max(0, cropBounds.left);
                        int top = Math.max(0, cropBounds.top);
                        int right = Math.min(wrapped.getWidth(), cropBounds.right);
                        int bottom = Math.min(wrapped.getHeight(), cropBounds.bottom);
                        if (right <= left || bottom <= top) throw new IllegalStateException("SCREENSHOT_CROP_INVALID");
                        cropped = Bitmap.createBitmap(wrapped, left, top, right - left, bottom - top);
                        source = cropped;
                    }
                    if (!sensitiveBounds.isEmpty()) {
                        masked = source.copy(Bitmap.Config.ARGB_8888, true);
                        if (masked == null) throw new IllegalStateException("SCREENSHOT_MASK_BITMAP_UNAVAILABLE");
                        Canvas canvas = new Canvas(masked);
                        Paint maskPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
                        maskPaint.setColor(0xFF101010);
                        for (Rect rawBounds : sensitiveBounds) {
                            Rect mask = new Rect(rawBounds);
                            if (cropBounds != null) mask.offset(-cropBounds.left, -cropBounds.top);
                            mask.left = Math.max(0, mask.left);
                            mask.top = Math.max(0, mask.top);
                            mask.right = Math.min(masked.getWidth(), mask.right);
                            mask.bottom = Math.min(masked.getHeight(), mask.bottom);
                            if (mask.width() > 0 && mask.height() > 0) canvas.drawRect(mask, maskPaint);
                        }
                        source = masked;
                    }
                    int maxWidth = 640;
                    float scale = Math.min(1f, (float) maxWidth / source.getWidth());
                    int width = Math.max(1, Math.round(source.getWidth() * scale));
                    int height = Math.max(1, Math.round(source.getHeight() * scale));
                    scaled = Bitmap.createScaledBitmap(source, width, height, true);
                    ByteArrayOutputStream output = new ByteArrayOutputStream();
                    if (!scaled.compress(Bitmap.CompressFormat.JPEG, 42, output)) {
                        throw new IllegalStateException("SCREENSHOT_ENCODE_FAILED");
                    }
                    JSObject result = new JSObject();
                    result.put("mimeType", "image/jpeg");
                    result.put("data", Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP));
                    result.put("width", width);
                    result.put("height", height);
                    call.resolve(result);
                } catch (Exception error) {
                    call.reject("تعذر تجهيز صورة الشاشة.");
                } finally {
                    if (scaled != null && scaled != masked && scaled != cropped && scaled != wrapped) scaled.recycle();
                    if (masked != null && masked != cropped && masked != wrapped) masked.recycle();
                    if (cropped != null && cropped != wrapped) cropped.recycle();
                    if (wrapped != null) wrapped.recycle();
                    hardwareBuffer.close();
                }
            }
            @Override public void onFailure(int errorCode) {
                call.reject("رفض Android التقاط الشاشة أو تعذر تنفيذه. رمز الخطأ: " + errorCode);
            }
        });
    }

    public JSObject observeScreen() {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        JSObject result = new JSObject();
        JSONArray elements = new JSONArray();
        if (root == null) {
            result.put("packageName", "");
            result.put("elements", elements);
            result.put("observedAt", System.currentTimeMillis());
            return result;
        }
        String packageName = root.getPackageName() == null ? "" : root.getPackageName().toString();
        if (!isPackageAllowed(packageName)) throw new SecurityException("Target package is outside the selected scope.");
        collect(root, elements, 0);
        result.put("packageName", packageName);
        result.put("scope", activeScope);
        result.put("elements", elements);
        result.put("observedAt", System.currentTimeMillis());
        result.put("windowChangedAt", lastWindowChangeAt);
        return result;
    }

    private void collectSensitiveBounds(AccessibilityNodeInfo node, List<Rect> out, int depth) {
        if (node == null || out.size() >= 80 || depth > 18) return;
        try {
            CharSequence text = node.getText();
            CharSequence desc = node.getContentDescription();
            String viewId = node.getViewIdResourceName() == null ? "" : node.getViewIdResourceName();
            String hints = viewId + " " + (text == null ? "" : text.toString()) + " " + (desc == null ? "" : desc.toString());
            if (node.isVisibleToUser() && (node.isPassword() || node.isEditable() || SENSITIVE_SCREEN_HINT.matcher(hints).find())) {
                Rect bounds = new Rect();
                node.getBoundsInScreen(bounds);
                if (bounds.width() > 0 && bounds.height() > 0) out.add(bounds);
            }
            for (int index = 0; index < node.getChildCount() && out.size() < 80; index++) {
                collectSensitiveBounds(node.getChild(index), out, depth + 1);
            }
        } catch (Exception ignored) { }
    }

    private void collect(AccessibilityNodeInfo node, JSONArray out, int depth) {
        if (node == null || out.length() >= 120 || depth > 18) return;
        try {
            Rect bounds = new Rect();
            node.getBoundsInScreen(bounds);
            JSONObject item = new JSONObject();
            CharSequence cls = node.getClassName();
            CharSequence text = node.getText();
            CharSequence desc = node.getContentDescription();
            boolean password = node.isPassword();
            String viewId = node.getViewIdResourceName() == null ? "" : node.getViewIdResourceName();
            String sensitiveHints = viewId + " " + (text == null ? "" : text.toString()) + " " + (desc == null ? "" : desc.toString());
            boolean redactValue = password || node.isEditable() || SENSITIVE_SCREEN_HINT.matcher(sensitiveHints).find();
            item.put("index", out.length());
            item.put("className", cls == null ? "" : cls.toString());
            item.put("text", redactValue || text == null ? "" : text.toString().substring(0, Math.min(180, text.length())));
            item.put("description", redactValue || desc == null ? "" : desc.toString().substring(0, Math.min(180, desc.length())));
            item.put("viewId", viewId);
            item.put("clickable", node.isClickable());
            item.put("editable", node.isEditable());
            item.put("enabled", node.isEnabled());
            item.put("focused", node.isFocused());
            item.put("password", password);
            item.put("bounds", new JSONArray().put(bounds.left).put(bounds.top).put(bounds.right).put(bounds.bottom));
            if (node.isVisibleToUser()) out.put(item);
            for (int i = 0; i < node.getChildCount() && out.length() < 120; i++) collect(node.getChild(i), out, depth + 1);
        } catch (Exception ignored) { }
    }

    public ActionResult tapUniqueLabel(String label) {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return ActionResult.fail("لا توجد شاشة نشطة.");
        if (!isPackageAllowed(root.getPackageName() == null ? "" : root.getPackageName().toString()))
            return ActionResult.fail("الشاشة خارج نطاق التحكم المختار.");
        List<AccessibilityNodeInfo> matches = new ArrayList<>();
        findClickable(root, label, matches);
        if (matches.size() != 1) return ActionResult.fail(matches.isEmpty() ? "لم أجد عنصراً مطابقاً." : "وجدت أكثر من عنصر بنفس الاسم؛ يلزم تحديد أدق.");
        return matches.get(0).performAction(AccessibilityNodeInfo.ACTION_CLICK)
            ? ActionResult.ok() : ActionResult.fail("رفض النظام النقر على العنصر.");
    }

    private void findClickable(AccessibilityNodeInfo node, String label, List<AccessibilityNodeInfo> matches) {
        if (node == null || matches.size() > 1) return;
        CharSequence text = node.getText();
        CharSequence desc = node.getContentDescription();
        String a = text == null ? "" : text.toString().trim();
        String b = desc == null ? "" : desc.toString().trim();
        if (node.isVisibleToUser() && node.isEnabled() && node.isClickable() &&
            (label.equalsIgnoreCase(a) || label.equalsIgnoreCase(b))) matches.add(node);
        for (int i = 0; i < node.getChildCount() && matches.size() <= 1; i++) findClickable(node.getChild(i), label, matches);
    }

    public ActionResult typeIntoFocusedField(String value) {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null || !isPackageAllowed(root.getPackageName() == null ? "" : root.getPackageName().toString()))
            return ActionResult.fail("لا توجد خانة إدخال ضمن نطاق التحكم.");
        List<AccessibilityNodeInfo> focused = new ArrayList<>();
        findFocusedEditable(root, focused);
        if (focused.size() != 1) return ActionResult.fail("لم أجد خانة إدخال نشطة وواضحة.");
        if (focused.get(0).isPassword()) return ActionResult.fail("إدخال النص في حقول كلمات المرور والرموز السرية محظور في Sarah Live.");
        Bundle args = new Bundle();
        args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value);
        return focused.get(0).performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
            ? ActionResult.ok() : ActionResult.fail("تعذر إدخال النص في الخانة.");
    }

    private void findFocusedEditable(AccessibilityNodeInfo node, List<AccessibilityNodeInfo> matches) {
        if (node == null || matches.size() > 1) return;
        if (node.isVisibleToUser() && node.isEnabled() && node.isEditable() && node.isFocused()) matches.add(node);
        for (int i = 0; i < node.getChildCount() && matches.size() <= 1; i++) findFocusedEditable(node.getChild(i), matches);
    }

    public ActionResult scroll(String direction) {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null || !isPackageAllowed(root.getPackageName() == null ? "" : root.getPackageName().toString()))
            return ActionResult.fail("لا توجد شاشة ضمن نطاق التحكم.");
        List<AccessibilityNodeInfo> nodes = new ArrayList<>();
        findScrollable(root, nodes);
        if (nodes.isEmpty()) return ActionResult.fail("لا توجد منطقة قابلة للتمرير.");
        if (nodes.size() != 1) return ActionResult.fail("وجدت أكثر من منطقة قابلة للتمرير؛ يلزم تحديد المنطقة أولاً.");
        int action = "forward".equals(direction) ? AccessibilityNodeInfo.ACTION_SCROLL_FORWARD : AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD;
        return nodes.get(0).performAction(action) ? ActionResult.ok() : ActionResult.fail("تعذر تمرير الشاشة.");
    }

    private void findScrollable(AccessibilityNodeInfo node, List<AccessibilityNodeInfo> matches) {
        if (node == null) return;
        if (node.isVisibleToUser() && node.isEnabled() && node.isScrollable()) matches.add(node);
        for (int i = 0; i < node.getChildCount(); i++) findScrollable(node.getChild(i), matches);
    }

    public boolean performNavigation(String action) {
        // APP_ONLY may navigate within ChargerPointNew, but must never invoke
        // Android launcher or Recents and thereby intentionally cross packages.
        if ("APP_ONLY".equals(activeScope) && ("HOME".equals(action) || "RECENTS".equals(action))) return false;
        if ("BACK".equals(action)) return performGlobalAction(GLOBAL_ACTION_BACK);
        if ("HOME".equals(action)) return performGlobalAction(GLOBAL_ACTION_HOME);
        if ("RECENTS".equals(action)) return performGlobalAction(GLOBAL_ACTION_RECENTS);
        return false;
    }

    private void showOrb() {
        if (orb != null || windowManager == null) return;
        TextView bubble = new TextView(this);
        bubble.setText("س");
        bubble.setTextColor(0xFFFFFFFF);
        bubble.setTextSize(18);
        bubble.setGravity(Gravity.CENTER);
        bubble.setBackgroundColor(0xFF176B55);
        bubble.setElevation(12f);
        int size = (int) (52 * getResources().getDisplayMetrics().density);
        orbParams = new WindowManager.LayoutParams(size, size,
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT);
        orbParams.gravity = Gravity.TOP | Gravity.START;
        orbParams.x = (int) (12 * getResources().getDisplayMetrics().density);
        orbParams.y = (int) (180 * getResources().getDisplayMetrics().density);
        bubble.setOnTouchListener(new View.OnTouchListener() {
            private float downX, downY;
            private int startX, startY;
            private boolean moved;
            @Override public boolean onTouch(View view, MotionEvent event) {
                switch (event.getAction()) {
                    case MotionEvent.ACTION_DOWN:
                        downX = event.getRawX(); downY = event.getRawY();
                        startX = orbParams.x; startY = orbParams.y; moved = false; return true;
                    case MotionEvent.ACTION_MOVE:
                        float dx = event.getRawX() - downX, dy = event.getRawY() - downY;
                        if (Math.abs(dx) + Math.abs(dy) > 8) moved = true;
                        orbParams.x = startX + (int) dx; orbParams.y = startY + (int) dy;
                        try { windowManager.updateViewLayout(orb, orbParams); } catch (Exception ignored) { }
                        return true;
                    case MotionEvent.ACTION_UP:
                        if (!moved) SarahLiveControlPlugin.emitOrbTap();
                        return true;
                }
                return true;
            }
        });
        orb = bubble;
        try { windowManager.addView(orb, orbParams); } catch (Exception error) { orb = null; }
    }

    private void removeOrb() {
        if (orb != null && windowManager != null) {
            try { windowManager.removeView(orb); } catch (Exception ignored) { }
            orb = null;
            orbParams = null;
        }
    }

    public static final class ActionResult {
        public final boolean ok;
        public final String reason;
        private ActionResult(boolean ok, String reason) { this.ok = ok; this.reason = reason; }
        static ActionResult ok() { return new ActionResult(true, ""); }
        static ActionResult fail(String reason) { return new ActionResult(false, reason); }
    }
}
