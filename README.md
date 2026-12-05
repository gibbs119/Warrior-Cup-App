Scoring and skins app for ryder cup style golf tournament with different formats and a few pre-loaded courses

## Setup

```sh
npm install
cp .env.local.example .env.local   # fill in ANTHROPIC_API_KEY (see below)
npm run dev
```

## Notes

- **Course search (`/api/course-search`)** is free-first (see below):
  OpenGolfAPI primary, GolfCore cross-check/fallback, Anthropic AI only as
  a last resort. `ANTHROPIC_API_KEY` is needed only for that last-resort
  fallback (locally in `.env.local`, on Vercel in the project settings).
  The route is rate-limited: 10 requests / 10 min per IP and 100 / day
  globally (see `Lib/rateLimit.ts`).
- **Database rules** live in `database.rules.json`. They are not deployed
  automatically: apply them in the Firebase console (Realtime Database →
  Rules → paste → Publish) or with `firebase deploy --only database`.
  They confine access to `tournaments/*`, `scores/*` and
  `courseSearchCache/*` and validate score values, but they do **not**
  enforce the tournament passcodes — the app has no Firebase Auth and
  checks passcodes client-side, so anyone who knows a tournament code can
  read its record. See the comment at the top of `database.rules.json`.
- **Firebase config** is hardcoded in `Lib/firebase.js` (web apiKeys are
  public by design); moving it to env vars is a possible follow-up.

## Course search (`/api/course-search`)

The Add Course screen searches for course scorecards through a free-first
waterfall — no paid API call in normal use:

1. **Cache** — Firebase Realtime Database (`courseSearchCache/`) + in-memory,
   served first on repeat lookups. Course data rarely changes.
2. **OpenGolfAPI** (primary, keyless, 500 req/day) — per-tee course rating
   and slope, per-hole par / yardage / handicap index.
3. **GolfCore** (cross-check + fallback, keyless) — same fields; rating/slope
   are compared per tee (matched by name + gender) and disagreements flagged.
4. **Anthropic AI search** — last resort only, when neither free source has
   the course. Needs `ANTHROPIC_API_KEY` in the environment.

Rules, enforced in `Lib/courseSources.ts` and the review screen:
missing slope / rating / par / hole handicap stays "not found" for manual
entry — never defaulted, never copied from another tee. Neither free source
is the USGA record, so the review screen should link the USGA Course Rating
& Slope Database lookup (ncrdb.usga.org) for a 30-second spot check before
play. Attribution: OpenGolfAPI data is © OpenStreetMap contributors (ODbL).

Rate limit: 10 searches / 10 min per IP, 100 / UTC day global (429 with
`Retry-After`). `database.rules.json` holds the RTDB rules — merging does
NOT deploy them; paste the file into the Firebase console (Realtime
Database → Rules → Publish), or run `firebase deploy --only database`.
