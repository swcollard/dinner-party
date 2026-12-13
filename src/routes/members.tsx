import { type Context, Hono } from "hono";
import { z } from "zod";
import { can } from "../auth/permissions";
import { personalToken, rememberPerson } from "../auth/session";
import { randomId } from "../auth/tokens";
import {
  addMember,
  findActivePerson,
  getSettings,
  listMembers,
  reissueLink,
  removeMember,
  setHasWhatsapp,
  setJoinCode,
  setOrganizer,
} from "../db/people";
import { normalizePhone, whatsappUri } from "../domain/messages";
import type { AppEnv } from "../types";
import { Field, Layout } from "../views/layout";
import { MessageButtons } from "../views/message";
import { absoluteUrl, neutral, problem, readForm } from "./http";
import { isNameTaken, memberForm, NAME_TAKEN } from "./names";

const toggleForm = z.object({ on: z.enum(["0", "1"]) });

export const members = new Hono<AppEnv>();

members.use("*", async (c, next) => {
  const actor = c.get("actor");
  if (!actor) return neutral(c);
  if (!can(actor, "members.manage")) return problem(c, "Only an organizer can do that.", "/", 403);
  return next();
});

members.get("/", async (c) => {
  const actor = c.get("actor")!;
  const settings = await getSettings(c.env.DB);
  if (!settings) return neutral(c);
  const joinLink = settings.join_code && absoluteUrl(c, `/j/${settings.join_code}`);
  const joinMessage = joinLink && `Join ${settings.name} on Dinner Party to see and RSVP to our dinners: ${joinLink}`;
  const people = await Promise.all(
    (await listMembers(c.env.DB)).map(async (person) => ({
      person,
      link: absoluteUrl(c, `/k/${await personalToken(c.env.LINK_SECRET, person)}`),
    })),
  );
  return c.html(
    <Layout title="Members" actor={actor}>
      <h1>Members</h1>
      <section>
        <h2>Group invite link</h2>
        {joinLink && joinMessage ? (
          <>
            <p>
              Post this in your group chat. Anyone who opens it can add themselves to the group with their name and
              phone number, so replace it if it gets passed further than you meant.
            </p>
            <p class="note">{joinMessage}</p>
            <div class="actions">
              <a class="button" href={whatsappUri(joinMessage)}>WhatsApp</a>
              <button type="button" data-share={joinMessage} hidden>Share</button>
              <button type="button" class="secondary" data-copy={joinMessage} hidden>Copy</button>
            </div>
            <details>
              <summary>More</summary>
              <label>Group invite link <input readonly value={joinLink} /></label>
              <form method="post" action="/members/join-link">
                <input type="hidden" name="on" value="1" />
                <button class="secondary">Replace link (old one stops working)</button>
              </form>
              <form method="post" action="/members/join-link">
                <input type="hidden" name="on" value="0" />
                <button class="danger">Turn off group invite link</button>
              </form>
            </details>
          </>
        ) : (
          <>
            <p>One link for a group chat that lets people add themselves, instead of adding everyone here.</p>
            <form method="post" action="/members/join-link">
              <input type="hidden" name="on" value="1" />
              <button>Create group invite link</button>
            </form>
          </>
        )}
      </section>
      <h2>Everyone</h2>
      <p>Send each person their own link once. Anyone who opens it acts as them.</p>
      <ul class="cards">
        {people.map(({ person, link }) => {
          const message = `Hi ${person.name}, here's your Dinner Party link: ${link}`;
          const path = `/members/${person.public_id}`;
          return (
            <li>
              <h3>{person.name}{person.is_organizer ? " (organizer)" : ""}</h3>
              <p>{person.phone ? `${person.phone}${person.has_whatsapp ? " · WhatsApp" : ""}` : "No phone number"}</p>
              <div class="actions">
                <MessageButtons person={person} body={message} what="link" />
                <button type="button" data-copy={link} hidden>Copy link</button>
              </div>
              <details>
                <summary>More</summary>
                <label>Personal link <input readonly value={link} /></label>
                {person.phone && (
                  <form method="post" action={`${path}/whatsapp`}>
                    <input type="hidden" name="on" value={person.has_whatsapp ? "0" : "1"} />
                    <button class="secondary">{person.has_whatsapp ? "Text instead of WhatsApp" : "Has WhatsApp"}</button>
                  </form>
                )}
                <form method="post" action={`${path}/reissue`}>
                  <button class="secondary">Replace link (old one stops working)</button>
                </form>
                <form method="post" action={`${path}/organizer`}>
                  <input type="hidden" name="on" value={person.is_organizer ? "0" : "1"} />
                  <button class="secondary">{person.is_organizer ? "Remove as organizer" : "Make organizer"}</button>
                </form>
                <form method="post" action={`${path}/remove`}>
                  <p>
                    Removing deletes their phone number and dietary restrictions.
                    {joinLink && " They could rejoin with the group invite link, so replace that too if needed."}
                  </p>
                  <button class="danger">Remove {person.name} from the group</button>
                </form>
              </details>
            </li>
          );
        })}
      </ul>
      <h2>Add a member</h2>
      <form method="post" action="/members" class="stack">
        <Field label="Name" name="name" required />
        <Field label="Phone" name="phone" type="tel" required />
        <label class="check"><input type="checkbox" name="hasWhatsapp" /> Has WhatsApp</label>
        <button>Add member</button>
      </form>
    </Layout>,
  );
});

members.post("/", async (c) => {
  const form = await readForm(c, memberForm);
  const phone = form.success && normalizePhone(form.data.phone);
  if (!form.success || !phone) return problem(c, "Enter a name and a full phone number.", "/members");
  const settings = await getSettings(c.env.DB);
  if (!settings) return neutral(c);
  try {
    await addMember(c.env.DB, { name: form.data.name, phone, hasWhatsapp: !!form.data.hasWhatsapp }, settings.time_zone);
  } catch (error) {
    if (isNameTaken(error)) return problem(c, NAME_TAKEN, "/members", 409);
    throw error;
  }
  return c.redirect("/members", 303);
});

members.post("/join-link", async (c) => {
  const form = await readForm(c, toggleForm);
  if (!form.success) return problem(c, "Try that again.", "/members");
  await setJoinCode(c.env.DB, form.data.on === "1" ? randomId() : null);
  return c.redirect("/members", 303);
});

members.post("/:id/whatsapp", async (c) => {
  const form = await readForm(c, toggleForm);
  if (!form.success) return problem(c, "Try that again.", "/members");
  await setHasWhatsapp(c.env.DB, c.req.param("id"), form.data.on === "1");
  return c.redirect("/members", 303);
});

members.post("/:id/reissue", async (c) => {
  const id = c.req.param("id");
  await reissueLink(c.env.DB, id);
  // Keep organizers signed in when they replace their own link.
  if (id === c.get("actor")!.person.public_id) {
    const person = await findActivePerson(c.env.DB, id);
    if (person) rememberPerson(c, await personalToken(c.env.LINK_SECRET, person));
  }
  return c.redirect("/members", 303);
});

/** Explains why an organizer change or removal did nothing: a stale page, or the last organizer. */
async function refused(c: Context<AppEnv>, publicId: string) {
  const person = await findActivePerson(c.env.DB, publicId);
  return person?.kind === "member"
    ? problem(c, "The group needs at least one organizer.", "/members", 409)
    : problem(c, "That person isn't in the group any more.", "/members", 404);
}

members.post("/:id/organizer", async (c) => {
  const form = await readForm(c, toggleForm);
  if (!form.success) return problem(c, "Try that again.", "/members");
  const id = c.req.param("id");
  if (!(await setOrganizer(c.env.DB, id, form.data.on === "1"))) return refused(c, id);
  return c.redirect("/members", 303);
});

members.post("/:id/remove", async (c) => {
  const id = c.req.param("id");
  if (!(await removeMember(c.env.DB, id))) return refused(c, id);
  return c.redirect("/members", 303);
});
