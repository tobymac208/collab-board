import { sql, type Kysely } from "kysely";

// Phase 5b replaces Yjs with our own CRDT, whose stored format is different.
// This codebase no longer contains a Yjs decoder, so existing card documents
// can't be converted; they're cleared and rebuilt on next open from each
// card's plain text (cards.title/description).
//
// Data-loss policy: the plain text is the card's text as last saved. A clean
// shutdown of the previous version saves every pending copy first (the
// server's shutdown flush), so nothing is lost on a normal deploy. Documents
// still marked dirty (the old server crashed, or was killed, within about a
// second of someone typing) lose that last unsaved typing. They're counted
// and logged here so an operator can see whether it happened.

export async function up(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ dirty: number }>`
    SELECT count(*)::int AS dirty FROM card_docs WHERE dirty
  `.execute(db);
  const dirty = rows[0]?.dirty ?? 0;
  if (dirty > 0) {
    console.warn(
      `migration 0007: ${dirty} card document(s) had typing not yet saved to the card's ` +
        "plain text (the previous server didn't shut down cleanly); that typing is discarded " +
        "and those cards keep their last saved text",
    );
  }
  await sql`DELETE FROM card_docs`.execute(db);
}

export async function down(): Promise<void> {
  // Nothing to restore: documents rebuild from the plain text on next open.
}
