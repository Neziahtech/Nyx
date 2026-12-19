import { afterEach, describe, expect, it, vi } from "vitest";

import {
  computePercentUsed,
  formatBytes,
  formatExactBytes,
  formatPercentUsed,
  getStorageHealth,
  requestPersistentStorage,
  type StorageManagerLike,
} from "../lib/storage-health";

describe("storage-health", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("getStorageHealth", () => {
    it("reports persisted state and quota when supported", async () => {
      const storage: StorageManagerLike = {
        persisted: vi.fn().mockResolvedValue(true),
        persist: vi.fn().mockResolvedValue(true),
        estimate: vi.fn().mockResolvedValue({
          usage: 2048,
          quota: 1024 * 1024,
        }),
      };
      vi.stubGlobal("navigator", { storage });

      const health = await getStorageHealth();
      expect(health).toEqual({
        persistence: "persisted",
        canRequestPersistence: true,
        quota: {
          usageBytes: 2048,
          quotaBytes: 1048576,
          percentUsed: 0.2,
          status: "ok",
        },
      });
    });

    it("reports not-persisted when persisted() returns false", async () => {
      const storage: StorageManagerLike = {
        persisted: vi.fn().mockResolvedValue(false),
        persist: vi.fn().mockResolvedValue(false),
        estimate: vi.fn().mockResolvedValue({ usage: 0, quota: 1000 }),
      };

      const health = await getStorageHealth(storage);
      expect(health.persistence).toBe("not-persisted");
      expect(health.canRequestPersistence).toBe(true);
      expect(health.quota).toEqual({
        usageBytes: 0,
        quotaBytes: 1000,
        percentUsed: 0,
        status: "ok",
      });
    });

    it("degrades to unsupported when navigator.storage is missing", async () => {
      vi.stubGlobal("navigator", {});

      const health = await getStorageHealth();
      expect(health).toEqual({
        persistence: "unsupported",
        canRequestPersistence: false,
        quota: {
          usageBytes: null,
          quotaBytes: null,
          percentUsed: null,
          status: "unsupported",
        },
      });
    });

    it("degrades to unsupported when individual methods are missing", async () => {
      const health = await getStorageHealth({});
      expect(health).toEqual({
        persistence: "unsupported",
        canRequestPersistence: false,
        quota: {
          usageBytes: null,
          quotaBytes: null,
          percentUsed: null,
          status: "unsupported",
        },
      });
    });

    it("reports unknown when persisted() or estimate() throws (e.g. private mode)", async () => {
      const storage: StorageManagerLike = {
        persisted: vi.fn().mockRejectedValue(new DOMException("Blocked", "SecurityError")),
        estimate: vi.fn().mockRejectedValue(new Error("Unavailable")),
        persist: vi.fn().mockRejectedValue(new Error("Unavailable")),
      };

      const health = await getStorageHealth(storage);
      expect(health.persistence).toBe("unknown");
      expect(health.canRequestPersistence).toBe(true);
      expect(health.quota).toEqual({
        usageBytes: null,
        quotaBytes: null,
        percentUsed: null,
        status: "unknown",
      });
    });

    it("handles estimate() returning undefined or invalid fields", async () => {
      const storage: StorageManagerLike = {
        persisted: vi.fn().mockResolvedValue(false),
        estimate: vi.fn().mockResolvedValue({ usage: undefined, quota: undefined }),
      };

      const health = await getStorageHealth(storage);
      expect(health.quota).toEqual({
        usageBytes: null,
        quotaBytes: null,
        percentUsed: null,
        status: "ok",
      });

      const badNumbers: StorageManagerLike = {
        persisted: vi.fn().mockResolvedValue(false),
        estimate: vi.fn().mockResolvedValue({ usage: -10, quota: Number.NaN }),
      };
      const healthBad = await getStorageHealth(badNumbers);
      expect(healthBad.quota).toEqual({
        usageBytes: null,
        quotaBytes: null,
        percentUsed: null,
        status: "ok",
      });
    });

    it("never reads or touches localStorage", async () => {
      const getItem = vi.fn(() => {
        throw new Error("localStorage must not be read by storage-health");
      });
      vi.stubGlobal("localStorage", { getItem });

      const storage: StorageManagerLike = {
        persisted: vi.fn().mockResolvedValue(true),
        estimate: vi.fn().mockResolvedValue({ usage: 512, quota: 4096 }),
      };

      const health = await getStorageHealth(storage);
      expect(health.persistence).toBe("persisted");
      expect(getItem).not.toHaveBeenCalled();
    });
  });

  describe("requestPersistentStorage", () => {
    it("returns persisted when persist() resolves true", async () => {
      const storage: StorageManagerLike = {
        persist: vi.fn().mockResolvedValue(true),
      };
      await expect(requestPersistentStorage(storage)).resolves.toBe("persisted");
    });

    it("returns denied when persist() resolves false", async () => {
      const storage: StorageManagerLike = {
        persist: vi.fn().mockResolvedValue(false),
      };
      await expect(requestPersistentStorage(storage)).resolves.toBe("denied");
    });

    it("returns unsupported when persist() is unavailable", async () => {
      vi.stubGlobal("navigator", {});
      await expect(requestPersistentStorage()).resolves.toBe("unsupported");
      await expect(requestPersistentStorage({})).resolves.toBe("unsupported");
    });

    it("returns unknown when persist() rejects", async () => {
      const storage: StorageManagerLike = {
        persist: vi.fn().mockRejectedValue(new Error("Denied by policy")),
      };
      await expect(requestPersistentStorage(storage)).resolves.toBe("unknown");
    });
  });

  describe("formatting", () => {
    it("formats bytes cleanly without float-precision artefacts", () => {
      expect(formatBytes(0)).toBe("0 B");
      expect(formatBytes(1)).toBe("1 B");
      expect(formatBytes(1023)).toBe("1023 B");
      expect(formatBytes(1024)).toBe("1 KB");
      expect(formatBytes(1536)).toBe("1.5 KB");
      expect(formatBytes(1024 * 1024)).toBe("1 MB");
      // 1023.99 KB should roll up cleanly to 1 MB instead of "1024 KB"
      expect(formatBytes(1024 * 1024 - 10)).toBe("1 MB");
      // Check values that often trigger float artefacts in naive division
      expect(formatBytes(Math.round(1.2 * 1024 * 1024))).toBe("1.2 MB");
      expect(formatBytes(Math.round(0.3 * 1024 * 1024 * 1024))).toBe("307.2 MB");
      expect(formatBytes(5 * 1024 * 1024 * 1024)).toBe("5 GB");
      expect(formatBytes(-1)).toBe("Unknown");
      expect(formatBytes(Number.NaN)).toBe("Unknown");
    });

    it("formats exact bytes for tooltips", () => {
      expect(formatExactBytes(0)).toBe("0 bytes");
      expect(formatExactBytes(1)).toBe("1 byte");
      expect(formatExactBytes(1048576)).toBe("1,048,576 bytes");
      expect(formatExactBytes(Number.POSITIVE_INFINITY)).toBe("Unknown bytes");
    });

    it("computes and formats percentages cleanly", () => {
      expect(computePercentUsed(0, 0)).toBeNull();
      expect(computePercentUsed(null, 1000)).toBeNull();
      expect(computePercentUsed(500, null)).toBeNull();
      expect(computePercentUsed(50, 100)).toBe(50);
      expect(computePercentUsed(150, 100)).toBe(100);

      expect(formatPercentUsed(0, 1000)).toBe("0%");
      expect(formatPercentUsed(1, 10_000_000)).toBe("<0.1%");
      expect(formatPercentUsed(123, 1000)).toBe("12.3%");
      expect(formatPercentUsed(1000, 1000)).toBe("100%");
      expect(formatPercentUsed(10, 0)).toBeNull();
    });
  });
});
