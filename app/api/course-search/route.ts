// app/api/course-search/route.ts
//
// Course search — free sources first, paid AI only as a last resort.
//
// Waterfall (see Lib/courseSources.ts):
//   1. Firebase + in-memory cache (course data rarely changes)
//   2. OpenGolfAPI (keyless, 500 req/day) — per-tee rating/slope, per-hole
//      par/yardage/handicap index; cross-checked against GolfCore
//   3. GolfCore as primary if OpenGolfAPI has nothing
//   4. Anthropic AI search — ONLY when neither free source has the course.
//      Results are labelled source 'ai-estimate' and must be verified.
//
// Request:  POST { query: string }
// Response: { courses: [{ name, location, tees: [{ name, slope, rating, par,
//             holes: [{ h, par, yards, rank }] }], source, sourceCourseId,
//             verified: false, attribution?, crossCheck? }] }
// Same shape the PR #28 search UI expects — the UI needs no change.
//
// Rate limit (same as Batch 3, PR #27 — Lib/rateLimit.ts is copied verbatim
// from that branch so the two branches merge cleanly): 10 req / 10 min per
// IP, 100 / UTC day global, 429 with Retry-After.
//
// HANDICAP RULE: never invent handicap data. Missing slope/rating/par/hole
// HDCP stays 0 ("not found") in every source mapping — see courseSources.ts.

import { NextRequest, NextResponse } from 'next/server';
import { clientKey, rateLimit } from '@/Lib/rateLimit';
import { searchCoursesFree, type ApiCourse } from '@/Lib/courseSources';

const MAX_QUERY_LEN = 120;

async function searchWithAi(query: string): Promise<ApiCourse[]> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return [];
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5-20250929',
      max_tokens: 2000,
      messages: [{
        role: 'user',
        content: `Golf course scorecard data for: "${query}". Return ONLY a JSON array, no other text:
[{"name":"Course Name","location":"City, ST","tees":[{"name":"Blue","slope":133,"rating":72.3,"par":72,"holes":[{"h":1,"par":4,"yards":400,"rank":5},{"h":2,"par":3,"yards":180,"rank":15},{"h":3,"par":4,"yards":360,"rank":9},{"h":4,"par":5,"yards":520,"rank":1},{"h":5,"par":4,"yards":380,"rank":11},{"h":6,"par":4,"yards":350,"rank":13},{"h":7,"par":3,"yards":160,"rank":17},{"h":8,"par":5,"yards":510,"rank":3},{"h":9,"par":4,"yards":390,"rank":7},{"h":10,"par":4,"yards":370,"rank":18},{"h":11,"par":4,"yards":430,"rank":2},{"h":12,"par":3,"yards":200,"rank":14},{"h":13,"par":4,"yards":390,"rank":16},{"h":14,"par":5,"yards":500,"rank":12},{"h":15,"par":4,"yards":370,"rank":8},{"h":16,"par":3,"yards":190,"rank":10},{"h":17,"par":5,"yards":520,"rank":6},{"h":18,"par":4,"yards":420,"rank":4}]}]}]
Include all tee boxes. rank=handicap difficulty 1=hardest. Use 0 if unknown. JSON array only.`
      }]
    })
  });

  const data = await resp.json().catch(() => null);
  if (!resp.ok) return [];
  const allText = (data?.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n');
  const clean = allText.replace(/```json|```/g, '').trim();
  let courses: any = null;
  try { courses = JSON.parse(clean); } catch {
    const s = clean.indexOf('['), e = clean.lastIndexOf(']');
    if (s !== -1 && e > s) try { courses = JSON.parse(clean.slice(s, e + 1)); } catch {}
  }
  if (!Array.isArray(courses)) return [];
  // Normalise to the app shape, keeping the same "0 = not found" rule.
  return courses
    .filter((c: any) => c && typeof c.name === 'string' && Array.isArray(c.tees) && c.tees.length)
    .map((c: any) => ({
      name: c.name.trim(),
      location: typeof c.location === 'string' ? c.location : '',
      tees: c.tees
        .filter((t: any) => t && Array.isArray(t.holes) && t.holes.length)
        .map((t: any) => ({
          name: String(t.name ?? 'Blue'),
          slope: typeof t.slope === 'number' && t.slope > 0 ? t.slope : 0,
          rating: typeof t.rating === 'number' && t.rating > 0 ? t.rating : 0,
          par: typeof t.par === 'number' && t.par > 0 ? t.par : 0,
          holes: t.holes
            .filter((h: any) => h && typeof h.h === 'number')
            .sort((a: any, b: any) => a.h - b.h)
            .map((h: any) => ({
              h: h.h,
              par: typeof h.par === 'number' && h.par > 0 ? h.par : 0,
              yards: typeof h.yards === 'number' && h.yards > 0 ? h.yards : 0,
              rank: typeof h.rank === 'number' && h.rank >= 1 && h.rank <= 18 ? h.rank : 0,
            })),
        })),
      source: 'ai-estimate' as const,
      verified: false as const,
      attribution: 'AI estimate — verify before play (rating/slope not authoritative)',
    }));
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const query = typeof body?.query === 'string' ? body.query.trim() : '';
  if (!query) return NextResponse.json({ error: 'No query provided' }, { status: 400 });
  if (query.length > MAX_QUERY_LEN) {
    return NextResponse.json({ error: 'Query too long (max 120 characters)' }, { status: 400 });
  }

  const limit = rateLimit(clientKey(req));
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too many searches — please try again shortly.' },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSec ?? 60) } },
    );
  }

  try {
    const free = await searchCoursesFree(query);
    if (free.courses.length) {
      return NextResponse.json({ courses: free.courses, source: free.source, cached: free.cached });
    }

    // Last resort only: paid AI search.
    const aiCourses = await searchWithAi(query);
    if (aiCourses.length) {
      return NextResponse.json({ courses: aiCourses, source: 'ai-estimate', cached: false });
    }
    return NextResponse.json({ error: 'No course data found' }, { status: 404 });
  } catch (e) {
    console.error('course-search failed:', e);
    return NextResponse.json({ error: 'Search failed — please try again.' }, { status: 500 });
  }
}
