import { randomId } from "../auth/tokens";
import { isPast } from "../domain/time";
import type { GroupSettings, Person } from "../types";

export function getSettings(db: D1Database): Promise<GroupSettings | null> {
  return db.prepare("SELECT * FROM group_settings WHERE id = 1").first<GroupSettings>();
}

/** Returns the organizer's public id, or null if the group already exists. */
export async function createGroup(
  db: D1Database,
  group: { name: string; timeZone: string },
  organizer: { name: string; phone: string | null },
): Promise<string | null> {
  if (await getSettings(db)) return null;
  const publicId = randomId();
  // Main is the host's; the rest are open to claim.
  const courses = JSON.stringify([
    { name: "Starter", slots: 1 },
    { name: "Main", slots: 1, host: true },
    { name: "Sides", slots: 2 },
    { name: "Dessert", slots: 1 },
    { name: "Drinks", slots: 2 },
  ]);
  try {
    // A batch is a transaction, and id = 1 is unique, so simultaneous setups can't both win.
    await db.batch([
      db
        .prepare("INSERT INTO group_settings (id, name, time_zone, default_courses) VALUES (1, ?, ?, ?)")
        .bind(group.name, group.timeZone, courses),
      db
        .prepare("INSERT INTO people (public_id, kind, name, phone, is_organizer) VALUES (?, 'member', ?, ?, 1)")
        .bind(publicId, organizer.name, organizer.phone),
    ]);
  } catch (error) {
    if (await getSettings(db)) return null;
    throw error;
  }
  return publicId;
}

export function findActivePerson(db: D1Database, publicId: string): Promise<Person | null> {
  return db
    .prepare("SELECT * FROM people WHERE public_id = ? AND removed_at IS NULL")
    .bind(publicId)
    .first<Person>();
}

export async function listMembers(db: D1Database): Promise<Person[]> {
  const { results } = await db
    .prepare("SELECT * FROM people WHERE kind = 'member' AND removed_at IS NULL ORDER BY name COLLATE NOCASE")
    .all<Person>();
  return results;
}

export type NewMember = { name: string; phone: string; hasWhatsapp: boolean };

/** Members are invited to dinners that aren't past, including cancelled ones, which the host may bring back. */
async function upcomingDinnerIds(db: D1Database, timeZone: string): Promise<number[]> {
  const { results } = await db
    .prepare("SELECT id, starts_at FROM dinners")
    .all<{ id: number; starts_at: number | null }>();
  return results.filter((dinner) => !isPast(dinner.starts_at, timeZone)).map((dinner) => dinner.id);
}

/** Returns the new member's public id. */
export async function addMember(db: D1Database, member: NewMember, timeZone: string): Promise<string> {
  const publicId = randomId();
  const dinnerIds = await upcomingDinnerIds(db, timeZone);
  await db.batch([
    db
      .prepare("INSERT INTO people (public_id, kind, name, phone, has_whatsapp) VALUES (?, 'member', ?, ?, ?)")
      .bind(publicId, member.name, member.phone, member.hasWhatsapp ? 1 : 0),
    ...dinnerIds.map((dinnerId) =>
      db
        .prepare("INSERT INTO invitations (public_id, dinner_id, person_id) SELECT ?, ?, id FROM people WHERE public_id = ?")
        .bind(randomId(), dinnerId, publicId),
    ),
  ]);
  return publicId;
}

/**
 * Turns a guest into a member, keeping their RSVPs and dietary needs, and invites them to the upcoming
 * dinners they aren't on yet. Returns false if they're no longer a current guest.
 */
export async function promoteGuest(db: D1Database, publicId: string, member: NewMember, timeZone: string): Promise<boolean> {
  const dinnerIds = await upcomingDinnerIds(db, timeZone);
  // The inserts look for the person already promoted, so they run only if the update did.
  const [result] = await db.batch([
    db
      .prepare(
        `UPDATE people SET kind = 'member', name = ?, phone = ?, has_whatsapp = ?
         WHERE public_id = ? AND kind = 'guest' AND removed_at IS NULL`,
      )
      .bind(member.name, member.phone, member.hasWhatsapp ? 1 : 0, publicId),
    ...dinnerIds.map((dinnerId) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO invitations (public_id, dinner_id, person_id)
           SELECT ?, ?, id FROM people WHERE public_id = ? AND kind = 'member' AND removed_at IS NULL`,
        )
        .bind(randomId(), dinnerId, publicId),
    ),
  ]);
  return result!.meta.changes > 0;
}

export async function setHasWhatsapp(db: D1Database, publicId: string, on: boolean): Promise<void> {
  await db
    .prepare("UPDATE people SET has_whatsapp = ? WHERE public_id = ? AND removed_at IS NULL")
    .bind(on ? 1 : 0, publicId)
    .run();
}

/** A new code turns the group link on and stops any earlier one working; null turns it off. */
export async function setJoinCode(db: D1Database, code: string | null): Promise<void> {
  await db.prepare("UPDATE group_settings SET join_code = ? WHERE id = 1").bind(code).run();
}

export async function reissueLink(db: D1Database, publicId: string): Promise<void> {
  await db
    .prepare("UPDATE people SET link_version = link_version + 1 WHERE public_id = ? AND kind = 'member' AND removed_at IS NULL")
    .bind(publicId)
    .run();
}

/** Changes nothing if it would leave the group without an organizer. */
const KEEPS_AN_ORGANIZER =
  "EXISTS (SELECT 1 FROM people o WHERE o.is_organizer = 1 AND o.removed_at IS NULL AND o.id <> people.id)";

export async function setOrganizer(db: D1Database, publicId: string, on: boolean): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE people SET is_organizer = ?1 WHERE public_id = ?2 AND kind = 'member'
       AND removed_at IS NULL AND (?1 = 1 OR ${KEEPS_AN_ORGANIZER})`,
    )
    .bind(on ? 1 : 0, publicId)
    .run();
  return result.meta.changes > 0;
}

/**
 * Keeps the name, so past dinners still read correctly, but deletes the phone number (and whether it has
 * WhatsApp), dietary needs and the needs of any plus-ones they brought.
 */
export async function removeMember(db: D1Database, publicId: string): Promise<boolean> {
  // The deletes run only if the update did: they look for the person already marked removed.
  const removed = "SELECT id FROM people WHERE public_id = ?1 AND removed_at IS NOT NULL";
  const [result] = await db.batch([
    db
      .prepare(
        `UPDATE people SET removed_at = ?2, is_organizer = 0, link_version = link_version + 1, phone = NULL,
             has_whatsapp = 0
         WHERE public_id = ?1 AND kind = 'member' AND removed_at IS NULL AND ${KEEPS_AN_ORGANIZER}`,
      )
      .bind(publicId, Date.now()),
    db.prepare(`DELETE FROM dietary_needs WHERE person_id IN (${removed})`).bind(publicId),
    db
      .prepare(
        `UPDATE attendees SET diet = '[]'
         WHERE invitation_id IN (SELECT id FROM invitations WHERE person_id IN (${removed}))`,
      )
      .bind(publicId),
  ]);
  return result!.meta.changes > 0;
}
