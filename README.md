# The Notebook

A shared, real-time chat page where signed-in users exchange notes on one common "notebook".

- Live notes over WebSockets, with an online list and typing indicator
- Notes persist to `data/notes.json` with no automatic history limit; they stay until an admin deletes them.
- Enter to send a note, Shift+Enter for a new line; URLs become links. Admins can optionally enable compact
  link previews for their own account in the browser’s account menu (off by default).
- File sharing up to 50 MB per file — use the paperclip, drag files onto the notebook, or paste them.
  Images (PNG, JPEG, GIF, WebP, AVIF) show an inline preview; other files download. Files are stored in
  `data/uploads/`, only signed-in users can fetch them, and they're deleted when an admin deletes their note.
- Optional desktop notifications for new notes from others while the tab is in the background — click
  **Alerts** in the sidebar to turn them on (requires HTTPS or `localhost`)

## Accounts

There is no self-signup — **only admins can create accounts**.

- On first start (when `data/users.json` doesn't exist) the server creates an `admin` account and prints a
  temporary password to the console. Set `ADMIN_USERNAME` / `ADMIN_PASSWORD` to choose them yourself.
- Admins open **Manage users** in the sidebar to create users (Member or Admin), reset passwords,
  change roles, disable/enable or delete accounts. Deleted users' notes stay in the notebook.
- Admins can delete chat messages, including attached files, for everyone.
- New or reset accounts get a temporary password; the user must choose their own at first sign-in.
- Disabling, deleting or resetting a user signs them out everywhere immediately.
- Lost admin access? Stop the server, run `npm run create-admin -- <username>`, then start it again.

Passwords are hashed with scrypt; sessions are HttpOnly cookies valid for 30 days. Failed sign-ins are
throttled per IP. Set `COOKIE_SECURE=1` when serving over HTTPS (or behind a proxy that sets
`X-Forwarded-Proto: https`).

The API and WebSocket accept cross-origin requests from `https://notebook.soep.org` and
`https://notes.soep.org`.

## Run

```bash
npm install
npm start            # http://localhost:3000  (override with PORT=8080 npm start)
```

Data files (`data/users.json`, `data/sessions.json`, `data/notes.json`, `data/uploads/`) are created automatically.

Older versions automatically deleted notes beyond the most recent 500, including their attachments.
Removing that limit does not restore already-deleted history. To recover it, restore the missing notes
and attachments from a backup while the server is stopped, preserving newer notes as well.
Back up the data directory or Docker data volume regularly and monitor disk usage as history grows.

Behind a reverse proxy, raise its request body limit to allow 50 MB uploads (for nginx:
`client_max_body_size 50m;` — the default is 1 MB).

## Run with Docker

Build and start the container with Docker Compose:

```bash
docker compose up --build -d
docker compose logs -f notebook
```

Open <http://localhost:3000>. On first start, the server creates an admin account and prints its
temporary password in the container logs. Set `ADMIN_USERNAME` and `ADMIN_PASSWORD` in your
environment before starting to configure the initial account yourself. The data files are kept in
the `notebook-data` named volume across container rebuilds and restarts.

To stop the container, run `docker compose down`. The named volume is retained; use
`docker compose down -v` only if you also want to delete the stored users, sessions, notes and uploaded files.
When serving over HTTPS, set `COOKIE_SECURE=1`.
