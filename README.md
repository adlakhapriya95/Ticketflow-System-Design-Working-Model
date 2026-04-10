# TicketFlow — Backend Setup

## Folder structure

```
ticketflow/
├── data/                   ← your pseudo-database (JSON files)
│   ├── venues.json         ← static, seeded once
│   ├── events.json         ← static, seeded once
│   ├── users.json          ← grows as new users register
│   ├── bookings.json       ← grows as bookings are confirmed
│   └── seat_holds.json     ← ephemeral, managed by server in memory
│
├── backend/
│   ├── server.js           ← Express API — all routes live here
│   └── package.json
│
└── frontend/
    └── index.html          ← your existing HTML prototype
```

## Running locally

```bash
cd ticketflow/backend
npm install
npm run dev        # uses nodemon — auto-restarts on file changes
```

Your API is now live at `http://localhost:3000`.

In your frontend HTML, add this at the top of the `<script>` block:

```js
const API_BASE = 'http://localhost:3000';
```

Then replace your mock functions with real fetch calls:

```js
// Example: login
const res  = await fetch(`${API_BASE}/auth/login`, {
  method:  'POST',
  headers: { 'Content-Type': 'application/json' },
  body:    JSON.stringify({ email, password })
});
const data = await res.json();
// data.token  → store this in localStorage
// data.user   → { id, name, email }
```

## What each JSON file does

| File | SQL equivalent | Grows at runtime? |
|---|---|---|
| `venues.json` | `venues` table | No — static seed |
| `events.json` | `events` table | No — static seed |
| `users.json` | `users` table | Yes — new user on register |
| `bookings.json` | `bookings` + `booking_seats` tables | Yes — new row on confirm |
| `seat_holds.json` | Redis key-value store | Yes — holds added/expired constantly |

## Migrating to PostgreSQL (production)

Every place in `server.js` that calls `readJSON()` or `writeJSON()` maps to a SQL query.
The comments in server.js show the exact SQL for each route.

Steps:
1. Run the schema from `schema.sql` against your PostgreSQL instance
2. Run the seed inserts from `seed.sql`
3. Replace `readJSON` / `writeJSON` calls with `pg.query()` using the commented SQL
4. Replace `seat_holds.json` logic with `ioredis` SET/GET/DEL with TTL
5. Change `JWT_SECRET` to an environment variable

The route handlers, request shapes, and response shapes don't change — your
frontend never knows the difference.

## Test credentials

| Email | Password |
|---|---|
| alex@example.com | password123 |
| maria@example.com | password123 |
| james@example.com | password123 |
