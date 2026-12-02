import { type Context, Hono } from "hono";
import { z } from "zod";
import {
  dinnerIdentities,
  forgetInvitation,
  forgetPerson,
  identityOnDinner,
  invitationExpiresAt,
  personalToken,
  rememberInvitation,
  rememberPerson,
  verifyInvitation,
  verifyPersonal,
} from "../auth/session";
import { MIN_SECRET_LENGTH, secretsMatch } from "../auth/tokens";
import { addMember, createGroup, findActivePerson, getSettings, promoteGuest } from "../db/people";
import { normalizePhone } from "../domain/messages";
import { isTimeZone } from "../domain/time";
import type { AppEnv, Person } from "../types";
import { Field, Layout } from "../views/layout";
import { absoluteUrl, neutral, problem, readForm } from "./http";
import { isNameTaken, memberForm, personName } from "./names";

const setupForm = z.object({
  secret: z.string(),
  group: z.string().trim().min(1).max(80),
  name: personName,
  phone: z.string().trim(),
  timeZone: z.string().refine(isTimeZone),
});

export const access = new Hono<AppEnv>();

/** Guessing the setup secret makes someone the first organizer, so a short one keeps setup locked. */
function setupLocked(c: Context<AppEnv>) {
  if ((c.env.SETUP_SECRET?.length ?? 0) >= MIN_SECRET_LENGTH) return null;
  return c.html(
    <Layout title="Setup is locked">
      <h1>Setup is locked</h1>
      <p>
        <code>SETUP_SECRET</code> must be at least {MIN_SECRET_LENGTH} characters. Generate one with{" "}
        <code>openssl rand -hex 32</code>, set it, and reload this page.
      </p>
    </Layout>,
    503,
  );
}

access.get("/setup", async (c) => {
  if (await getSettings(c.env.DB)) return neutral(c);
  const locked = setupLocked(c);
  if (locked) return locked;
  return c.html(
    <Layout title="Set up">
      <h1>Set up your group</h1>
      <form method="post" action="/setup" class="stack">
        <Field label="Setup secret" name="secret" type="password" required />
        <Field label="Group name" name="group" required />
        <Field label="Your name" name="name" required autocomplete="name" />
        <Field label="Your phone (optional)" name="phone" type="tel" autocomplete="tel" />
        <Field label="Time zone" name="timeZone" value="America/Chicago" required />
        <button>Create group</button>
      </form>
    </Layout>,
  );
});

access.post("/setup", async (c) => {
  if (await getSettings(c.env.DB)) return neutral(c);
  const locked = setupLocked(c);
  if (locked) return locked;
  const form = await readForm(c, setupForm);
  if (!form.success) return problem(c, "Fill in every field and use a time zone such as America/Chicago.", "/setup");
  const { secret, group, name, phone, timeZone } = form.data;
  if (!(await secretsMatch(secret, c.env.SETUP_SECRET))) {
    return problem(c, "That setup secret isn't right.", "/setup", 403);
  }
  const normalized = phone ? normalizePhone(phone) : null;
  if (phone && !normalized) return problem(c, "That phone number doesn't look right.", "/setup");

  const publicId = await createGroup(c.env.DB, { name: group, timeZone }, { name, phone: normalized });
  const person = publicId && (await findActivePerson(c.env.DB, publicId));
  if (!person) return neutral(c);
  rememberPerson(c, await personalToken(c.env.LINK_SECRET, person));
  return c.redirect("/members", 303);
});

/**
 * Opening someone else's link silently would let anyone with a link swap a browser onto their identity,
 * so a browser that already knows someone else asks first. Continuing is a POST, which link previews don't send.
 */
function confirmSwitch(c: Context<AppEnv>, current: Person, next: Person, stay: string, oneDinner: boolean) {
  return c.html(
    <Layout title={`Continue as ${next.name}?`} actor={c.get("actor")}>
      <h1>Continue as {next.name}?</h1>
      <p>
        This browser knows you as {current.name}.{" "}
        {oneDinner ? `This link opens one dinner as ${next.name}.` : `This is ${next.name}'s personal link.`}
      </p>
      <p>If someone sent it to you to use as yourself, stay as {current.name} and ask them for your own link.</p>
      <form method="post" action={c.req.path} class="actions">
        <button>Continue as {next.name}</button>
        <a class="button secondary" href={stay}>Stay as {current.name}</a>
      </form>
    </Layout>,
  );
}

// Link previews fetch these, so GET only sets a cookie for a browser that knows nobody else, and changes no data.
access.get("/k/:token", async (c) => {
  const token = c.req.param("token");
  const person = await verifyPersonal(c, token);
  if (!person) return neutral(c);
  const current = c.get("actor")?.person;
  if (current && current.id !== person.id) return confirmSwitch(c, current, person, "/", false);
  rememberPerson(c, token);
  return c.redirect("/", 303);
});

access.post("/k/:token", async (c) => {
  const token = c.req.param("token");
  if (!(await verifyPersonal(c, token))) return neutral(c);
  rememberPerson(c, token);
  return c.redirect("/", 303);
});

access.get("/i/:token", async (c) => {
  const token = c.req.param("token");
  const found = await verifyInvitation(c, token);
  if (!found) return neutral(c);
  const current = await identityOnDinner(c, found.dinnerPublicId);
  if (current && current.id !== found.person.id) return confirmSwitch(c, current, found.person, `/d/${found.dinnerPublicId}`, true);
  rememberInvitation(c, token, found.dinnerPublicId, invitationExpiresAt(found.dinnerStartsAt));
  return c.redirect(`/d/${found.dinnerPublicId}`, 303);
});

access.post("/i/:token", async (c) => {
  const token = c.req.param("token");
  const found = await verifyInvitation(c, token);
  if (!found) return neutral(c);
  rememberInvitation(c, token, found.dinnerPublicId, invitationExpiresAt(found.dinnerStartsAt));
  return c.redirect(`/d/${found.dinnerPublicId}`, 303);
});

/** The group's settings, if `code` is its current group invite code. */
async function verifyJoinCode(c: Context<AppEnv>, code: string) {
  if (!/^[\w-]{22}$/.test(code)) return null;
  const settings = await getSettings(c.env.DB);
  if (!settings?.join_code) return null;
  return (await secretsMatch(code, settings.join_code)) ? settings : null;
}

type Joiner =
  | { kind: "new" }
  /** Joining turns this guest into a member, so they keep their RSVPs instead of appearing twice. */
  | { kind: "guest"; person: Person; dinnerPublicIds: string[] }
  /** Already a member: signed in, or holding a member's one-dinner link. */
  | { kind: "member"; person: Person; signedIn: boolean }
  | { kind: "several" };

async function whoIsJoining(c: Context<AppEnv>): Promise<Joiner> {
  const actor = c.get("actor");
  if (actor?.scope === "full") return { kind: "member", person: actor.person, signedIn: true };
  const held = await dinnerIdentities(c);
  const people = new Map(held.map(({ person }) => [person.id, person]));
  if (people.size === 0) return { kind: "new" };
  if (people.size > 1) return { kind: "several" };
  const [person] = people.values();
  if (person!.kind === "member") return { kind: "member", person: person!, signedIn: false };
  return { kind: "guest", person: person!, dinnerPublicIds: held.map((h) => h.dinnerPublicId) };
}

function CantJoin(props: { c: Context<AppEnv>; group: string; joiner: Exclude<Joiner, { kind: "new" | "guest" }> }) {
  const { c, group, joiner } = props;
  if (joiner.kind === "member" && joiner.signedIn) {
    return (
      <Layout title={`You're already in ${group}`} actor={c.get("actor")}>
        <h1>You're already in {group}</h1>
        <p>This browser knows you as {joiner.person.name}. Someone else on this device? Choose "Not you?" first.</p>
        <p><a class="button" href="/">See dinners</a></p>
      </Layout>
    );
  }
  return (
    <Layout title="Open this link in a private window">
      <h1>Open this link in a private window</h1>
      <p>
        {joiner.kind === "member"
          ? `This browser has ${joiner.person.name}'s dinner invite. If that's you, you're already in ${group}: ask an organizer to send your personal link.`
          : "This browser has dinner invites for more than one person, so it can't tell who's joining."}
      </p>
      <p>To join as someone new, open the group invite link in a private or incognito window.</p>
    </Layout>
  );
}

// Link previews fetch this, so GET only shows the form.
access.get("/j/:code", async (c) => {
  const settings = await verifyJoinCode(c, c.req.param("code"));
  if (!settings) return neutral(c);
  const joiner = await whoIsJoining(c);
  if (joiner.kind !== "new" && joiner.kind !== "guest") return c.html(<CantJoin c={c} group={settings.name} joiner={joiner} />);
  const guest = joiner.kind === "guest" ? joiner.person : null;
  return c.html(
    <Layout title={`Join ${settings.name}`}>
      <h1>Join {settings.name}</h1>
      <p>Add yourself to see the group's dinners, RSVP and sign up to bring something.</p>
      {guest && <p>You're invited to a dinner as {guest.name}. Joining keeps your RSVP.</p>}
      <form method="post" action={c.req.path} class="stack">
        <Field label="Your name" name="name" required autocomplete="name" value={guest?.name} />
        <Field label="Your phone" name="phone" type="tel" required autocomplete="tel" value={guest?.phone ?? undefined} />
        <label class="check">
          <input type="checkbox" name="hasWhatsapp" checked={!!guest?.has_whatsapp} /> Message me on WhatsApp
        </label>
        <p>Everyone in the group sees your name. Organizers and the hosts of dinners you're invited to see your phone number.</p>
        <button>Join</button>
      </form>
    </Layout>,
  );
});

access.post("/j/:code", async (c) => {
  const back = c.req.path;
  const settings = await verifyJoinCode(c, c.req.param("code"));
  if (!settings) return neutral(c);
  const joiner = await whoIsJoining(c);
  if (joiner.kind !== "new" && joiner.kind !== "guest") {
    return c.html(<CantJoin c={c} group={settings.name} joiner={joiner} />, 409);
  }
  const form = await readForm(c, memberForm);
  const phone = form.success && normalizePhone(form.data.phone);
  if (!form.success || !phone) return problem(c, "Enter your name and your full phone number.", back);
  const member = { name: form.data.name, phone, hasWhatsapp: !!form.data.hasWhatsapp };

  let publicId: string;
  try {
    if (joiner.kind === "guest") {
      publicId = joiner.person.public_id;
      if (!(await promoteGuest(c.env.DB, publicId, member, settings.time_zone))) return problem(c, "Try that again.", back);
    } else {
      publicId = await addMember(c.env.DB, member, settings.time_zone);
    }
  } catch (error) {
    if (isNameTaken(error)) {
      return problem(
        c,
        "Someone in the group already goes by that name. If that's you, ask an organizer to send your link again. Otherwise, add an initial.",
        back,
        409,
      );
    }
    throw error;
  }
  const person = await findActivePerson(c.env.DB, publicId);
  if (!person) return neutral(c);
  rememberPerson(c, await personalToken(c.env.LINK_SECRET, person));
  // Their personal link now covers these dinners.
  if (joiner.kind === "guest") for (const id of joiner.dinnerPublicIds) forgetInvitation(c, id);

  // Shown only here, so a borrowed phone can't be used to copy someone's link later.
  const link = absoluteUrl(c, `/k/${await personalToken(c.env.LINK_SECRET, person)}`);
  return c.html(
    <Layout title="You're in" actor={{ person, scope: "full" }}>
      <h1>You're in, {person.name}</h1>
      <p>
        This browser will remember you. To get back in from another phone or browser, save your personal link
        somewhere private now: it won't be shown again. Anyone who opens it acts as you.
      </p>
      <label>Your personal link <input readonly value={link} /></label>
      <div class="actions">
        <button type="button" class="secondary" data-copy={link} hidden>Copy link</button>
        <a class="button" href="/">See dinners</a>
      </div>
      <p><a href="/profile">Add dietary restrictions</a></p>
    </Layout>,
  );
});

access.post("/forget", (c) => {
  forgetPerson(c);
  return neutral(c);
});
