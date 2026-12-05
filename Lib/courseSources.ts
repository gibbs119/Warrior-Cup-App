// Lib/courseSources.ts
//
// Free course-data sources for /api/course-search. Primary: OpenGolfAPI
// (keyless, 500 req/day). Cross-check: GolfCore (keyless at time of writing).
// Paid Anthropic search is kept ONLY as a last-resort fallback.
//
// HARD RULE (from PR #28, kept here): never invent handicap data. A missing
// slope, rating, par, per-hole yardage or hole handicap index stays 0
// ("not found") for manual entry. Yardages are matched to a tee by the
// source's own tee-name key only — never copied from another tee.
//
// Authority caveat: neither free source is the USGA record. They derive
// rating/slope from OpenStreetMap + community data and matched published
// scorecard figures in every spot check, but they can be wrong or stale.
// Results carry `source` + `verified: false` so the review screen can show
// provenance and link the USGA NCRDB lookup for a 30-second check.
// Do NOT adopt OpenGolfAPI's "OpenGolf ID" identity system — reads are
// keyless and this app already has its own passcode auth.
//
// Caching: course data almost never changes. Mapped courses are cached in
// Firebase Realtime Database under `courseSearchCache/` and served first on
// repeat lookups, so the upstream caps never bind on a tournament weekend.
// Firebase access is best-effort: if the live RTDB rules deny the write
// (the live rules were never in the repo, and the current ones deny writes
// outside the app's known trees), the search still works — the in-memory
// cache covers warm instances and the next lookup simply re-fetches.
// This branch adds database.rules.json (copied from PR #27, plus a
// `courseSearchCache` read/write allowance) so the durable cache works
// once those rules are applied in the Firebase console — applying them is
// a manual step, merging does NOT deploy them.

import { db } from '@/Lib/firebase';
import { get, ref, set } from 'firebase/database';

// ---------------------------------------------------------------------------
// App shape — identical to what /api/course-search has always returned, so
// the PR #28 search UI needs no change. `source` is new: the UI's
// normalizeAiCourse currently hardcodes 'ai-estimate'; it should read
// raw.source instead (one-line follow-up when the branches combine).
// ---------------------------------------------------------------------------

export type ApiHole = { h: number; par: number; yards: number; rank: number };
export type ApiTee = { name: string; slope: number; rating: number; par: number; holes: ApiHole[]; gender?: 'M' | 'F' };
export type ApiCourse = {
  name: string;
  location: string;
  tees: ApiTee[];
  source: 'opengolfapi' | 'golfcore' | 'ai-estimate';
  sourceCourseId?: string;
  verified: false;
  attribution?: string;
  crossCheck?: { source: 'golfcore'; agrees: boolean; note: string } | null;
};

const OPEN_GOLF_BASE = 'https://api.opengolfapi.org/api/v1';
const GOLFCORE_BASE = 'https://api.golfcore.org/v1';
const FETCH_TIMEOUT_MS = 8000;
const MAX_RESULTS = 5;
const QUERY_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DETAIL_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

const OPEN_GOLF_ATTRIBUTION = 'Course data © OpenStreetMap contributors via OpenGolfAPI (ODbL)';
const GOLFCORE_ATTRIBUTION = 'Course data © GolfCore';

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

function rankNum(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 18 ? v : 0;
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// Significant-word overlap between two course/layout names. Sources name
// the same course differently ("TPC Sawgrass" vs "Tpc Sawgrass The Players
// Stadium Course"; "Bethpage Black" vs "Black At Bethpage State Park Golf
// Course"), so exact equality misses real matches and containment misses
// reordered ones. Stopwords are the generic words every course name has.
const NAME_STOPWORDS = new Set(['golf', 'course', 'courses', 'club', 'at', 'the', 'state', 'park', 'and', 'of']);

function nameTokens(s: string): string[] {
  return norm(s).split(' ').filter((w) => w.length > 1 && !NAME_STOPWORDS.has(w));
}

function nameOverlap(a: string, b: string): number {
  const tb = new Set(nameTokens(b));
  let n = 0;
  const seen: Record<string, boolean> = {};
  for (const w of nameTokens(a)) {
    if (!seen[w] && tb.has(w)) {
      seen[w] = true;
      n++;
    }
  }
  return n;
}

function namesMatch(a: string, b: string): boolean {
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb || nb.includes(na) || na.includes(nb)) return true;
  return nameOverlap(a, b) >= 2;
}

async function fetchJson(url: string): Promise<any | null> {
  try {
    const r = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'WarriorCupApp/1.0' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Firebase cache (best-effort) + in-memory fallback for warm instances.
// ---------------------------------------------------------------------------

type Cached<T> = { value: T; cachedAt: number };

const memCache = new Map<string, Cached<any>>();

function memGet<T>(key: string, ttlMs: number): T | null {
  const e = memCache.get(key);
  if (!e || Date.now() - e.cachedAt > ttlMs) return null;
  return e.value as T;
}

function memSet<T>(key: string, value: T): void {
  memCache.set(key, { value, cachedAt: Date.now() });
}

function cacheKeyForQuery(q: string): string {
  return `courseSearchCache/queries/${q.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-')}`;
}

async function fbGet<T>(path: string, ttlMs: number): Promise<T | null> {
  try {
    const snap = await get(ref(db, path));
    if (!snap.exists()) return null;
    const e = snap.val() as Cached<T>;
    if (!e || typeof e.cachedAt !== 'number' || Date.now() - e.cachedAt > ttlMs) return null;
    // Validate shape: the cache is world-writable under the app's current
    // rules posture, so a junk write must read back as a miss, never as
    // course data the UI would load.
    if (!validCachedValue(e.value)) return null;
    return e.value as T;
  } catch {
    return null; // rules deny / offline — search continues without the cache
  }
}

function validCachedValue(v: unknown): boolean {
  if (Array.isArray(v)) return v.every(isCourse);
  return isCourse(v);
}

function isCourse(c: unknown): boolean {
  if (!c || typeof c !== 'object') return false;
  const course = c as Record<string, unknown>;
  return (
    typeof course.name === 'string' &&
    Array.isArray(course.tees) &&
    course.tees.every(
      (t: unknown) =>
        !!t &&
        typeof t === 'object' &&
        typeof (t as Record<string, unknown>).name === 'string' &&
        Array.isArray((t as Record<string, unknown>).holes),
    )
  );
}

async function fbSet<T>(path: string, value: T): Promise<void> {
  try {
    await set(ref(db, path), { value, cachedAt: Date.now() });
  } catch {
    // best-effort only; a denied write must never fail a search
  }
}

async function cacheGet<T>(key: string, path: string | null, ttlMs: number): Promise<{ value: T; cached: boolean } | null> {
  const mem = memGet<T>(key, ttlMs);
  if (mem) return { value: mem, cached: true };
  if (path) {
    const fb = await fbGet<T>(path, ttlMs);
    if (fb) {
      memSet(key, fb);
      return { value: fb, cached: true };
    }
  }
  return null;
}

async function cacheSet<T>(key: string, path: string | null, value: T): Promise<void> {
  memSet(key, value);
  if (path) await fbSet(path, value);
}

// ---------------------------------------------------------------------------
// OpenGolfAPI (primary)
// ---------------------------------------------------------------------------

type OpenGolfSearchHit = { id: string; course_name: string; city?: string; state?: string; holes?: number };

async function openGolfSearch(query: string): Promise<OpenGolfSearchHit[]> {
  const data = await fetchJson(`${OPEN_GOLF_BASE}/courses/search?q=${encodeURIComponent(query)}`);
  const hits = Array.isArray(data?.courses) ? (data.courses as OpenGolfSearchHit[]) : [];
  // Prefer full 18-hole courses; keep search order otherwise.
  const full = hits.filter((h) => h.holes === 18);
  return (full.length ? full : hits).slice(0, MAX_RESULTS);
}

function mapOpenGolfCourse(detail: any): ApiCourse | null {
  if (!detail || typeof detail.course_name !== 'string' || !Array.isArray(detail.tees) || !detail.tees.length) return null;
  const holesData: any[] = Array.isArray(detail.holes_data) ? detail.holes_data : [];
  const tees: ApiTee[] = [];
  for (const t of detail.tees) {
    if (!t || typeof t.tee_name !== 'string') continue;
    // Yardages are keyed by the source's own tee-name — but the key casing
    // varies by course ("Blue" on one course, "championship" on another),
    // so match case-insensitively. Women's tees use a "Name (W)" key; try
    // that exact variant for female tees, nothing else. A tee with no
    // per-hole yardages keeps 0s — never copy another tee's numbers.
    const yardageKeys = [t.tee_name.toLowerCase()];
    if (t.gender === 'Female' && !t.tee_name.toLowerCase().endsWith('(w)')) {
      yardageKeys.push(`${t.tee_name.toLowerCase()} (w)`);
    }
    const holes: ApiHole[] = holesData
      .filter((h) => h && typeof h.number === 'number')
      .sort((a, b) => a.number - b.number)
      .map((h) => {
        let yards = 0;
        if (h.yardages && typeof h.yardages === 'object') {
          const lower: Record<string, number> = {};
          for (const [k, v] of Object.entries(h.yardages)) {
            if (typeof v === 'number') lower[String(k).toLowerCase()] = v;
          }
          for (const k of yardageKeys) {
            if (typeof lower[k] === 'number' && lower[k] > 0) {
              yards = lower[k];
              break;
            }
          }
        }
        return { h: h.number, par: num(h.par), yards, rank: rankNum(h.handicap_index) };
      });
    if (!holes.length) continue;
    const parTotal = holes.some((h) => !h.par) ? 0 : holes.reduce((s, h) => s + h.par, 0);
    tees.push({
      name: t.tee_name,
      slope: num(t.slope),
      rating: num(t.course_rating),
      par: num(t.par) || parTotal,
      holes,
      // Gender matters for cross-checks: "White" exists for both men and
      // women with very different ratings. Kept on the response; the UI
      // ignores it.
      gender: t.gender === 'Female' ? 'F' : t.gender === 'Male' ? 'M' : undefined,
    });
  }
  if (!tees.length) return null;
  return {
    name: detail.course_name.trim(),
    location: [detail.city, detail.state].filter(Boolean).join(', '),
    tees,
    source: 'opengolfapi',
    sourceCourseId: typeof detail.id === 'string' ? detail.id : undefined,
    verified: false,
    attribution: OPEN_GOLF_ATTRIBUTION,
  };
}

async function openGolfCourseDetail(id: string): Promise<ApiCourse | null> {
  const key = `opengolf:${id}`;
  const hit = await cacheGet<ApiCourse>(key, `courseSearchCache/opengolfapi/${id}`, DETAIL_TTL_MS);
  if (hit) return hit.value;
  const detail = await fetchJson(`${OPEN_GOLF_BASE}/courses/${encodeURIComponent(id)}`);
  const course = detail ? mapOpenGolfCourse(detail) : null;
  if (course) await cacheSet(key, `courseSearchCache/opengolfapi/${id}`, course);
  return course;
}

// ---------------------------------------------------------------------------
// GolfCore (cross-check + fallback). Search: /v1/courses?q=… Detail:
// /v1/courses/{slug} -> layouts[]; use the layout with the most holes.
// ---------------------------------------------------------------------------

type GolfCoreHit = { slug: string; name: string; city?: string; region?: string };

async function golfCoreSearch(query: string): Promise<GolfCoreHit[]> {
  const data = await fetchJson(`${GOLFCORE_BASE}/courses?q=${encodeURIComponent(query)}`);
  return Array.isArray(data?.courses) ? (data.courses as GolfCoreHit[]).slice(0, MAX_RESULTS) : [];
}

function mapGolfCoreCourse(detail: any, layoutHint?: string): ApiCourse | null {
  if (!detail || typeof detail.name !== 'string' || !Array.isArray(detail.layouts) || !detail.layouts.length) return null;
  // Layouts can include pitch-and-putt / par-3 layouts. With a hint (the
  // OpenGolf course name, for cross-checks), prefer the layout whose name
  // matches it — a multi-course record (e.g. TPC Sawgrass) has one layout
  // per course, and "most holes" alone would compare the wrong course.
  // Without a hint, use the fullest layout.
  const usable = detail.layouts.filter((l: any) => l && Array.isArray(l.tees) && l.tees.length);
  let layout = usable.sort((a: any, b: any) => (b.holes?.length ?? 0) - (a.holes?.length ?? 0))[0];
  if (layoutHint) {
    const hinted = usable
      .map((l: any) => ({ l, score: typeof l.name === 'string' ? nameOverlap(l.name, layoutHint) : 0 }))
      .sort((a: any, b: any) => b.score - a.score)[0];
    if (hinted && hinted.score >= 1) layout = hinted.l;
  }
  if (!layout) return null;
  const tees: ApiTee[] = [];
  for (const t of layout.tees) {
    if (!t || typeof t.name !== 'string' || !Array.isArray(t.holes) || !t.holes.length) continue;
    const holes: ApiHole[] = t.holes
      .filter((h: any) => h && typeof h.position === 'number')
      .sort((a: any, b: any) => a.position - b.position)
      .map((h: any) => ({ h: h.position, par: num(h.par), yards: num(h.yards), rank: rankNum(h.stroke_index) }));
    if (!holes.length) continue;
    const parTotal = holes.some((h) => !h.par) ? 0 : holes.reduce((s, h) => s + h.par, 0);
    tees.push({
      name: t.name,
      slope: num(t.slope),
      rating: num(t.rating),
      par: num(t.par) || parTotal,
      holes,
      gender: t.gender === 'F' ? 'F' : t.gender === 'M' ? 'M' : undefined,
    });
  }
  if (!tees.length) return null;
  return {
    name: detail.name.trim(),
    location: [detail.city, detail.region].filter(Boolean).join(', '),
    tees,
    source: 'golfcore',
    sourceCourseId: typeof detail.slug === 'string' ? detail.slug : undefined,
    verified: false,
    attribution: GOLFCORE_ATTRIBUTION,
  };
}

async function golfCoreCourseDetail(slug: string, layoutHint?: string): Promise<ApiCourse | null> {
  const key = `golfcore:${slug}:${layoutHint ? norm(layoutHint) : ''}`;
  const hit = await cacheGet<ApiCourse>(key, `courseSearchCache/golfcore/${encodeURIComponent(slug)}`, DETAIL_TTL_MS);
  if (hit) return hit.value;
  const detail = await fetchJson(`${GOLFCORE_BASE}/courses/${encodeURIComponent(slug)}`);
  const course = detail ? mapGolfCoreCourse(detail, layoutHint) : null;
  if (course) await cacheSet(key, `courseSearchCache/golfcore/${encodeURIComponent(slug)}`, course);
  return course;
}

// Cross-check: same course name + city in GolfCore. Compare each matching
// tee's rating/slope; a material disagreement is flagged, never auto-fixed.
async function crossCheckWithGolfCore(course: ApiCourse, query: string): Promise<ApiCourse> {
  try {
    const hits = await golfCoreSearch(query);
    // Names differ across sources, so match on containment or significant-
    // word overlap — plus the same city, to avoid false positives.
    const match = hits.find((h) => {
      const cityMatch = !h.city || !course.location || norm(h.city) === norm(course.location.split(',')[0] ?? '');
      return namesMatch(h.name, course.name) && cityMatch;
    });
    if (!match) return { ...course, crossCheck: null };
    const other = await golfCoreCourseDetail(match.slug, course.name);
    if (!other) return { ...course, crossCheck: null };
    const diffs: string[] = [];
    for (const tee of course.tees) {
      // Match by name AND gender: both sources list a men's and a women's
      // "White" tee with very different ratings, and a name-only match
      // compares the wrong pair. If either side lacks a gender, fall back
      // to name-only.
      const twin = other.tees.find(
        (t) =>
          norm(t.name) === norm(tee.name) &&
          (!tee.gender || !t.gender || tee.gender === t.gender),
      );
      if (!twin) continue;
      if (tee.rating && twin.rating && Math.abs(tee.rating - twin.rating) > 0.5) {
        diffs.push(`${tee.name} rating ${tee.rating} vs ${twin.rating}`);
      }
      if (tee.slope && twin.slope && Math.abs(tee.slope - twin.slope) > 2) {
        diffs.push(`${tee.name} slope ${tee.slope} vs ${twin.slope}`);
      }
    }
    return {
      ...course,
      crossCheck: {
        source: 'golfcore',
        agrees: diffs.length === 0,
        note: diffs.length === 0 ? 'Rating/slope agree with GolfCore.' : `Differs from GolfCore: ${diffs.join('; ')}. Verify against the USGA lookup.`,
      },
    };
  } catch {
    return { ...course, crossCheck: null };
  }
}

// ---------------------------------------------------------------------------
// Waterfall: OpenGolfAPI -> GolfCore -> Anthropic (last resort, existing code).
// The AI fallback is passed in by the route so this module stays free-only.
// ---------------------------------------------------------------------------

export async function searchCoursesFree(
  query: string,
): Promise<{ courses: ApiCourse[]; cached: boolean; source: 'cache' | 'opengolfapi' | 'golfcore' | 'none' }> {
  const qKey = `q:${norm(query)}`;
  const hit = await cacheGet<ApiCourse[]>(qKey, cacheKeyForQuery(query), QUERY_TTL_MS);
  if (hit) return { courses: hit.value, cached: true, source: 'cache' };

  // Primary: OpenGolfAPI search + detail per match.
  const ogHits = await openGolfSearch(query);
  const ogCourses: ApiCourse[] = [];
  for (const h of ogHits) {
    const c = await openGolfCourseDetail(h.id);
    if (c) ogCourses.push(c);
  }
  if (ogCourses.length) {
    // Cross-check the first two results only, to bound upstream calls.
    const checked = await Promise.all(
      ogCourses.map((c, i) => (i < 2 ? crossCheckWithGolfCore(c, query) : Promise.resolve(c))),
    );
    await cacheSet(qKey, cacheKeyForQuery(query), checked);
    return { courses: checked, cached: false, source: 'opengolfapi' };
  }

  // Fallback 1: GolfCore as primary.
  const gcHits = await golfCoreSearch(query);
  const gcCourses: ApiCourse[] = [];
  for (const h of gcHits) {
    const c = await golfCoreCourseDetail(h.slug);
    if (c) gcCourses.push(c);
  }
  if (gcCourses.length) {
    await cacheSet(qKey, cacheKeyForQuery(query), gcCourses);
    return { courses: gcCourses, cached: false, source: 'golfcore' };
  }

  return { courses: [], cached: false, source: 'none' };
}
