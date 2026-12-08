# v1 plan: remaining milestones

What is left before Dinner Party v1 is done, in the order to build it. **This plan supersedes [`prd.md`](prd.md)**:
where they differ, follow the plan. The PRD was revised on Dec 1, 2026 to match the decisions below, and still
describes what the product should do. [`architecture.md`](architecture.md) describes how the code works today,
including what is built and what is planned.

Written Nov 30, 2026, after milestones 1–3 merged (PRs #2–#12). Revised Dec 8, 2026 to build on #13 (group invite
link and WhatsApp first).

Two links are easy to confuse. The **group link** is a dinner's own link (`/d/{id}`) posted in the group chat; it signs
in only someone who already has a session. The **group invite link** (`/j/{code}`, from #13) lets anyone holding it
join the group as a member.

## Status

| Milestone | Scope | State |
| --- | --- | --- |
| 1. Foundation | Workers + D1 scaffold, full v1 schema, layout, tests, CI | Done |
| 2. Identity | Setup, members, personal and one-dinner links, revocation, permissions, group invite link, WhatsApp first | Done (group invite link and WhatsApp in #13), except the real-phone check |
| 3. Dinner + RSVP | Create, edit, cancel, RSVP, plus-ones, guests, capacity, waitlist, dietary restrictions, calendar | Done |
| 4. Menu + recipes | Courses, slots, claims, assignments, free-form items, tags, warnings, recipe library | **Next** |
| 5. Sending + polls | Compose sheet, message templates, notices, date polls | Not started |
| 6. Seasons + history | Season generation, host rotation and swaps, past dinners, export, group settings | Not started |
| 7. Launch | Accessibility and speed pass, PRD decisions, pilot dinner | Not started |

Milestones 1–4 are enough for a pilot dinner if the host shares links by hand.

## Before starting milestone 4

1. **Real-phone check (blocks the design of milestone 5).** On the deployed site, check on iPhone and Android:
   - after opening a personal link once, the group link opens signed in, both from iMessage/Messages and from WhatsApp
   - "Text N people" opens Messages with every recipient and the message filled in
   - a WhatsApp button (`wa.me`) opens a chat with that person and the message filled in, and a link preview of the
     group invite link in WhatsApp adds nobody

   If the group link loses the sign-in, milestone 5 sends one-dinner links one by one by default instead.
2. **Commit `wrangler.jsonc`.** The first deploy wrote the new `database_id` into it and reformatted it with tabs. Keep the
   ID, and replace the comment saying there is no `database_id`.
3. ~~Leftover `dinner-club` strings in `docs/openapi.yaml`.~~ Fixed.
4. ~~Display name.~~ Decided: the app is called **Dinner Party** everywhere (the member link text message, the calendar
   `PRODID`, the misconfiguration log line, the PRD, `architecture.md` and `openapi.yaml`).

## Decisions already made

These came from planning and review. Don't reopen them without a reason.

- **Messages go out from the host's own phone.** No SMS provider. The app drafts text and opens `sms:` / WhatsApp / the
  share sheet. It can't know whether a message was delivered, so it records "host marked as sent". No automatic
  reminders in v1.
- **Links:** forwarded links work; the organizer can revoke them. A group link needs an existing session; one-dinner links
  expire 7 days after their dinner.
- **Group invite link (#13):** anyone holding it can join as a member and is invited to every upcoming dinner. A guest
  who joins becomes a member and keeps their RSVP, seat and dietary needs. It never expires and needs no approval; the
  organizer replaces it or turns it off, which is the only way to keep out someone it was forwarded to or a removed
  member.
- **WhatsApp first (#13):** each person can say they have WhatsApp (themselves, when joining, or set by an organizer).
  Messages to them offer WhatsApp first, with Text next to it.
- **Any member can create a dinner** and becomes its host. Only organizers choose someone else as host.
- **Dietary restrictions are visible by name to members**, and summarized without names, seated people only, for guests.
- **The waitlist is derived** from `(queued_at, people before plus-ones, id)`, never stored.
- **Warnings inform, never block** (allergens, duplicates).
- **One group, one time zone.** "Past" means the dinner's local day is over.
- **The app is called Dinner Party.**

## Milestone 4: menu, potluck and recipes

Goal: PRD Flow A. A member taps the link, says yes, taps "Dessert", types "Lemon tart" and saves in under 30 seconds,
and the host's page updates.

### Data

The tables already exist (`courses`, `slots`, `dishes`, `dish_tags`, `recipes`). Add migration `0004` (`0003` is #13's
`has_whatsapp` and `join_code`):

- Backfill a menu for existing dinners from `group_settings.default_courses` with SQLite's `json_each`. A course with
  `"host": true` gets its slots assigned to the host with `assignment_status = 'accepted'`.
- Give every new dinner its menu in the same `db.batch` as `createDinner`.
- Add `UNIQUE (dinner_id, position)` on courses and `UNIQUE (course_id, position)` on slots if reordering needs it.
- `dishes.slot_id` references `slots` with no `ON DELETE` action, and D1 enforces foreign keys. Deleting a course
  cascades to its slots, so deleting a course or slot that still has a dish fails. Every removal must first set
  `slot_id = NULL` on its dishes, in the same `db.batch`. That is also how a removed slot's dish becomes a free-form
  item. Test removing a filled slot and a course with filled slots.

### Rules

- **Claiming:** `dish.own` inserts a dish into an open slot. The `UNIQUE` on `dishes.slot_id` settles two people claiming at
  once; the loser sees "Just taken" with the other open slots. A slot assigned to someone else can't be claimed by others.
- **Assigning:** `dish.assign` sets `slots.assignee_id` and `assignment_status = 'proposed'`, and leaves an `assignment`
  notice for that person. Filling the slot accepts it; "Can't do it" clears the assignee and reopens the slot.
- **Free-form items:** a dish with `slot_id = NULL` ("a bottle of wine", "ice"). Anyone who can claim can add one.
- **Dropping:** people can edit or drop their own dish at any time. If the dinner is confirmed, dropping leaves a `drop`
  notice for the host. `dish.any` lets hosts and organizers edit or remove anyone's dish.
- **Menu shape:** `menu.edit` adds, renames, reorders and removes courses and changes slot counts. Removing a filled slot,
  or a course with filled slots, asks first and keeps the dishes as free-form items (see Data for the foreign key).
- **Gaps:** show unfilled slots by course ("No dessert yet"), and a count on the host's view.
- **Tags:** use the allergen list in `src/domain/diet.ts` as `contains:<allergen>`, plus `vegetarian`, `vegan` and
  `gluten free`. Shown as text, never color alone.
- **Allergy warnings** (`src/domain/allergens.ts`, pure): match each dish's `contains:` tags against the allergens of
  everyone coming, including plus-ones and waitlisted people. Name the people for members; for guests, use the
  anonymous style. Untagged dishes say "allergens not listed", never "safe". Free-text "Other" restrictions are shown
  but not matched.
- **Duplicates:** within a course, warn when names match after normalizing, or share a main word ("lemon tart", "apple
  tart"). Warn only.
- **Recipes:** a dish can have a link or pasted text. Saving one adds it to the group library (`recipes`). `/recipes`
  searches by name, for members only. When claiming, "Start from a saved recipe" fills in the form from `?recipe=<id>`,
  without JavaScript. A guest's recipe stays on their dish and joins the library.
- **Past dinners** stay read-only except to organizers (as today, via `can()`).

### Permissions

These are defined in `src/auth/permissions.ts` but have no routes yet: `dish.own`, `dish.assign`, `dish.any` and
`menu.edit` (host and organizer). Add a row for each to the permissions table test.

`can()` only knows the actor's role, not their RSVP, so it grants `dish.own` to every member and every one-dinner link.
The rule is narrower: only people **coming** (said yes, seated or waitlisted) may claim or add a dish. The claim and
free-form routes check that themselves, from the caller's own invitation, and show "Say yes first" with the RSVP
buttons otherwise. Hosts and organizers use `dish.any`, so they can still fix dishes for anyone. Editing or dropping a
dish you already have stays allowed after you change your RSVP, so nobody is stuck with a dish they can't remove. Test
a member who said no or maybe, and a one-dinner link that hasn't replied.

### Stacked PRs

| PR | Contents |
| --- | --- |
| 4a | Migration `0004` with backfill; menu created with each dinner; menu shown on the dinner page with gaps; host menu editing |
| 4b | Claim, edit and drop your own dish; free-form items; "Just taken"; host edits or removes any dish |
| 4c | Assign, accept, can't do it; `assignment` and `drop` notices shown on the dinner page |
| 4d | Tags; allergy and duplicate warnings |
| 4e | Recipe library, search, and reuse when claiming |

### Done when

- Flow A passes as a Playwright test at phone size, with no typing beyond the dish name, and works without JavaScript.
- Flow C's step 3 works: a nut-tagged dish warns about a confirmed guest with a nut allergy.
- Two simultaneous claims of one slot leave exactly one dish.
- `architecture.md` and `openapi.yaml` describe the new routes and tables.

## Milestone 5: sending and polls

### Compose sheet

Generalize `GET /d/{id}/send` (`src/routes/dinners.tsx`):

- **Audience:** everyone invited, confirmed only, or not replied. Opted-out members are left out of `sms:` recipients;
  a WhatsApp group post can't exclude anyone.
- **Templates:** invite, nudge, confirmed date, change, opening on the waitlist, day-before reminder (sent by hand), and
  dropped dish. Each is editable before sending. Keep templates and audiences separate from the way messages are sent, so
  an SMS provider can be added later.
- **Send by:** share sheet / WhatsApp with the group link, group `sms:`, or one by one with one-dinner links. Copy is
  always there. Pick the default from the phone check.
- **Record:** save to `announcements`; the host taps **Mark as sent** after returning.

### Notices

The table and kinds exist (`change`, `drop`, `opening`, `assignment`).

- Replace the two `TODO(milestone 5)` comments in `src/routes/dinners.tsx`. Editing date, time or place offers a drafted
  change alert to people who said yes, and the host chooses whether to send it. Cancelling does the same. Lowering
  capacity leaves notices for people moved to the waitlist.
- **Opening:** when someone drops and the next waitlisted person gets a seat, leave them an `opening` notice and offer
  the host a draft.
- Show undismissed notices on the home page and the dinner page, with Dismiss.

### Date polls (PRD 1.2, Flow B)

- New dinner offers **Fixed date** or **Poll for date** with 2–5 candidate date-times. A poll dinner has
  `status = 'polling'` and `starts_at = NULL`.
- `poll.vote`: yes, maybe or no per option, for anyone invited, one-dinner links included.
- **Best date:** most yes votes, then most maybes, then the earliest. Highlight it; show who hasn't voted.
- `poll.confirm`: sets `starts_at`, status `confirmed`, opens RSVPs, and drafts a "date confirmed" message. No deadline.
- Things that assume a date. Already right, so add tests rather than code: the calendar (`calendarEvent` returns
  nothing unless the dinner is confirmed with a date), `isPast(null)` (false), one-dinner link expiry
  (`invitationExpiresAt(null)` is null, so links for dinners without a date keep working), the home page sort (dinners
  without a date come last) and the dinner page ("Date to be decided"). Still to do: the edit form, which must not
  require or set a date for a polling dinner (the date comes only from `poll.confirm`), and `/new`, whose past-date
  check must cover every candidate date.

### Stacked PRs

5a compose sheet and announcements · 5b notices · 5c polls.

### Done when

Flows B and C (nudge and reminder steps) pass as Playwright tests. Opted-out members never appear in `sms:` recipients.

## Milestone 6: seasons, history and data

- **Group settings** (organizer): edit the group name, time zone and default course list. Without this,
  `default_courses` can't be changed.
- **Seasons** (`seasons.manage`, organizer): name, start and end date, cadence (monthly on the nth weekday, or every N
  weeks, at a set time), and host order from current members. Generating a season creates placeholder dinners with
  `status = 'planning'` and the host from the rotation. The host completes the details and confirms; inviting happens
  then. Test months with a fifth weekday and daylight-saving changes.
- **Whose turn:** the home page shows upcoming hosts. Work out "your turn is coming" when the page loads; there's no
  `turn` notice kind and no cron.
- **Host changes:** an organizer can reassign a dinner's host, and a host can hand it to another member. The new host is
  marked coming. Later placeholders are never reshuffled silently. This also covers the review note on #8 about fixing a
  wrong host pick.
- **History** (PRD 7.1–7.2): `/history` lists past dinners with host, who came, dishes, who cooked them and recipes,
  searchable by dish or recipe name.
- **Export:** a JSON download of dinners, dishes, recipes and attendance by name. No phone numbers, links or dietary
  details. Any member may download it.
- **Personal data deletion** is already done by removal (#10). Confirm that removal also scrubs any new personal fields
  added in milestones 4–6. Removal doesn't clear #13's `has_whatsapp` yet; clear it with the phone number.

Stacked PRs: 6a group settings · 6b seasons and rotation · 6c host changes · 6d history and export.

Done when Flow D passes as a Playwright test.

## Milestone 7: launch

- **Accessibility:** axe on every page, keyboard pass, and a screen-reader pass on Flow A, in light and dark modes.
- **Speed:** dinner page under 50 KB compressed and usable within 2 s on throttled Slow 4G.
- **PRD:** the decisions above were recorded in `docs/prd.md` on Dec 1, 2026, and all open questions but group size
  resolved. Record any later decisions, and settle group size before the pilot.
- **Deploy:** deploys are manual (`npx wrangler deploy`, with remote migrations first). Optionally add a deploy job
  using a scoped Cloudflare API token.
- **Pilot:** clear test data, run one real dinner fully in the app, then check the PRD's success metrics with the group.

## Known gaps to keep in mind

- Calendar entries don't update when a dinner changes (no `SEQUENCE`, no cancellation file).
- Some writes quietly do nothing for ids that aren't yours (architecture gotcha 6). Fine for safety, but consider a message.
- Creating a dinner ignores "close replies" (architecture gotcha 8).
- Only organizers can see and fix most mistakes; there's no undo beyond what each form offers.
- The group invite link is a standing credential: a removed member can rejoin with it until an organizer replaces it.
- People who join with the group invite link are invited to every upcoming dinner, so every upcoming host sees their
  phone number. The join form says so.

## Working conventions

- **Stacked PRs,** each layer small, with tests at every layer. GitHub's native stacks are enabled for the repo, and
  merging the top PR merges the stack.
- **CI** (`.github/workflows/ci.yml`) runs typecheck, unit tests, a real Worker startup check and browser tests. It doesn't
  deploy.
- **Locally:** `npm run typecheck`, `npm test`, `npm run e2e`. Browser tests use their own throwaway database.
- **Docs:** update `architecture.md` and `openapi.yaml` in the same PR as behaviour changes.
- **Migrations:** after merging one, run `npx wrangler d1 migrations apply DB --remote` before `npx wrangler deploy`.
- **Never log, screenshot or cache** `/members` or Send invite pages: they show working links.
