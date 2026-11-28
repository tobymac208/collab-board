import { Migrator, type Migration, type MigrationProvider } from "kysely/migration";
import type { DB } from "./schema.ts";
import * as m0001 from "./migrations/0001_initial.ts";
import * as m0002 from "./migrations/0002_board_revision.ts";
import * as m0003 from "./migrations/0003_card_versions.ts";
import * as m0004 from "./migrations/0004_change_log.ts";
import * as m0005 from "./migrations/0005_card_field_authors.ts";
import * as m0006 from "./migrations/0006_card_docs.ts";
import * as m0007 from "./migrations/0007_own_crdt.ts";

/**
 * Migrations are registered explicitly rather than read from disk, so they
 * survive bundling and run identically in tests, dev and production.
 */
const migrations: Record<string, Migration> = {
  "0001_initial": m0001,
  "0002_board_revision": m0002,
  "0003_card_versions": m0003,
  "0004_change_log": m0004,
  "0005_card_field_authors": m0005,
  "0006_card_docs": m0006,
  "0007_own_crdt": m0007,
};

const provider: MigrationProvider = { getMigrations: async () => migrations };

export async function migrateToLatest(db: DB): Promise<void> {
  const migrator = new Migrator({ db, provider });
  const { error, results } = await migrator.migrateToLatest();
  for (const r of results ?? []) {
    if (r.status === "Error") console.error(`migration ${r.migrationName} failed`);
  }
  if (error) throw error;
}
