/**
 * Schema migration rehearsal harness (issue #33).
 *
 * Production migration code is maintainer-only, so this harness lives in
 * tests. It models a version bump between two raw keystore shapes against any
 * Storage-like backend, supports in-place or side-by-side writes, and keeps
 * enough state to roll back. The next schema migration can reuse it by
 * passing its real migration function and fixture set; the rehearsal tests
 * then prove old builds fail closed and data can be rolled back.
 */

export interface SchemaMigration {
  id: string;
  fromVersion: number;
  toVersion: number;
  /** Pure transform from the old raw JSON object to the new raw JSON object. */
  migrate(input: Record<string, unknown>): Record<string, unknown>;
}

export interface MigrationRun {
  migrationId: string;
  sourceKey: string;
  targetKey: string;
  beforeRaw: string;
  afterRaw: string;
  afterParsed: Record<string, unknown>;
  rollback: () => void;
}

type ToggleableStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/**
 * Run one migration against a storage backend.
 *
 * @param storage Backend (real localStorage or FakeStorage).
 * @param sourceKey Key holding the old blob.
 * @param migration Migration to rehearse.
 * @param options.inPlace Overwrite `sourceKey` (models a build that migrates
 *   in place); default writes only `toKey`, keeping the old blob intact.
 */
export function rehearseMigration(
  storage: ToggleableStorage,
  sourceKey: string,
  migration: SchemaMigration,
  options: { inPlace?: boolean; toKey?: string } = {}
): MigrationRun {
  const beforeRaw = storage.getItem(sourceKey);
  if (beforeRaw === null) {
    throw new Error(`No source value under ${sourceKey} for migration ${migration.id}.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(beforeRaw);
  } catch {
    throw new Error(`Source under ${sourceKey} is not valid JSON; refusing to migrate.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Source under ${sourceKey} is not an object; refusing to migrate.`);
  }
  const source = parsed as Record<string, unknown>;
  if (source.version !== migration.fromVersion) {
    throw new Error(
      `Expected schema version ${migration.fromVersion}, found ${String(source.version)}.`
    );
  }

  const migrated = migration.migrate(source);
  const afterRaw = JSON.stringify(migrated);
  const targetKey = options.inPlace
    ? sourceKey
    : (options.toKey ?? `nyx.keystore.v${migration.toVersion}`);
  const previousTarget = options.inPlace ? beforeRaw : storage.getItem(targetKey);
  storage.setItem(targetKey, afterRaw);

  return {
    migrationId: migration.id,
    sourceKey,
    targetKey,
    beforeRaw,
    afterRaw,
    afterParsed: migrated,
    rollback: () => {
      if (previousTarget === null) storage.removeItem(targetKey);
      else storage.setItem(targetKey, previousTarget);
      if (!options.inPlace) storage.setItem(sourceKey, beforeRaw);
    },
  };
}

/**
 * Simulated v1 -> v2 bump used to rehearse the harness today. It wraps the v1
 * blob in a per-account envelope; it is NOT a production schema decision
 * (see docs/adr/0003-multi-account-model.md for the proposed model).
 */
export const rehearsalV1ToV2: SchemaMigration = {
  id: "rehearsal-v1-v2",
  fromVersion: 1,
  toVersion: 2,
  migrate(input) {
    const { version, ...blob } = input;
    return {
      version: 2,
      migratedFrom: version,
      accounts: [
        {
          publicKey: blob.publicKey,
          label: "Primary",
          keystore: { version: 1, ...blob },
        },
      ],
    };
  },
};
