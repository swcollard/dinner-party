# Architecture

How Dinner Club is put together: the objects it manages, how people are identified, who may do what, and
which routes make things happen. For *what the product should do*, see [`prd.md`](prd.md). For this same route
list with every form field spelled out, see [`openapi.yaml`](openapi.yaml).

**Contents**

1. [Shape of the app](#1-shape-of-the-app)
2. [Data model](#2-data-model)
3. [Dinner lifecycle](#3-dinner-lifecycle)
4. [Identity: links, not accounts](#4-identity-links-not-accounts)
5. [Request pipeline](#5-request-pipeline)
6. [Permissions](#6-permissions)
7. [Seats and the waitlist](#7-seats-and-the-waitlist)
8. [Route reference](#8-route-reference)
9. [Data lifecycle and privacy](#9-data-lifecycle-and-privacy)
10. [Built vs. planned](#10-built-vs-planned)
11. [Gotchas](#11-gotchas)

> Diagrams are [Mermaid](https://mermaid.js.org/), which GitHub renders inline. Facts here come from the code, so
> when you change behaviour, update this file in the same commit. Source paths are given so you can check.

---

## 1. Shape of the app

A **server-rendered** web app on Cloudflare Workers. There is no JSON API and no client-side framework: pages are
HTML, changes are plain form posts that mostly answer `303 See Other`, and the one script (`public/app.js`) is
progressive enhancement only: it reveals Copy and Share buttons and ticks the "Other" dietary box as you type.

| Concern | Choice |
| --- | --- |
| Runtime | Cloudflare Workers (`wrangler.jsonc`) |
| Web framework | [Hono](https://hono.dev/) with JSX views (`src/index.tsx`) |
| Database | Cloudflare D1 (SQLite), accessed with hand-written SQL (`src/db/*`) |
| Validation | `zod` on form bodies (`readForm` in `src/routes/http.tsx`) |
| Bindings | `DB`; secrets `SETUP_SECRET` and `LINK_SECRET`; `PUBLIC_BASE_URL`, a non-secret `vars` entry in `wrangler.jsonc` (`src/types.ts`) |
| Static files | `public/` served by the Workers assets binding |
| Tests | Vitest in the Workers runtime (`test/`), Playwright end to end (`e2e/`) |

### Code layout

```mermaid
flowchart LR
    subgraph web["HTTP layer"]
        idx["src/index.tsx<br/>middleware + mounts"]
        routes["src/routes/*<br/>handlers"]
        views["src/views/*<br/>JSX pages"]
    end
    subgraph rules["Rules"]
        auth["src/auth/*<br/>tokens, cookies, can()"]
        domain["src/domain/*<br/>pure functions"]
    end
    db["src/db/*<br/>SQL on D1"]
    mig[("migrations/*.sql")]

    idx --> routes
    routes --> views
    routes --> auth
    routes --> domain
    routes --> db
    auth --> db
    db --> mig
```

| Folder | Holds | Rule of thumb |
| --- | --- | --- |
| `src/routes/` | One Hono sub-app per area (`access`, `dinners`, `rsvp`, `profile`, `calendar`, `members`). | Parse the form, check permission, call `db`, redirect. |
| `src/auth/` | `tokens.ts` (HMAC links), `session.ts` (cookies, `loadActor`), `permissions.ts` (`can()`). | The only place that decides *who is acting* and *what they may do*. |
| `src/db/` | SQL for each aggregate: `people`, `dinners`, `rsvps`, `diet`. | No HTTP knowledge. Multi-statement changes use `db.batch` (a transaction). |
| `src/domain/` | Pure logic: `seats`, `time`, `calendar`, `diet`, `messages`. | Easy to unit test. No I/O. |
| `src/views/` | JSX components for pages and fragments. | Presentation only. |

---

## 2. Data model

Schema source: `migrations/0001_init.sql`, `0002_unique_member_names.sql`. All timestamps are **UTC milliseconds**.
Booleans are `0`/`1`. Clients never see integer ids; URLs use a 22-character random `public_id`. The one exception
is `attendees.id`, which appears in plus-one URLs.

### Core objects (built)

```mermaid
erDiagram
    group_settings {
        int id PK "always 1"
        text name
        text time_zone "IANA zone"
        text default_courses "JSON, not used yet"
    }
    people {
        int id PK
        text public_id UK
        text kind "member or guest"
        text name "unique among current members, ignoring case"
        text phone "E.164, cleared on removal"
        int is_organizer
        int texts_opt_out
        int link_version "bump to revoke links"
        int removed_at "soft delete"
    }
    dietary_needs {
        int id PK
        int person_id FK
        text kind "allergen, diet or other"
        text label
    }
    dinners {
        int id PK
        text public_id UK
        int host_id FK
        text title
        int starts_at
        text location
        text note
        int capacity "null means no limit"
        text status "confirmed or cancelled in use"
        int rsvp_closed
    }
    invitations {
        int id PK
        text public_id UK
        int dinner_id FK
        int person_id FK
        text rsvp "yes, maybe, no or null"
        int replied_at
        int link_version "bump to revoke the one-dinner link"
    }
    attendees {
        int id PK
        int dinner_id FK
        int invitation_id FK
        int person_id FK "null for a plus-one"
        text plus_one_name "null for the invitee"
        text diet "JSON, plus-ones only"
        int queued_at "place in line"
    }

    people ||--o{ dietary_needs : "has"
    people ||--o{ dinners : "hosts"
    dinners ||--o{ invitations : "invites"
    people ||--o{ invitations : "is invited"
    invitations ||--o{ attendees : "wants seats"
    dinners ||--o{ attendees : "seats at"
    people |o--o{ attendees : "own seat"
```

What each object *means*:

| Object | Meaning | Worth knowing |
| --- | --- | --- |
| **Group** (`group_settings`) | The single friend group. Exactly one row. | Created by `/setup`. No endpoint edits it afterwards. |
| **Person** | Anyone who can act. `member` = core group with a personal link; `guest` = invited to one dinner. | Never hard-deleted. Removal sets `removed_at`, clears the phone and dietary needs, and keeps the name (see [section 9](#9-data-lifecycle-and-privacy)). |
| **DietaryNeed** | One restriction on a person. Applies to every dinner they attend. | Saved by replacing the person's whole set. |
| **Dinner** | One evening. | Always created `confirmed`, with a date. |
| **Invitation** | "This person is on this dinner's guest list." One per `(dinner, person)`. | Holds the reply (`rsvp`) and the one-dinner link version. Members get one for every new dinner, and new members get one for every dinner that isn't past. |
| **Attendee** | **One row per seat wanted.** The invitee's own seat, or a named plus-one. | Exactly one of `person_id` / `plus_one_name` is set. Plus-ones are not `people` and have no link. |

### Planned objects (tables exist, no routes yet)

```mermaid
erDiagram
    seasons ||--o{ season_hosts : "rotation"
    people ||--o{ season_hosts : "takes a turn"
    seasons |o--o{ dinners : "contains"

    dinners ||--o{ poll_options : "candidate dates"
    poll_options ||--o{ poll_votes : "votes"
    people ||--o{ poll_votes : "casts"

    dinners ||--o{ courses : "menu"
    courses ||--o{ slots : "places for dishes"
    people |o--o{ slots : "assigned to"
    slots |o--o| dishes : "claimed by"
    dinners ||--o{ dishes : "menu items"
    people ||--o{ dishes : "bringing"
    recipes |o--o{ dishes : "uses"
    people |o--o{ recipes : "saved by"
    dishes ||--o{ dish_tags : "tags"

    dinners ||--o{ announcements : "host messages"
    people ||--o{ announcements : "written by"
    dinners |o--o{ notices : "about"
    people ||--o{ notices : "shown to"
```

Notes that explain the design:

- `dishes.slot_id` is `UNIQUE`, so two people claiming one slot at once is settled by the database. A null `slot_id` is a
  free-form item ("a bottle of wine").
- `poll_votes` uses the same `yes / maybe / no` values as RSVPs.
- `notices` and `announcements` are the app's outbound messaging. Text is one-way, and the host sends it from their own
  phone via `sms:` links, because there is no SMS provider.
- `group_settings.default_courses` already seeds Starter, Main (host), Sides ×2, Dessert, Drinks ×2.

---

## 3. Dinner lifecycle

```mermaid
stateDiagram-v2
    direction LR
    [*] --> confirmed: create dinner
    confirmed --> cancelled: cancel
    cancelled --> confirmed: restore

    state "planning and polling" as reserved
    reserved --> confirmed: poll confirm (planned)
```

- `POST /new` creates a **`confirmed`** dinner and, in one transaction, invites every current member, marks the host `yes`,
  and gives the host a seat.
- Only `confirmed ⇄ cancelled` is reachable. `planning` and `polling` are in the schema's `CHECK` constraint for the
  planned date poll, but no route produces them. The schema forbids `confirmed` without a `starts_at`.
- A cancelled dinner keeps its replies and can be restored. It stops accepting RSVPs, and calendar export returns 404.
- **"Past"** is derived, never stored: a dinner is past once its local day (in the group's time zone) is over. Past
  dinners are read-only to everyone except organizers.

---

## 4. Identity: links, not accounts

Nobody signs in. A **link is the only credential.** Links are derived with HMAC-SHA256 from `LINK_SECRET`, not stored, so
a link can be shown again later.

```
token = {publicId}.{version}.{signature}
signature = base64url( HMAC-SHA256( LINK_SECRET, "{kind}.{publicId}.{version}" ) )
```

| | Personal link | One-dinner link |
| --- | --- | --- |
| URL | `/k/{token}` | `/i/{token}` |
| Who | Members only | Members and guests |
| Cookie | `dc` | `dc_{dinnerPublicId}` (one per dinner) |
| Reach | Everything the member may do | One dinner, **never** the member's wider powers |
| `publicId` is | `Person.public_id` | `Invitation.public_id` |
| `version` is | `Person.link_version` | `{Person.link_version}-{Invitation.link_version}` |
| Lifetime | The link never expires. The cookie is ~400 days and is re-issued on every visit, so it slides. | Expires 7 days after the dinner's **start time** (not the end of its day). The cookie is capped to match. A dinner with no date never expires. |

Over HTTPS, cookie names get a `__Host-` prefix. All cookies are `HttpOnly; SameSite=Lax; Path=/`.

### What revokes what

| Action | Personal link | Member's one-dinner links | One guest link |
| --- | --- | --- | --- |
| Members → *Replace link* (`Person.link_version` +1) | dies | **die** (token includes the person's version) | n/a |
| Send invite → *Replace link* (`Invitation.link_version` +1) | unaffected | that one dies | that one dies |
| Remove member (`removed_at`, version +1) | dies | die | n/a |
| Remove guest from dinner | n/a | n/a | dies |
| 7 days after the dinner's start time | unaffected | die | die |
| Change `LINK_SECRET` | **all die** | **all die** | **all die** |

### Opening a link

Opening someone else's link silently would let anyone with a link swap a browser onto that identity, and link-preview
bots fetch URLs. So `GET` never changes an existing identity:

```mermaid
sequenceDiagram
    participant B as Browser
    participant W as Worker
    participant D as D1

    B->>W: GET /k/token
    W->>D: find active member by public id
    W->>W: recompute HMAC and compare in constant time
    alt token invalid, revoked or person removed
        W-->>B: 404 neutral page
    else browser already knows a different person
        W-->>B: 200 "Continue as Bo?" (nothing changed)
        B->>W: POST /k/token (a human clicked)
        W-->>B: 303 to / and Set-Cookie dc
    else browser knows nobody or the same person
        W-->>B: 303 to / and Set-Cookie dc
    end
```

`/i/{token}` works the same way, redirects to `/d/{dinnerPublicId}`, and also checks the 7-day expiry.

### Which identity wins

`loadActor` runs on every request. A one-dinner cookie sits **on top of** the personal one, but only on that dinner's
pages and only if it names a *different* person.

| Request | Personal cookie | Dinner cookie for this dinner | Acting as |
| --- | --- | --- | --- |
| `/members` | valid | n/a | the member (`scope: full`) |
| `/d/abc…` | valid | none | the member (`scope: full`) |
| `/d/abc…` | valid (Ana) | valid (Bo) | **Bo**, `scope: dinner` limited to this dinner |
| `/d/abc…` | none | valid (Cy, a guest) | Cy, `scope: dinner` |
| anything | none or invalid | none or invalid | nobody → neutral 404 |

*Not you?* on a dinner page drops only the identity shown. Forgetting the one-dinner identity reveals the personal one.

---

## 5. Request pipeline

Every request that reaches the Worker passes the same four middlewares, in this order (`src/index.tsx`):
`securityHeaders`, `requireConfig`, `sameOriginPosts`, `loadActor`. Then a handler checks permission.

```mermaid
flowchart TD
    req["Request"] --> cfg{"requireConfig:<br/>LINK_SECRET and<br/>PUBLIC_BASE_URL valid?"}
    cfg -- no --> x503["503 'Not set up yet' page<br/>(says which setting to fix)"]
    cfg -- yes --> post{"POST?"}
    post -- yes --> origin{"Origin host matches<br/>request or PUBLIC_BASE_URL?"}
    origin -- no --> x403["403 Cross-site request blocked<br/>(plain text)"]
    origin -- yes --> actor
    post -- no --> actor["loadActor:<br/>personal cookie, then dinner cookie<br/>→ actor or null"]
    actor --> handler["Route handler"]
    handler --> perm{"can(actor, action, dinner)?"}
    perm -- no --> neutral["404 neutral page<br/>(same for every URL)"]
    perm -- yes --> valid{"Form valid and<br/>rules satisfied?"}
    valid -- no --> problem["400 / 403 / 404 / 409<br/>'Something needs fixing'"]
    valid -- yes --> ok["200 HTML page<br/>or write + 303 redirect"]
    x403 --> hdr
    x503 --> hdr
    neutral --> hdr
    problem --> hdr
    ok --> hdr["securityHeaders added to every response:<br/>no-store, same-origin referrer, noindex,<br/>nosniff, strict CSP"]
```

**The neutral 404 is deliberate.** Unknown dinner, missing identity, missing permission, expired link, and `/setup` after
setup all return the *identical* page, so a stranger or a link preview learns nothing. Treat a `404` as "not found
*or* not allowed". Distinct `400/403/404/409` pages appear only once the caller is a known, legitimate person and the
problem is something they can fix. The one exception is `/setup`, which answers anonymous callers with `400` (bad
form), `403` (wrong secret) or `503` (locked) until the group exists. Separately, *any* request answers `503` while the
Worker is misconfigured (see gotcha 14).

Two helpers keep handlers short:

- `loadDinner(c, publicId, action)` (`src/routes/load.ts`) loads the dinner and settings, computes `past`, runs `can()`,
  and returns `null` (→ neutral 404) if anything fails.
- `problem(c, message, back, status)` renders the "Something needs fixing" page.

---

## 6. Permissions

All checks go through `can(actor, action, dinner?)` in `src/auth/permissions.ts`. The actor carries a `scope`: `full`
(personal link) or `dinner` (one-dinner link).

```mermaid
flowchart TD
    entry["can(actor, action, dinner?)"] --> has{"actor?"}
    has -- no --> deny["deny"]
    has -- yes --> needs{"action is about a dinner<br/>but none given?"}
    needs -- yes --> deny
    needs -- no --> scope{"one-dinner link?"}

    scope -- yes --> same{"same dinner?"}
    same -- no --> deny
    same -- yes --> pastL{"dinner past?"}
    pastL -- yes --> viewOnly["only dinner.view"]
    pastL -- no --> oneDinner["view, rsvp.own, poll.vote, dish.own,<br/>profile.own for guests only"]

    scope -- no --> member{"member?"}
    member -- no --> deny
    member -- yes --> org{"organizer?"}
    org -- yes --> allowAll["allow everything,<br/>even on past dinners"]
    org -- no --> pastF{"dinner past?"}
    pastF -- yes --> viewOnly
    pastF -- no --> host{"host of this dinner?"}
    host -- yes --> hostSet["member actions plus edit, announce,<br/>menu and dish management"]
    host -- no --> memberSet["view, rsvp.own, poll.vote, dish.own,<br/>profile.own, dinner.create"]
```

### What each role can do today

Only actions that have routes are listed. "Past" columns apply to dinners whose day is over.

| Action (`x-permission`) | Member | Host of that dinner | Organizer | One-dinner link | Past dinner |
| --- | :-: | :-: | :-: | :-: | --- |
| `dinner.view` | ✓ | ✓ | ✓ | this dinner | allowed for all |
| `dinner.create` | ✓ | ✓ | ✓ | ✗ | n/a |
| `dinner.chooseHost` (pick someone else as host) | ✗ | ✗ | ✓ | ✗ | n/a |
| `dinner.edit` (edit, cancel, restore) | ✗ | ✓ | ✓ | ✗ | organizer only |
| `announce` (Send invite, guests, link replacement) | ✗ | ✓ | ✓ | ✗ | organizer only |
| `rsvp.own` (reply, plus-ones) | ✓ | ✓ | ✓ | ✓ | organizer only |
| `profile.own` | ✓ | ✓ | ✓ | guests only, via `/d/{id}/diet` | organizer only |
| `members.manage` | ✗ | ✗ | ✓ | ✗ | n/a |

Two checks live outside `can()`:

- `/profile` also requires `scope: full`, so one-dinner links never edit a profile (hosts can see those links).
- `/members/*` has its own gate: strangers get the neutral 404, signed-in non-organizers get a `403` page.

> **Differs from the PRD.** The PRD says only hosts and organizers create dinners. The code lets **any member** create
> one and become its host. Only organizers may pick someone else. This is called out in `permissions.ts`.

Defined in `permissions.ts` but with no route yet: `poll.vote`, `poll.confirm`, `menu.edit`, `dish.own`, `dish.assign`,
`dish.any`, `seasons.manage`.

---

## 7. Seats and the waitlist

**The waitlist is never stored.** Each `attendees` row is one seat wanted. To decide who is seated, sort rows by
`(queued_at, people before plus-ones, id)` and take the first `capacity`. Everyone after that is waitlisted
(`src/domain/seats.ts`). Changing capacity or someone leaving just moves the cut; nothing is rewritten.

A row counts only while its invitation's reply is `yes` and the person isn't removed (`listAttendees`).

| Event | What happens to `attendees` |
| --- | --- |
| Dinner created | Host gets a seat (`queued_at` = now). |
| Reply **yes** with no seat yet (first reply, or coming back after maybe/no) | Insert own seat at `queued_at` = now, which is the **end** of the line. Any plus-ones kept from before are requeued to the same moment, right behind the person. |
| Reply **yes** again | Keeps the existing seat and its place in line. |
| Reply **maybe / no** | Own seat deleted. Plus-ones stay in the table but are hidden, because the reply is no longer yes. |
| Add plus-one | Only if the reply is yes and the person has fewer than 10. Queues at the time of adding, so it can land on the waitlist. |
| Edit plus-one | Updated in place, so the place in line is kept. |
| Lower capacity below seated count | Confirmation page first ("Move N to the waitlist?"), then the cut simply moves. |
| Remove guest / member | Guest's seats deleted. Member's plus-one `diet` blanked, rows left but hidden. |

The host is always counted as coming: their reply can only be `yes`.

---

## 8. Route reference

Every route in `src/routes/*`. **Reads** (`GET`) return HTML. **Writes** (`POST`) take form bodies and normally redirect
(`303`). Exceptions are noted per route: a `200` confirmation page, `POST /forget` (a `404` neutral page), and the 4xx
"Something needs fixing" pages.
"Anyone" means the route does not need identity; the identity checks happen on the link token instead.

### Access

| Method | Path | Who | What it does |
| --- | --- | --- | --- |
| GET | `/setup` | anyone, until the group exists | Setup form. 503 if `SETUP_SECRET` is under 32 characters. |
| POST | `/setup` | anyone with `SETUP_SECRET` | Creates the group and first organizer, signs the browser in. |
| GET | `/k/{token}` | valid personal link | Signs in, or asks "Continue as…?" if the browser knows someone else. |
| POST | `/k/{token}` | valid personal link | Confirms the switch. |
| GET | `/i/{token}` | valid one-dinner link | Same as `/k/`, scoped to one dinner. |
| POST | `/i/{token}` | valid one-dinner link | Confirms the switch. |
| POST | `/forget` | anyone | Clears the personal cookie and shows the neutral page with status **404** (not a redirect). |
| POST | `/d/{id}/forget` | anyone | Drops the identity shown on a dinner page. |

### Dinners

| Method | Path | Permission | What it does |
| --- | --- | --- | --- |
| GET | `/` | any signed-in member | Upcoming dinners (not past, cancelled marked). |
| GET | `/new` | `dinner.create` | New dinner form. Organizers get a host picker. |
| POST | `/new` | `dinner.create` | Creates a confirmed dinner, invites all members, seats the host. |
| GET | `/d/{id}` | `dinner.view` | The dinner page: details, RSVP panel, who's coming, dietary summary. |
| GET | `/d/{id}/edit` | `dinner.edit` | Edit form. |
| POST | `/d/{id}/edit` | `dinner.edit` | Saves changes. If capacity drops below the seated count, shows a confirmation first. |
| POST | `/d/{id}/cancel` | `dinner.edit` | `confirmed` → `cancelled`. |
| POST | `/d/{id}/restore` | `dinner.edit` | `cancelled` → `confirmed`. |

### RSVP

| Method | Path | Permission | What it does |
| --- | --- | --- | --- |
| POST | `/d/{id}/rsvp` | `rsvp.own` | Reply yes / maybe / no. Needs a confirmed dinner with replies open (else `409`). The same `409` applies to all three plus-one routes below. |
| POST | `/d/{id}/plus-ones` | `rsvp.own`, members only | Add a plus-one (max 10, reply must be yes). |
| POST | `/d/{id}/plus-ones/{attendee}/edit` | `rsvp.own` | Rename a plus-one or change their needs. |
| POST | `/d/{id}/plus-ones/{attendee}/remove` | `rsvp.own` | Remove a plus-one. |

### Invitations and guests

| Method | Path | Permission | What it does |
| --- | --- | --- | --- |
| GET | `/d/{id}/send` | `announce` | Group message, a one-dinner link per invitee, add-guest form. **Exposes working links and phone numbers.** |
| POST | `/d/{id}/guests` | `announce` | Adds a guest (a `person` of kind `guest` plus an invitation). |
| POST | `/d/{id}/guests/{invitation}/remove` | `announce` | Removes a guest: clears their phone, deletes their dietary needs and seat, and ends their link. The name is kept. |
| POST | `/d/{id}/invitations/{invitation}/reissue` | `announce` | Replaces one person's one-dinner link. |

### Profile and dietary needs

| Method | Path | Permission | What it does |
| --- | --- | --- | --- |
| GET | `/profile` | `profile.own`, personal link only | Name, phone, text opt-out, dietary needs. |
| POST | `/profile` | `profile.own`, personal link only | Saves them; needs are replaced wholesale. |
| GET | `/d/{id}/diet` | `profile.own` | Dietary needs form, for guests who have no profile. |
| POST | `/d/{id}/diet` | `profile.own` | Saves needs only. |

### Calendar

| Method | Path | Permission | What it does |
| --- | --- | --- | --- |
| GET | `/d/{id}/calendar.ics` | `dinner.view` | iCalendar file. Only for confirmed, dated dinners. |

### Members (organizer only)

| Method | Path | Permission | What it does |
| --- | --- | --- | --- |
| GET | `/members` | `members.manage` | Everyone with phone and personal link. **Exposes working links for the whole group.** |
| POST | `/members` | `members.manage` | Adds a member and invites them to every dinner that isn't past. |
| POST | `/members/{id}/reissue` | `members.manage` | Replaces a personal link. Also ends that person's one-dinner links. |
| POST | `/members/{id}/organizer` | `members.manage` | Grants or removes organizer. Refuses to leave none. |
| POST | `/members/{id}/remove` | `members.manage` | Soft-removes a member. Refuses to remove the last organizer. |

Plus `GET /styles.css` and `GET /app.js` from `public/`.

---

## 9. Data lifecycle and privacy

**Removal never deletes the row.** It keeps the name so past dinners read correctly, and clears the phone number and
dietary needs. It does **not** erase everything: a removed member's plus-ones keep their *names* in `attendees`
(hidden from every page, but still in the database).

| | Removing a **member** | Removing a **guest** |
| --- | --- | --- |
| `removed_at` set | ✓ | ✓ |
| Phone cleared | ✓ | ✓ |
| `link_version` bumped (links die) | ✓ | ✓ |
| `is_organizer` cleared | ✓ | n/a |
| Dietary needs deleted | ✓ | ✓ |
| Their plus-ones' needs blanked | ✓ | n/a |
| Their plus-ones' **names** | **kept** (hidden) | n/a |
| Their seat deleted | no (hidden by the `removed_at` filter) | ✓ |
| Invitations kept | ✓ | ✓ |
| Still counted in lists and headcounts | no | no |

Who sees what:

- **Phone numbers** appear on the organizer's Members page and inside the `sms:` links on a host's Send invite page.
- **Dietary needs** are shown **by name to members** (people on the waitlist included, marked "(waitlist)") and as an
  **anonymous summary to guests** ("vegan (2 people)"). Only the guest view is limited to people holding a seat. Which
  view you get depends on the person's `kind`, so a member on a one-dinner link still sees names.
- **Names and replies** are not hidden from guests: the "Who's coming" lists (coming, waitlist, maybe, not coming, no
  reply) show every invitee's name to everyone who can open the dinner page.
- **Guests** cannot add plus-ones and cannot edit a profile. They can set their own needs on `/d/{id}/diet`.
- **Names** among current members are unique ignoring case (a partial unique index), so nobody can pass as someone else.

Time: dates are stored as UTC milliseconds. Forms use local `datetime-local` text, converted in the group's time zone
(`src/domain/time.ts`). The calendar gives every dinner a 3-hour block because dinners have no end time.

---

## 10. Built vs. planned

| Area | PRD | State | Where it stops |
| --- | --- | --- | --- |
| Personal and one-dinner links | v1 | **Built** | Link is texted by the organizer manually. The app sends nothing. |
| Fixed-date dinners, edit, cancel | v1 | **Built** | |
| RSVP, plus-ones, capacity, waitlist | v1 | **Built** | The page lists who is coming, waiting, maybe, no and not yet replied, but there are no nudge texts. |
| Dietary needs | v1 | **Built** | Not yet checked against dishes. |
| Calendar export | v1 | **Built** | A snapshot: later changes aren't pushed to calendars. |
| Availability poll | v1 | Planned | Tables `poll_options`, `poll_votes`. Status `polling` unreachable. |
| Seasons and host rotation | v1 | Planned | Tables `seasons`, `season_hosts`; `dinners.season_id` always null. |
| Menu, courses, dishes, tags | v1 | Planned | Tables `courses`, `slots`, `dishes`, `dish_tags`. |
| Recipe library | v1 | Planned | Table `recipes`. |
| Announcements and reminders | v1 | Planned | Table `announcements`. Texts would go out via `sms:` links. |
| Change notices | v1 | Planned | Table `notices`. `TODO(milestone 5)` in `src/routes/dinners.tsx` marks where. |
| History view | v1 | Planned | Past dinners are viewable by link, but there is no browse page. |

---

## 11. Gotchas

Things that are easy to trip over, so they are written down.

1. **`404` means "not found *or* not allowed".** Don't read meaning into it. Tests assert the page is byte-identical.
2. **Every POST needs an `Origin` header** whose host matches. Scripts and `curl` must send one, or get `403`.
3. **One-dinner links expire 7 days after the dinner's start time, and *Replace link* does not extend that.** It only
   revokes the old link; the new one has the same expiry. Once that moment passes no link works, guests have no other
   way in, and only an organizer can still open Send invite (hosts lose `announce` on past dinners). An organizer moving
   the dinner's date is what revives them.
4. **A member's one-dinner link dies when the member's personal link is replaced**, because the token embeds
   `Person.link_version`.
5. **Plus-ones are not people.** They have no link, no profile, and their needs live in `attendees.diet` (JSON).
6. **Some mutations quietly do nothing** and still redirect: cancelling a dinner that isn't confirmed, editing or
   removing a plus-one id that isn't yours, replacing a link for an unknown invitation, or replacing a personal link
   for an unknown, removed or guest id (`/members/{id}/reissue`; `organizer` and `remove` return a `404` page instead).
   This is safe (every query is scoped to the caller's own rows) but won't tell you it did nothing.
7. **Past dates:** `/new` rejects them for everyone. `/d/{id}/edit` allows them only for organizers, so a host can't
   lock themself out by typing a past date but an organizer can correct history.
8. **Creating a dinner ignores `rsvpClosed`.** Replies always start open. Close them from the edit form.
9. **Races are settled by the database**, not by locks: `group_settings.id = 1` (one setup wins), `UNIQUE (invitation_id,
   person_id)`, the member-name index, and (planned) `dishes.slot_id UNIQUE`. `db.batch` makes multi-step writes atomic.
10. **Editing or cancelling sends nothing yet.** People who already said yes are not told. See the `TODO(milestone 5)`
    markers.
11. **`/members` and Send invite are credential pages.** They render working links. Don't log, screenshot, or
    cache them; `observability` is off in `wrangler.jsonc` for the same reason (`/k` and `/i` URLs carry tokens).
12. **Removing a member who is hosting leaves their dinners without a usable host.** `removeMember` has no host check, so
    `dinners.host_id` keeps pointing at the removed person. They can no longer act, so only organizers can edit the
    dinner or open Send invite, and the host's own seat drops out of the headcount (seats of removed people are
    filtered). *From reading the code; not exercised in a test.* Reassign or cancel their dinners first.
13. **"Not you?" does not always forget the identity shown.** On dinner pages it posts to `/d/{id}/forget` and drops
    only the identity shown. The error page and the "Continue as…?" page pass no such path, so there the button posts to
    `/forget`, which clears **only the personal cookie**. A guest on a one-dinner link who clicks it from, say, a
    "replies are closed" page stays identified.
14. **A misconfigured Worker answers every request with a `503` "Not set up yet" page** (`src/routes/config.tsx`), which
    lists what to fix and logs the same message. It checks that `LINK_SECRET` is at least 32 characters and that
    `PUBLIC_BASE_URL` is an `http(s)` address with no path, query or fragment. `SETUP_SECRET` is deliberately not
    part of this check: only `/setup` uses it, and that page explains itself. (By default Cloudflare serves matching
    static files from `public/` without running the Worker, so they would not see this page.)
