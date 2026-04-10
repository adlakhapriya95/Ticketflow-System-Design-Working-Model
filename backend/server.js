/**
 * TicketFlow — Local Dev Backend
 * --------------------------------
 * Reads from /data/*.json files (your pseudo-database).
 * Writes new users, bookings back to those same files.
 * In production: replace every fs.readFileSync / writeFileSync
 * call with a PostgreSQL query. The route handlers stay identical.
 *
 * Run:
 *   npm install express cors bcryptjs jsonwebtoken uuid
 *   node server.js
 *
 * Then open your frontend HTML file and change the API base URL
 * at the top from "" to "http://localhost:3000"
 */

const express  = require('express');
const cors     = require('cors');
const bcrypt   = require('bcryptjs');
const jwt      = require('jsonwebtoken');
const { v4: uuid } = require('uuid');
const fs       = require('fs');
const path     = require('path');

const app = express();
app.use(cors());
app.use(express.json());

// ── Config ────────────────────────────────────────────────
const PORT       = 3000;
const JWT_SECRET = 'dev_secret_change_in_production';
const DATA_DIR   = path.join(__dirname, '..', 'data');
const SERVICE_FEE_RATE = 0.12;
const HOLD_TTL_SECONDS = 600; // 10 minutes

// ── Helpers: read/write JSON files ───────────────────────
// In production: replace these with pg.query() calls.
function readJSON(filename) {
  const filepath = path.join(DATA_DIR, filename);
  return JSON.parse(fs.readFileSync(filepath, 'utf8'));
}

function writeJSON(filename, data) {
  const filepath = path.join(DATA_DIR, filename);
  fs.writeFileSync(filepath, JSON.stringify(data, null, 2), 'utf8');
}

// ── Auth middleware ───────────────────────────────────────
function requireAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header) return res.status(401).json({ error: 'No token provided' });
  const token = header.replace('Bearer ', '');
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// ── Seat hold helpers (simulates Redis TTL locally) ───────
function getActiveHolds() {
  const { holds } = readJSON('seat_holds.json');
  const now = Date.now();
  // Filter out expired holds on every read — mimics Redis TTL behaviour
  return holds.filter(h => h.expires_at > now);
}

function saveHolds(holds) {
  writeJSON('seat_holds.json', { holds });
}

// ─────────────────────────────────────────────────────────
// ROUTES
// ─────────────────────────────────────────────────────────

// ── Health check ─────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

// ── GET /events ───────────────────────────────────────────
// Returns all events joined with their venue name.
// Prod equivalent: SELECT e.*, v.name AS venue_name FROM events e JOIN venues v ON e.venue_id = v.id
app.get('/events', (req, res) => {
  const events = readJSON('events.json');
  const venues = readJSON('venues.json');
  const { genre, search } = req.query;

  let result = events.map(e => {
    const venue = venues.find(v => v.id === e.venue_id) || {};
    return { ...e, venue_name: venue.name, venue_city: venue.city, venue_state: venue.state };
  });

  if (genre && genre !== 'All') {
    result = result.filter(e => e.genre === genre);
  }
  if (search) {
    const q = search.toLowerCase();
    result = result.filter(e =>
      e.name.toLowerCase().includes(q) ||
      (e.venue_name && e.venue_name.toLowerCase().includes(q))
    );
  }

  res.json(result);
});

// ── GET /events/:id ───────────────────────────────────────
// Returns one event with full venue + section data.
app.get('/events/:id', (req, res) => {
  const events = readJSON('events.json');
  const venues = readJSON('venues.json');
  const event  = events.find(e => e.id === req.params.id);
  if (!event) return res.status(404).json({ error: 'Event not found' });
  const venue = venues.find(v => v.id === event.venue_id) || {};
  res.json({ ...event, venue });
});

// ── GET /events/:id/seats ─────────────────────────────────
// Generates the seat grid for an event, overlaying any active holds/bookings.
// In prod: query seats table with status, overlay Redis holds.
app.get('/events/:id/seats', (req, res) => {
  const events   = readJSON('events.json');
  const venues   = readJSON('venues.json');
  const bookings = readJSON('bookings.json');
  const event    = events.find(e => e.id === req.params.id);
  if (!event) return res.status(404).json({ error: 'Event not found' });

  const venue    = venues.find(v => v.id === event.venue_id);
  const holds    = getActiveHolds();

  // Collect all seats already booked for this event
  const bookedSeats = new Set();
  bookings
    .filter(b => b.event_id === event.id && b.status === 'confirmed')
    .forEach(b => b.seats.forEach(s => bookedSeats.add(`${s.section_key}_${s.row}_${s.col}`)));

  // Collect held seats
  const heldSeats = new Set(
    holds.filter(h => h.event_id === event.id).map(h => h.seat_key)
  );

  // Build seat map — deterministic status derived from seed
  const seatMap = venue.sections.map(sec => {
    const sectionPrice = Math.round(event.base_price * sec.price_multiplier);
    return {
      section_key:   sec.key,
      section_label: sec.label,
      price:         sectionPrice,
      rows: Array.from({ length: sec.rows }, (_, ri) => {
        const rowLabel = String.fromCharCode(65 + ri);
        return {
          label: rowLabel,
          seats: Array.from({ length: sec.cols }, (_, ci) => {
            const seatKey = `${sec.key}_${rowLabel}_${ci}`;
            // Determine status: booked > held > seeded availability
            let status;
            if (bookedSeats.has(seatKey))    status = 'sold';
            else if (heldSeats.has(seatKey)) status = 'held';
            else {
              // Use a deterministic pseudo-random from seat key so it's
              // stable across requests (same seat always looks the same)
              const hash = [...seatKey].reduce((a, c) => a + c.charCodeAt(0), 0);
              status = (hash % 10) < 4 ? 'sold' : 'available';
            }
            return { id: seatKey, row: rowLabel, col: ci, status };
          })
        };
      })
    };
  });

  res.json({ event_id: event.id, sections: seatMap });
});

// ── POST /auth/register ───────────────────────────────────
// Creates a new user and appends to users.json.
// Prod equivalent: INSERT INTO users ...
app.post('/auth/register', async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password || password.length < 8) {
    return res.status(400).json({ error: 'Name, email and password (min 8 chars) required' });
  }

  const users = readJSON('users.json');
  if (users.find(u => u.email === email)) {
    return res.status(409).json({ error: 'Email already registered' });
  }

  const password_hash = await bcrypt.hash(password, 10);
  const newUser = {
    id: 'usr_' + uuid().slice(0, 8),
    name,
    email,
    password_hash,
    is_guest: false,
    created_at: new Date().toISOString()
  };

  users.push(newUser);
  writeJSON('users.json', users);  // <-- In prod: INSERT INTO users

  const token = jwt.sign({ id: newUser.id, email: newUser.email }, JWT_SECRET, { expiresIn: '24h' });
  res.status(201).json({ token, user: { id: newUser.id, name: newUser.name, email: newUser.email } });
});

// ── POST /auth/login ──────────────────────────────────────
app.post('/auth/login', async (req, res) => {
  const { email, password } = req.body;
  const users = readJSON('users.json');
  const user  = users.find(u => u.email === email);
  if (!user) return res.status(401).json({ error: 'Invalid email or password' });

  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) return res.status(401).json({ error: 'Invalid email or password' });

  const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '24h' });
  res.json({ token, user: { id: user.id, name: user.name, email: user.email } });
});

// ── GET /auth/me ──────────────────────────────────────────
app.get('/auth/me', requireAuth, (req, res) => {
  const users = readJSON('users.json');
  const user  = users.find(u => u.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({ id: user.id, name: user.name, email: user.email });
});

// ── POST /seats/hold ──────────────────────────────────────
// Locks a seat for 10 minutes for the requesting user.
// Prod equivalent: SET hold:{seatKey} userId EX 600  (Redis)
app.post('/seats/hold', requireAuth, (req, res) => {
  const { event_id, seat_keys } = req.body;   // seat_keys: string[]
  if (!event_id || !seat_keys?.length) {
    return res.status(400).json({ error: 'event_id and seat_keys required' });
  }
  if (seat_keys.length > 6) {
    return res.status(400).json({ error: 'Max 6 seats per order' });
  }

  const holds   = getActiveHolds();
  const now     = Date.now();
  const expires = now + HOLD_TTL_SECONDS * 1000;

  // Check none of the requested seats are already held/booked by someone else
  const alreadyHeld = seat_keys.filter(sk =>
    holds.some(h => h.seat_key === sk && h.event_id === event_id && h.user_id !== req.user.id)
  );
  if (alreadyHeld.length) {
    return res.status(409).json({ error: 'One or more seats already held', seats: alreadyHeld });
  }

  // Remove any existing holds by this user for this event, then add new ones
  const filtered = holds.filter(h => !(h.event_id === event_id && h.user_id === req.user.id));
  const newHolds = seat_keys.map(sk => ({
    id:         uuid(),
    user_id:    req.user.id,
    event_id,
    seat_key:   sk,
    expires_at: expires
  }));

  saveHolds([...filtered, ...newHolds]);
  res.json({ held: seat_keys, expires_at: new Date(expires).toISOString(), ttl_seconds: HOLD_TTL_SECONDS });
});

// ── DELETE /seats/hold ────────────────────────────────────
// Releases a user's holds for an event (e.g. they left the booking page).
app.delete('/seats/hold', requireAuth, (req, res) => {
  const { event_id } = req.body;
  const holds    = getActiveHolds();
  const filtered = holds.filter(h => !(h.event_id === event_id && h.user_id === req.user.id));
  saveHolds(filtered);
  res.json({ released: true });
});

// ── POST /bookings ────────────────────────────────────────
// Confirms a booking after payment. Appends to bookings.json.
// Prod equivalent: BEGIN; INSERT INTO bookings; INSERT INTO booking_seats; UPDATE seats; COMMIT;
app.post('/bookings', requireAuth, (req, res) => {
  const { event_id, seats, payment_method, payment_last4, stripe_payment_intent } = req.body;
  if (!event_id || !seats?.length) {
    return res.status(400).json({ error: 'event_id and seats required' });
  }

  const events = readJSON('events.json');
  const event  = events.find(e => e.id === event_id);
  if (!event) return res.status(404).json({ error: 'Event not found' });

  const subtotal    = seats.reduce((sum, s) => sum + s.price_paid, 0);
  const service_fee = Math.round(subtotal * SERVICE_FEE_RATE * 100) / 100;
  const total       = Math.round((subtotal + service_fee) * 100) / 100;

  const newBooking = {
    id:                     'bkg_' + uuid().slice(0, 8),
    user_id:                req.user.id,
    event_id,
    status:                 'confirmed',
    subtotal,
    service_fee,
    total,
    payment_method:         payment_method || 'card',
    payment_last4:          payment_last4  || null,
    stripe_payment_intent:  stripe_payment_intent || null,
    seats,
    created_at:             new Date().toISOString()
  };

  const bookings = readJSON('bookings.json');
  bookings.push(newBooking);
  writeJSON('bookings.json', bookings);  // <-- In prod: SQL INSERT inside a transaction

  // Release the holds for these seats — they're now confirmed
  const bookedKeys = new Set(seats.map(s => s.seat_key));
  const holds      = getActiveHolds().filter(h => !bookedKeys.has(h.seat_key));
  saveHolds(holds);

  res.status(201).json(newBooking);
});

// ── GET /bookings/me ──────────────────────────────────────
// Returns all bookings for the logged-in user, joined with event names.
// Prod: SELECT b.*, e.name FROM bookings b JOIN events e ON b.event_id = e.id WHERE b.user_id = $1
app.get('/bookings/me', requireAuth, (req, res) => {
  const bookings = readJSON('bookings.json');
  const events   = readJSON('events.json');
  const venues   = readJSON('venues.json');

  const userBookings = bookings
    .filter(b => b.user_id === req.user.id)
    .map(b => {
      const event = events.find(e => e.id === b.event_id) || {};
      const venue = venues.find(v => v.id === event.venue_id) || {};
      return { ...b, event_name: event.name, venue_name: venue.name, event_date: event.date, event_time: event.time };
    })
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

  res.json(userBookings);
});

// ── Start server ──────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n  TicketFlow API running at http://localhost:${PORT}`);
  console.log(`  Data directory: ${DATA_DIR}`);
  console.log(`\n  Available routes:`);
  console.log(`    GET  /health`);
  console.log(`    GET  /events          ?genre=Music&search=taylor`);
  console.log(`    GET  /events/:id`);
  console.log(`    GET  /events/:id/seats`);
  console.log(`    POST /auth/register`);
  console.log(`    POST /auth/login`);
  console.log(`    GET  /auth/me          (auth required)`);
  console.log(`    POST /seats/hold       (auth required)`);
  console.log(`    DELETE /seats/hold     (auth required)`);
  console.log(`    POST /bookings         (auth required)`);
  console.log(`    GET  /bookings/me      (auth required)\n`);
});
