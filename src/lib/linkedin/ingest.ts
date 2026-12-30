import { createHash } from "node:crypto";
import { LOCAL_TENANT_ID, db, schema, type DbExecutor } from "@/lib/db";
import { and, eq, inArray } from "drizzle-orm";
import { parseLinkedInExport, type ParsedExport } from "./parse";
import { deriveSharedEmployerEdges, runDeriveSerialized } from "@/lib/derived/edges";

export type IngestMessageStats = {
  parsed: number;
  expanded: number;
  skipped_no_url: number;
  skipped_no_date: number;
  skipped_no_person: number;
  inserted: number;
};

export type IngestResult = {
  batchId: string;
  duplicate: boolean;
  counts: {
    people: number;
    companies: number;
    positions: number;
    connections: number;
    messages: number;
  };
  // v0.3.0-A: present on a fresh ingest that included messages.csv. Omitted
  // on duplicate-shortcut returns and on Basic exports (no messages.csv in zip).
  messageStats?: IngestMessageStats;
};

const sha1Hex = (s: string) =>
  createHash("sha1").update(s).digest("hex");

const sha256Hex = (bytes: Buffer | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

// Lowercase, strip diacritics, collapse whitespace — gives a stable dedup key
// for company names. "PwC España" and "Pwc Espana" both normalise to "pwc espana".
function normaliseCompany(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

const personIdFromUrl = (tenantId: string, linkedinUrl: string) =>
  sha1Hex(`${tenantId}|url|${linkedinUrl}`);

const ownerPersonId = (tenantId: string, fullName: string) =>
  sha1Hex(`${tenantId}|owner|${fullName}`);

const companyIdFromName = (tenantId: string, normalized: string) =>
  sha1Hex(`${tenantId}|company|${normalized}`);

const positionIdFromParts = (
  personId: string,
  companyId: string,
  startDate: string | null,
  title: string | null,
) => sha1Hex(`${personId}|${companyId}|${startDate ?? "?"}|${title ?? "?"}`);

export async function ingestLinkedInExport(
  zipBytes: Buffer,
  filename: string,
  tenantId: string = LOCAL_TENANT_ID,
): Promise<IngestResult> {
  const sha256 = sha256Hex(zipBytes);

  // ISC-16: same .zip → no-op. Existing batch returned, no further writes.
  // Fast path before parsing; re-checked under the lock below.
  const existing = await findBatchBySha(sha256, db);
  if (existing) {
    const counts = await readTenantCounts(tenantId);
    return { batchId: existing.id, duplicate: true, counts };
  }

  const parsed = await parseLinkedInExport(zipBytes);
  const batchId = crypto.randomUUID();
  const now = new Date();

  // All-or-nothing (v0.4.26). Every write below — and the derive pass that
  // reads them — runs in ONE transaction. Before this, each step committed on
  // its own: a failure after the export_batches row landed left the tenant
  // half-ingested, and re-uploading the same zip hit the duplicate shortcut
  // above, so the partial state could never be repaired by retrying. Now a
  // failure rolls back the batch row with everything else and a retry starts
  // clean. Readers keep seeing the previous committed state until COMMIT.
  //
  // The whole transaction runs under runDeriveSerialized: derive's clear-
  // then-rebuild happens inside it, and holding the lock for the full
  // transaction also stops POST /api/derive (409) from trying to write while
  // this transaction holds SQLite's write lock.
  return runDeriveSerialized(() =>
    db.transaction(async (tx) => {
      // A concurrent upload of the same zip may have committed while we parsed.
      const raced = await findBatchBySha(sha256, tx);
      if (raced) {
        const counts = await readTenantCounts(tenantId, tx);
        return { batchId: raced.id, duplicate: true, counts };
      }

      // ISC-14: tenant exists. ingest must not crash if migrate hasn't run yet,
      // but in normal operation `bun run db:migrate` has already created 'local'.
      await tx
        .insert(schema.tenants)
        .values({ id: tenantId, createdAt: now })
        .onConflictDoNothing();

      // ISC-15: batch row written. ISC-37: bytes never leave memory.
      await tx.insert(schema.exportBatches).values({
        id: batchId,
        tenantId,
        source: "linkedin",
        uploadedAt: now,
        filename,
        sha256,
      });

      await writeOwner(parsed, tenantId, batchId, now, tx);
      // v0.3.0-A: Profile.csv has no URL column; the owner's profile URL is
      // recovered from messages.csv (FROM == owner.fullName → SENDER URL) and
      // backfilled here so subsequent message resolution can use a single URL→id
      // path. Safe no-op when messages.csv is missing or owner sent no messages.
      await backfillOwnerLinkedinUrl(parsed, tenantId, tx);
      await writeCompanies(parsed, tenantId, tx);
      await writePeople(parsed, tenantId, batchId, now, tx);
      await writeConnections(parsed, tenantId, now, tx);
      await writePositions(parsed, tenantId, tx);
      await retireSupersededPositions(parsed, tenantId, tx);
      await writeSynthesisedConnectionPositions(parsed, tenantId, tx);

      // Derive shared-employer edges from the fresh positions. Idempotent
      // (clear-then-rebuild) so cheap on every ingest. ISC-90. Runs on `tx`, so
      // it sees the uncommitted positions above and commits with them.
      await deriveSharedEmployerEdges(tenantId, now, tx);

      // v0.3.0-A: ingest messages last — depends on owner backfill + writePeople
      // having populated all 1st-degree person rows.
      const messageStats = await writeMessages(parsed, tenantId, tx);

      const counts = await readTenantCounts(tenantId, tx);
      return { batchId, duplicate: false, counts, messageStats };
    }),
  );
}

async function findBatchBySha(sha256: string, exec: DbExecutor) {
  const rows = await exec
    .select()
    .from(schema.exportBatches)
    .where(eq(schema.exportBatches.sha256, sha256))
    .limit(1);
  return rows[0] ?? null;
}

// v0.4.2: re-ingest with a changed owner display name (marriage, accent fix,
// formal↔casual rename on LinkedIn) used to silently orphan the entire tenant.
// The original derivation `ownerPersonId(tenantId, fullName)` hashed the name
// into the owner's primary key, so a renamed re-ingest inserted a SECOND owner
// row with a different id, flipped tenants.ownerPersonId to that new id, and
// left every existing connection/position/manual_edge FK reference pointing at
// the old now-dead id. /people /graph /queries/reach all silently returned
// owner-empty results until manual DB surgery. New behaviour: if the tenant
// already has an ownerPersonId AND that people row still exists, reuse that
// id; update fullName/headline/lastSeen in place. Only the very first ingest
// (or a corrupted-state recovery where the referenced row vanished) takes the
// sha1-from-name insert path.
export async function writeOwner(
  parsed: ParsedExport,
  tenantId: string,
  batchId: string,
  now: Date,
  exec: DbExecutor = db,
) {
  const tenantRow = await exec
    .select()
    .from(schema.tenants)
    .where(eq(schema.tenants.id, tenantId))
    .limit(1);
  const existingOwnerId = tenantRow[0]?.ownerPersonId ?? null;

  let existingOwnerRow: typeof schema.people.$inferSelect | undefined;
  if (existingOwnerId) {
    const rows = await exec
      .select()
      .from(schema.people)
      .where(eq(schema.people.id, existingOwnerId))
      .limit(1);
    existingOwnerRow = rows[0];
  }

  let id: string;
  if (existingOwnerRow) {
    id = existingOwnerRow.id;
    await exec
      .update(schema.people)
      .set({
        fullName: parsed.profile.fullName,
        headline: parsed.profile.headline,
        lastSeen: now,
      })
      .where(eq(schema.people.id, id));
  } else {
    id = ownerPersonId(tenantId, parsed.profile.fullName);
    await exec
      .insert(schema.people)
      .values({
        id,
        tenantId,
        fullName: parsed.profile.fullName,
        headline: parsed.profile.headline,
        email: null,
        linkedinUrl: null,
        sourceBatchId: batchId,
        firstSeen: now,
        lastSeen: now,
      })
      .onConflictDoNothing();
  }

  // ISC-17: tenants.owner_person_id set (idempotent when id is unchanged)
  await exec
    .update(schema.tenants)
    .set({ ownerPersonId: id })
    .where(eq(schema.tenants.id, tenantId));
}

// Treat placeholders like "---", "n/a", "—" as missing rather than companies.
function isPlaceholderCompany(normalized: string): boolean {
  // "n/a" carries letters, so the punctuation-only test alone let it through
  // as a real company (caught by the synthetic test fixture, v0.4.25).
  return !/[a-z0-9]/.test(normalized) || normalized === "n/a";
}

export async function writeCompanies(
  parsed: ParsedExport,
  tenantId: string,
  exec: DbExecutor = db,
) {
  // Union of companies from positions + connections.company text.
  const names = new Set<string>();
  for (const p of parsed.positions) {
    if (p.companyName.trim()) names.add(p.companyName.trim());
  }
  for (const c of parsed.connections) {
    if (c.company && c.company.trim()) names.add(c.company.trim());
  }
  for (const raw of names) {
    const normalized = normaliseCompany(raw);
    if (!normalized || isPlaceholderCompany(normalized)) continue;
    // v0.4.17 (review-#5): UPSERT the display `name`. Same identity
    // (id derived from normalized name) but the human-facing casing
    // can drift across exports ("Pwc" → "PwC España"). Pre-fix
    // onConflictDoNothing silently dropped the corrected name; users
    // saw the first-imported version forever. normalizedName is fixed
    // by definition (it's how we derive id), so don't touch it.
    await exec
      .insert(schema.companies)
      .values({
        id: companyIdFromName(tenantId, normalized),
        tenantId,
        name: raw,
        normalizedName: normalized,
      })
      .onConflictDoUpdate({
        target: schema.companies.id,
        set: { name: raw },
      });
  }
}

export async function writePeople(
  parsed: ParsedExport,
  tenantId: string,
  batchId: string,
  now: Date,
  exec: DbExecutor = db,
) {
  for (const c of parsed.connections) {
    if (!c.linkedinUrl) continue; // no URL → cannot dedup; skip rather than corrupt
    const id = personIdFromUrl(tenantId, c.linkedinUrl);
    // v0.4.17 (review-#5): UPSERT mutable fields so re-ingest reflects
    // the latest export. Pre-fix onConflictDoNothing silently dropped
    // every connection-side correction — a renamed contact, a new
    // headline, a fixed email — the user could not get those to land
    // without manual DB surgery. Identity (id from linkedinUrl) is
    // stable; we update fullName, headline, email, and lastSeen.
    // firstSeen and sourceBatchId stay frozen at the row's introduction
    // — they record provenance, not current state.
    await exec
      .insert(schema.people)
      .values({
        id,
        tenantId,
        fullName: c.fullName || `${c.firstName} ${c.lastName}`.trim(),
        headline: c.position,
        email: c.email,
        linkedinUrl: c.linkedinUrl,
        sourceBatchId: batchId,
        firstSeen: now,
        lastSeen: now,
      })
      .onConflictDoUpdate({
        target: schema.people.id,
        set: {
          fullName: c.fullName || `${c.firstName} ${c.lastName}`.trim(),
          headline: c.position,
          email: c.email,
          lastSeen: now,
        },
      });
  }
}

export async function writeConnections(
  parsed: ParsedExport,
  tenantId: string,
  now: Date,
  exec: DbExecutor = db,
) {
  const tenantRow = await exec
    .select()
    .from(schema.tenants)
    .where(eq(schema.tenants.id, tenantId))
    .limit(1);
  const ownerId = tenantRow[0]?.ownerPersonId;
  if (!ownerId) {
    throw new Error("Ingest invariant broken: owner_person_id is null");
  }
  for (const c of parsed.connections) {
    if (!c.linkedinUrl) continue;
    const toId = personIdFromUrl(tenantId, c.linkedinUrl);
    if (toId === ownerId) continue; // ISC-38: owner never appears as to_person_id
    // v0.4.17 (review-#5): UPSERT connectedAt. The PK is
    // (tenantId, fromPersonId, toPersonId); source is immutable
    // ("linkedin" is the only value). LinkedIn occasionally re-issues
    // a different `Connected On` value for the same connection (their
    // backfills, locale changes, edge cases) — pre-fix the second
    // ingest's correction was silently dropped via onConflictDoNothing.
    await exec
      .insert(schema.connections)
      .values({
        tenantId,
        fromPersonId: ownerId,
        toPersonId: toId,
        source: "linkedin",
        connectedAt: c.connectedAt,
      })
      .onConflictDoUpdate({
        target: [
          schema.connections.tenantId,
          schema.connections.fromPersonId,
          schema.connections.toPersonId,
        ],
        set: { connectedAt: c.connectedAt },
      });
  }
}

// v0.4.6 (/code-review finding #2): positionIdFromParts hashes (personId,
// companyId, startDate, title) — endDate is deliberately excluded so a
// position's identity is stable across re-ingests when the owner extends or
// shortens a role on LinkedIn. With the prior `onConflictDoNothing()` that
// stability meant the SECOND ingest of a corrected endDate was silently
// dropped — the user would never see their correction land. Switch to UPSERT
// on the mutable post-identity fields (endDate + current — `current` is
// derived from endDate at parse time). startDate/title/companyId changes
// still produce a new row with a new id; that's the right behaviour because
// those changes amount to "a different position." Re-ingesting the most
// recent export is now a one-shot repair for any user previously affected.
export async function writePositions(
  parsed: ParsedExport,
  tenantId: string,
  exec: DbExecutor = db,
) {
  const tenantRow = await exec
    .select()
    .from(schema.tenants)
    .where(eq(schema.tenants.id, tenantId))
    .limit(1);
  const ownerId = tenantRow[0]?.ownerPersonId;
  if (!ownerId) return;
  for (const p of parsed.positions) {
    const normalized = normaliseCompany(p.companyName);
    if (!normalized || isPlaceholderCompany(normalized)) continue;
    const companyId = companyIdFromName(tenantId, normalized);
    const positionId = positionIdFromParts(ownerId, companyId, p.startDate, p.title);
    await exec
      .insert(schema.positions)
      .values({
        id: positionId,
        tenantId,
        personId: ownerId,
        companyId,
        title: p.title,
        startDate: p.startDate,
        endDate: p.endDate,
        current: p.current,
        origin: "declared",
      })
      .onConflictDoUpdate({
        target: schema.positions.id,
        set: {
          endDate: p.endDate,
          current: p.current,
        },
      });
  }
}

function synthesisedPosition(
  c: ParsedExport["connections"][number],
  tenantId: string,
) {
  if (!c.linkedinUrl || !c.company || !c.company.trim()) return null;
  const normalized = normaliseCompany(c.company);
  if (!normalized || isPlaceholderCompany(normalized)) return null;
  const personId = personIdFromUrl(tenantId, c.linkedinUrl);
  const companyId = companyIdFromName(tenantId, normalized);
  const title = c.position && c.position.trim() ? c.position.trim() : null;
  return {
    id: positionIdFromParts(personId, companyId, null, title),
    personId,
    companyId,
    title,
  };
}

// v0.4.29: a connection's synthesised position says "works there today", so a
// newer export replaces it. Without this step a job change left the old row at
// current=true, and derive kept reporting the person as a current colleague of
// everyone at the old employer. For each connection in this export:
//   - different company: keep the row as past (current=false). They did work
//     there, and that is still weak evidence.
//   - same company, new title: delete the old row. It is the same job, and
//     keeping it listed the person twice at one company.
// Connections missing from the export are left alone. Dropping a person would
// cascade to the owner's manual edges, which is not ingest's call to make.
export async function retireSupersededPositions(
  parsed: ParsedExport,
  tenantId: string,
  exec: DbExecutor = db,
) {
  const latest = new Map<string, { id: string; companyId: string } | null>();
  for (const c of parsed.connections) {
    if (!c.linkedinUrl) continue;
    latest.set(personIdFromUrl(tenantId, c.linkedinUrl), synthesisedPosition(c, tenantId));
  }
  const existing = await exec
    .select({
      id: schema.positions.id,
      personId: schema.positions.personId,
      companyId: schema.positions.companyId,
      current: schema.positions.current,
    })
    .from(schema.positions)
    .where(
      and(
        eq(schema.positions.tenantId, tenantId),
        eq(schema.positions.origin, "synthesised"),
      ),
    );

  const past: string[] = [];
  const replaced: string[] = [];
  for (const row of existing) {
    const now = latest.get(row.personId);
    if (now === undefined || now?.id === row.id) continue;
    if (!row.current) continue; // already past: a separate, earlier stint
    if (now?.companyId === row.companyId) replaced.push(row.id);
    else past.push(row.id);
  }

  const CHUNK = 500;
  for (let i = 0; i < past.length; i += CHUNK) {
    await exec
      .update(schema.positions)
      .set({ current: false })
      .where(inArray(schema.positions.id, past.slice(i, i + CHUNK)));
  }
  for (let i = 0; i < replaced.length; i += CHUNK) {
    await exec
      .delete(schema.positions)
      .where(inArray(schema.positions.id, replaced.slice(i, i + CHUNK)));
  }
}

// W4: synthesise a positions row for every connection whose Connections.csv row
// has a non-empty Company text. We know they work there *today* but never had
// their dates — so start/end stay null and current=true. The derived-edges
// pass treats null-date positions as "ongoing today" so a synthesised pair at
// the same company overlaps now → 0-month overlap → confidence 0.4. Real
// overlap (≥1mo) only emerges between the owner's *declared* positions and
// connections' synthesised ones — exactly the high-value signal.
export async function writeSynthesisedConnectionPositions(
  parsed: ParsedExport,
  tenantId: string,
  exec: DbExecutor = db,
) {
  for (const c of parsed.connections) {
    const position = synthesisedPosition(c, tenantId);
    if (!position) continue;
    await exec
      .insert(schema.positions)
      .values({
        ...position,
        tenantId,
        startDate: null,
        endDate: null,
        current: true,
        origin: "synthesised",
      })
      // Someone who returns to an earlier employer hits their own past row.
      .onConflictDoUpdate({
        target: schema.positions.id,
        set: { current: true },
      });
  }
}

async function readTenantCounts(tenantId: string, exec: DbExecutor = db) {
  const [people, companies, positions, connections, messages] = await Promise.all([
    exec.$count(schema.people, eq(schema.people.tenantId, tenantId)),
    exec.$count(schema.companies, eq(schema.companies.tenantId, tenantId)),
    exec.$count(schema.positions, eq(schema.positions.tenantId, tenantId)),
    exec.$count(schema.connections, eq(schema.connections.tenantId, tenantId)),
    exec.$count(schema.messages, eq(schema.messages.tenantId, tenantId)),
  ]);
  return { people, companies, positions, connections, messages };
}

// Backfill the owner's linkedin_url from messages.csv detection. Writes only
// when the parser successfully inferred the URL (FROM == owner.fullName).
// v0.4.2: read the owner id from tenants (single source of truth) rather than
// recomputing from fullName — after a rename re-ingest the name-derived sha1
// no longer matches the persisted owner row.
async function backfillOwnerLinkedinUrl(
  parsed: ParsedExport,
  tenantId: string,
  exec: DbExecutor = db,
) {
  if (!parsed.ownerProfileUrl) return;
  const tenantRow = await exec
    .select()
    .from(schema.tenants)
    .where(eq(schema.tenants.id, tenantId))
    .limit(1);
  const id = tenantRow[0]?.ownerPersonId;
  if (!id) return;
  await exec
    .update(schema.people)
    .set({ linkedinUrl: parsed.ownerProfileUrl })
    .where(eq(schema.people.id, id));
}

// v0.3.0-A: ingest messages.csv into the messages table.
//
// Resolution:
//   sender URL == owner URL → ownerPersonId
//   otherwise → personIdFromUrl(tenantId, url) IF that ID exists in `people`
//
// Skip reasons:
//   no_person  — sender or recipient URL doesn't map to any people row.
//                Captures InMail from non-connections, messages from deleted
//                accounts, and (until owner URL is detected) the owner's own
//                messages on a tenant that has never had Profile.csv URL.
//   self-DM    — fromId === toId after resolution. Dropped silently (not a
//                meaningful relationship signal).
//
// Idempotency: deterministic message `id` from (tenantId, conversationId,
// sentAtEpoch, fromPersonId, toPersonId) + ON CONFLICT DO NOTHING. Re-ingest
// of the same archive bytes hits the existingBatch shortcut earlier and never
// reaches this function; re-ingest of a DIFFERENT archive that overlaps still
// converges on the same row IDs.
async function writeMessages(
  parsed: ParsedExport,
  tenantId: string,
  exec: DbExecutor = db,
): Promise<IngestMessageStats> {
  const base = {
    ...parsed.messagesParseStats,
    skipped_no_person: 0,
    inserted: 0,
  };
  if (parsed.messages.length === 0) return base;

  // v0.4.2: read owner id from tenants — the name-derived sha1 diverges from
  // the persisted owner row after a rename re-ingest (see writeOwner comment).
  const tenantRow = await exec
    .select()
    .from(schema.tenants)
    .where(eq(schema.tenants.id, tenantId))
    .limit(1);
  const ownerId = tenantRow[0]?.ownerPersonId;
  if (!ownerId) return base;
  const ownerUrl = parsed.ownerProfileUrl;

  // Pre-fetch the tenant's valid people IDs once — O(N) lookup instead of
  // O(N×M) SELECT-per-message.
  const peopleRows = await exec
    .select({ id: schema.people.id })
    .from(schema.people)
    .where(eq(schema.people.tenantId, tenantId));
  const validPeopleIds = new Set<string>();
  for (const r of peopleRows) validPeopleIds.add(r.id);

  const resolve = (url: string): string | null => {
    if (ownerUrl && url === ownerUrl) return ownerId;
    const id = personIdFromUrl(tenantId, url);
    return validPeopleIds.has(id) ? id : null;
  };

  type MessageRow = {
    id: string;
    tenantId: string;
    fromPersonId: string;
    toPersonId: string;
    sentAt: Date;
    direction: "sent" | "received";
  };

  const batch: MessageRow[] = [];
  let skipped_no_person = 0;
  for (const m of parsed.messages) {
    const fromId = resolve(m.senderProfileUrl);
    const toId = resolve(m.recipientProfileUrl);
    if (!fromId || !toId) {
      skipped_no_person += 1;
      continue;
    }
    if (fromId === toId) continue;
    const direction: "sent" | "received" = fromId === ownerId ? "sent" : "received";
    // contentHash tiebreaks same-second same-pair messages — LinkedIn's DATE
    // column has whole-second resolution, so rapid-fire bursts can share an
    // epoch and otherwise hash to identical IDs (Advisor catch, 2026-05-20).
    const id = sha1Hex(
      `${tenantId}|msg|${m.conversationId}|${m.sentAtEpoch}|${fromId}|${toId}|${m.contentHash}`,
    );
    batch.push({
      id,
      tenantId,
      fromPersonId: fromId,
      toPersonId: toId,
      sentAt: new Date(m.sentAtEpoch * 1000),
      direction,
    });
  }

  // Track real-DB delta so re-ingest of overlapping archives reports
  // truthful "inserted" counts (DO NOTHING conflicts don't count).
  const beforeCount = await exec.$count(
    schema.messages,
    eq(schema.messages.tenantId, tenantId),
  );

  // Batched insert. SQLite via libsql tolerates a few hundred VALUES rows
  // per statement; 200 keeps the parameter count well under any practical
  // limit and minimises round-trips vs the per-row pattern used elsewhere
  // in this ingest.
  const CHUNK = 200;
  for (let i = 0; i < batch.length; i += CHUNK) {
    const slice = batch.slice(i, i + CHUNK);
    await exec.insert(schema.messages).values(slice).onConflictDoNothing();
  }

  const afterCount = await exec.$count(
    schema.messages,
    eq(schema.messages.tenantId, tenantId),
  );

  return {
    ...parsed.messagesParseStats,
    skipped_no_person,
    inserted: afterCount - beforeCount,
  };
}
