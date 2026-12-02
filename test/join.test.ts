import { describe, expect, it } from "vitest";
import { BASE, bindings, Browser, links, personId, seed } from "./helpers";

async function joinLink(organizer: Browser): Promise<string> {
  await organizer.post("/members/join-link", { on: "1" });
  const { body } = await organizer.get("/members");
  return new URL(/value="(https:\/\/dinner\.test\/j\/[^"]+)"/.exec(body)![1]!).pathname;
}

const join = { name: "Cy", phone: "512-555-0103", hasWhatsapp: "on" };

describe("group invite link", () => {
  it("is off until an organizer creates it, and only organizers can", async () => {
    const { sam, bo } = await seed();
    expect((await sam.get("/members")).body).toContain("Create group invite link");
    expect((await bo.post("/members/join-link", { on: "1" })).status).toBe(403);
    expect(await bindings.DB.prepare("SELECT join_code FROM group_settings").first("join_code")).toBeNull();
  });

  it("lets someone add themselves, invites them to upcoming dinners and remembers them", async () => {
    const { sam, dinner } = await seed();
    const path = await joinLink(sam);
    const cy = new Browser();
    const form = await cy.get(path);
    expect(form.status).toBe(200);
    expect(form.body).toContain("Join Supper");
    // Showing the form (as link previews do) adds nobody.
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM people WHERE name = 'Cy'").first("n")).toBe(0);

    const joined = await cy.post(path, join);
    expect(joined.status).toBe(200);
    expect(joined.body).toContain("You&#39;re in, Cy");
    expect(joined.body).toMatch(new RegExp(`value="${BASE}/k/`));
    expect((await cy.get(dinner)).body).toContain("You&#39;re Cy");
    // The personal link is shown once, not on a page anyone holding the phone can reopen.
    expect((await cy.get("/welcome")).status).toBe(404);

    const cyRow = await bindings.DB.prepare("SELECT kind, phone, has_whatsapp, is_organizer FROM people WHERE name = 'Cy'").first();
    expect(cyRow).toEqual({ kind: "member", phone: "+15125550103", has_whatsapp: 1, is_organizer: 0 });
    expect((await links(sam, "/members", "k")).length).toBe(4);
  });

  it("needs a name and phone, and refuses a name already in the group", async () => {
    const { sam } = await seed();
    const path = await joinLink(sam);
    expect((await new Browser().post(path, { ...join, phone: "123" })).status).toBe(400);
    const taken = await new Browser().post(path, { ...join, name: "bo" });
    expect(taken.status).toBe(409);
    expect(taken.body).toContain("ask an organizer to send your link again");
  });

  it("turns a guest into a member, keeping their RSVP instead of adding them twice", async () => {
    const { sam, ana, dinner } = await seed();
    await ana.post(`${dinner}/guests`, { name: "Cy", phone: "" });
    const cyLink = (await links(ana, `${dinner}/send`, "i"))[1]!;
    const cy = new Browser();
    await cy.get(cyLink);
    await cy.post(`${dinner}/rsvp`, { rsvp: "yes" });
    const path = await joinLink(sam);

    const form = await cy.get(path);
    expect(form.body).toContain("You&#39;re invited to a dinner as Cy");
    expect(form.body).toContain('value="Cy"');
    expect((await cy.post(path, { ...join, name: "Cy Young" })).status).toBe(200);

    const people = await bindings.DB.prepare("SELECT kind, name FROM people WHERE name LIKE 'Cy%'").all();
    expect(people.results).toEqual([{ kind: "member", name: "Cy Young" }]);
    const seats = await bindings.DB.prepare(
      "SELECT COUNT(*) AS n FROM attendees a JOIN people p ON p.id = a.person_id WHERE p.name = 'Cy Young'",
    ).first("n");
    expect(seats).toBe(1);
    // The one-dinner cookie is dropped; the personal one covers the dinner as a full member.
    expect([...cy.cookies.keys()].filter((name) => name.includes("dc_"))).toEqual([]);
    const page = (await cy.get(dinner)).body;
    expect(page).toContain("You&#39;re Cy Young");
    expect(page).toContain('href="/profile"');
  });

  it("sends someone holding a member's one-dinner link to a private window", async () => {
    const { sam, ana, dinner } = await seed();
    const [boInvite] = await links(ana, `${dinner}/send`, "i");
    const browser = new Browser();
    await browser.get(boInvite!);
    const path = await joinLink(sam);
    expect((await browser.get(path)).body).toContain("Bo&#39;s dinner invite");
    expect((await browser.post(path, join)).status).toBe(409);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM people WHERE name = 'Cy'").first("n")).toBe(0);
  });

  it("refuses to guess between several people's invites", async () => {
    const { sam, ana, dinner } = await seed();
    const tacos = (await ana.post("/new", {
      host: await personId("Ana"), title: "Taco night", startsAt: "2099-03-07T18:30", location: "", note: "", capacity: "",
    })).headers.get("Location")!;
    await ana.post(`${dinner}/guests`, { name: "Cy", phone: "" });
    await ana.post(`${tacos}/guests`, { name: "Di", phone: "" });
    const browser = new Browser();
    await browser.get((await links(ana, `${dinner}/send`, "i"))[1]!);
    await browser.get((await links(ana, `${tacos}/send`, "i"))[1]!);
    const path = await joinLink(sam);
    expect((await browser.get(path)).body).toContain("more than one person");
    expect((await browser.post(path, join)).status).toBe(409);
  });

  it("doesn't add someone this browser already knows", async () => {
    const { sam, bo } = await seed();
    const path = await joinLink(sam);
    expect((await bo.get(path)).body).toContain("already in Supper");
    expect((await bo.post(path, join)).status).toBe(409);
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM people WHERE name = 'Cy'").first("n")).toBe(0);
  });

  it("stops working when replaced or turned off", async () => {
    const { sam } = await seed();
    const first = await joinLink(sam);
    const second = await joinLink(sam);
    expect(second).not.toBe(first);
    expect((await new Browser().get(first)).status).toBe(404);
    expect((await new Browser().post(first, join)).status).toBe(404);
    expect((await new Browser().get(second)).status).toBe(200);
    await sam.post("/members/join-link", { on: "0" });
    expect((await new Browser().get(second)).status).toBe(404);
  });

  it("can't be guessed", async () => {
    await seed();
    expect((await new Browser().get(`/j/${"a".repeat(22)}`)).status).toBe(404);
    expect((await new Browser().get("/j/nope")).status).toBe(404);
  });

  it("needs a same-site POST to join", async () => {
    const { sam } = await seed();
    const path = await joinLink(sam);
    expect((await new Browser().post(path, join, "https://evil.test")).status).toBe(403);
  });
});

describe("WhatsApp", () => {
  it("is offered first for people who have it, with texting as a fallback", async () => {
    const { sam, dinner, ana } = await seed();
    const boId = (await bindings.DB.prepare("SELECT public_id FROM people WHERE name = 'Bo'").first<{ public_id: string }>())!.public_id;
    let page = (await sam.get("/members")).body;
    expect(page).not.toContain("https://wa.me/15125550102");

    await sam.post(`/members/${boId}/whatsapp`, { on: "1" });
    page = (await sam.get("/members")).body;
    expect(page).toContain("https://wa.me/15125550102?text=");
    expect(page.indexOf("https://wa.me/15125550102")).toBeLessThan(page.indexOf("sms:+15125550102"));

    const send = (await ana.get(`${dinner}/send`)).body;
    expect(send).toContain("https://wa.me/15125550102?text=");
    expect(send).toContain("sms:+15125550102");
  });

  it("can be set by members on their profile, and on guests", async () => {
    const { bo, ana, dinner } = await seed();
    await bo.post("/profile", { name: "Bo", phone: "512-555-0102", hasWhatsapp: "on" });
    expect(await bindings.DB.prepare("SELECT has_whatsapp FROM people WHERE name = 'Bo'").first("has_whatsapp")).toBe(1);
    await bo.post("/profile", { name: "Bo", phone: "512-555-0102" });
    expect(await bindings.DB.prepare("SELECT has_whatsapp FROM people WHERE name = 'Bo'").first("has_whatsapp")).toBe(0);

    await ana.post(`${dinner}/guests`, { name: "Di", phone: "512-555-0104", hasWhatsapp: "on" });
    expect((await ana.get(`${dinner}/send`)).body).toContain("https://wa.me/15125550104?text=");
  });
});
