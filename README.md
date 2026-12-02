# dinner-party
Webapp for coordinating dinner party hosting with friends

## Running locally

Needs Node 22 or later.

1. `npm install`
2. Copy `.dev.vars.example` to `.dev.vars` and set both secrets with `openssl rand -hex 32`. Each must be
   at least 32 characters; setup stays locked until `SETUP_SECRET` is. If you already have a `.dev.vars`,
   check that both are long enough and that `PUBLIC_BASE_URL` is `http://localhost:8787`.
3. `npm run dev`, which also creates the local database
4. Open <http://localhost:8787/setup> and enter your `SETUP_SECRET` to become the first organizer

To try it as someone else, copy their link from Members into a private window.

### On a phone

On the same Wi-Fi, replacing the address with your computer's:

```sh
npm run dev -- --ip 0.0.0.0 --var PUBLIC_BASE_URL:http://192.168.1.20:8787
```

Copy and Share need HTTPS. With `cloudflared` installed, run these in two terminals
(the tunnel is public while it runs, which is why `SETUP_SECRET` must be long):

```sh
cloudflared tunnel --url http://localhost:8787
npm run dev -- --var PUBLIC_BASE_URL:https://<your-tunnel>.trycloudflare.com
```

## Deploying to Cloudflare

Run these once, with fresh secrets rather than your local ones:

```sh
npx wrangler login
npx wrangler deploy                              # also creates the dinner-party database
npx wrangler d1 migrations apply DB --remote
openssl rand -hex 32 | npx wrangler secret put LINK_SECRET
openssl rand -hex 32 | tee ~/dinner-party-setup-secret.txt | npx wrangler secret put SETUP_SECRET
```

The site's address is `PUBLIC_BASE_URL` under `vars` in `wrangler.jsonc`, so deploys keep it.

Then open `/setup`, enter the setup secret, and delete the saved copy. Until the secrets are set, pages
say which one is missing. Changing `LINK_SECRET` later revokes every link.

After merging changes, apply any new migrations first, then run `npx wrangler deploy`.

## Known limits

- Nothing on the web can tell whether someone has WhatsApp, so each person says so: on their profile, when they
  join with the group invite link, or an organizer ticks "Has WhatsApp" for them. Those people get a WhatsApp
  button first, with Text kept as a fallback.

- Anyone holding the group invite link can join, including someone it was forwarded to or a member who was
  removed. Replace or turn off the link on Members if that happens.

- One-dinner links (the ones on Send invite) stop working 7 days after their dinner. Members still have
  their personal links; guests would need a new invitation.

- Calendar entries are a snapshot. If a dinner moves or is cancelled, anything already added to a calendar
  stays as it was, so hosts should tell people to update it.

## Tests

```sh
npm test
npm run typecheck
npx playwright install chromium-headless-shell   # once
npm run e2e
```
