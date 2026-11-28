import { Capacitor, registerPlugin } from "@capacitor/core";

if (Capacitor.getPlatform() === "android" && Capacitor.isPluginAvailable("KummHaptics")) {
  const haptics = registerPlugin<{ tap(): Promise<void> }>("KummHaptics");
  document.addEventListener("click", event => {
    if (!event.isTrusted) return;
    const button = event.composedPath().find((node): node is HTMLElement =>
      node instanceof HTMLElement && node.matches('button, [role="button"]')
    );
    if (button && !button.closest(':disabled, [aria-disabled="true"], [inert]')) {
      void haptics.tap().catch(() => {});
    }
  });
}

// François SIROUX
