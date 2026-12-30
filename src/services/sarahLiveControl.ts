import { Capacitor, registerPlugin } from "@capacitor/core";

export type SarahLiveScope = "APP_ONLY" | "DEVICE_WIDE";
export type SarahLiveStatus = {
  accessibilityEnabled: boolean;
  sessionActive: boolean;
  scope: SarahLiveScope;
  serviceConnected: boolean;
};
export type SarahLiveObservation = {
  packageName: string;
  scope: SarahLiveScope;
  observedAt: number;
  windowChangedAt: number;
  elements: Array<{
    index: number;
    className: string;
    text: string;
    description: string;
    viewId: string;
    clickable: boolean;
    editable: boolean;
    enabled: boolean;
    focused: boolean;
    password: boolean;
    bounds: number[];
  }>;
};

type NativeSarahLivePlugin = {
  getStatus(): Promise<SarahLiveStatus>;
  requestMicrophonePermission(): Promise<void>;
  openAccessibilitySettings(): Promise<void>;
  startSession(options: { scope: SarahLiveScope }): Promise<{ started: boolean; scope: SarahLiveScope }>;
  stopSession(): Promise<void>;
  observeScreen(): Promise<SarahLiveObservation>;
  captureScreen(): Promise<{ mimeType: string; data: string; width: number; height: number }>;
  tapText(options: { label: string }): Promise<void>;
  typeText(options: { text: string }): Promise<void>;
  scroll(options: { direction: "forward" | "backward" }): Promise<void>;
  navigate(options: { action: "BACK" | "HOME" | "RECENTS" }): Promise<void>;
  addListener(eventName: "sarahLiveOrbTap", listener: (event: { source: string }) => void): Promise<{ remove(): Promise<void> }>;
};

const NativePlugin = registerPlugin<NativeSarahLivePlugin>("SarahLiveControl");

export const sarahLiveControl = {
  isNative: () => Capacitor.isNativePlatform(),
  async requestMicrophonePermission(): Promise<void> {
    if (!Capacitor.isNativePlatform()) throw new Error("NATIVE_CONTROL_UNAVAILABLE");
    await NativePlugin.requestMicrophonePermission();
  },
  async getStatus(): Promise<SarahLiveStatus> {
    if (!Capacitor.isNativePlatform()) return {
      accessibilityEnabled: false, sessionActive: false, scope: "APP_ONLY", serviceConnected: false,
    };
    return NativePlugin.getStatus();
  },
  openAccessibilitySettings: () => NativePlugin.openAccessibilitySettings(),
  startSession: (scope: SarahLiveScope) => NativePlugin.startSession({ scope }),
  stopSession: () => NativePlugin.stopSession(),
  observeScreen: () => NativePlugin.observeScreen(),
  captureScreen: () => NativePlugin.captureScreen(),
  tapText: (label: string) => NativePlugin.tapText({ label }),
  typeText: (text: string) => NativePlugin.typeText({ text }),
  scroll: (direction: "forward" | "backward") => NativePlugin.scroll({ direction }),
  navigate: (action: "BACK" | "HOME" | "RECENTS") => NativePlugin.navigate({ action }),
  addOrbTapListener: (listener: (event: { source: string }) => void) => NativePlugin.addListener("sarahLiveOrbTap", listener),
};
