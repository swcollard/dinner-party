import { describe, expect, it } from "vitest";
import app from "../src/index";
import { configProblems } from "../src/routes/config";
import { BASE, bindings } from "./helpers";

const good = { LINK_SECRET: "x".repeat(32), PUBLIC_BASE_URL: "https://dinner.test" };

describe("configuration", () => {
  it("accepts a long secret and a bare address", () => {
    expect(configProblems(good)).toEqual([]);
    expect(configProblems({ ...good, PUBLIC_BASE_URL: "http://localhost:8787/" })).toEqual([]);
  });
  it("names each missing or invalid setting", () => {
    expect(configProblems({})).toHaveLength(2);
    expect(configProblems({ ...good, LINK_SECRET: "short" })[0]).toContain("LINK_SECRET");
    for (const url of ["dinner.test", "ftp://dinner.test", "https://dinner.test/app", "https://dinner.test/?a=1", ""]) {
      expect(configProblems({ ...good, PUBLIC_BASE_URL: url })[0]).toContain("PUBLIC_BASE_URL");
    }
  });
  it("answers every page with a 503 that names the setting and leaks no values", async () => {
    const env = { ...bindings, LINK_SECRET: "too-short-secret", PUBLIC_BASE_URL: undefined };
    for (const path of ["/", "/setup", "/k/anything", "/d/anything"]) {
      const response = await app.request(`${BASE}${path}`, {}, env);
      expect(response.status).toBe(503);
      const body = await response.text();
      expect(body).toContain("LINK_SECRET must be");
      expect(body).toContain("PUBLIC_BASE_URL must be");
      expect(body).not.toContain("too-short-secret");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    const posted = await app.request(`${BASE}/setup`, { method: "POST", headers: { Origin: BASE } }, env);
    expect(posted.status).toBe(503);
  });
});
