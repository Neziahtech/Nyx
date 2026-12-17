import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { BackupVerification } from "../components/BackupVerification";
import { WalletProvider } from "../components/WalletProvider";
import {
  MAX_BACKUP_VERIFICATION_ATTEMPTS,
  clearBackupVerification,
  loadBackupVerification,
  matchesCreatedSecret,
  saveBackupVerification,
  secretMatchesPublicKey,
  type BackupStorage,
} from "../lib/wallet/backup";

const keypair = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9));
const SECRET = keypair.secret();
const PUBLIC = keypair.publicKey();

function fakeStorage(): BackupStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

describe("backup verification state", () => {
  it("persists only a non-secret flag keyed to the public key", () => {
    const storage = fakeStorage();
    saveBackupVerification("unverified", PUBLIC, storage, 123);
    expect(loadBackupVerification(PUBLIC, storage)).toEqual({
      status: "unverified",
      publicKey: PUBLIC,
      updatedAt: 123,
    });
    const raw = [...storage.map.values()].join("");
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toMatch(/S[A-Z2-7]{55}/);
  });

  it("a replaced wallet does not inherit the previous flag", () => {
    const storage = fakeStorage();
    saveBackupVerification("verified", PUBLIC, storage);
    const other = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 10)).publicKey();
    expect(loadBackupVerification(other, storage)).toBeNull();
    clearBackupVerification(storage);
    expect(loadBackupVerification(PUBLIC, storage)).toBeNull();
  });

  it("corrupted storage reads as unverified (null), never throws", () => {
    const storage = fakeStorage();
    storage.setItem("nyx.backup-verification.v1", "garbage{");
    expect(loadBackupVerification(PUBLIC, storage)).toBeNull();
    expect(loadBackupVerification(PUBLIC, null)).toBeNull();
  });
});

describe("backup verification checks", () => {
  it("create-flow check matches only the exact created secret", () => {
    expect(matchesCreatedSecret(SECRET, SECRET)).toBe(true);
    expect(matchesCreatedSecret(` ${SECRET} `, SECRET)).toBe(true);
    expect(matchesCreatedSecret(SECRET.slice(0, -1) + "A", SECRET)).toBe(false);
    expect(matchesCreatedSecret("", SECRET)).toBe(false);
  });

  it("later-verify check derives the public key transiently", () => {
    expect(secretMatchesPublicKey(SECRET, PUBLIC)).toBe(true);
    const other = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 11));
    expect(secretMatchesPublicKey(other.secret(), PUBLIC)).toBe(false);
    expect(secretMatchesPublicKey("not a secret", PUBLIC)).toBe(false);
    expect(secretMatchesPublicKey("", PUBLIC)).toBe(false);
  });

  it("attempt limit is small and finite", () => {
    expect(MAX_BACKUP_VERIFICATION_ATTEMPTS).toBeGreaterThan(0);
    expect(MAX_BACKUP_VERIFICATION_ATTEMPTS).toBeLessThanOrEqual(5);
  });
});

describe("BackupVerification component", () => {
  it("renders masked input, guidance, and skip — never the secret", () => {
    const html = renderToStaticMarkup(
      createElement(
        WalletProvider,
        null,
        createElement(BackupVerification, {
          mode: "create",
          createdSecret: SECRET,
          onVerified: () => undefined,
          onSkip: () => undefined,
          onRestart: () => undefined,
        })
      )
    );
    expect(html).toContain('type="password"');
    expect(html).toContain("Verify backup");
    expect(html).toContain("Skip for now (backup stays unverified)");
    expect(html).toContain("never");
    expect(html).toContain("offline");
    expect(html).not.toContain(SECRET);
  });

  it("later mode renders without skip and never shows a secret", () => {
    const html = renderToStaticMarkup(
      createElement(
        WalletProvider,
        null,
        createElement(BackupVerification, {
          mode: "later",
          publicKey: PUBLIC,
          onVerified: () => undefined,
        })
      )
    );
    expect(html).toContain("Verify backup");
    expect(html).not.toContain("Skip for now");
    expect(html).not.toMatch(/S[A-Z2-7]{55}/);
  });
});
