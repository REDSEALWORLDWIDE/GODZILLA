# MODS setup (one-time, ~10 minutes)

GitHub Pages only hosts static files, so uploads, IP logging, bans and the admin login run on a
small free **Cloudflare Worker** (`/worker`). The pages (`mods.html`, `admin/`) stay on GitHub Pages.

## 1. Deploy the backend
You need a free Cloudflare account (R2 file storage asks for a card on file, but the free tier is 10 GB).

```bash
cd worker
npm install -g wrangler        # or prefix every command below with: npx
wrangler login

wrangler d1 create godzilla-mods                      # prints a database_id -> paste into wrangler.toml
wrangler r2 bucket create godzilla-mods-files
wrangler d1 execute godzilla-mods --remote --file=schema.sql
```

## 2. Set the admin login (as secrets — NEVER in the repo, it is public)
```bash
wrangler secret put ADMIN_USER        # type: Administrator
wrangler secret put ADMIN_PASS        # type your password
wrangler secret put SESSION_SECRET    # paste a random string:  openssl rand -hex 32
```

## 3. Deploy and connect the site
```bash
wrangler deploy
```
It prints a URL like `https://godzilla-mods.<you>.workers.dev`. Put it in **`mods-config.js`**
(root of the site), then commit and push. Done: `yourdomain.com/mods.html` and `yourdomain.com/admin`.

If your site's domain is not `xbox360godzilla.com`, change `ALLOWED_ORIGIN` in `worker/wrangler.toml`.

## How it behaves
- Every upload starts as **pending**. It is listed publicly but its button says "Waiting for approval.";
  the server refuses the download until you approve it (hiding the button is not the protection).
- **Denied** mods disappear from the public list. **Delete** removes the files too.
- The admin panel shows each uploader's IP. **BAN IP** blocks that IP from uploading and logging in,
  and auto-denies its pending mods. Banned IPs can still browse.
- Limits: 40 MB per mod file, 5 MB image, 5 uploads/hour and 10 pending per IP (change in `wrangler.toml` / `src/index.js`).
- Admin login: 5 wrong tries locks that IP out for 30 minutes. Sessions last 2 hours.
- Creator names are free text (no accounts), so anyone could type someone else's name. Check names when approving.
