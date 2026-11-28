import { sql, type Kysely } from "kysely";

// Phase 5b replaces Yjs with our own CRDT, whose stored format is different.
// Existing card documents are Yjs-encoded, so they're cleared and rebuilt on
// next open from each card's plain text (cards.title/description), which is
// always up to date after a clean shutdown (pending copies are saved then).
// A document left dirty by a crash would lose its last second or so of
// typing; the plain text is still the card's text as last saved.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`DELETE FROM card_docs`.execute(db);
}

export async function down(): Promise<void> {
  // Nothing to restore: documents rebuild from the plain text on next open.
}
