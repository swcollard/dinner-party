import type { MiddlewareHandler } from "hono";
import { MIN_SECRET_LENGTH } from "../auth/tokens";
import type { AppEnv, Bindings } from "../types";
import { Layout } from "../views/layout";

/** Settings every page needs. SETUP_SECRET isn't here: only /setup uses it, and it explains itself. */
export function configProblems(env: Partial<Bindings>): string[] {
  const problems: string[] = [];
  if ((env.LINK_SECRET?.length ?? 0) < MIN_SECRET_LENGTH) {
    problems.push(`LINK_SECRET must be at least ${MIN_SECRET_LENGTH} characters.`);
  }
  const base = env.PUBLIC_BASE_URL && URL.canParse(env.PUBLIC_BASE_URL) ? new URL(env.PUBLIC_BASE_URL) : null;
  if (!base || !["http:", "https:"].includes(base.protocol) || base.pathname !== "/" || base.search || base.hash) {
    problems.push("PUBLIC_BASE_URL must be the site's address, such as https://dinner-party.example.workers.dev.");
  }
  return problems;
}

/** Without these, every page would fail with a bare error, so say which setting needs fixing. */
export const requireConfig: MiddlewareHandler<AppEnv> = async (c, next) => {
  const problems = configProblems(c.env);
  if (problems.length === 0) return next();
  console.error(`Dinner Party is misconfigured: ${problems.join(" ")}`);
  return c.html(
    <Layout title="Not set up yet">
      <h1>Not set up yet</h1>
      <p>The site's settings need fixing before anyone can use it:</p>
      <ul>
        {problems.map((problem) => (
          <li>{problem}</li>
        ))}
      </ul>
      <p>
        Set secrets with <code>npx wrangler secret put</code>, and <code>PUBLIC_BASE_URL</code> under{" "}
        <code>vars</code> in <code>wrangler.jsonc</code>. Then reload this page.
      </p>
    </Layout>,
    503,
  );
};
