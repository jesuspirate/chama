import { useEffect } from "react";

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable
    || target.tagName === "INPUT"
    || target.tagName === "TEXTAREA"
    || target.tagName === "SELECT";
}

function visibleShortcut(action: "enter" | "back"): HTMLButtonElement | null {
  const visible = (element: HTMLElement) => {
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  // A funding/claim/vote dialog may sit over an otherwise safe wizard button.
  // Once a modal is open, scope shortcuts to that modal; because money dialogs
  // deliberately expose no shortcut attributes, Enter then becomes a no-op.
  const modal = [...document.querySelectorAll<HTMLElement>(
    'dialog[open], [role="dialog"], [aria-modal="true"]',
  )].reverse().find(visible);
  const root: ParentNode = modal ?? document;
  const buttons = [...root.querySelectorAll<HTMLButtonElement>(
    `button[data-chama-shortcut="${action}"]`,
  )];
  return buttons.reverse().find((button) => {
    if (button.disabled || button.getAttribute("aria-disabled") === "true") return false;
    return visible(button);
  }) ?? null;
}

const NON_TEXT_INPUT_TYPES = new Set([
  "button", "submit", "reset", "checkbox", "radio", "file", "image",
]);

/** True when Enter should activate the focused control itself instead of a page shortcut. */
export function shouldIgnoreGlobalEnter(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as Partial<HTMLElement & HTMLInputElement>;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA" || tag === "BUTTON" || tag === "A" || tag === "SELECT" || tag === "SUMMARY") {
    return true;
  }
  if (tag === "INPUT") {
    const type = typeof el.type === "string" ? el.type.toLowerCase() : "text";
    if (NON_TEXT_INPUT_TYPES.has(type)) return true;
  }
  if (el.isContentEditable) return true;
  const role = typeof el.getAttribute === "function" ? el.getAttribute("role") : null;
  if (role === "button" || role === "link" || role === "menuitem" || role === "tab") return true;
  if (typeof el.closest === "function" && el.closest('a[href], button, summary, [role="button"], [role="link"]')) {
    return true;
  }
  return false;
}

/**
 * Desktop-only keyboard navigation. Nothing is inferred from button copy:
 * screens must explicitly opt a safe button in with data-chama-shortcut.
 * Publish, vote, claim, fund and other money/consensus actions never opt in.
 */
export function useDesktopNavigationShortcuts(): void {
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === "Enter") {
        if (event.shiftKey || shouldIgnoreGlobalEnter(event.target)) return;
        const button = visibleShortcut("enter");
        if (!button) return;
        event.preventDefault();
        button.click();
        return;
      }

      const isBack = event.key === "Escape"
        || event.key === "BrowserBack"
        || (event.key === "Backspace" && !isEditable(event.target));
      if (!isBack) return;
      const button = visibleShortcut("back");
      if (!button) return;
      event.preventDefault();
      button.click();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
}
