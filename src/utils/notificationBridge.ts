/**
 * Platform-aware Notification Bridge for Website (Browser Notification API)
 * and Android WebView (`window.AndroidNotificationBridge` native bridge).
 *
 * Always degrades gracefully to in-app notifications if system notifications
 * are unavailable, unsupported, or denied. Never throws.
 */

import { ADVANCE_SETTLEMENT_MESSAGE } from './advanceSettlement';
import { ReminderKind } from './advanceNotificationManager';

export type NotificationPermissionState = 'granted' | 'denied' | 'default' | 'unsupported';

export type NotificationPlatform = 'android_webview' | 'web_browser' | 'in_app_only';

export interface AndroidNotificationBridgeAPI {
  isSupported?: () => boolean;
  getPermissionStatus?: () => string;
  requestPermission?: () => void;
  showNotification?: (payloadJson: string) => boolean;
  dismissNotification?: (taskId: string) => boolean;
  dismissAllNotifications?: () => boolean;
}

export interface SystemNotificationPayload {
  id: string;
  title: string;
  body: string;
  kind: ReminderKind;
  urgent: boolean;
  overdue: boolean;
  dayCount: number;
  taskNumber: number;
  formattedDate: string;
}

declare global {
  interface Window {
    AndroidNotificationBridge?: AndroidNotificationBridgeAPI;
  }
}

const activeBrowserNotifications = new Map<string, Notification>();

export function isRunningInAndroidWebView(): boolean {
  if (typeof window === 'undefined') return false;
  return 'AndroidNotificationBridge' in window || 'AndroidDownloadBridge' in window;
}

function getAndroidBridge(): AndroidNotificationBridgeAPI | null {
  if (typeof window === 'undefined') return null;
  const bridge = window.AndroidNotificationBridge;
  if (!bridge || typeof bridge.showNotification !== 'function') return null;
  try {
    if (typeof bridge.isSupported === 'function' && !bridge.isSupported()) {
      return null;
    }
    return bridge;
  } catch {
    return null;
  }
}

export function getActiveNotificationPlatform(): NotificationPlatform {
  if (getAndroidBridge()) {
    return 'android_webview';
  }
  // Do not assume standard browser Notification API works inside Android WebView
  if (isRunningInAndroidWebView()) {
    return 'in_app_only';
  }
  if (typeof window !== 'undefined' && 'Notification' in window) {
    return 'web_browser';
  }
  return 'in_app_only';
}

export function getSystemNotificationPermission(): NotificationPermissionState {
  const androidBridge = getAndroidBridge();
  if (androidBridge) {
    try {
      const raw = String(androidBridge.getPermissionStatus?.() || '').toLowerCase();
      if (raw === 'granted' || raw === 'denied' || raw === 'default') return raw;
      return 'unsupported';
    } catch {
      return 'unsupported';
    }
  }

  if (isRunningInAndroidWebView()) {
    return 'unsupported';
  }

  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }

  try {
    const perm = window.Notification.permission;
    if (perm === 'granted' || perm === 'denied' || perm === 'default') return perm;
    return 'unsupported';
  } catch {
    return 'unsupported';
  }
}

/**
 * Triggers a user-initiated notification permission request.
 * Returns the resulting status (for Android WebView, returns current status while
 * the native permission dialog completes asynchronously and emits
 * `apdb-notification-permission-changed`).
 */
export async function requestSystemNotificationPermission(): Promise<NotificationPermissionState> {
  const androidBridge = getAndroidBridge();
  if (androidBridge) {
    try {
      androidBridge.requestPermission?.();
      return getSystemNotificationPermission();
    } catch {
      return 'unsupported';
    }
  }

  if (isRunningInAndroidWebView()) {
    return 'unsupported';
  }

  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }

  try {
    if (window.Notification.permission === 'granted' || window.Notification.permission === 'denied') {
      return window.Notification.permission;
    }
    const result = await window.Notification.requestPermission();
    if (result === 'granted' || result === 'denied' || result === 'default') {
      return result;
    }
    return 'unsupported';
  } catch {
    return 'unsupported';
  }
}

export function buildSettlementNotificationTitle(params: {
  kind: ReminderKind;
  taskNumber: number;
  dayCount: number;
}): string {
  const { kind, taskNumber, dayCount } = params;
  if (kind === 'overdue') {
    return `OVERDUE • Task #${taskNumber} (Day-${dayCount})`;
  }
  if (kind === 'urgent') {
    return `URGENT • Task #${taskNumber} (Day-${dayCount})`;
  }
  return `Advance Reminder • Task #${taskNumber} (Day-${dayCount})`;
}

/**
 * Dispatches a system notification if supported and permission is granted.
 * Returns `true` if a system notification was delivered, or `false` if unavailable/denied
 * (in which case callers always display the equivalent in-app notification).
 */
export function dispatchSystemNotification(payload: SystemNotificationPayload): boolean {
  const body = payload.body || ADVANCE_SETTLEMENT_MESSAGE;

  const androidBridge = getAndroidBridge();
  if (androidBridge) {
    if (getSystemNotificationPermission() !== 'granted') return false;
    try {
      return Boolean(
        androidBridge.showNotification?.(
          JSON.stringify({
            id: payload.id,
            title: payload.title,
            body,
            kind: payload.kind,
            urgent: payload.urgent,
            overdue: payload.overdue,
            dayCount: payload.dayCount,
            taskNumber: payload.taskNumber,
            formattedDate: payload.formattedDate,
          })
        )
      );
    } catch {
      return false;
    }
  }

  if (isRunningInAndroidWebView()) {
    return false;
  }

  if (typeof window === 'undefined' || !('Notification' in window)) {
    return false;
  }

  if (window.Notification.permission !== 'granted') {
    return false;
  }

  try {
    const previous = activeBrowserNotifications.get(payload.id);
    if (previous) {
      try {
        previous.close();
      } catch {
        // Ignore close errors on already-dismissed notifications
      }
      activeBrowserNotifications.delete(payload.id);
    }

    const notification = new window.Notification(payload.title, {
      body,
      tag: `apdb-adv-${payload.id}`,
      requireInteraction: payload.urgent || payload.overdue,
      renotify: payload.urgent || payload.overdue,
    } as NotificationOptions);
    activeBrowserNotifications.set(payload.id, notification);
    notification.onclose = () => {
      if (activeBrowserNotifications.get(payload.id) === notification) {
        activeBrowserNotifications.delete(payload.id);
      }
    };
    notification.onclick = () => {
      try {
        window.focus();
        notification.close();
      } catch {
        // Ignore browser focus restriction errors
      }
    };
    return true;
  } catch {
    // Some mobile browsers expose window.Notification but disallow direct construction
    return false;
  }
}

/**
 * Dismisses a single task's native/browser system notification if supported.
 * Never throws and degrades cleanly on older Android WebView APKs.
 */
export function dismissSystemNotification(taskId: string): boolean {
  if (!taskId) return false;

  const androidBridge = getAndroidBridge();
  if (androidBridge) {
    if (typeof androidBridge.dismissNotification !== 'function') return false;
    try {
      return Boolean(androidBridge.dismissNotification(taskId));
    } catch {
      return false;
    }
  }

  if (isRunningInAndroidWebView()) {
    return false;
  }

  const notification = activeBrowserNotifications.get(taskId);
  if (!notification) return false;
  activeBrowserNotifications.delete(taskId);
  try {
    notification.close();
    return true;
  } catch {
    return false;
  }
}

/**
 * Dismisses all currently displayed Advance Settlement native/browser notifications.
 * Never throws and degrades cleanly on older Android WebView APKs.
 */
export function dismissAllSystemNotifications(): boolean {
  const androidBridge = getAndroidBridge();
  if (androidBridge) {
    if (typeof androidBridge.dismissAllNotifications !== 'function') return false;
    try {
      return Boolean(androidBridge.dismissAllNotifications());
    } catch {
      return false;
    }
  }

  if (isRunningInAndroidWebView()) {
    return false;
  }

  let closedAny = false;
  for (const notification of activeBrowserNotifications.values()) {
    try {
      notification.close();
      closedAny = true;
    } catch {
      // Ignore close errors
    }
  }
  activeBrowserNotifications.clear();
  return closedAny;
}
