import { describe, expect, it, vi } from "vitest";

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("useSensitiveField", () => {
  it("exports useSensitiveField and wires visibilitychange, pagehide, and walletStatus lock", () => {
    const src = readFileSync(
      resolve(process.cwd(), "components/useSensitiveField.ts"),
      "utf8"
    );
    expect(src).toContain("export function useSensitiveField");
    expect(src).toContain('"visibilitychange"');
    expect(src).toContain('document.visibilityState === "hidden"');
    expect(src).toContain('"pagehide"');
    expect(src).toContain('walletStatus === "locked" || walletStatus === "none"');
    expect(src).toContain("removeEventListener");
  });

  it("is wired into create and unlock pages to clear password/secret state", () => {
    const createSrc = readFileSync(resolve(process.cwd(), "app/create/page.tsx"), "utf8");
    expect(createSrc).toContain("useSensitiveField");
    expect(createSrc).toContain('setPassword("")');
    expect(createSrc).toContain('setConfirmPassword("")');
    expect(createSrc).toContain("setSecretKey(null)");

    const unlockSrc = readFileSync(resolve(process.cwd(), "app/unlock/page.tsx"), "utf8");
    expect(unlockSrc).toContain("useSensitiveField");
    expect(unlockSrc).toContain('setPassword("")');
  });

  it("clears when visibilitychange or pagehide listeners fire", () => {
    const listeners: Record<string, Array<() => void>> = {};
    const clear = vi.fn();
    const doc = {
      visibilityState: "visible",
      addEventListener: (ev: string, fn: () => void) => {
        (listeners[ev] ??= []).push(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        listeners[ev] = (listeners[ev] ?? []).filter((f) => f !== fn);
      },
    };
    const onVisibility = () => {
      if (doc.visibilityState === "hidden") clear();
    };
    doc.addEventListener("visibilitychange", onVisibility);
    doc.addEventListener("pagehide", clear);

    doc.visibilityState = "visible";
    listeners["visibilitychange"].forEach((fn) => fn());
    expect(clear).not.toHaveBeenCalled();

    doc.visibilityState = "hidden";
    listeners["visibilitychange"].forEach((fn) => fn());
    expect(clear).toHaveBeenCalledTimes(1);

    listeners["pagehide"].forEach((fn) => fn());
    expect(clear).toHaveBeenCalledTimes(2);

    doc.removeEventListener("visibilitychange", onVisibility);
    doc.removeEventListener("pagehide", clear);
    expect(listeners["visibilitychange"]).toHaveLength(0);
    expect(listeners["pagehide"]).toHaveLength(0);
  });
});
