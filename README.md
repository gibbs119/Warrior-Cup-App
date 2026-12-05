Scoring and skins app for ryder cup style golf tournament with different formats and a few pre-loaded courses

## Setup

```sh
npm install
cp .env.local.example .env.local   # fill in ANTHROPIC_API_KEY (see below)
npm run dev
```

## Notes

- **Course search (`/api/course-search`)** proxies to the Anthropic API, so
  it needs `ANTHROPIC_API_KEY` set (locally in `.env.local`, on Vercel in the
  project settings). It is rate-limited: 10 requests / 10 min per IP and
  100 / day globally (see `Lib/rateLimit.ts`). The endpoint is currently not
  called by the client UI — it is live but unused until the search UI is
  wired up.
- **Database rules** live in `database.rules.json`. They are not deployed
  automatically: apply them in the Firebase console (Realtime Database →
  Rules → paste → Publish) or with `firebase deploy --only database`.
  They confine access to `tournaments/*` and `scores/*` and validate score
  values, but they do **not** enforce the tournament passcodes — the app
  has no Firebase Auth and checks passcodes client-side, so anyone who
  knows a tournament code can read its record. See the comment at the top
  of `database.rules.json`.
- **Firebase config** is hardcoded in `Lib/firebase.js` (web apiKeys are
  public by design); moving it to env vars is a possible follow-up.
