import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

/**
 * Minimal component-test harness on existing tooling only (issue #86):
 * vitest + jsdom + ReactDOM `act`, already in devDependencies. No
 * Testing Library — the maintainer approval gate for new
 * devDependencies has not been granted, so queries here are by
 * role/label/text, never by CSS class or snapshot.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export interface Harness {
  container: HTMLDivElement;
  render: (element: ReactElement) => Promise<void>;
  unmount: () => Promise<void>;
  /** Find a button by its accessible name (visible text). */
  button: (name: string) => HTMLButtonElement;
  /** Find an input/select/textarea by its associated <label> text. */
  byLabel: (label: string) => HTMLInputElement;
  /** Elements with an ARIA role, optionally filtered by text. */
  byRole: (role: string, textIncludes?: string) => Element[];
  text: () => string;
}

export function createHarness(): Harness {
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root: Root | null = createRoot(container);

  return {
    container,
    async render(element) {
      await act(async () => {
        root?.render(element);
      });
    },
    async unmount() {
      await act(async () => {
        root?.unmount();
      });
      root = null;
      container.remove();
    },
    button(name) {
      const found = Array.from(container.querySelectorAll("button")).find(
        (el) => el.textContent?.trim() === name
      );
      if (!found) throw new Error(`button not found: ${name}`);
      return found as HTMLButtonElement;
    },
    byLabel(label) {
      const labelEl = Array.from(container.querySelectorAll("label")).find((el) =>
        el.textContent?.trim().startsWith(label)
      );
      const id = labelEl?.getAttribute("for");
      const input = id ? container.querySelector(`[id="${id}"]`) : null;
      if (!input) throw new Error(`input not found for label: ${label}`);
      return input as HTMLInputElement;
    },
    byRole(role, textIncludes) {
      return Array.from(container.querySelectorAll(`[role="${role}"]`)).filter(
        (el) => !textIncludes || el.textContent?.includes(textIncludes)
      );
    },
    text() {
      return container.textContent ?? "";
    },
  };
}

/** Set a controlled input's value the way React expects, inside act. */
export async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value"
  )?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
  });
}

/** Flush pending microtasks/effects deterministically (no sleeps). */
export async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}
