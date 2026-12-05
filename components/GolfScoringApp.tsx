'use client';

import React, { useState, useEffect, useRef, Component, memo, useMemo, useCallback } from 'react';
import * as XLSX from 'xlsx';
import {
  Trophy, Plus, Trash2, Save, Award, ChevronLeft, ChevronRight,
  Check, Flag, Lock, Users, LogOut, Shield, ChevronDown, BookOpen,
  Lightbulb, Info
} from 'lucide-react';
import { db } from '@/Lib/firebase';
import { ref, onValue, set, get, update, remove, runTransaction } from 'firebase/database';

// ─── Types ────────────────────────────────────────────────────────────────────
interface Hole { h: number; par: number; yards: number; rank: number; rankW?: number; }
interface Tee  { name: string; slope: number; rating: number; slopeW?: number; ratingW?: number; par: number; holes: Hole[]; }
interface Course { id: string; name: string; location: string; tees: Tee[]; source?: 'ai-estimate' | 'opengolfapi' | 'golfcore'; }

// Where a loaded course's numbers came from. Free sources (OpenGolfAPI /
// GolfCore) are community data, not the USGA record — the UI labels them so
// the reviewer knows to spot-check rating/slope, and never calls them
// "AI estimate" (that label is reserved for the Anthropic fallback).
const SOURCE_LABELS: Record<string, string> = { 'ai-estimate': 'AI estimate', 'opengolfapi': 'OpenGolfAPI', 'golfcore': 'GolfCore' };
function sourceLabel(source?: string): string { return SOURCE_LABELS[source ?? ''] ?? 'AI estimate'; }
function sourceBlurb(source?: string): string {
  return source === 'opengolfapi' || source === 'golfcore'
    ? 'community data (not the USGA record)'
    : 'AI-generated';
}
interface Player { id: string; name: string; handicapIndex: number; gender?: 'M' | 'F'; stats: { matchesPlayed: number; matchesWon: number; pointsContributed: number; netUnderPar: number; skinsWon: number; }; }
interface Match  {
  id: string; format: string; startHole: number; holes: number;
  pairings: Record<string,string[]>; pairingHcps: Record<string,number>;
  completed: boolean;
  courseId?: string; teeId?: string;
}
interface MatchResult {
  matchId: string; format: string; holes: number; startHole: number;
  teamPoints: Record<string,number>; totalPoints: number;
  team1HolesWon: number; team2HolesWon: number;
  leader: string|null; playerSkins: Record<string,number>; completedAt: string;
  playerStats?: Record<string,{pointsContributed:number;netUnderPar:number;matchWon:boolean;pairingWon?:boolean;pairingHalved?:boolean}>;
}
interface Tournament {
  id: string; name: string; passcode: string; adminPasscode: string; viewerPasscode?: string;
  courses: Course[]; activeCourseId: string; activeTeeId: string;
  teamNames: Record<string,string>; players: Player[];
  teams: Record<string,string[]>; matches: Match[]; matchResults: MatchResult[];
  skinsPots?: Record<string,number>;
  createdAt: string;
}

// ─── Formats ─────────────────────────────────────────────────────────────────
const FORMATS: Record<string,{name:string;ppp:number;hcpType:string;holesOpts:number[];desc:string;pointsPerMatchup:number;numMatchups:number;perHole?:boolean}> = {
  modifiedscramble: { name:'Modified Scramble', ppp:2, hcpType:'avg75', holesOpts:[9,18], desc:'Best net of all 4 pairings wins hole — 0.5pts/hole', pointsPerMatchup:0.5, numMatchups:1, perHole:true },
  bestball:         { name:'Best Ball',          ppp:2, hcpType:'full',  holesOpts:[9,18], desc:'Best individual net score wins',                          pointsPerMatchup:1, numMatchups:2 },
  scramble:         { name:'2-Man Scramble',     ppp:2, hcpType:'avg75', holesOpts:[9,18], desc:'Team picks best shot each time',                          pointsPerMatchup:1, numMatchups:2 },
  greensomes:       { name:'Greensomes',         ppp:2, hcpType:'6040',  holesOpts:[9,18], desc:'Pick best drive, alternate from there',                  pointsPerMatchup:1, numMatchups:2 },
  alternateshot:    { name:'Alternate Shot',     ppp:2, hcpType:'avg',   holesOpts:[9,18], desc:'Partners alternate shots',                                pointsPerMatchup:1, numMatchups:2 },
  singles:          { name:'Singles',            ppp:1, hcpType:'full',  holesOpts:[9,18], desc:'4 individual 1v1 matches — 4 pts',                       pointsPerMatchup:1, numMatchups:4 },
  singles1v1:       { name:'1v1 Singles',        ppp:1, hcpType:'full',  holesOpts:[9,18], desc:'1 individual 1v1 match play — 1 pt',                       pointsPerMatchup:1, numMatchups:1 },
};

const getMatchupPairs = (format: string): [string,string][] =>
  format==='singles'
    ? [['t1p1','t2p1'],['t1p2','t2p2'],['t1p3','t2p3'],['t1p4','t2p4']]
    : format==='singles1v1'
      ? [['t1p1','t2p1']]
      : [['t1p1','t2p1'],['t1p2','t2p2']];

const getEmptyPairings = (format: string) => {
  const slots = format==='singles'
    ? ['t1p1','t1p2','t1p3','t1p4','t2p1','t2p2','t2p3','t2p4']
    : format==='singles1v1'
      ? ['t1p1','t2p1']
      : ['t1p1','t1p2','t2p1','t2p2'];
  return {
    pairings:    Object.fromEntries(slots.map(k=>[k,[]])) as Record<string,string[]>,
    pairingHcps: Object.fromEntries(slots.map(k=>[k,0]))  as Record<string,number>,
  };
};

// ─── Pre-loaded Courses ───────────────────────────────────────────────────────
const PRESET_COURSES: Course[] = [
  {
    id:'hawks_landing', name:'Hawks Landing Golf Club', location:'Orlando, FL',
    tees:[
      { name:'Black', slope:131, rating:72.6, par:71, holes:[
        {h:1,par:4,yards:426,rank:10},{h:2,par:3,yards:182,rank:18},{h:3,par:4,yards:387,rank:4},
        {h:4,par:5,yards:535,rank:2},{h:5,par:4,yards:342,rank:16},{h:6,par:5,yards:475,rank:14},
        {h:7,par:3,yards:229,rank:8},{h:8,par:4,yards:353,rank:12},{h:9,par:4,yards:407,rank:6},
        {h:10,par:5,yards:554,rank:7},{h:11,par:4,yards:390,rank:9},{h:12,par:4,yards:412,rank:5},
        {h:13,par:3,yards:160,rank:15},{h:14,par:4,yards:432,rank:3},{h:15,par:3,yards:142,rank:17},
        {h:16,par:4,yards:399,rank:13},{h:17,par:3,yards:212,rank:11},{h:18,par:5,yards:565,rank:1},
      ]},
      { name:'Green', slope:129, rating:70.3, par:71, holes:[
        {h:1,par:4,yards:395,rank:10},{h:2,par:3,yards:156,rank:18},{h:3,par:4,yards:372,rank:4},
        {h:4,par:5,yards:507,rank:2},{h:5,par:4,yards:322,rank:16},{h:6,par:5,yards:462,rank:14},
        {h:7,par:3,yards:213,rank:8},{h:8,par:4,yards:329,rank:12},{h:9,par:4,yards:389,rank:6},
        {h:10,par:5,yards:486,rank:7},{h:11,par:4,yards:364,rank:9},{h:12,par:4,yards:378,rank:5},
        {h:13,par:3,yards:143,rank:15},{h:14,par:4,yards:419,rank:3},{h:15,par:3,yards:125,rank:17},
        {h:16,par:4,yards:370,rank:13},{h:17,par:3,yards:185,rank:11},{h:18,par:5,yards:550,rank:1},
      ]},
      { name:'Gold', slope:119, rating:67.8, par:71, holes:[
        {h:1,par:4,yards:325,rank:10},{h:2,par:3,yards:135,rank:18},{h:3,par:4,yards:345,rank:4},
        {h:4,par:5,yards:460,rank:2},{h:5,par:4,yards:302,rank:16},{h:6,par:5,yards:434,rank:14},
        {h:7,par:3,yards:197,rank:8},{h:8,par:4,yards:276,rank:12},{h:9,par:4,yards:364,rank:6},
        {h:10,par:5,yards:447,rank:7},{h:11,par:4,yards:343,rank:9},{h:12,par:4,yards:360,rank:5},
        {h:13,par:3,yards:118,rank:15},{h:14,par:4,yards:400,rank:3},{h:15,par:3,yards:112,rank:17},
        {h:16,par:4,yards:313,rank:13},{h:17,par:3,yards:165,rank:11},{h:18,par:5,yards:505,rank:1},
      ]},
    ]
  },
  {
    id:'disney_magnolia', name:"Disney's Magnolia Golf Course", location:'Lake Buena Vista, FL',
    tees:[
      { name:'Classic', slope:141, rating:76.0, par:72, holes:[
        {h:1,par:4,yards:428,rank:3},{h:2,par:4,yards:417,rank:15},{h:3,par:3,yards:170,rank:17},
        {h:4,par:5,yards:542,rank:11},{h:5,par:4,yards:492,rank:1},{h:6,par:3,yards:231,rank:13},
        {h:7,par:4,yards:422,rank:7},{h:8,par:5,yards:614,rank:9},{h:9,par:4,yards:500,rank:5},
        {h:10,par:5,yards:526,rank:8},{h:11,par:4,yards:399,rank:14},{h:12,par:3,yards:169,rank:16},
        {h:13,par:4,yards:384,rank:18},{h:14,par:5,yards:592,rank:4},{h:15,par:3,yards:203,rank:10},
        {h:16,par:4,yards:450,rank:12},{h:17,par:4,yards:485,rank:2},{h:18,par:4,yards:492,rank:6},
      ]},
      { name:'Blue', slope:137, rating:74.0, par:72, holes:[
        {h:1,par:4,yards:428,rank:3},{h:2,par:4,yards:417,rank:15},{h:3,par:3,yards:165,rank:17},
        {h:4,par:5,yards:542,rank:11},{h:5,par:4,yards:448,rank:1},{h:6,par:3,yards:195,rank:13},
        {h:7,par:4,yards:410,rank:7},{h:8,par:5,yards:614,rank:9},{h:9,par:4,yards:431,rank:5},
        {h:10,par:5,yards:526,rank:8},{h:11,par:4,yards:385,rank:14},{h:12,par:3,yards:169,rank:16},
        {h:13,par:4,yards:375,rank:18},{h:14,par:5,yards:592,rank:4},{h:15,par:3,yards:203,rank:10},
        {h:16,par:4,yards:400,rank:12},{h:17,par:4,yards:427,rank:2},{h:18,par:4,yards:455,rank:6},
      ]},
      { name:'White', slope:130, rating:71.6, par:72, holes:[
        {h:1,par:4,yards:410,rank:3},{h:2,par:4,yards:323,rank:15},{h:3,par:3,yards:147,rank:17},
        {h:4,par:5,yards:495,rank:11},{h:5,par:4,yards:432,rank:1},{h:6,par:3,yards:175,rank:13},
        {h:7,par:4,yards:396,rank:7},{h:8,par:5,yards:550,rank:9},{h:9,par:4,yards:412,rank:5},
        {h:10,par:5,yards:515,rank:8},{h:11,par:4,yards:371,rank:14},{h:12,par:3,yards:160,rank:16},
        {h:13,par:4,yards:328,rank:18},{h:14,par:5,yards:523,rank:4},{h:15,par:3,yards:191,rank:10},
        {h:16,par:4,yards:372,rank:12},{h:17,par:4,yards:400,rank:2},{h:18,par:4,yards:442,rank:6},
      ]},
      { name:'Gold', slope:121, rating:69.0, par:72, holes:[
        {h:1,par:4,yards:365,rank:3},{h:2,par:4,yards:310,rank:15},{h:3,par:3,yards:134,rank:17},
        {h:4,par:5,yards:477,rank:11},{h:5,par:4,yards:356,rank:1},{h:6,par:3,yards:114,rank:13},
        {h:7,par:4,yards:347,rank:7},{h:8,par:5,yards:517,rank:9},{h:9,par:4,yards:335,rank:5},
        {h:10,par:5,yards:504,rank:8},{h:11,par:4,yards:317,rank:14},{h:12,par:3,yards:151,rank:16},
        {h:13,par:4,yards:311,rank:18},{h:14,par:5,yards:509,rank:4},{h:15,par:3,yards:178,rank:10},
        {h:16,par:4,yards:343,rank:12},{h:17,par:4,yards:394,rank:2},{h:18,par:4,yards:429,rank:6},
      ]},
      { name:'Red', slope:126, rating:69.6, par:72, holes:[
        {h:1,par:4,yards:325,rank:7},{h:2,par:4,yards:221,rank:13},{h:3,par:3,yards:122,rank:17},
        {h:4,par:5,yards:381,rank:11},{h:5,par:4,yards:348,rank:3},{h:6,par:3,yards:108,rank:15},
        {h:7,par:4,yards:305,rank:1},{h:8,par:5,yards:408,rank:9},{h:9,par:4,yards:325,rank:5},
        {h:10,par:5,yards:430,rank:18},{h:11,par:4,yards:309,rank:2},{h:12,par:3,yards:141,rank:10},
        {h:13,par:4,yards:293,rank:12},{h:14,par:5,yards:417,rank:16},{h:15,par:3,yards:129,rank:14},
        {h:16,par:4,yards:295,rank:8},{h:17,par:4,yards:320,rank:4},{h:18,par:4,yards:355,rank:6},
      ]},
    ]
  },
  {
    id:'kissimmee_bay', name:'Kissimmee Bay Country Club', location:'Kissimmee, FL',
    tees:[
      { name:'Gold', slope:132, rating:72.4, par:71, holes:[
        {h:1,par:5,yards:562,rank:3},{h:2,par:4,yards:372,rank:12},{h:3,par:4,yards:443,rank:1},
        {h:4,par:4,yards:364,rank:14},{h:5,par:4,yards:398,rank:13},{h:6,par:3,yards:221,rank:9},
        {h:7,par:4,yards:462,rank:7},{h:8,par:3,yards:144,rank:16},{h:9,par:5,yards:585,rank:5},
        {h:10,par:4,yards:357,rank:18},{h:11,par:5,yards:567,rank:4},{h:12,par:4,yards:381,rank:11},
        {h:13,par:3,yards:185,rank:17},{h:14,par:4,yards:415,rank:6},{h:15,par:4,yards:386,rank:2},
        {h:16,par:3,yards:166,rank:15},{h:17,par:4,yards:416,rank:10},{h:18,par:4,yards:422,rank:8},
      ]},
      { name:'Blue', slope:130, rating:69.3, par:71, holes:[
        {h:1,par:5,yards:517,rank:3},{h:2,par:4,yards:333,rank:12},{h:3,par:4,yards:396,rank:1},
        {h:4,par:4,yards:350,rank:14},{h:5,par:4,yards:347,rank:13},{h:6,par:3,yards:185,rank:9},
        {h:7,par:4,yards:394,rank:7},{h:8,par:3,yards:118,rank:16},{h:9,par:5,yards:525,rank:5},
        {h:10,par:4,yards:319,rank:18},{h:11,par:5,yards:521,rank:4},{h:12,par:4,yards:316,rank:11},
        {h:13,par:3,yards:139,rank:17},{h:14,par:4,yards:373,rank:6},{h:15,par:4,yards:328,rank:2},
        {h:16,par:3,yards:141,rank:15},{h:17,par:4,yards:333,rank:10},{h:18,par:4,yards:373,rank:8},
      ]},
      // White tee: scan the physical scorecard at the course to add exact yardages
    ]
  },
  {
    id:'disney_lbv', name:"Disney's Lake Buena Vista Golf Course", location:'Lake Buena Vista, FL',
    tees:[
      { name:'Blue', slope:133, rating:72.3, par:72, holes:[
        {h:1,par:5,yards:514,rank:3},{h:2,par:3,yards:176,rank:15},{h:3,par:4,yards:409,rank:7},
        {h:4,par:4,yards:382,rank:9},{h:5,par:4,yards:390,rank:11},{h:6,par:4,yards:354,rank:13},
        {h:7,par:3,yards:157,rank:17},{h:8,par:5,yards:524,rank:1},{h:9,par:4,yards:381,rank:5},
        {h:10,par:4,yards:375,rank:18},{h:11,par:4,yards:449,rank:2},{h:12,par:3,yards:208,rank:14},
        {h:13,par:4,yards:407,rank:16},{h:14,par:5,yards:521,rank:12},{h:15,par:4,yards:384,rank:8},
        {h:16,par:3,yards:200,rank:10},{h:17,par:5,yards:533,rank:6},{h:18,par:4,yards:438,rank:4},
      ]},
      { name:'White', slope:129, rating:70.2, par:72, holes:[
        {h:1,par:5,yards:495,rank:3,rankW:7},{h:2,par:3,yards:159,rank:15,rankW:15},{h:3,par:4,yards:377,rank:7,rankW:9},
        {h:4,par:4,yards:364,rank:9,rankW:11},{h:5,par:4,yards:372,rank:11,rankW:5},{h:6,par:4,yards:339,rank:13,rankW:13},
        {h:7,par:3,yards:128,rank:17,rankW:17},{h:8,par:5,yards:508,rank:1,rankW:1},{h:9,par:4,yards:372,rank:5,rankW:3},
        {h:10,par:4,yards:368,rank:18,rankW:14},{h:11,par:4,yards:429,rank:2,rankW:4},{h:12,par:3,yards:189,rank:14,rankW:18},
        {h:13,par:4,yards:340,rank:16,rankW:10},{h:14,par:5,yards:501,rank:12,rankW:12},{h:15,par:4,yards:357,rank:8,rankW:8},
        {h:16,par:3,yards:177,rank:10,rankW:16},{h:17,par:5,yards:513,rank:6,rankW:6},{h:18,par:4,yards:401,rank:4,rankW:2},
      ]},
      { name:'Gold', slope:125, rating:68.5, par:72, holes:[
        {h:1,par:5,yards:467,rank:3},{h:2,par:3,yards:139,rank:15},{h:3,par:4,yards:353,rank:7},
        {h:4,par:4,yards:351,rank:9},{h:5,par:4,yards:348,rank:11},{h:6,par:4,yards:317,rank:13},
        {h:7,par:3,yards:94,rank:17},{h:8,par:5,yards:480,rank:1},{h:9,par:4,yards:344,rank:5},
        {h:10,par:4,yards:345,rank:18},{h:11,par:4,yards:410,rank:2},{h:12,par:3,yards:158,rank:14},
        {h:13,par:4,yards:313,rank:16},{h:14,par:5,yards:457,rank:12},{h:15,par:4,yards:326,rank:8},
        {h:16,par:3,yards:156,rank:10},{h:17,par:5,yards:491,rank:6},{h:18,par:4,yards:370,rank:4},
      ]},
      { name:'Red', slope:119, rating:69.7, par:73, holes:[
        {h:1,par:5,yards:421,rank:7},{h:2,par:3,yards:126,rank:15},{h:3,par:4,yards:288,rank:9},
        {h:4,par:4,yards:277,rank:11},{h:5,par:4,yards:296,rank:5},{h:6,par:4,yards:258,rank:13},
        {h:7,par:3,yards:77,rank:17},{h:8,par:5,yards:442,rank:1},{h:9,par:4,yards:304,rank:3},
        {h:10,par:4,yards:325,rank:4},{h:11,par:5,yards:398,rank:14},{h:12,par:3,yards:115,rank:18},
        {h:13,par:4,yards:286,rank:10},{h:14,par:5,yards:423,rank:12},{h:15,par:4,yards:284,rank:8},
        {h:16,par:3,yards:137,rank:16},{h:17,par:5,yards:433,rank:6},{h:18,par:4,yards:314,rank:2},
      ]},
    ]
  },
  {
    id:'tpc_sawgrass', name:'TPC Sawgrass (Stadium)', location:'Ponte Vedra Beach, FL',
    tees:[
      { name:'TPC', slope:155, rating:76.4, par:72, holes:[
        {h:1,par:4,yards:423,rank:11,rankW:11},{h:2,par:5,yards:532,rank:15,rankW:1},{h:3,par:3,yards:177,rank:17,rankW:17},
        {h:4,par:4,yards:384,rank:9,rankW:5},{h:5,par:4,yards:471,rank:3,rankW:7},{h:6,par:4,yards:393,rank:13,rankW:13},
        {h:7,par:4,yards:451,rank:1,rankW:9},{h:8,par:3,yards:237,rank:7,rankW:15},{h:9,par:5,yards:602,rank:5,rankW:3},
        {h:10,par:4,yards:424,rank:12,rankW:10},{h:11,par:5,yards:558,rank:8,rankW:2},{h:12,par:4,yards:369,rank:16,rankW:14},
        {h:13,par:3,yards:181,rank:18,rankW:18},{h:14,par:4,yards:481,rank:4,rankW:12},{h:15,par:4,yards:470,rank:6,rankW:8},
        {h:16,par:5,yards:523,rank:10,rankW:4},{h:17,par:3,yards:137,rank:14,rankW:16},{h:18,par:4,yards:462,rank:2,rankW:6},
      ]},
      // Blue / Blended / Green tees: scan the physical scorecard at the course to add exact yardages
    ],
  },
];

// ─── Helpers ─────────────────────────────────────────────────────────────────
const genCode = (len = 6) => Math.random().toString(36).slice(2, 2 + len).toUpperCase();
const courseHcp = (hi: number, slope: number) => Math.round((hi * slope) / 113);
/** Slope to use for a player based on gender and tee data */
const effectiveSlope = (tee: Tee, gender?: 'M' | 'F') =>
  gender === 'F' && tee.slopeW ? tee.slopeW : tee.slope;
/** HCP rank to use for a hole based on player gender */
const effectiveRank = (hole: Hole, gender?: 'M' | 'F') =>
  gender === 'F' && hole.rankW != null ? hole.rankW : hole.rank;

/**
 * HANDICAP CALCULATION RULES BY FORMAT
 * 
 * Modified Scramble & 2-Man Scramble:
 * - Team Handicap = 35% of lower course handicap + 15% of higher course handicap (rounded)
 * - Example: Players with CH 8 and 21 → (8×0.35)+(21×0.15) = 2.8+3.15 = 6
 * 
 * Best Ball:
 * - Each player gets 90% of their course handicap
 * - Lowest 90% player plays scratch (0)
 * - Others get strokes = 90% of (their 90% CH - lowest 90% CH), rounded
 * - Example: CHs 4,12,15,20 → 90%: 3.6,10.8,13.5,18.0 → Strokes: 0,7,10,14
 * 
 * Alternate Shot:
 * - Team Handicap = Sum of both course handicaps ÷ 2, rounded
 * - Strokes allocated to higher handicap team on hardest holes
 * - Example: Team A (CH 8+20=28→14) vs Team B (CH 5+9=14→7) → Team A gets 7 strokes
 * 
 * Singles:
 * - Full course handicap for each player
 * - Strokes based on difference between opponents
 */
const pairingPlayingHcp = (ids: string[], format: string, tee: Tee, players: Player[]) => {
  if (!tee || !ids?.length) return 0;
  const fmt = FORMATS[format];
  const courseHcps = ids.map(id => { 
    const p = players.find(x => x.id === id); 
    return courseHcp(p?.handicapIndex ?? 0, effectiveSlope(tee, p?.gender)); 
  });

  // Singles - Full handicap
  if (fmt.hcpType === 'full')  return courseHcps[0] ?? 0;

  // Modified Scramble & 2-Man Scramble: 35% lower + 15% higher
  if (format === 'modifiedscramble' || format === 'scramble') {
    if (courseHcps.length < 2) return 0;
    const [lower, higher] = courseHcps[0] <= courseHcps[1] 
      ? [courseHcps[0], courseHcps[1]] 
      : [courseHcps[1], courseHcps[0]];
    return Math.round(lower * 0.35 + higher * 0.15);
  }

  // Greensomes: 60% lower + 40% higher
  if (format === 'greensomes') {
    if (courseHcps.length < 2) return 0;
    const [lower, higher] = courseHcps[0] <= courseHcps[1] 
      ? [courseHcps[0], courseHcps[1]] 
      : [courseHcps[1], courseHcps[0]];
    return Math.round(lower * 0.6 + higher * 0.4);
  }

  // Alternate Shot: 50% of combined handicaps
  if (format === 'alternateshot') {
    return Math.round(courseHcps.reduce((a,b)=>a+b,0) / 2);
  }

  // Best Ball: This is a team handicap placeholder - actual player strokes calculated in matchplay
  // For display purposes, show the average 90% handicap
  if (format === 'bestball') {
    return courseHcps.length > 0 ? Math.round(courseHcps.reduce((a,b)=>a+b,0) / courseHcps.length * 0.9) : 0;
  }

  return 0;
};

// ─── Input Validation ────────────────────────────────────────────────────────
// Validation utilities for all user inputs to prevent invalid data
const validation = {
  playerName: (name: string): { valid: boolean; error?: string } => {
    if (!name || name.trim().length === 0) {
      return { valid: false, error: 'Player name cannot be empty' };
    }
    
    const trimmed = name.trim();
    
    if (trimmed.length < 1 || trimmed.length > 50) {
      return { valid: false, error: 'Player name must be 1-50 characters' };
    }
    
    // Allow letters, spaces, hyphens, apostrophes only
    const validNamePattern = /^[a-zA-Z\s\-']+$/;
    if (!validNamePattern.test(trimmed)) {
      return { valid: false, error: 'Player name can only contain letters, spaces, hyphens, and apostrophes' };
    }
    
    return { valid: true };
  },

  tournamentId: (id: string): { valid: boolean; error?: string } => {
    if (!id || id.trim().length === 0) {
      return { valid: false, error: 'Tournament ID cannot be empty' };
    }
    
    const trimmed = id.trim().toUpperCase();
    
    if (trimmed.length !== 6) {
      return { valid: false, error: 'Tournament ID must be exactly 6 characters' };
    }
    
    // Must be uppercase letters and numbers only
    const validIdPattern = /^[A-Z0-9]{6}$/;
    if (!validIdPattern.test(trimmed)) {
      return { valid: false, error: 'Tournament ID must contain only uppercase letters and numbers' };
    }
    
    return { valid: true };
  },

  passcode: (passcode: string): { valid: boolean; error?: string } => {
    if (!passcode || passcode.length === 0) {
      return { valid: false, error: 'Passcode cannot be empty' };
    }
    
    if (passcode.length < 4) {
      return { valid: false, error: 'Passcode must be at least 4 characters' };
    }
    
    if (passcode.length > 50) {
      return { valid: false, error: 'Passcode is too long (max 50 characters)' };
    }
    
    return { valid: true };
  },

  handicapIndex: (handicap: number | string): { valid: boolean; error?: string } => {
    const num = typeof handicap === 'string' ? parseFloat(handicap) : handicap;
    
    if (isNaN(num)) {
      return { valid: false, error: 'Handicap must be a valid number' };
    }
    
    if (num < -10 || num > 54) {
      return { valid: false, error: 'Handicap must be between -10 and 54' };
    }
    
    return { valid: true };
  },

  score: (score: number | string, holePar?: number): { valid: boolean; error?: string } => {
    const num = typeof score === 'string' ? parseInt(score, 10) : score;
    
    if (isNaN(num)) {
      return { valid: false, error: 'Score must be a valid number' };
    }
    
    if (!Number.isInteger(num)) {
      return { valid: false, error: 'Score must be a whole number' };
    }
    
    if (num < 1 || num > 15) {
      return { valid: false, error: 'Score must be between 1 and 15' };
    }
    
    // Optional: warn if score is extremely high compared to par
    if (holePar && num > holePar + 6) {
      // Allow it but could add a warning in the future
    }
    
    return { valid: true };
  },

  // Helper to validate and sanitize player name
  sanitizePlayerName: (name: string): string => {
    return name.trim().replace(/\s+/g, ' '); // Remove extra spaces
  },

  // Helper to validate and sanitize tournament ID
  sanitizeTournamentId: (id: string): string => {
    return id.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  }
};

const matchplayStrokes = (hcp1: number, hcp2: number, rank: number) => {
  const diff = Math.abs(hcp1-hcp2);
  const base = Math.floor(diff / 18);
  const extra = (diff % 18 > 0 && rank <= (diff % 18)) ? 1 : 0;
  const gets = base + extra;
  return hcp1>hcp2 ? {t1:gets,t2:0} : hcp2>hcp1 ? {t1:0,t2:gets} : {t1:0,t2:0};
};

// Best Ball: Calculate individual player strokes based on 90% allowance
// Best Ball strokes: Calculate per pairing independently
// Each pairing (e.g., Team 1 Pair 1 vs Team 2 Pair 1) has its own stroke allocation
// Strokes are based on individual player handicaps within that specific pairing
const bestBallStrokes = (m: Match, pairingKey: string, oppPairingKey: string, rank: number, tee: Tee, players: Player[]): Record<string,number> => {
  // Get only the players in THIS pairing matchup
  const thisPairingIds = ((m.pairings?.[pairingKey] ?? [])).filter(Boolean);
  const oppPairingIds = ((m.pairings?.[oppPairingKey] ?? [])).filter(Boolean);
  const allPairingIds = [...thisPairingIds, ...oppPairingIds];
  
  // Calculate 90% of course handicap for each player in this pairing
  const playerHcps = allPairingIds.map(id => {
    const p = players.find(x => x.id === id);
    const ch = courseHcp(p?.handicapIndex ?? 0, effectiveSlope(tee, p?.gender));
    return { id, hcp90: ch * 0.9 };
  });
  
  // Find the lowest 90% handicap within this pairing
  const lowest = playerHcps.length > 0 ? Math.min(...playerHcps.map(p => p.hcp90)) : 0;
  
  // Calculate strokes for each player relative to lowest in THIS pairing
  // 90% of 90% = 81% total (USGA Best Ball rules)
  const strokes: Record<string,number> = {};
  for (const {id, hcp90} of playerHcps) {
    const diff = Math.round((hcp90 - lowest) * 0.9);
    // Base strokes (full 18s) + extra stroke if rank is within remainder
    const baseStrokes = Math.floor(diff / 18);
    const extraStroke = (rank <= (diff % 18)) ? 1 : 0;
    strokes[id] = baseStrokes + extraStroke;
  }
  
  return strokes;
};

const skinsStrokes = (pHcps: Record<string,number>, rank: number, globalMin?: number) => {
  const out: Record<string,number> = {};
  const vals = Object.values(pHcps||{}).filter(v => v > 0);
  if (!vals.length) return out;
  const minHcp = globalMin !== undefined ? globalMin : Math.min(...vals);
  for (const [k,hcp] of Object.entries(pHcps||{})) {
    if (!hcp) { out[k] = 0; continue; }
    const diff = hcp - minHcp;
    if (diff <= 0) { out[k] = 0; continue; }
    const base = Math.floor(diff / 18);
    const extra = (diff % 18 > 0 && rank <= (diff % 18)) ? 1 : 0;
    out[k] = base + extra;
  }
  return out;
};

// Normalise a raw Firebase score value to (number|null)[].
// Firebase stores arrays but strips trailing nulls; when using per-hole paths
// it returns an object keyed by index strings. Both are handled here.
const normalizeHoles = (val: unknown, len: number): (number|null)[] => {
  if (Array.isArray(val)) {
    const arr = val as (number|null)[];
    if (arr.length >= len) return arr;
    return [...arr, ...Array(len - arr.length).fill(null)];
  }
  if (val && typeof val === 'object') {
    const arr: (number|null)[] = Array(len).fill(null);
    Object.entries(val as Record<string,unknown>).forEach(([k,v]) => {
      const i = parseInt(k, 10);
      if (!isNaN(i) && i < len) arr[i] = typeof v === 'number' ? v : null;
    });
    return arr;
  }
  return Array(len).fill(null);
};

// Lowest HC across ALL pairings in ALL matches — the global baseline for skins.
// Returns undefined (not 0) when there are no positive handicaps, so callers
// can fall back to the per-match minimum rather than treating 0 as the baseline
// (which would give every pairing strokes relative to scratch and make the ★
// skin-stroke indicator appear for all pairings simultaneously).
const globalSkinMinHcp = (matches: Match[]): number | undefined => {
  const vals = matches.flatMap(mx => Object.values(mx.pairingHcps||{}).filter(v => v > 0));
  return vals.length ? Math.min(...vals) : undefined;
};

const calcMatchPts = (m: Match) => {
  const fmt = FORMATS[m.format];
  if (!fmt) return 0;
  if (fmt.perHole) return 0.5;
  return fmt.pointsPerMatchup * fmt.numMatchups * (m.holes===18 ? 2 : 1);
};

// ─── Global Skins Calculation (across all matches) ───────────────────────────
// Skins are awarded to the single pairing (or individual in singles) with the unique lowest net score
// across ALL matches for each hole
type SkinEntry = { matchId: string; pk: string; playerIds: string[]; net: number };
const calcGlobalSkinsForHole = (
  hole: number,
  matches: Match[],
  allScores: Record<string, Record<string, (number|null)[]>>,
  getTeeForMatch: (m: Match|null) => Tee|null,
  players?: Player[]
): SkinEntry | null => {
  const allEntries: SkinEntry[] = [];
  let expectedEntries = 0;

  for (const m of matches) {
    const tee = getTeeForMatch(m);
    if (!tee) continue;
    const hd = tee.holes.find(x => x.h === hole);
    if (!hd) continue;
    const scores = allScores[m.id] ?? {};

    const scoreIdx = hole - m.startHole;
    if (scoreIdx < 0 || scoreIdx >= m.holes) continue;

    const fmt = FORMATS[m.format];
    const isSingles = fmt?.ppp === 1;
    const isBestBall = m.format === 'bestball';

    const allPkKeys = Object.keys(m.pairings??{}).filter(k => ((m.pairings??{})[k]?.length ?? 0) > 0);

    // Global minimum across ALL matches — ensures fair cross-match skins.
    // The indicator also uses this same baseline so the ★ and displayed net
    // are always consistent with the award calculation.
    const skinSt = skinsStrokes(m.pairingHcps, hd.rank, globalSkinMinHcp(matches));

    for (const pk of allPkKeys) {
      const ids = (m.pairings??{})[pk] ?? [];
      if (ids.length === 0) continue;

      if (isBestBall) {
        // Best Ball skins: all 8 individual players compete, each on their own ball.
        // Minimum = lowest individual course HC among all 8 players in this match.
        expectedEntries += ids.length;
        const allMatchPlayerIds = (Object.values(m.pairings||{}).flat().filter(Boolean)) as string[];
        const allMatchHcps = allMatchPlayerIds.map(pid => {
          const pl = players?.find(x => x.id === pid);
          return pl ? courseHcp(pl.handicapIndex ?? 0, effectiveSlope(tee, pl.gender)) : 0;
        }).filter(v => v > 0);
        const matchMinHcp = allMatchHcps.length ? Math.min(...allMatchHcps) : 0;
        for (const playerId of ids) {
          const raw = scores[playerId]?.[scoreIdx] ?? null;
          if (raw == null) continue;
          const pl = players?.find(x => x.id === playerId);
          const myHcp = pl ? courseHcp(pl.handicapIndex ?? 0, effectiveSlope(tee, pl.gender)) : 0;
          const diff = myHcp - matchMinHcp;
          let playerStrokes = 0;
          if (diff > 0 && matchMinHcp > 0) {
            const base = Math.floor(diff / 18);
            const extra = (diff % 18 > 0 && effectiveRank(hd, pl?.gender) <= (diff % 18)) ? 1 : 0;
            playerStrokes = base + extra;
          }
          allEntries.push({ matchId: m.id, pk, playerIds: [playerId], net: raw - playerStrokes });
        }
      } else if (isSingles) {
        // Singles skins: per-match minimum already in skinSt (each slot = 1 individual player)
        expectedEntries += ids.length;
        for (const playerId of ids) {
          const raw = scores[playerId]?.[scoreIdx] ?? null;
          if (raw == null) continue;
          allEntries.push({ matchId: m.id, pk, playerIds: [playerId], net: raw - (skinSt[pk] || 0) });
        }
      } else {
        // Team formats: 1 entry per pairing
        expectedEntries += 1;
        const pid = ids[0];
        const raw = scores[pid]?.[scoreIdx] ?? null;
        if (raw == null) continue;
        allEntries.push({ matchId: m.id, pk, playerIds: ids, net: raw - (skinSt[pk] || 0) });
      }
    }
  }

  // Only award a skin when ALL expected participants have entered scores.
  // Prevents premature skin awards while a hole is still being played.
  if (allEntries.length === 0 || allEntries.length < expectedEntries) return null;
  const best = Math.min(...allEntries.map(e => e.net));
  const winners = allEntries.filter(e => e.net === best);
  if (winners.length === 1) return winners[0];
  return null;
};

const blankTee = (): Tee => ({name:'',slope:113,rating:72,par:72,holes:Array.from({length:18},(_,i)=>({h:i+1,par:4,yards:0,rank:i+1,rankW:i+1}))});

// ─── Scorecard Photo OCR Helpers ──────────────────────────────────────────────
// All processing happens in the browser — zero API cost.

/** Greyscale + contrast-boost the uploaded image for better OCR accuracy. */
function preprocessForOCR(src: string): Promise<string> {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      // Scale up to at least 2000px wide so Tesseract has plenty of pixels
      const scale = Math.max(1, Math.min(4, 2000 / img.width));
      const w = Math.round(img.width * scale);
      const h = Math.round(img.height * scale);
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d')!;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, w, h);
      const d = ctx.getImageData(0, 0, w, h);
      // Step 1: greyscale
      const grey = new Uint8Array(w * h);
      for (let i = 0; i < d.data.length; i += 4) {
        grey[i >> 2] = Math.round(0.299 * d.data[i] + 0.587 * d.data[i+1] + 0.114 * d.data[i+2]);
      }
      // Step 2: Otsu threshold for binarisation (handles variable lighting)
      const hist = new Array(256).fill(0);
      for (let j = 0; j < grey.length; j++) hist[grey[j]]++;
      const total = grey.length;
      let sum = 0;
      for (let i = 0; i < 256; i++) sum += i * hist[i];
      let sumB = 0, wB = 0, max = 0, thresh = 128;
      for (let i = 0; i < 256; i++) {
        wB += hist[i]; if (!wB) continue;
        const wF = total - wB; if (!wF) break;
        sumB += i * hist[i];
        const mB = sumB / wB, mF = (sum - sumB) / wF;
        const between = wB * wF * (mB - mF) * (mB - mF);
        if (between > max) { max = between; thresh = i; }
      }
      // Step 3: write binarised pixels + boost contrast around threshold
      for (let i = 0; i < d.data.length; i += 4) {
        const g = grey[i >> 2];
        // Soft binarise: values well below thresh → black, well above → white
        const c = g < thresh ? Math.max(0, g - 20) : Math.min(255, g + 20);
        d.data[i] = d.data[i+1] = d.data[i+2] = c;
      }
      ctx.putImageData(d, 0, 0);
      resolve(canvas.toDataURL('image/png'));
    };
    img.src = src;
  });
}

/**
 * Parse raw OCR text from a scorecard photo into an array of Tee objects.
 *
 * Each Tee object contains, per hole: par, yards, men's HCP rank (rank),
 * and women's HCP rank (rankW). The Tee itself carries men's and women's
 * slope/rating when both are printed on the card.
 *
 * Supported layouts:
 *   Layout A – row-per-tee: one yardage row per tee (9 or 18 holes wide),
 *     shared par row, shared or labelled men's/women's HCP rows.
 *   Layout B – column-per-hole: each row = one hole with yardage(s)/par/HCP cols.
 */
function parseScorecardOCR(rawText: string): Tee[] {
  const lines = rawText.split('\n').map(l => l.trim()).filter(Boolean);

  // ── Helpers ──────────────────────────────────────────────────────────────
  const TEE_RE = /\b(GOLD|BLUE|WHITE|RED|BLACK|SILVER|GREEN|BRONZE|CHAMPIONSHIP|MENS?|LADIES?|SENIOR)\b/i;
  const normName = (s: string) => s[0].toUpperCase() + s.slice(1).toLowerCase();

  const isHoleNumRow = (a: number[]) => {
    if (a.length !== 9) return false;
    const s = [...a].sort((x, y) => x - y);
    return (s[0] === 1  && s[8] === 9  && new Set(s).size === 9) ||
           (s[0] === 10 && s[8] === 18 && new Set(s).size === 9);
  };
  const isYards9  = (a: number[]) => a.length === 9  && a.every(n => n >= 80 && n <= 900);
  const isYards18 = (a: number[]) => a.length === 18 && a.every(n => n >= 80 && n <= 900);
  const isPar9    = (a: number[]) => a.length === 9  && a.every(n => n >= 3 && n <= 5);
  const isPar18   = (a: number[]) => a.length === 18 && a.every(n => n >= 3 && n <= 5);
  const isHcp9    = (a: number[]) =>
    a.length === 9 && !isHoleNumRow(a) && a.every(n => n >= 1 && n <= 18) && new Set(a).size === 9;
  const isHcp18   = (a: number[]) =>
    a.length === 18 && a.every(n => n >= 1 && n <= 18) && new Set(a).size === 18;

  const findChunk = (nums: number[], pred: (c: number[]) => boolean, size = 9): number[] | null => {
    for (let i = 0; i + size <= nums.length; i++) {
      const chunk = nums.slice(i, i + size);
      if (pred(chunk)) return chunk;
    }
    return null;
  };

  const dedup = (rows: number[][]): number[][] => {
    const seen = new Set<string>();
    return rows.filter(r => { const k = r.join(','); if (seen.has(k)) return false; seen.add(k); return true; });
  };

  const ns = (line: string) => (line.match(/\b\d+\b/g) ?? []).map(Number);

  // ── Pass 1: Ratings, slopes, and tee-name context ────────────────────────
  let defaultSlopeM = 113, defaultSlopeW = 113;
  let defaultRatingM = 72.0, defaultRatingW = 72.0;
  let hasWomenRating = false;

  const teeRatingsM = new Map<string, { slope: number; rating: number }>();
  const teeRatingsW = new Map<string, { slope: number; rating: number }>();

  let lastTeeName = '';
  let womenContext = false; // true when last gender label was women's

  for (const line of lines) {
    // Track tee colour
    const tm = line.match(TEE_RE);
    if (tm) { lastTeeName = normName(tm[1]); womenContext = false; }

    // Gender context markers
    if (/\b(WOMEN|LADIES|W\/|\/ ?W)\b/i.test(line)) womenContext = true;
    if (/\b(MEN|MENS|M\/|\/ ?M)\b/i.test(line) && !/WOMEN/i.test(line)) womenContext = false;

    const rm = line.match(/\b(6[0-9]|7[0-9])\.(\d)\b/);
    if (rm) {
      const r = parseFloat(rm[0]);
      const nums = ns(line);
      const sl = nums.find(n => n >= 55 && n <= 155) ?? (womenContext ? defaultSlopeW : defaultSlopeM);
      if (womenContext) {
        hasWomenRating = true;
        if (lastTeeName) teeRatingsW.set(lastTeeName, { slope: sl, rating: r });
        else { defaultRatingW = r; defaultSlopeW = sl; }
      } else {
        if (lastTeeName) teeRatingsM.set(lastTeeName, { slope: sl, rating: r });
        else { defaultRatingM = r; defaultSlopeM = sl; }
      }
    }
  }

  // ── Pass 2: Layout detection ──────────────────────────────────────────────
  const colCandidates = lines.filter(l => {
    const n = ns(l);
    return n.length >= 4 && n.length <= 10 && n[0] >= 1 && n[0] <= 18;
  });
  const longLineCount = lines.filter(l => ns(l).length >= 10).length;
  const uniqueFirstNums = new Set(colCandidates.map(l => ns(l)[0]));
  const useLayoutB = uniqueFirstNums.size >= 9 && colCandidates.length >= 9
    && colCandidates.length > longLineCount;

  if (useLayoutB) {
    // ── Layout B: column-per-hole ─────────────────────────────────────────
    const holeMap = new Map<number, Hole>();
    for (const line of colCandidates) {
      const nums = ns(line);
      const hNum = nums[0];
      if (hNum < 1 || hNum > 18 || holeMap.has(hNum)) continue;

      const parIdx = nums.findIndex((n, i) => i > 0 && n >= 3 && n <= 5);
      const parVal = parIdx >= 0 ? nums[parIdx] : 4;
      const yardsVal = nums.find(n => n >= 80 && n <= 900) ?? 0;

      // HCP: first 1-18 value after par column
      const hcpSearchFrom = parIdx >= 0 ? parIdx + 1 : nums.length;
      const remaining = nums.slice(hcpSearchFrom);
      const hcpVals = remaining.filter(n => n >= 1 && n <= 18);
      const rankVal  = hcpVals[0] ?? hNum; // men's HCP
      const rankWVal = hcpVals[1] ?? rankVal; // women's HCP (second 1-18 after par)

      holeMap.set(hNum, { h: hNum, par: parVal, yards: yardsVal, rank: rankVal, rankW: rankWVal });
    }

    if (holeMap.size >= 9) {
      const holes = Array.from(holeMap.values()).sort((a, b) => a.h - b.h);
      const totalPar = holes.reduce((s, h) => s + h.par, 0);
      const teeName = Array.from(teeRatingsM.keys())[0] ?? 'Main';
      const { slope, rating } = teeRatingsM.get(teeName) ?? { slope: defaultSlopeM, rating: defaultRatingM };
      const { slope: slopeW, rating: ratingW } = teeRatingsW.get(teeName) ?? { slope: defaultSlopeW, rating: defaultRatingW };
      return [{ name: teeName, slope, rating,
        ...(hasWomenRating ? { slopeW, ratingW } : {}),
        par: totalPar, holes }];
    }
  }

  // ── Layout A: row-per-tee ─────────────────────────────────────────────────
  const teeYards  = new Map<string, number[][]>();
  const parRows:  number[][] = [];
  const hcpMRows: number[][] = []; // men's HCP
  const hcpWRows: number[][] = []; // women's HCP

  let currentTee = 'Main';
  let genderCtx: 'M' | 'W' | null = null; // last gender context seen before HCP row

  for (const line of lines) {
    const tm = line.match(TEE_RE);
    if (tm) {
      currentTee = normName(tm[1]);
      if (!teeYards.has(currentTee)) teeYards.set(currentTee, []);
      genderCtx = null;
    }

    // Gender label on its own line (before the HCP data row)
    if (/\b(WOMEN|LADIES|W\.?HCP|WHCP|HCP ?W)\b/i.test(line)) genderCtx = 'W';
    if (/\b(MEN\.?HCP|MHCP|HCP ?M)\b/i.test(line) && !/WOMEN/i.test(line)) genderCtx = 'M';

    const nums = ns(line);
    if (nums.length < 9) continue;

    // Try 18-hole rows first (all 18 on one line)
    const full18 = nums.slice(0, 18);
    if (isYards18(full18)) {
      if (!teeYards.has(currentTee)) teeYards.set(currentTee, []);
      teeYards.get(currentTee)!.push(full18.slice(0, 9), full18.slice(9));
      continue;
    }
    if (isPar18(full18)) {
      parRows.push(full18.slice(0, 9), full18.slice(9));
      continue;
    }
    if (isHcp18(full18)) {
      const target = genderCtx === 'W' ? hcpWRows : hcpMRows;
      target.push(full18.slice(0, 9), full18.slice(9));
      continue;
    }

    // Try 9-hole chunks via sliding window
    const yc = findChunk(nums, isYards9);
    if (yc) {
      if (!teeYards.has(currentTee)) teeYards.set(currentTee, []);
      teeYards.get(currentTee)!.push(yc);
      continue;
    }
    const pc = findChunk(nums, isPar9);
    if (pc) { parRows.push(pc); continue; }

    const hc = findChunk(nums, isHcp9);
    if (hc) {
      const target = genderCtx === 'W' ? hcpWRows : hcpMRows;
      target.push(hc);
    }
  }

  // If no gender-labelled rows found, try to split the collected HCP rows:
  // first N rows = men's, next N rows = women's
  if (hcpWRows.length === 0 && hcpMRows.length >= 4) {
    const half = Math.floor(hcpMRows.length / 2);
    hcpWRows.push(...hcpMRows.splice(half));
  }

  const up = dedup(parRows);
  const uhM = dedup(hcpMRows);
  const uhW = dedup(hcpWRows);

  const par18 = [...(up[0] ?? []), ...(up[1] ?? [])];
  const hcpM18 = [...(uhM[0] ?? []), ...(uhM[1] ?? [])];
  const hcpW18 = uhW.length >= 2
    ? [...uhW[0], ...uhW[1]]
    : uhW.length === 1
      ? [...uhW[0], ...uhW[0]] // single 9-hole row — use same for back 9 as placeholder
      : hcpM18; // no women's data — default to men's

  const results: Tee[] = [];
  for (const [name, yardsRowArr] of Array.from(teeYards)) {
    const uy = dedup(yardsRowArr);
    const yards18 = [...(uy[0] ?? []), ...(uy[1] ?? [])];
    if (!yards18.some(y => y > 0)) continue;

    const { slope, rating } = teeRatingsM.get(name)
      ?? { slope: defaultSlopeM, rating: defaultRatingM };
    const { slope: slopeW, rating: ratingW } = teeRatingsW.get(name)
      ?? { slope: defaultSlopeW, rating: defaultRatingW };

    const holeCount = Math.max(yards18.length, par18.length, 9);
    const holes: Hole[] = Array.from({ length: holeCount }, (_, i) => ({
      h: i + 1,
      par:   par18[i]  ?? 4,
      yards: yards18[i] ?? 0,
      rank:  hcpM18[i] ?? (i + 1),
      rankW: hcpW18[i] ?? hcpM18[i] ?? (i + 1),
    }));
    const totalPar = par18.length ? par18.reduce((a, b) => a + b, 0) : holes.reduce((s, h) => s + h.par, 0);
    results.push({
      name, slope, rating, par: totalPar, holes,
      ...(hasWomenRating ? { slopeW, ratingW } : {}),
    });
  }

  return results.length > 0
    ? results
    : [{ name: 'Main', slope: defaultSlopeM, rating: defaultRatingM, par: 72, holes: [] }];
}

// ─── Whitesboro Warriors Logo (real school logo) ─────────────────────────────
const WARRIOR_LOGO = "data:image/png;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCADhAOEDASIAAhEBAxEB/8QAHQAAAgIDAQEBAAAAAAAAAAAAAAgGBwQFCQMCAf/EAE0QAAEDAwMCBAMFBAcECAQHAAECAwQFBhEAByESMQgTIkEUUWEVMkJxgSNSkbEWM1NicqHBFySCogk0NkNzktHwGCUn4TU3RFV1w9L/xAAaAQADAQEBAQAAAAAAAAAAAAAAAwUEBgIB/8QANBEAAQMCAgYJBAIDAQAAAAAAAQACAwQRITEFEhNBUWEiMnGRobHB0fAUI4HhQvEVM1Ki/9oADAMBAAIRAxEAPwBy9GjRoQjRo0aEI0aNGhCNGvl5xtlpbrziG20AqUtRwEgdyT7aozcrxJ2pQHHoFrtG4pyCUl5CuiKkgkHC+6+3dIwcjBOmxQSTGzBdKlnjhF3myvUkAZJwNVpdu+u2duqLS7haqb4IBapo+IxnP40+j25HVkfLSe7hbnXpfLixX6y6YZ7QY/7KOOB3QD6u2fUTg5xjRZG19+XitBoduS1RlKAMyQPIjpBOCeteOrHuEdSvpqtHopjG607rfOKkP0s+R2rAy6uG6PFXUnkLbtq2GIpUgdD054uKQrPPoTgEY+o1XVc363Tqjzqhchp7bqOgswo6EJA+aSQVg/UK1ZtreFN0tpduu6ktkoPUzTWs9Cs8ftHB6hj+6NSt7bnw82W4+3Xp9JVJQ0C4xUKoFugD3S0FdWT8gDpjZaGM2jZrHsv5rwYq6QXkfqjtt5JVpt6XhNZUxNu+4JLKvvNvVR5aD+hVjWjJzySST76b57c7w5UWnIap9Mp01KOEtM0JRXj83UJz/HXtB8Rm0sRIbg0aqMJ7BLNNaSP4BeniskA6MJ8vRZzRRuPTnHn6pOzwSCCCO4I1t6bdl00xjyKZdNcgs/2capPNJ/glQGmwl+JLap9JblUusOjsUu09s/zXryhbr+HiqRXPjKbToJXkKbkUHKlfq0hX89BrJSOlCfP0QKKJp6M48vVUDQt7t0aQI6GrslSmWDkNTEIfC/opSh1kf8WrGtbxU1+OW27kt2FOR1kuOw1llQTjgBKsjOffOrAjWH4dr1TGj0SRRBIXlxDMCpeVIUPkpsq6x+RA1G7o8KkJ1CnrXul5lXrUGZzQcQT+FIUnBA9skK0h09FIbSM1T2W8lobBXRi8b9Ydvup/Z3iD23uANNSqoqiSlhILdQT0ICiOR5n3cD5kgatSJIjy4rUqI+1IjvIDjTrSwpC0kZCgRwQRzkaQW+dm9w7Q8x2o2+7MhI7zaefiGcYyScDrQB2ytKRkcZ1o7Hvi67In+fblXkwgHOp2MT1MuHIyFtnjJwATwrHYjXh+i4pRrQPXpmlZInatQyy6N6NLttt4nqNODUK+ISqVIwEmdHSpxhRx3UkZUnJHt1d/YAnTA06bCqUJqdTpceZFeT1NPsOBxtY+aVDII/LUmankhNniyrw1Ec4uw3WRo0aNJTkaNGjQhGjRo0IRo0aNCEaNGjQhGjRo0IRqIbn7i2xt5SUzK9Mw+8FfCQ2h1PSFJHISPYcjKjgDI55GYxvvvJSdvICqfB8uoXG+j9hGByhgf2jp9h8k91H5DJCX1Wo3DedyGVNemVerS19KQAVrPJPShI7AZPA4HOqdFo8zdN+DfNTK3SIg6DMXeSl27e8N1bgvuR5D6qdRs+inR1kJIA7uK7rPJ4PH04Gvja3Z68twFtyIERMCkkjrqMvKW8Z56E/ecPftx81DI1cm0+w9FtOlG8N1JEMLYSl9ERbuGIgHOXVdlr9ukZSMcFWQRm1bdu7r8qK7V2WoCmoTX7BdYkNhttpIIAUgHhtATyMgrIIwgEYNA1IaDHTAWGZOQ91PFKXESVRJJyAzWwp9h7M7NU9mfds+JOqfTw5OT5rjisYPlR0549XyOARk++sKRvffN5vOQ9qLBmSGj6UTpqQEpPfJ5DafuqGCv5e/GtxYHh6okN/7bv6c5dddfAU+X1KMdKukDA6vU5jsFKxwBhKe2rA3Bvqzdr6BGm3HIVTIDjhZjpjQXHEleCroAbSQknnGcDPvqZJPEHXPTdxOX4CqRwyWsOg3gM/yVVCNnd0rzIe3G3HejRXSrzKZTFEp8tYyUE+lGQeMFLgwOCdSi2vDntlRwwp+myKo60khSpb5KXM+5QnCc/kNQWseL6gBps0Cwblmuk+tM9xiIkD5hSVuZP0wNV1efiz3KFOfcpNt0KlpLgLbvUuQ40jPZQOEnPbI+ehz6stJAIbyFgvjW0gcASCeZuU2tG28sajsqZp1p0hlCzlQMVK8n/iB1s2rbt1r+qoFKb/ww2x/ppadm/FixJYiwdzqeIPnAdFbgoK43Yn9s2PU3yAMpChlXPSATpoKPVKbWaczUaTPiz4byQpp+M6lxtYPIIUDgjWR5kB6V1sZs3Do2WK7bduu/wBbQKU5/ihtn/TWtrO3tjVhhLNRtOkPIQrqSBFSjB/4QNSfRrwHuGIK9FjTgQqiuTw67Y1jz1s0t+mOuICUqhvqSlsj8QQcpz+YOosvZjc2zj5m2+5D7sVrpDVOqaiEhtIz0g4UjlXsEoGDyffTDaNaG1kwFibjgcfNIdSRHECx5YeSXljey/7Jdbi7q2BMaaHCp8AJKT+LjCi2rAKRgLHvnnjW9k25sxvdBcm0l6IKkRlx6IPh5jSiScrbIBPPVyoEHkgnVyyWGJTCmJLLb7KxhTbiQpKvzB4OqY3C8Pdv1N1VYsmU5atcbClMrjKUllSsYwQk5RnsVJ+ZyFdtNjmicbjoO4jLuSpIZWix6beBz71Qm6mw95WSHZ8VsV2jIyTKiIPmNDH/AHjXce/KeocckZxqM7YbmXTt/PS9RZynIKlhT8B5RUw6Pfj8JOT6h9M5xphKLu1fG29VYt7eGiOvQ1OeW3XYafMCh1Y8w44WnHOAAsAfcJ41mbn7KWpuRRk3Tt9Mp8SoyAHEONK/3SUnGMKCQehX94D2wR7ik2rIAZUgFp3jIqY6jFy+lJDhuOanOz+7ds7jxPJhO/B1pprzJNOePrSM4KkHstOccjtkZAyNWHrmzPhXJZdyhqWzOotYhLyk5KFoPbKVDgg8jIJBB9xps/D1vnDvBpm27ocbh3ChISy8cBucB7j91z5p9+49wMdZo7ZjaRYt+eC2UWkdodnLg7z/AGrz0aNGpSqo0aNGhCNGjRoQjRo0aEI1VHiG3aibeUP4GnqbkXHNQRGZzkMJ93l/Qew7qP0BIku8F+0/buzZFcloS/JJ8uHF6wkvunsM+wHcnBwAeD20hdVn1y87scmSS5Pq9UkABKckqWo4ShOewHAA9hqno+i2x2j+qPFTNI1uwGozrHwX5T4dfvK6UxoyJFUrFReJJJypxR5JJPYD59gNNZaFs2f4ebEdua6H2Z1xyUdJUgArWvGRHjg9kj8S/fucAAD8s63bT8PG3710XK83MuOY30KKSOtasZEZgHskd1K98ZOAEgeG2NiV7cm6Gtz90WcMD1UaiqB8ttGcpUpJ7J7EA8qPqVxgHXU1ImBxtGP/AFyHJZaWlMJuReQ+HMrV0a0r233rDdx345Jt+02Sn4OkslSTIGQSecHn3cIz7JAxkX3GYtaxrc8llNNoNIjBS8EpZaR3Uokn37k63gASAAAAOABrnz4jLeueg7sTqZeFWqNaiyVfGUWTMkFxC4+ekJ6cBAcb5ScAHkHsRmc1zquQRgho3Dd/aoODaSMyEFx3nf8A0mJv7xUWLRVOxLUhzbvnIUpGYp8mICDg5fUDkHnBQlYOO41S13eI6qXValTtvcazac5Rak15fxNGdWJEBfdDwQ4rDhSoJIT1IzggqwdVMAAMAAAew1+OJbcSWnAlQUMFJ5yPy1VGh4wy2sb8VIOmZC8ENFuC1dCqiJ8RtKnmxJRgOJP4vqPz1lvSOhvplxyEqGFFJ60n6fP/AC1qmqNHiTlMushyI8ctL5C2V/LqHPOODn6e/Mi2wsCr3Rcsqh0WpU92sBrz4MOoKUhUxAx1hp3lIWkZJCsZAyPfDPqJYYxtRyJ9xz5Jf00U0h2RzxA9jy5rU0RtqN5sJpwOMZK2skHg90n8j/Mas/wyPKgbkPW7FuurWxJrSeukzGHkuRUyk8qYejLHS4l3COQpK/2QSD6jiK3fYl528toXHZNTpzbiyj414BMdvBAKlPJJ6E5I9RxqVWvsDu1XkxZ9Dl0D4MlL7E9usof8lY9SFIU2Ac9u+dZKuanfDswcsreS2UcNSybaEZ53801jF67jWc4WdxLQRVqYgkCvWyFPAJ4wp6Ir9ojjqJKCvnACT31O7Pu+2bvgqmW1W4VTaQoocDLgK2lAAlK0/eSodQyCARnUIoe5FZt2kQoe6NrVSkzm20NP1OCwqZT3nOR1BbfUtAIHUfMSAnkdR4J9nbW2v3GWm5LbqUVqqqSfKrVvTUsykhJ6clSMhYBH3VhScgcdtRFcVm6NUvCr+69lXA7RKqIO4MJDfnNfDoTBq/kjA60oJ8mQAeD0lCsnJxkDU4sfcq0bvkLg02oqj1RoDz6ZOaVGltZAPLS8KxzwRkH2JGhCmGjRo0IWDXaPS67THaZWYEefCdx5jD6ApCsHI4Ol3rtm3rsZVnLm28dk122HSozaQ+SssJ7g8ckD2WB1DsrqzkstoPIwdPhndFhmDmEmWBsmORGRVN1KBY/iK23bmRHUxKmyn9k9gKkU9/HKFj8SD7jsoYIwcEKJe1rXBYtzLpFaYVFmsEONOtKPSsZ9LjauMjjvwR9NM5upYFd2+udzdLa5ojGVVejoSSh5GcqWlI7g9ykcg+oe41IKjBsvxF7Ztyozoi1KP/VOjBep75HKFj8TavcdlDBGCARUpqn6exGMZ72lS6ql+owOEg7iPnctb4ZN5E3dDTatyyAm4IyP2D6+BObH/wDYn3HuOR+IC9dc27gpNcsm7nqbMK4VWpj4IcaUfSocpWhXuDwQdO14fdzWNx7S8ySlqPW4BDU6OleergYeSO/Qrnv2IIycAlOkKMM+9H1T87kzR1aZPsy9YeP7VlaNGjUpVkaNGjQhGvKZIZiRXZUlxLTLSCta1HASBySTr11QPjGvpVHtJu0qe+W5dWyJBSeRHH3hnPHUfSfp1D302CEzSBg3pU8ohjLzuVAb9bhP7g3u9MbcUKTDJZp7ZAA6M8r/ADURn8sdtXF4Z7Cptm2tJ3YvIpYWiMtcNt9sD4Zn3d5/7xfATjBAJHPUQKf8Ptgq3A3DjQJDSjSYQ+KqK8HHlg+lvPzWrAx8go84xq6d35kjdPdKl7QW3JDNCpuJNXXHCQkBGBgY9kBQSEjjqWMg9IIv1JDQKZhsALk8v2oFKC4mpeLkmwHP9L524olR3u3FVubc8UMWzT3CzSae4SsOlB9weMA8qI7qGPbTKAADAGBrEotNhUakxaVTY7ceHFaS0y2hISEpAwOBxqq99d9KdtfUY9GVbdVqlVlsKejAAMxlAEDl0/InBCQpQ4yMEZhzSGd4DRhkArkUbYWEuOOZKt/VT+I227Tv60n7am3DTKdcEPMumKdltoWy8lPAUFH7igoAjjIVpW793x3UvNTzL1fFuUxwdPwNFT5aiMk+p9WXCrBCT0lKSEj0jJ1Vs6FTHuv44NuOuDCnX3Op0+331Hq+XvrXFoucjWJ1Vjl0rADqgay+3qlHiOPx6g41FlxnVsyGfMSsocQSlQBTkK5BwRwdeLU81AEQ4anWjwXXfQgj6cZP8NY1PpMWMtTLkaNKjKOWni2Cof3VH3+h1KduaZt4zcxgX/EmNUKodLaKlElONuUxzPCsAlBbV2OUq6e441TfNUsj13i4Gds/UWUtkNM+XUYbE5Xy9DftWlVDV5RPxjrSunnox0DA/dVnA/8AedSfbGy9ybyrrE+w6eFyaU+mSxVypcZhp1CvuBZyFk4IIB/PGr5uXwfUipRnZNr7g1ZDLzSVxmpqUSWlHAIKlp6epJ79v46mtvU/xC2LBg0iHTtv7oo0Nk5RGaNLeV3whAQPKT+jYH89TanSIkbqRiwOap0ujjG7XkdcjL56KYsbo0aFS2kX9T6ha8gRg5MVUoKkwwesI4eSVtAKUfSkr6sEe+sKRtlt1cyzW7MqTtv1Dq8z7StaeGCVLBJK0Jy0tSgo5UtBVjHIwNROtb2XnTGI7N27U1u1mHo7jsmpqjGrRopQoH1IYKSUlP4lKRg+xAOoxacXYG5q+uqr3HlsXHMLgSlt1uhux5CVKJdDbDbWXEkHBeLhx36tS1VUvnXDvNY9xs21PfoV7RpjSjTpMlj4CXKUB1LbBSfIW4hIOGvQpY9XV6VnUAuGLbN1XGP6TVilbbXU+tSGZDtsyqXLUsKQBh9E4sSVDDZGfMCcjgZI1Ork2uvusWo5T7W3e/pFRHypTLVdYblKbUD1JdbmM9LvmocAKVdQ6cfTGsN28d0bdtlmibtbPqvWG3EDcqo0UtzRKUpWEhcVSRyQB1EZGecAHAELCujbHfBNChO2vujTbwEUiTT5FTihqSw8Vf1rUhBJUOkkdK1FCkkpUlSTjWnf3Zty5K+rb/f+yYVn1huAHW6smaklt0pwXG1Adcckcp9SuODkd8OyqPJvaUireHv+k1gRWllFSeqE5RgMyUFR8gQ1hzzFBLnIBS2gFOASDi7KTTLK2ctSZVrur0VydU5qpVVrVQQhDs+Usk8JAwkAcJbQAlIHbJJIhQPahrfq47SRV2rzh0tmmq+CpcSpUNRFYZZUUiTJU5h9sujH3ek+kKwMnNq7cXrLuOXUaJX6A7b1xUvoVLgrkJeQttZUEPNLTjqbV0KAJCTkEY4zpdvE5v8AM11pqydta805Dlxg7U6tDe9QbJUn4ds90qOMqPyIA7nVfbJtvUmzb43Do1emxLstFxqSy7JkLdYmRC2CqI+gqwpCiTjGFBWCCCAQ0wvEe13Xskidhl2QztdP7o15xXS/FaeU0tkuICi2v7yMjOD9Rr00pORpbN06BUdmtwm91LTjBdAluhqs09tXQB1q547YUeQfZWPY6ZPWLV6fDq1Mk0yox2pMSU0pp5pxIUlaSMEEHg6fBNsnY4g5jiEmeHat4EZHgVSe/Nj0vdnbuFfFqdDtUjxS/GU2gFUtkjJYVjnqBB6c5weofiJCw7XXnUtv71i12IHOlpXlTI/Ty60T60YPv7jtyBpg9pp0rZ7d2dtfWpijb9VUJVHeeKR0LUSAer+909JHPqQCAMqzXfiy28TaV6or1MjJao9aKlhKE4SzJHK0Y7AKHqH/ABDHp1apHBpNO83aRcdnBRKxhIFSzBzTj2pyKDVYFco0SsUyQiRDmNJeZcSchSSP56zdLH4KL4WpqdYM54qDfVMp3USekE/tWxzgDJ6wABypZ5zpnNRamAwSlhVqmnE8QeEaNGjSE9ecp5EaM4+4cIbSVE653bsXa7et+VO4FrKmHHCiKCMdLKeE+w78q555x7ab7xUXIugbTVFlhRD9RAhpI5wF8K/5ern540pOylrKvHc+h0MtqVGVID8shJISw3615I+71YCAf3lp+ermio2sY6d274VD0tI6R7IG7/gTBWamPsn4bJFzPMtivVhCXGwoZKnnQfJQSD91CcrIBHAVjBOph4X7GdtayF1uqFx2u3AUzJrrqipfTyUJJPc+pSie5Kzz2xDt3z/tG8Qts7dsdTlMo4MypFsZCOOpXUR93gIRzwC4Pnpi0JShCUISEpSMAAYAHy1jqZHCPHN+J7NwW2njaZMMmYDt3lfuq63/ANsYG59kqpyktM1mEoyKTNUPVHe9wSO6FgdKk9jwe6UkWItSUIUtaglKRkknAA+elL8SW/rlYEmy9u6gpEI9TVSrTCuVjsWo6v8AJTg/Ic8jJDG+R4azNappGRsLpMktFVqAo8x+m1dl2LU4rqmJEQtq623EkgpwRnuOPzGviO7UJvrLAhMnsVjqcIx8uyf1z+WvF6gUjoyWPKA9wsj+etO5TIUWT5saqMrQO7fxIbX+igf566Jz6mO20sRyNvS/cubZHTSX2dweYv6271JHYkEILkhlleOVOOpBP6k6mG1Wyd07nJW9QIKqTQ3QpK6tMLqGXPvD9k2CPN5GMj0j64I1WrsakPOxXXakZTLTqVvRHp+PNTkdSArnpJGR1AHGffTWbVXNtLeNHCqhvBf9q1FhAEiFU74dZQk9v2TilhLieOMc47gaxV9U4dFrQOeB/pbtH0rT0nOJPDEf2rbs3ZSTZ1uNUu2t0L2hOtMpaQp2S1Jjowc+iO8haEDvwnGtMyd3FTGU2TuILxbcUnzZlVo0ZqnNoynJQ4wEKeJSo46CpOU4JB1izGbUei/DQfE6UxRkFqVV6dNSsYxhfnJV1jnsc61Nw1evwX1zKb4nKZV4aGCTDbeozMlbg5HQpafLwcYwcckeoDUVW1PJ6fEFCeb6Bt5cMVeUvMBmTCVj/EpboPyx0++qvu6ibtQq7T2GNjbZr9to61uUR6oMToTCsISkxvPbQqKQEkdKApshRPQCc6yrY3RjSKi5Tk+Idtmood8ox67SoQa6ukK4eYw2pPtnrxkEa2VX3Wq9FPlzN99qHCOxapTz6j+flSSNCFAaqzbNLqJEfYDdq1a224Vqk2tJfCGyoHKW1NrLQSc8hKRr22vq9+7sVudaFmX/AH1RbZp6Ft15Vdbiuzo/mZDbTT+C8VkpdyVEdITx8tSJneLcevV+mW/tzeFh3pVpq1l1lijSozURlKcqedcW8cDJSAACTnj62JLqtC8P21jtWuSRKqtWqk9UmathKlO1KoOpyoIBJ6UhLeAM4CUDue4BdfMl43heNi+G7bqhW5Hi1Cb1lxunwW1+ZIkK6+t51S1cfec6j2GVYAxwFt8S+4TW5lcs+twH5Qtl6mrXGhPdIDNRbdUmQlYHdaUFnBORhQKe515+IoLue5U710meusWfV2GYSHAVKXRHm0JSqM8gk+UFL6l8YBLh/eBVg7I2+xuAxc+165SWpUlpNet58lZTHloHQskg9IQoKAIwc5B9tboWNjY2fOxxCxTPdI90GVxgVFNvtuqtecu86hbiXHKnQYrM1mC2jJmpX/WIGOergkAdz+mrG8OkG1a5s/ujKuytihUGomNEVNU50lt0ICkDH4/Vj0+/P56+PCvdz23e416U2uUWdIuh5tinRaJFR1PyZLalBaUkekJHKisnpCec451OrlpW3tkVuXeu8cKl1O7qw8qcxZlNQhyKyV5SHFtEdLjhAV1PODBUVEZxwuaYvc5jeqTcJkEIY1r39YNsVYWy+/zVzUK3Bdls3BRZNUU1Caqj0BXwEyUr0gIcAwOtQ4yAMnAzg6vXSB3dvfelz3rQblrzDX2JRKnHqLdvRVEtq8tQJUpfpU46OVJz6QQPSecvdb1Xp9focKtUmS3KgzWUvsOoUCFJUMjt/wC86XLBJDYPFrpkM8cwJYb2Wdo0aNJTlVXiasNV42J9o07zG67QiqZAdbWUrIGC4gHPBPSkg+ykJ5761VLeib7+HZSHQ2qqpbLThA/qZzQBBGSeFApV3+65gnvq6iAoEEAg8EHS57Z//TXxK3BZThLdLuJCZcHq4BV6lIxnk93Ucdyn6a3QPL4i0ZsxHr7rFM0NkBIwdgfT2Sy2pW6jaF3Qa5ESUzaZKCy3kerpOFoJII5HUnODjORrozQKnFrdCgVmCsriz4zcllRGCULSFJ4/IjST+K+1lW3u7MlNNqEKtNieyrpPSFn0upyeCQsdWB2DidXj4LriNT2xfoLpJco0tSEcAfsnSXBznk9RX+mBrfpJomgbO35f2Kn6Nc6Cd9O75/YV6aNGjUJXUovjYr4l3TSqC24hSYjSn3E9J6kqVwOe2CAf4a2PgmpEaK1dF6zVMNtRWhES6tfSWkgea6T7dJAb5/u6qjxB1VyrbuVx1bqXEMOJYbKfZKUgkfopStXHSXDaPgmmyUvRy9WGnG05TgqTId8tSfqoNlZ/TXQvYW0bIhm63jiueY8PrZJTk0HwwW88JER6vVK7tzKiy8JVYnKYjKeTkpZB6ylKz3GShB/8IfLTA6gXh8oZt/Z63oS45YecjCQ8kq6vW4Ssn9cjU91Gqnh8ziMsh2DBWqVhZE0HPf2lVV4mrLvy+7D+wrKrcSA24omoRXuptU9v04aDyc+Wn7xIwer0gkDOUbuKlVez6j9jXXQ5luymwQhuW30tLA4y24PQtPHdJI1051VPifvi3LN26cbrFOptZqFTUWKXSpiQtMh3HqWU4PpQFdSlcYyBnKk5ZSVclO7oC90qspI6hvTNrLn/AC7giIcDENK5jxOEpa5BP56yoLcxzpkT3OhR5DCD6UfmfxH/AC1gTaKp6pSKinoiF9al+RT0+S20D+BAJOB+atefkUf4hLU1M0vDgIk9ax+eRkfwOrbJJ73mAHAXsPW5UJ8cFtWEk8Ta59LKSW/HbuK42aAxXqNRQtWJNSqcxtiPET7nK1DrX8kJySe+BkhzdsJ/h+2std2HRb9tF51bYM6Yurx35UxQHdQSoqVyThCRxnAGkltqpG16uKpQI7aZHCVsyqSJLLqQfuqS4jAB+YIP10yu0F8PbiWxISnw9xKnPpzqEPy6O/Fgsl0AchxakKCs5JSlSsZAOpWkTM593kW3Wy/tVtGiFrLRjHffP+lK7g3R2IrYW21VLfgJWVJVKXbbj0juR1ISpgpSfcFXV3GR7a8bdquxsCO+Lb2qr91sPOl16pRrNdmIdcVyT1rbGO/3UgAew1va5bu/jUyDLsms0mnsNslL0CvVVU1sk9uUxgvIHH3yPz0XTUd56JTvLN6WtNrfw6nBBiW8spBAJ6nX1yEtsN4B9bhSD0kJClYQZqprGFbsWYpMei+HGvy5i1AIblWa1BbI9yXXkpQn9SNfTyFstLdc8K0NDaAVKUp6jgADufv6gSrvnSIz8Gu771+4K5LUkJpe31JRLZQFfgbfDRClDlR9aVAe3zh9a2/mbiXbQdv37fvmHJlx1T/ti6K45KeixErALnwoJDS14KOlzpIUoaEK6fDfSZFw3tVN102fAs6jSqYmlUanxGmkGU15vmOSXPLGDlSUhChwpOTyOlR0niGtiNvUs1fba5YVcrFnrehTaOl8BJU4Uk9BOAlZ6CAokoV0FIIKTi91W8xT7DTalEmmjobgfAwn20p6mPR0pUlJ4JHfGkoXt9vVsVdCLrpNDkVQRSUOz6WTJZntEda0yGh+1SD0klak4SrGFHjLYiQdYGxGISpgHN1SLg4FevhtvJi0twajt7eUJ9ug3K58HUaXUGiBGmH0BSm1dg56UEjuQn5DEsvzaobTb4W3cW2U2LMfW6481bUp9SPh2ihQeeU7z0R05CiV4APAJOBrZ7v7sbK7jbSM1CuUeI7dD+YiKfMJYl094JJK1uAdQYT1lQUMhWSAOvKRQ9Wuqt1mNPiOVGY9Gn9CajOkDpl1YI+55n9mwBjpZTgDGVZJOnMZJVynUGefBIe+OkiGucBlxVj3JusKHXqvOtGox6/e8/DFTvAspVGYQO8antnI8tJCQFHIUR1Hr7mnnnEtOvz58x6RKkL65EuU6XHn1n3UpWSpR1sLfpNTr1TFKoUVtxbQ6pUh1flRKe0ASXZDp9LTYSCcnk4wATgavHZKyoypDcuwKCi7ayyr1XjXoy49KiK7gw2FDreUnI5wMlOeoApOqJfBQCzek/yU4MqNIG7uizzUBsTZjc+9YaKhTbfbpVNcT1Ny6y4YweTxyhsAuEEHIJSEkdjphPCtVxQatWtonruoly/YrCJ0KVT3cgIccWHWAkKUAGldAwCMeYBgalbezUOuOCVuVcNUvR8q6zEkOFintnnhEZBCcAqOCoqUOPUcaT7ciDWPDd4lU1q3o3VTitUuA051Bp+K6ClyOSAB6SSBjPThs8nUuoqpKg9MqpT0sVOOgF0U0aqzYbfK0d248hil+bTqzEQHJFNlEeZ0Zx5iCOFoyQCRyCRkDKc2nrOtKNUB4vae/Sf6K7k0xl342hz0tvqa9JUyo9SQpY5A6klA/wDGPz1f+oTvrQzcW0txU1EdL7xhqdYSpXSPMR60nP0IzrRSybOZpOXoUipj14nAZ+qrDxh0yLcO1FGvGGuO6IbzbiXkrJ6mJCQMIxwQVeWc/JOqw8HFeRSt11Ux11tturQ1sjqSSpTiPWlII7cBR5+Wra2/cN7+D5ynrlMGRHpkiGolOQz5CleWCPn5SWzn66V/aqruUTci26q2+iP5NRZDjq/uobWoIcJ+nQpWrNMzWp5ID/En53qLUv1amKcfysujWjRkfMaNc8uhXNa9JCJV31yU0oqQ9UZLiD8wXVEf5HTF+IJUOD4ebAtthktpnKiLSU9k4Zyr9SXM6V9RzkkkknnTbeKKmIVF2woqcBBqbcUD6YbTrqKqzZIm8L+AXL0ZLo5ncbeJV/UiGinUmHT2yVIisIZST7hKQB/LWVo0a5cm66jJYlaqcCjUiXVqpKaiQojSnn3nVBKUISMkknXPLde+6huXf0u6ZnmtQUgx6REUslMeMPxYwMLWR1K9+w9tO5vlt47ubZDlsJuOZRGnHEurUyylxDxScpS4k4KkBQB6QpOcDnSW7+bWu7YPM0x3cuhzZ0iGqUiK5TZLMpSAopHQlpLyAFEEBS1IGUnGcHG6gliifryXJGSwV8U0rNSOwBzVeT6kPi0U+GlL0lf3uMpaHzV/6azorXkshHWpxXdS1HlR9zqKW6motsrRCZjtuuffckL9Q+Xp74/TvnW3joeiVGPMq8mNUmUKKnKet1xhtz0njrbIWMd+O+NWoqp5aZC0nwA781FlpGBwiDgPEnuyUitKHSLjugUiqXJGoNMYAcqEvlyQUZx5UdlIK3XT/dSQkZJ7YLhWde5pFrxrd2c2auep0mEhSY0mUlqmRX0jjzUrkKC3FFWc9SUqPJ1D/DhesWuW641t7sTToVRgyGWpkg1BliK2stj9qXFJU/njOAhZx+InjVm1ymbiv0ZU67b6+xVFHoptoQAt9boJwlt6QFKd6hjjy0YPvgEmBVVD536zu7gugpaZlPHqs7+K0V9v7vx6Uufcl/2FZcJLraFtxJSmypGfvCXIaUEKJ46SyoEDuCeKjoL9u1eqpiwtrLi3aeV0ldQkVaQ9DDjhwF/7xHZbQSEjK0pCcDOcanFGtnabb66VXjf1U+MuV2ORFo78t6svU9khWeP2jjisZ6l46EkkJwPUrzre/d/3BUXLY2k2xeElr/d1LqKkdcU8JyttoltoIJSfW5yCCBjOMy0rZtWjvvcNNDMmrWltNRHG+t6LRmRIlheOgpWoYbAKST1JWSClP6Zfg2otEp9NvaZBrbtdqLlwuRZc6Q95z60MpSGgp0HDgIUpYI7dZSeUnVP3Bbt23XWjD3Bu+ff1USQuTbVvyvhaXBSHG1EzZpAQ2lIJ9CUKXnpwoDnVJzrvrFl7gVde2txogploSw/9iNqREUU4yhrzCVOISRw6oJUrKiAArn6BfBfCQM08viO2bqm6kqiSYl9P26zSPMcDXwxdQXT09LycOIKVpAICiTjPGOc1pXr23R8PdKQbrva2L7ozqvJpjL7rrdUdwhAJACFJ6Ue5Ws/e79SgnSs1mvbnV5t4Va5q3KakI6XWXaioIWk90qQFdOPoRqIyIEinPJMuO42PwqQRjP59j+WnOp5Wi7mkDsSG1MTjZrgT2qTVO4Jtz33Ku26eh2ZVnS8l1IHlhXACQB2wABg88c6kNGjLq9ZjQGkT1Mu9RHwUYvSJRSQPJjpAPUskgFZ9COSckdJj9hWvcO4NzxrXtemiVIlrCpA6ihhKQeXlHGW0gdz3PYAnA10U2X2kom3MMSPN+0665HQw/PW2EBDaezTKBw00CT6Rye6iTzrT9YYYzFF3/Pnms30QmkEsvdu+fOShG0mwrbNFhm+YsdmGhSJLVsxXi5Gbe6eXJTneS9k9yShJGE5HqOg3H8XVo2hcMu2bZtmRWWqYsxVSUPJjxwpHpKWhglSU4Kc+kccZGCbq3vXdQ2vrTFk09+dXpbPwsRLLiEKbLhCC51KUkAJBJznI7+2kOuGJSth7idt6XZcO6bnjtILtWqjbhgsurbSsJis8BwIJT+1XyohQ6EjvPVBXZH8b1FUpAe2/qITkeYpuoIUQPcgdIz+WdaffHe/YbdyxJsar0y6YtWpqUvUlXwrbb7rijgoQtKloCMcr8zAxykKUANV3FnxNy7TrFQveE3TKm2w8Kd9i2gSt1xLfU2kuISR61kp7p6ek5UOoEe1D8MV13FsvCvWiCS3XVKcL9EmthtTzQUQFtKOMHAB6FDnnCs4SRChvhUNTHiIsr7K6/ifjz19GM+T5a/O7+3l9effHbnXUHXMXw4XxTdpd5E1i66I8+hht6nvgAB6A4paUqdCT3UkJWgjI4Ur8j0ypk6JUqdHqECQiREktpdZdQcpWhQyCP00FAWRrwqEZubAkQ3s+W+0ppeDzhQIP89e+jQvqX3wbqjLtK77WW11sRauvqKvxocbDeD+jR/jpSKs2luZMZaHSlDriUgewBIGm/wDC1Fbpl6bm0tvPSxV0hOfkFO/+ulZ3GiphbhXJDQkJQxVZTaQOwAdUB/lrpqN16mTnY+C5mubanj5E+adf/apZn/7mP4D/ANdGkO897+2c/wDMdGl/4eP/AKK9f5qT/kLyPbTgeJuayZW1lTKh5X2y0/nPHT+yVpUrtiohXRWYTX9XHnyGUfklxQH8tMd4i2Fydmdta008hUaIqMl1zq7FTKcH/kVp1XZ0kR438Ql0YLY5W8LeBTPaNfDDrb7Db7KwtpxIWhQ7KBGQdfeuXXUI1z48QNxi7N77kqzbqXIsRaKXDKXPMT5bIPUUqwOFLUskexzydPzcH2h9hT/sppLs/wCHWIyFO+WFOdJ6cqwennHODpDK7sXvPQ6Q9UZlsR6k4Ctx9cWooccWs5UpwpIHBOSeffW7R8kUc2vIbWWDSMcskOpGL3VaqCZE5TJX1eUkFzpGME9hnvnH17Y+evp5cGntl1wtMjuSe5/1OtHS3qsuElEKN0rfJdelP9io/IZPAAGD9O2syNSm0yA4+tU6Z38x7hCcHGQn6cf/AG1dZM54uxuJ3n5c/jDmoL4WsOq92A3DM+g/OPJXbsZvzQtstto1CpdEdqVw1ie7KnTJg+Egw+tRQjrcAUtwJSlCyAkDCyArIxq04T1y7jzlzU3c/eC1IQyunWo4aZR4oKgVJeqC+p5QwArDSfMBGCCCNKLVPLhU9yVLc89aR6EEYR1ewCf/AFyfrpptglXBI2vols0a4KPYdA8pEidU3JDTtWqTjgQtxTLZPRHSQVJStYWrCUKKQepOoNbTbBwBNyVfoqnbtJAsAvuu2lQ7MZYt+rVNqVXZwQoUG1YChgkJSXF9Sy9KcUeOuQ4lohZLiVABC86Na6LS23if7QKrG20shooLVuUaWtc+e5hK8SZYCVuOK6V5bZSk4x6hgjX61S7itDzLW2nuS3Kxc8pKXnpEahuOyFNjjzJk5+W6hOQOB0EkgBCEpB6TcC1KPQ6lSLj3ar7931KBKakvI+GP+9yikpjU+DHQsAZcPmLJSeoISFYSo9OJblW/iLRdDGyialIpAsKznJTMSgW5ACQ9KU51LL88gjpAabWA2nqPWsZ4GTQ9t09EGm/GraK5LiOrHYgeyRntq9vG/EvaoW3RLsvCqRKW3JmlinWo0vrXGbLalF9xYOFu8BKsDpT1JAJ5Jo+atldDYmIb89TSUOMo6OsLUMYSpP4knsQfbVTRjQC+Te0YKXpNxIZHewccVKRbdW/oB/TKZW7RpER2K5IgxpdVC5M4o++022gZDiThJSrHKh9daerRZkN6NS61SJ0Z2XH85KZDBb6m+R14VzjIIB+mr6tZm17vqMupbbTbEtx1q22aXcrVToSo8Ql9a1qfjIKklbifKIwsdOOnk54qTc26KhclZh0ASLXnItZtFOh12nh51+dESn0BxanClYJJURgFKurBwT1eqatqJJdR2N+z9BLqqGnji124W34/sqT+B+6nrR3vetF5QVCrzZZHoyfNQkrbOc8enqB76f7XNrw6NOyvFPa3kIWryZJU4psZwAwvJPyHIGukup9Q0Mlc1uQJVKneXxNc7MgI1jy4EGYpKpcKNIKRhJdaSrH8Rr3UpKElSlBKQMkk4AGoVeW7G3NosKcr14UmMoNF1LKXw46tI/dQnJUfoOdJTlMo7DEdvy2GW2kfuoSEj/LSn+LnfurQazJ22sGV8HKZSPtirAjLAIz5TZ9jjHUrvzge51r95vFXLrkV6gbTRX2Gnkqbfr0tstlCSO7Cc5B7+pQyPYZwrS1WY1ac67G6feVySaXb6HC/UpjbK3pExYPLaAkEgq59auByTk4Cnsis3XeMPNIfLd2zYel5fOC3tlbQ3puXRatXLVphkQqY2465NlLIcqL/AHU22eetfc88Z7nJGrz8Ae6E5NSmbU1950pShcikF7PU0pH9bH57DHrSMDHSse4Aa+xo1BiWfSWbYhtw6KIraoTKGygJbKQU8HnPOTnnPfSbeMGgO7U76W7ulbSPK+0nzKcbSePiWSnzByCAFoUPbvkgcaW9+ubpjGagsnj0a1VnV6HdFqUq46fn4SpRG5TWQQelaQR3APv8hraOLS2hS1qCUpBKiewGvC9qi/DYpErcndKc2coXVx0n81On/TSr7nSBL3JueSFBQdq8pQIOeC6rGma8HLLiI19VdxQ+Eeq3Ql0nglAWpXP5OJP66UutOdVRnOhXVl5xWc5z6jzrpaJtqiTkAPBc1XOvTx8yfNeGjTp/7B7R+a//AC6Nff8ALQc15/w8/JK/vdTvszdKuMhlTTbr4fRn8XWkFSv1V1auKqIRc/gjjOtNvpcojqD0jnrLb3Qon+6EuKV/w/LUc8YVCMG9YdVQ2vy5DamFrKh05SepIA79lHUi8IkmPcVkXrt3NdUhEuOpSSHfUG3my0voSf3SAc/NY0t8mtSxyj+JHhgU1kerVyQn+QPjimA2hqgrO2Ft1JLXlB2ntDo6s46U9Pf9NSrVGeDerOmx6paU9KGalQKi408z19SkhRJyfbHWHEjH7mrz1EqY9nK5vNXKd+0ia7kjVa+Jy6V2lspcFQjPKamyWRBhqQU9QdeIbSQD3x1FR78A6srVE+KyxL73KkW1b1rR4aKbCeXPnSZiwhAdI8toJxlSilKniU8A5TzpTAC4a2SY8kNOrmkzjMoYjtsIGENpCQM54AxrSuVZtqtzCrqWGW0stto5UtXc4H+X6aZW7/Da1Z+2leu26Lrm1ORTID0gQaYkRWlLSPR+0UFLx8xjn6aXSiUmPAbDx/ayVDKnD/Ia6RlUapwbCLBuZPhguZkpRStLpzcuyA8cViO0qRUiZlVkFjAy0ynBS0P72Rg+2dfkqHFXT3XhAitNNtqUt1LACl4z9wHtnHc5+me+tv5YkOHzwlSWyCEZyArvz8yONY1ZVGkmPSHqhFhfGyGmFvvq9DCFLALisc9KRyfoNe5Yo443PPjmT84LxFLJJI2Mcd2QHzinN2krlK2o2GtahwqY3VLsqVLFRapcJYC3y4OvznnDw00kKT1OK4GMAE4B11KuKx7MmJvO+q7HvbcabIW3Ej0lkyGor60ZTEhpTlKD0lKC4o9SsjqVg6hlvbq7H2QhiWKZVNwLslycPVZ6lIS4pf3UpYLgSlpkYSlDbeAE4wMasu/qjG25iNXjdCqdUdy60r4C3YQQVxae456UtNJ4PlpKgXHeFudhjKUDlyCM11QIOSqa5bOr+6V+VqkXlLhKuWWllUlxDanI1oU1secsdXUEl91YbbBxykOHIBOFups5VEkOQJa/Pg+a4mNMbSry3QlZSVoJHqQSDz7fya6ZR7srFSRs/SJM6PHqnXWL6uJ1HTLmtKB9BQnHktu46EN56igAEBAWkwqoWrFuLaaj0+n0eHKrl3T49PtOHI9D1NpMdbjqpI4WUqcPpcWCAoLSogEEFsE74H67EqeBk7NR6p0ijSl/FK+DeUrGFr6SePz1iVevQ4SFNxSl1/GB0j0p/M/6azb3tO1UXjOg2u9VGoENDTLyZwCnW5QBD7ZIABCVDAI4I99YcGk0uHUkMoaLr3llwKcVnpGQBgdvn/DV6OaomYHMaG33/pc/JDTwvLXuLrbv2mE8ENFtK2605dt3XTRo9x1OL/8ALIDk5Idbjr5U6sZwCvAwCcgdwCdOqCCMg5GuQl0QEQqooNow06PMTxwD7j/38xroT4HLnl3JsFAanvPPyaRLfgF158urcQFBxGc8gJS4EAc4CBj5Dn5o3RvLXZhdDDI2Rgc3Iqv/ABq7aX9KmOX5bdfr1RpCEATaOxJUkxEhISVspTwUHpypJBIJUeQThULfhQalKbg23bs2tVFaAoR2WFOrHYZV3wMkZIGOddYSARgjI1raVRKJQmpKqPRoNPDzi33hDiobLriuVKISB1KPzPJ17hnMV7AfkXXmaAS2uT+Da6TXbnwr3vdHlyr9qabXpiiCqBD6XJS09QyCrlKSRkZ9WDg9J5GpjdXhFhx74olcsGoUyFToBYW/T6s05JS+42rJUsknqC/dOAPYADgTS8PFVtZR7TarFIqLldmSAfJp8dPQ8k448zqx0D8+fkD21Q9c8al/vTi5RrYtqBE6QA1KD0lefc9aVtj9OnXiSR8h1nm5XuONkQ1WCwV57k+Jej7b3nPti6rKuBlbKwqE/FLS25TBAw4OpScc5GBnGO/tpefFN4gaJu9bFKtm3raqcb4eoImGRLKPMKghxsNIQgqyFeYDnqHKQMHuK23q3iuXduVTZFyQaHGcpyFoaVT4qm1KCiCQpS1rUQMcDIAyeOdN34I7Hs2VsrQbpk2tRpFc+KkqFRdhoW+kofWlJSsglJAAAxjtpa95q2th6TOoWzNo0ipsOx5saksIfZcOVNr6BlJ/I8a2e6FVRRNurgqrjSnURqe8ooScE+kj/XUj1SHjHrC2NuoNsw0pdqFfqDbDLQc6VlKCFEj5jq8tBzj7+nU8e0la3mlTybONzlpdkW2rT8JNWrryXnfjm5stbfYp/wD04x24IaSr9dLLt7Svtu+aBR1RlyW5VQYbeaT3U31jzP8Al6jpnfE0+1Zfh+odlxnFqW8I0BKi4Er8tlAKlEDuD0gH29Wqo8IVBNX3gjz1Nulmkx3JJWhQAStQ6EhXzBCldtXaeS0Ms53k29FDqY7zRU43AX9U7XlN/uJ/ho196Nc4uiVG+Lq2/tSw36gyyFvwsSQenKglP38H29JJP+HS5eHq6/6H7tUaouu+XClLMGb2A8p3AySewSsNrOOcIx76eq7Ka3VaFJiOtIdSpByhaQpKhjBSQe4IyMa54XtQJNrXVNozpcHw7uWHDkFbZ5QoHAycdyPcH5auaLeJYnwOULSrHRSsqGpmVuf7NfFmk9aGaNeTHSttB6EIdJ9K+hPBPmJx1H+2Wfc5YvSx3Kt3d3w1QbihLU7ctrKDjgTlS1KbADgwc5KkBLg7klIHudXRspejN97eU6thxCpYR5M1AUCUPJGFZA7Z4UM4yFA4wRrFVMJYHHMdE/jLwW+leA4tGR6Q/Ofj5qaaNGjWBblUPjDqEin+H+v/AA5A+LXHhuZGf2bryEL/AFwo6R4AJGOwGuhW8+37O5dmKteVWJdLjLkNvuORkJUpflq6kp9QxjqAP6artrwpbYeQlD8m5Xl9IDijVFgLOOTgDAz8tUaGtbTB1xclTa+hfVFtjYBI2zViiGpbCTImSnVraaHsnPSkqx2ACRr7p7T0FhcqUwkyHElbzjigVk457cBI/PTN+Lbbmydv7MtZFo27DpZkVopfdbBU44Ph3OCtRJxwDjOM840uVdUlqjzHFDuypP8AEYH89UaWQzRmVx6vtn2qbVxiCUQtHW98uxZdBqkG3L0tSuVlRWzCrkKXKW231YaaeStYSn8gePfVsVnxABE5+9aZTI9w3rMcDdOdnRsw6DGJV+wYH3luqQpXmLSpIJJycJCTRD5drU9DjbSPgGOQt4elSvcge/HHy1sKY0gvKdWVqWhASgqP4CO/T2GfkBpctIKqbWv0ch7/ADNMiqzSw6tulmeXL5kma+2Snw90GlQJap907mdcy4J0mSnrTFSgqmPLUR0obS0jyR90ISrKTlIz+bO3JalU3DvzdFEn4yHY1uMxYKkx8NISpLpUWUnkBKWfLSRgqC1k5KtKlFnVR+G7Ddqsx+mIQWGYIdV0FnzgtLZ+TZcCV9HZSkpVj0gjKWl+C4ukQlMIbq8EQ5w8sZU0h9qRkY7ErZR+gI99TW0Ujmaw+XNlTdXRtfqn5YXWxpsqVUfiazOKTLqclyY9056epas8ZyQMY41gNnzrxcIOPIihP55Of9dbgdLbeOyUj/Ia01rILxmVNQGZLp6Mfug4/wAz/LXQmPU2cQ3eg97LnRJr7WY78O8+11rr8WkyIjYI6kpWSPkCRj+R/hpr/wDo2pcf7DvKD8Q38R8VHdDPWOro6FDqx3xnjOk8uKWJlXecSrKEfs0fkP8A75P66l2xG5tU2rv1i4oSHJMRafJnww4UiQyT2+XUO4J7H89c7WyCSdzh8tgujoYzFA1p4eeK6oaiO8t2t2NtfcN0F5tp+FBcVE6xkKkFJDSce+VlOR8s6wNq937C3IhtKtyuxjOUkqXTX1huU3jv+zJyR9RkcjUwrNIpVajNxqvTYlQYbeQ+huSylxKXEHqQsAjhQPIOsi2JHvDx4UqjdMGLcm4LkqkUp1JU1TUJ6JT6cDpWon+rSeTjGTgds6ZatUTbHYqz3rpo+3zSUQwUuPU+B58tCFZUordVlYbHTySrA41bGo5uVdNu2dZdRrl0TGI1NaZUlYcwS8opOGkpP31K5AT7/lnQhID4jt4pG99yUOk0Wku02mxnfLiMPKSXHX3SlJWrpzj2AAz766AbaW23Z+39CthtZWKbBajqUcEqUlIBPAHvnXNTw8KbX4grLWyz5DSq6ypDXUVdCSvhOTycDjOupmhfAjS6VQ/7SPFpHgnD1ItCP1LacwtsupOVK6FcAlakJJH9kk+2rc3ivONYe39Rr7ziBISjyobalAF19XCEjPf944zgJJxgaqzZiMNrdiqzuDcH/wCK1cfHuBwYKgchhsjjlRWVY45cx7a3UzSxjpBmeiO05+CyVDg57WbhiewZeKqrxg3X9v7qGjx3euHQWPhkgYIL68LdUCOf7NBB7Fs/PVq+CW2vgbIqNzvMpDtUklphZbAUWmuDhXukr6hj5p0rEOPWLuutuMz1y6tVpeAVdSypxxXKieTgZJJ5wAT7a6JWXQYdr2nS7egJAj0+MhhJCQCsgepZxx1KOVE+5JOqGkCIKZsA+fCpujgaipfOcvnotvo0aNQVeRpWfF/ZCW2G7ohsDrjqCJCkgZLSjgE/PpUQPf73yB002tNeNFj12hSYL7KHUutKQpChwtKgQpJ+hBOnU8xgkDxuSKiETxlh3pMfDBfybL3BREqDoTRayBFl9RHS2v8A7t3n5ElJ+iyecDVpU5bmxm+64DqnGrKuo9TICFeVGeJ4IwMApUekgfgWnI9KdL3uXaUqzrpk0l9DhjKJXFcUP6xonjn5jsfy+ur62zqtL3w2okbb3E8G7lpTHnQJS0A5Sn0ocGO/T1BCx7hQI78XqprCNsMWuFj6H8KHSPe37Bwe03HqPymfBBGQcjRqjvDjuBPMqRtbeQ8i4qIktMOLcJMttHtlXJUkYP8AeTzgYOrx1AmidE/VKvQytlbrBGjRo0pNVT+KeyK3fm27FJtqAzLq7dTjOsqddDaWUdWHFlR9gknOATjOATxqD7Z+Fegwm2Z+4k3+kE3pBVAZKm4TainkeynME/eOOwOB20yGqt8R+79J2ms1cpS2pFfmIUilwScla/7RQ9m05GT78AcnTBK8NLAcClmJheHkYhJHe9DTb9+XRbXwpix6fWJLTEZXPTHLhUyPyLakH8jzqE1mV11gw4b7ZVLbDDqgoej1fP54Khjvz89a2sXPX6xUJ9RqlTflzqg950qS4rLjiu3f2GAAAOAAAMAY1qo7hYfbeRwW1BQ4+Rzqia8GJkYGWZ9vwpooCJnyXzyHv+VOHIaIMEtQ2yEsNqdHH314wCT7+5/h8tedKdam12VMbd60oYbQnByB1ZJH8UjW7siFJvu+aTZluFCptUcKFPrGUMNhBUtw8jq6UgnAPOMDJwNWZ4gdkoez8O3qnQviJVHlNfBVSY85kiYMqbWU59KVjrAwMAp5IJGdr6qFs7I2nDw5LCylmdTvkcMd3HPFVNVUuOxDHaJC3j5fUPwg9z/DOs6i2vc91yFWzY9GfqlRRGLqm2lJSGWU8FSlLISM9gCck9s68lgAFwJClBJxxz+X+Q043glo9pxNpWK5SJsWdXaq4o1l9OQ628knEZSVcp8tKgMcA56xwoHXvSU5gb0c3YdgXjRlOJ3dLJuPaUh1w2FfNuQXJ1fsy4qVCaWG1yZlMeaZCicAdakhPJ7c86jmuvlz0Ol3Lb82g1qKmVT5zKmX2lfiSfr7H665YbxWRO273IrFpTgoiG/mM6RgPR1eppY/NJGeTggjuDrm10pCiJAPcA6llL3O3FpbcZmBf9zx2YqUoYZTVXi02lIwlIQVdPSAAMYxjVt+DfZCDuTVpFz3N1Lt+lPpbEQAj417HV0qVjHlgdwDk5A4Hd4oG31iwYTMOLZ1AQwwgNtpNPaVhIGAMkZP66EALnd/8SW9fR0f0/lYxj/qkbP8fL1XtyXNcV0S2pFxV+qVp9vKWVTZa3ygKOSEBRPSCfYY11Nqm2m3tTCRNsugudPbEFtP8gNZkCx7MgJZEO06GyWCC0pMBrqQRyCD05yPnr4vtkkHg22Yuiu7hUi+qrAl0u36Q8JbLz7ZbVMdT9xLYPJRnBK8Y4KQc5w/+jVJeJHcKbEMbba0AJFyV0eQ4ptZCorS+Pw8haufySCflpsMTpX6oS5ZGxM1iovcL7m+G/Ee34vmu2dayi7MV0q8p93OD1exJIKE556UuEcFWor4xb9TVrij2PSnU/Z9IPXLKDwuTjARx7IT/wAyjx6QdWBcEuj+HbZpijU5bb9z1NKg26hsAuv4HU8rP/dt5SAPqke5IV2z7fq973hFotPSt6bPfJcd6eroBOVuq7cDknt8vfVykja521/g3AepUOskc1uyGL358uAV3+CuyROrU6+JzAUxAJiwioAgvEArUP8ACkgZ/v8AB76bLWosu3adadrU+3aU30RILXloz3USSVKP1UolR+pOtvqPV1BnlL925WKSnFPEGd6NGjRrMtKNGjRoQqe8RO2bN328t6GhpqoMnrjOqyAhfuFY/Crse+ODjjSb0ifWbRupioRFOQqrTJGRnulQ4KTjuCMg+xB+uuk7raHW1NuJCkqGCD76W7xJbPmpNruChMgVFoEqSBgSUD8J/vj2Pv2PsRV0dWCP7UnVPzuUnSNEZPux9YeP7X5cDVN30s6Pe1kKFM3AoPSp6OhwIdyOQjP4gSCW19u6Tj1ATnYLdpq9Iq7euBH2fdkAFEhhxPR8QE8FaQeygfvJ9u/bsndj3TXLGulmt0Z0x5kclDjawelxGfU2sfI47exA+WmIlUWgb6UpF9WJMFu35Tuky4/X0kuD7vUR7HB6XQORwoZBCdNVStY3Vd1dx/55Hks9LVOkdrN628ceY5pl9GqV2e3pNTqYsncCIqh3XGy0pboCGpSk/L91Z5OPunGUnnAurUaWF8TtVwVqKVsrdZqrTxB7v0PaO0vtCaEzKvLCkU2nhWC+sd1KP4W05GT9QByRrmxfV3V++7qlXFcc9c6pS1AHH3UJ/C22n8KR2AH+ZJOuq90WjbF0LiLuOg06qqhOeZGMphLnlK+ac9uw17Itq3EKCk0ClJUDkEQ2wQf4aUvZC5Ni2rkIBFvVcg9iILv/APnX0m1rnUkqTbdZIHciA7x/y667jgYGjX26LLmBstuNV9lLjmVc2ezKqM2MGGVVJLrKmW+rK+gcZ6iE5Pt0/U6YWN4wrCuSmv0S+7AqIp0toNvoaU1LbcJIz1IUUYSO+R1HgcaaG6rUtq6oZh3JQqfVWDj0SmEudjkdx8+dUZfHg/20raXXqBJqltSihfR5DvnsdZOQpTbmTgdulKkDGviFErX2x8Om4lYL9l7iVCKlayVUduWGVHpwpeG5CPNCcHGUnpHseDphdt9rbD2+ZP8ARagR4z6/vy3CXZC+VHlxWVfiI79uNJ3efg13Fpjjjtt1ii3DGSU+WlS1RJCie56FZQAP/Ez9PbWDSro8Tm0DrbM6FXpFPQ4tsMzmDNZXggqKVjKsYHBzgAnGvbnucLE3XlrGtNwLLoNpSf8ApF7NakW/Qr7jRlGTDe+z5biUjBZXlTZUe/pXkD/xDr6sDxq0GWGo172tMpzhKUql0xYfZyVYKlNqKVpSE4JwVk4OB21+eLbeTba99hJMC17njVGZKqDCW4wbW28AhYUpSm1gKSnA+8Rgnga8L0pf/wBH5/8AkGr/APmZP8m9MNqhPAZTpUHw9Qn5CUpRPqEmSxg5yjqCMn5epCtX3oX1GjRqmN5N6EUWf/QyxYyq3dsvDTfkjzG4qlds4+8vBz09h3UccFkUL5XarQlyytibrOK2W/m7MaxKcmkUZIn3TPHREjIHX5PVwHFAd+eye5P0zqIbeUSnbO2lP3M3MkF+6KmSelZDkgKVyGEfNxWMqI4AHJCUk687Xs2h7P0yTufulUxVrneJLQ6vMUl5Q+40DjrdPYq4CQDjCQTpet2dw61uLcZqlUV5MZrKYcNCiUMIP81HjJ99WKamEg2cfV/k7jyHJSKmqMR2knW/i3hzPNYO413VS/Lyl3BUQrzZCghiOlRWGWwfS2n54z8uSSffTbeGHas2Nbqq3W2WjcFSQFKA9XwrJAKWs/vHuoj3wOQnJhHhY2ZDaWL7u2Jlw4XSoTqfuD+2WD7/ALo9u55Iwzml6Rq222EWQz9l70dRuvt5esUaNGjUdWEaNGjQhGjRo0IRrzlMNSWFMvIC0KHIOvTRoQlp8QOyIqCna7byEt1DlS0dkSR8j+6v5Hsex+YXC361cNmXGJ9KlSKXVIxKFcYI+aFJPcHHY66RPNNvNlt1AUlQwQdUzvTspSrsYM6IDFntJV5chtI6ueelY/GnPPzHODyc1qPSGoNnNi354KTW6O1ztYcHef7ULpVz7e7/AFGYoN6MtW/drICY0tpQHnrIwS2T3BIBLSvpgnGRkw7s3Q2RdRTb1gO3XaqOlDNSjEl1pATwAVfLGOleO3Cvmul42lX7PqYjVaKtn1AsyGyS24e4KVfP6dxjVjbX7/3FbUVuiXNHTctB6A0W3z/vDaO2ErPCwB+FXyGFJ1tfS3ZeKzmHd7FYo6yz7TXa8b/cJtbHvm1b1g/F23WGJoH32+UOt8kepCsKT29x2wexGpJpYYdh7a7gyRcW0l2O2pcAw58EhZbCV56seXkKRyPwEo9PCT31s0Xxvjtur4a8LWRdtIZHQJ8MkOlI4CipIOfSkqIUgHnlQ1KfSNJtGceBwPsVWZVOAvIMOIxHuExejVT2l4hdsq+2PNq7lGe6Sot1Fvy8AHH3wSgk5zgKJ1Z1OqVOqKCunz4stKcElh1K8Z7ZweNZZIZIzZ4stMcrJBdhusrRo0aWmI0EBQIIBB4IOjRoQoVeW1G3N3oWLgs+ky3FM+QHwwEOoRknCVpwpPJJyCO+qM3E8GNq1BD0qx7gnUOSVFSIsz/eY2OnAQDw4nJ56ipfvx8meqFRp9PSlU+dGiBWekvOpRnHyyedVnd/iC2zt5s+XWVVh7pCg1TkeZnnGOskIB98FQ0yOKSQ2YLpckrIxd5spTs7Zbe3m2dDs5uYuaabHKXH1ADrcUpS1kADhPUtWB3Axkk5JzL2va17Mg/GXJWI8FB+6hRKnF/4UJypX6D2OqWdv7ezcc/D2TaQtekvZR9oTcl3p/eClABOUqBwlJPHCjrHVtdYNlPf0p3lvE1+qq/aFiQ4S0pWerAb5W7zng4Scn061NpGtNpXY8BifZZnVTnC8bcOJwHuvmfee529jzlKsKmu2xa7gUh6pyz0uOJKcEFSc4znHS3n6q74zZE/bPw60NUOnNiv3Y7jzApaQ+okd1qwfJa74ABJz+Lk6gm5fiOqs+MaJYEEW/S0J8tMkpHxCk4x6APS0Pyyrtynkap22LfuG868mBR4kmpTnljrWSVBOfxLWewwDyflqpHSEt+50GcOPaVLkrAHfa6b+O4dgWTft63LfdaFRuGaqU6CQww2nDbIUR6W0+3t8ycDJOr+8O+wXR8Ndl9xsr4chUtaeE+4cd+vyR7e+TwJrsdsPR7IU1W66pFVr5bwOpILEUnv5YI5VjjqP1xjJzdGstXpEauygwHH2Wmj0cdbaz4u+ZoSAkAAAAcAD20aNGo6sI0aNGhCNGjRoQjRo0aEI0aNGhCNGjRoQo/dloUW44TsWoQ2XEOjC0qQClX5j/XSzbleHOVBccl2u+Utk5EWQrKU8nhLnfHbhWTx3Om51+KSlSSlQBB7gjWiCqlgN2FZ56WKcWeFzUrFJrduVFLNThS6bKHKCoFBPAz0qHB4Izg++rHsjxBbi24pDMuezX4QI6mainqX05yrpdThQJHAKuoD5acO5bMoFfjKjz6dGdbUQVIcaStB9+UkY1St3+GWhyFKeob8mnn9xtZdR/5VnOf+L27aqt0lBMNWdvr+wpLtGzwHWp3/ADyK0C91djr6Tm/bDNNmKQFOSWWyokg8JDzPS6Rj5gDXpD2r2drKnl2RupKpbpw462qYhSUoOcJwehXH1Uo6ry5Nhr5pPWqOzHqCEJB9Ci2tRzyAFcf56glXtG5qW44ioW/UWvKHUtfw6loSPmVpyn/PWhkcTh9mW3K9/ApL5Zmn78V+dreITPt7UbtNqbXbu870inJA+HU464QQO3AKkkayJ1teJmEEtwL+pM5I/EqMwk/xUySdKK1PlNIDbU59CR2Sl5QA/TOtxCvS8oSEoh3bXo6U8BLdRdSAPlgK19NFLxae1oXn6+Lg4djimhg214mpvU3Pv2kwUH8SYzCj/FLII18J2l3gkPqNb3kktQlg+cWHHcgfRJKUgaWSXfV7ywRJvG4XgeCF1J0j+HVrTO1OcrqDtRkq6vvdT6jn8+dAopeLR2NCPr4uDj2uKZWVtHtNSmmpF8brSqmC9+yHxzaEH5pI9aucHkFOv1vcnYGwiDZln/ak1CnOh8RypSFdh+2fJX0n+7kfTS6Ui26/VS0aZQ6hKS8rpbcbjKKFH/Fjp/z1YNr7B7iVpaS9TWqY0VlKlSXAVAAZ6gE5yPbvr5JDG0fflJ5Xt4BfY55XYwRW55+JWyvfxH39XguNRvhLahHhKYg8x/pxgguqHzyQUJQR8zqq2m65dFc6W0zqxU5K8n7zriipXcn2GVdzxzpn7N8LlFjlp+6KrJnqABWwwfKbz7jI9RH5EHV3WjZts2pDEWgUaJBQMZLbYClEDGVK7qP1PJ0g6QpoBaBvzzTxo6pqDed2Hz8JY9s/DPWaqGZ14zFUuKcKMVghT6hjsVchPt7HsR9dM/ZlpW9Z9KRTLepjMJhPfpGVLPzUo8qP1JOt5o1KqKuWc9M4cNyq09JFTjoDHjvRo0aNZlpRo0aNCEaNGjQhGjRo0IRo0aNCEaNGjQhGjRo0IRo0aNCEaNGjQhY1S/6m5/h1Aq5/WK/I6NGhCrndf/shI/8AftpUJH/WHf8AGf56NGui0P8A6yud0112r4Oma2J/7NK/Mf66NGmaW/0Jeh/9xV4Wz99P66maPujRo1zK6ZfujRo0IRo0aNCEaNGjQhGjRo0IRo0aNCEaNGjQhf/Z";
const BlockW = ({ size = 64, className = '', showGolf = false }: { size?: number; className?: string; showGolf?: boolean }) => (
  <div className={className} style={{width:size,height:size,position:'relative',display:'inline-block'}}>
    <img src={WARRIOR_LOGO} alt="Whitesboro Warriors" width={size} height={size} style={{objectFit:'contain',display:'block'}}/>
    {showGolf && (
      <div style={{position:'absolute',bottom:-4,right:-4,background:'#FFB81C',borderRadius:'50%',width:size*0.3,height:size*0.3,display:'flex',alignItems:'center',justifyContent:'center',fontSize:size*0.18,border:'2px solid white'}}>
        ⛳
      </div>
    )}
  </div>
);

// ─── Loading Spinner ──────────────────────────────────────────────────────────
const Spinner = memo(({ size = 20, color = 'gold' }: { size?: number; color?: 'gold' | 'blue' | 'white' }) => {
  const colors: Record<string, string> = {
    gold: '#C9A227',
    blue: '#006BB6',
    white: '#FFFFFF'
  };
  
  return (
    <div 
      className="inline-block animate-spin" 
      style={{ width: size, height: size }}
    >
      <svg viewBox="0 0 24 24" fill="none">
        <circle 
          cx="12" 
          cy="12" 
          r="10" 
          stroke={colors[color]} 
          strokeWidth="3" 
          strokeLinecap="round"
          strokeDasharray="60"
          strokeDashoffset="15"
          opacity="0.25"
        />
        <circle 
          cx="12" 
          cy="12" 
          r="10" 
          stroke={colors[color]} 
          strokeWidth="3" 
          strokeLinecap="round"
          strokeDasharray="60"
          strokeDashoffset="60"
          opacity="1"
          style={{
            transformOrigin: 'center',
            animation: 'spin-dash 1.5s ease-in-out infinite'
          }}
        />
      </svg>
      <style>{`
        @keyframes spin-dash {
          0% { stroke-dashoffset: 60; }
          50% { stroke-dashoffset: 15; }
          100% { stroke-dashoffset: 60; }
        }
      `}</style>
    </div>
  );
});
Spinner.displayName = 'Spinner';

// ─── Script W'boro Logo ───────────────────────────────────────────────────────
const ScriptWboro = memo(({ className = '' }: { className?: string }) => (
  <div className={`font-script italic font-bold tracking-tight ${className}`} style={{fontFamily:"'Brush Script MT','Lucida Handwriting',cursive"}}>
    W'boro
  </div>
));
ScriptWboro.displayName = 'ScriptWboro';

// ─── Theme: Whitesboro Warriors — Navy / Royal Blue / Gold ───────────────────
// Navy: #0A1628 | Royal Blue: #006BB6 | Gold: #C9A227 | White: #F0F4FF
const FONTS = `@import url('https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Inter:wght@300;400;500;600;700;800;900&display=swap');
* { -webkit-tap-highlight-color: transparent; box-sizing: border-box; -webkit-touch-callout: none; }
html { -webkit-text-size-adjust: 100%; }
body { font-family: 'Inter', system-ui, sans-serif; overscroll-behavior: none; }
.font-bebas { font-family: 'Bebas Neue', sans-serif; letter-spacing: 0.06em; }
.font-script { font-family: 'Brush Script MT', 'Lucida Handwriting', cursive; }
.safe-bottom { padding-bottom: calc(env(safe-area-inset-bottom) + 16px); }
.safe-top    { padding-top:    env(safe-area-inset-top, 0px); }
input, select, textarea { font-size: 16px !important; }
input[type=number] { -webkit-appearance: none; -moz-appearance: textfield; }
input[type=number]::-webkit-inner-spin-button,
input[type=number]::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
.scrollbar-hide::-webkit-scrollbar { display: none; }
.scrollbar-hide { -ms-overflow-style: none; scrollbar-width: none; -webkit-overflow-scrolling: touch; }
.card-dark { background: rgba(255,255,255,0.06); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); border: 1px solid rgba(255,255,255,0.10); }
.card-dark-accent { background: rgba(201,162,39,0.10); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); border: 1px solid rgba(201,162,39,0.25); }
.card-blue { background: rgba(0,107,182,0.20); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); border: 1px solid rgba(0,107,182,0.40); }
.card-red  { background: rgba(200,16,46,0.15);  backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); border: 1px solid rgba(200,16,46,0.35); }
.glow-gold { box-shadow: 0 0 40px rgba(201,162,39,0.25), 0 4px 24px rgba(0,0,0,0.5); }
.glow-blue { box-shadow: 0 0 24px rgba(0,107,182,0.30), 0 2px 12px rgba(0,0,0,0.4); }
`;

// ─── UI Atoms ─────────────────────────────────────────────────────────────────
const BG = memo(({children}: {children: React.ReactNode}) => (
  <div className="min-h-[100dvh] relative safe-x" style={{background:'linear-gradient(160deg,#060E1C 0%,#0A1628 45%,#0D1F38 100%)'}}>
    <style suppressHydrationWarning>{FONTS}</style>
    <div className="absolute inset-0 pointer-events-none select-none overflow-hidden" style={{zIndex:0}}>
      {/* Subtle diagonal rule grid */}
      <div className="absolute inset-0" style={{backgroundImage:'repeating-linear-gradient(135deg,rgba(0,107,182,0.04) 0px,rgba(0,107,182,0.04) 1px,transparent 1px,transparent 60px)'}}/>
      {/* Royal blue top glow */}
      <div className="absolute -top-40 left-1/2 -translate-x-1/2 w-[800px] h-80 rounded-full opacity-20" style={{background:'radial-gradient(ellipse,#006BB6,transparent 70%)'}}/>
      {/* Gold bottom accent */}
      <div className="absolute -bottom-20 -right-20 w-96 h-96 rounded-full opacity-10" style={{background:'radial-gradient(circle,#C9A227,transparent 70%)'}}/>
    </div>
    <div className="relative z-10">{children}</div>
  </div>
));
BG.displayName = 'BG';

const Card = memo(({children, className='', blue=false}: {children: React.ReactNode; className?: string; blue?: boolean}) => (
  <div className={`rounded-2xl shadow-xl ${blue ? 'card-blue' : 'card-dark'} ${className}`}>
    {children}
  </div>
));
Card.displayName = 'Card';

const Btn = memo(({onClick, children, color='gold', className='', disabled=false, sm=false, loading=false}: {
  onClick?: ()=>void; children: React.ReactNode; color?: string; className?: string; disabled?: boolean; sm?: boolean; loading?: boolean;
}) => {
  const C: Record<string,string> = {
    gold:   'text-gray-900 font-black shadow-lg hover:opacity-90 active:scale-95',
    blue:   'bg-[#006BB6] hover:bg-[#0080D6] text-white font-bold shadow-md active:scale-95 border border-blue-400/30',
    navy:   'bg-[#0A1E3D] hover:bg-[#0D2448] text-white border border-white/15 active:scale-95',
    red:    'bg-[#C8102E] hover:bg-[#E0142E] text-white border border-red-600/40 active:scale-95',
    green:  'bg-emerald-700 hover:bg-emerald-600 text-white border border-emerald-500/40 active:scale-95',
    ghost:  'bg-white/8 hover:bg-white/15 text-white/80 border border-white/15 active:scale-95',
    orange: 'bg-orange-700 hover:bg-orange-600 text-white border border-orange-500/40 active:scale-95',
    teal:   'bg-teal-700 hover:bg-teal-600 text-white border border-teal-500/40 active:scale-95',
  };
  const goldStyle = color === 'gold' ? {background:'linear-gradient(135deg,#B8860B,#C9A227,#E5C04A,#C9A227)',boxShadow:'0 4px 16px rgba(201,162,39,0.35)'} : {};
  
  const spinnerColor = color === 'gold' ? 'white' : color === 'blue' ? 'white' : 'gold';
  
  return (
    <button onClick={onClick} disabled={disabled || loading} style={goldStyle}
      className={`${sm?'px-3 py-2 text-sm min-h-[44px]':'px-5 py-3 min-h-[44px]'} rounded-xl font-semibold transition-all duration-150 disabled:opacity-50 disabled:cursor-not-allowed ${C[color]??C.ghost} ${className}`}>
      {loading ? (
        <span className="flex items-center justify-center gap-2">
          <Spinner size={sm ? 14 : 16} color={spinnerColor} />
          {typeof children === 'string' ? children.replace(/^(Save|Complete|Delete|Create|Add|Update)/, '$1ing').replace(/Enter/, 'Loading') : children}
        </span>
      ) : children}
    </button>
  );
});
Btn.displayName = 'Btn';

const Inp = memo(({label, value, onChange, type='text', placeholder='', className='', onKeyDown}: {
  label?: string; value: string|number; onChange: (v:string)=>void;
  type?: string; placeholder?: string; className?: string; onKeyDown?: (e:React.KeyboardEvent)=>void;
}) => (
  <div className={className}>
    {label && <label className="block text-xs font-semibold text-white/50 mb-1.5 tracking-widest uppercase">{label}</label>}
    <input type={type} value={value??''} onChange={e=>onChange(e.target.value)} placeholder={placeholder} onKeyDown={onKeyDown}
      className="w-full px-4 py-3 rounded-xl outline-none text-white placeholder-white/25 transition-all border border-white/10 focus:border-[#006BB6] focus:ring-2 focus:ring-[#006BB6]/30"
      style={{background:'rgba(255,255,255,0.06)'}}/>
  </div>
));
Inp.displayName = 'Inp';

const Sel = memo(({label, value, onChange, options, className=''}: {
  label?: string; value: string|number; onChange: (v:string)=>void;
  options: {value: string|number; label: string}[]; className?: string;
}) => (
  <div className={className}>
    {label && <label className="block text-xs font-semibold text-white/50 mb-1.5 tracking-widest uppercase">{label}</label>}
    <select value={value} onChange={e=>onChange(e.target.value)}
      className="w-full px-4 py-3 rounded-xl outline-none text-white border border-white/10 focus:border-[#006BB6] appearance-none"
      style={{background:'rgba(10,22,40,0.95)'}}>
      {options.map(o=><option key={String(o.value)} value={o.value}>{o.label}</option>)}
    </select>
  </div>
));
Sel.displayName = 'Sel';

const Badge = memo(({children, color='gray'}: {children: React.ReactNode; color?: string}) => {
  const C: Record<string,string> = {
    green:  'bg-emerald-900/60 text-emerald-300 border-emerald-700/50',
    blue:   'bg-blue-900/60 text-blue-300 border-blue-600/50',
    red:    'bg-red-900/60 text-red-300 border-red-700/50',
    gray:   'bg-white/8 text-white/50 border-white/10',
    orange: 'bg-orange-900/60 text-orange-300 border-orange-700/50',
    purple: 'bg-purple-900/60 text-purple-300 border-purple-700/50',
    gold:   'bg-yellow-900/50 text-yellow-300 border-yellow-600/50',
  };
  return <span className={`inline-block px-2.5 py-0.5 rounded-full text-xs font-bold border ${C[color]??C.gray}`}>{children}</span>;
});
Badge.displayName = 'Badge';

// ─── Toast Notifications ──────────────────────────────────────────────────────
const ToastContainer = memo(({ toasts, onDismiss }: {
  toasts: Array<{id: string; message: string; type: 'success' | 'error' | 'info'}>;
  onDismiss: (id: string) => void;
}) => {
  if (toasts.length === 0) return null;
  
  return (
    <div className="fixed right-4 z-50 space-y-2 pointer-events-none" style={{maxWidth: '90vw', width: '400px', bottom: 'calc(env(safe-area-inset-bottom) + 16px)'}}>
      {toasts.map(toast => {
        const colors = {
          success: { bg: 'bg-emerald-900/95', border: 'border-emerald-500/60', text: 'text-emerald-100', icon: '✓' },
          error: { bg: 'bg-red-900/95', border: 'border-red-500/60', text: 'text-red-100', icon: '✕' },
          info: { bg: 'bg-blue-900/95', border: 'border-blue-500/60', text: 'text-blue-100', icon: 'ℹ' }
        };
        const c = colors[toast.type];
        
        return (
          <div
            key={toast.id}
            className={`${c.bg} ${c.text} px-4 py-3 rounded-xl border-2 ${c.border} shadow-2xl pointer-events-auto backdrop-blur-sm animate-slide-in`}
            style={{
              animation: 'slideIn 0.3s ease-out',
              boxShadow: '0 8px 32px rgba(0,0,0,0.5)'
            }}
          >
            <div className="flex items-start gap-3">
              <div className="flex-shrink-0 font-bold text-lg">{c.icon}</div>
              <div className="flex-1 text-sm font-medium pr-8">{toast.message}</div>
              <button
                onClick={() => onDismiss(toast.id)}
                className="flex-shrink-0 text-white/60 hover:text-white/90 transition-colors"
                aria-label="Dismiss"
              >
                ✕
              </button>
            </div>
          </div>
        );
      })}
      <style>{`
        @keyframes slideIn {
          from {
            transform: translateX(100%);
            opacity: 0;
          }
          to {
            transform: translateX(0);
            opacity: 1;
          }
        }
      `}</style>
    </div>
  );
});
ToastContainer.displayName = 'ToastContainer';

// ─── SkinsCard ────────────────────────────────────────────────────────────────
type SkinHoleResult = { hole: number; entry: { matchId: string; pk: string; playerIds: string[]; net: number } | null };
interface SkinsCardProps {
  course: { id: string; name: string };
  holeResults: SkinHoleResult[];
  playerSummary: { id: string; name: string; skins: number }[];
  totalSkins: number; potUnits: number; unitsPerSkin: number;
  completedMatches: number; totalMatches: number; inProgressCount: number;
  players: { id: string; name: string }[];
  savePot: (courseId: string, val: number) => void;
}
const SkinsCard = memo(({ course, holeResults, playerSummary, totalSkins, potUnits, unitsPerSkin,
                           completedMatches, totalMatches, inProgressCount, players, savePot }: SkinsCardProps) => {
  const [potInput, setPotInput] = useState(potUnits > 0 ? String(potUnits) : '');
  useEffect(() => { setPotInput(potUnits > 0 ? String(potUnits) : ''); }, [potUnits]);
  return (
    <Card className="p-4">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h2 className="font-bebas font-bold text-white text-xl">{course.name}</h2>
          <div className="flex items-center gap-2 flex-wrap">
            <div className="text-xs text-white/40">{completedMatches}/{totalMatches} matches · {totalSkins} skin{totalSkins!==1?'s':''} won</div>
            {inProgressCount>0&&<span className="text-xs font-bold text-emerald-400 animate-pulse">● {inProgressCount} live</span>}
          </div>
        </div>
        <div className="text-right">
          <div className="text-xs text-white/40 mb-1">Pot (units)</div>
          <input type="number" inputMode="decimal" placeholder="0" value={potInput}
            onChange={e => setPotInput(e.target.value)}
            onBlur={e => savePot(course.id, parseFloat(e.target.value) || 0)}
            className="w-20 px-2 py-1 rounded-lg bg-white/10 border border-white/20 text-white text-center text-sm focus:outline-none focus:border-[#C9A227]"/>
        </div>
      </div>
      {completedMatches === 0 && (
        <div className="p-4 rounded-xl bg-white/5 text-center mb-4">
          <div className="text-white/40 text-sm">No completed matches yet</div>
          <div className="text-white/25 text-xs mt-1">Skins will appear once matches are scored</div>
        </div>
      )}
      {potUnits > 0 && totalSkins > 0 && (
        <div className="mb-4 p-3 rounded-xl bg-[#C9A227]/10 border border-[#C9A227]/30 flex items-center justify-between">
          <span className="text-[#C9A227] text-sm font-medium">Units per Skin</span>
          <span className="font-bebas font-bold text-[#C9A227] text-xl">{unitsPerSkin.toFixed(2)}</span>
        </div>
      )}
      {playerSummary.length > 0 && (
        <div className="mb-4">
          <div className="text-xs text-white/40 mb-2 font-medium uppercase tracking-wider">Payouts</div>
          <div className="space-y-2">
            {playerSummary.map(({ id, name, skins }) => (
              <div key={id} className="flex items-center justify-between p-2.5 rounded-xl bg-white/5 border border-white/10">
                <div className="flex items-center gap-2">
                  <span className="text-yellow-400 text-lg">🏆</span>
                  <span className="text-white text-sm font-bold">{name}</span>
                </div>
                <div className="flex items-center gap-4 text-sm">
                  <span className="text-white/60 font-medium">{skins % 1 === 0 ? skins : skins.toFixed(1)} skin{skins !== 1 ? 's' : ''}</span>
                  {potUnits > 0 && <span className="text-emerald-400 font-bold">{(skins * unitsPerSkin).toFixed(2)} units</span>}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
      {completedMatches > 0 && (
        <details className="group">
          <summary className="cursor-pointer text-xs text-white/40 hover:text-white/60 py-2 flex items-center gap-1" style={{touchAction:'manipulation'}}>
            <ChevronDown className="w-4 h-4 group-open:rotate-180 transition-transform"/>Hole-by-hole breakdown
          </summary>
          <div className="mt-2 grid grid-cols-3 gap-2">
            {holeResults.map(({ hole, entry }) => {
              const names = entry ? entry.playerIds.map(id => players.find(p => p.id === id)?.name ?? id).join(' & ') : null;
              return (
                <div key={hole} className={`p-2 rounded-xl text-center text-xs border ${entry ? 'bg-yellow-500/10 border-yellow-500/30' : 'bg-white/5 border-white/10'}`}>
                  <div className="text-white/40 mb-0.5 font-medium">Hole {hole}</div>
                  <div className={`font-bold truncate ${entry ? 'text-yellow-300' : 'text-white/20'}`}>{entry ? names : 'Push'}</div>
                  {entry && potUnits > 0 && unitsPerSkin > 0 && <div className="text-emerald-400 text-xs mt-0.5">{unitsPerSkin.toFixed(1)}u</div>}
                </div>
              );
            })}
          </div>
        </details>
      )}
    </Card>
  );
});
SkinsCard.displayName = 'SkinsCard';

// ═══════════════════════════════════════════════════════════════════════════════
// EXPORT UTILITIES
// ═══════════════════════════════════════════════════════════════════════════════

function downloadFile(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}

function exportTournamentJSON(tData: Tournament) {
  const year = new Date().getFullYear();
  const slug = tData.name.replace(/\s+/g,'-').toLowerCase();
  downloadFile(
    `${slug}-${year}.json`,
    JSON.stringify(tData, null, 2),
    'application/json'
  );
}

function exportTournamentXLSX(
  tData: Tournament,
  allMatchScores: Record<string, Record<string, (number|null)[]>>
) {
  const wb      = XLSX.utils.book_new();
  const year    = new Date().getFullYear();
  const slug    = tData.name.replace(/\s+/g,'-').toLowerCase();
  const aoa     = (...cells: unknown[]): (string|number|null)[] =>
    cells.map(v => v == null ? null : (typeof v === 'number' ? v : String(v)));

  const matchResults = tData.matchResults ?? [];
  const matches      = tData.matches ?? [];
  const players      = tData.players ?? [];
  const team1Ids     = new Set(tData.teams?.team1 ?? []);
  const team1Name    = tData.teamNames?.team1 ?? 'Team 1';
  const team2Name    = tData.teamNames?.team2 ?? 'Team 2';
  const matchMap     = new Map<string,Match>(matches.map(m => [m.id, m]));
  const pName        = (id: string) => players.find(p => p.id === id)?.name ?? id;

  // ── Shared: compute per-player stats ──────────────────────────────────────
  const pd: Record<string,{W:number;L:number;H:number;pts:number;skins:number;net:number;mp:number;
    fmtRec:Record<string,{W:number;L:number;H:number}>;matchSkins:Record<string,number>}> = {};
  players.forEach(p => { pd[p.id]={W:0,L:0,H:0,pts:0,skins:0,net:0,mp:0,fmtRec:{},matchSkins:{}}; });
  const teamTotals: Record<string,number> = { team1: 0, team2: 0 };

  for (const r of matchResults) {
    const m = matchMap.get(r.matchId); if (!m) continue;
    const t1p = r.teamPoints?.team1 ?? 0, t2p = r.teamPoints?.team2 ?? 0, halve = t1p === t2p;
    teamTotals.team1 += t1p; teamTotals.team2 += t2p;
    for (const [pk, rawIds] of Object.entries(m.pairings ?? {})) {
      const ids = (rawIds as string[]).filter(Boolean); if (!ids.length) continue;
      const isT1 = pk.startsWith('t1'), teamWon = isT1 ? t1p > t2p : t2p > t1p;
      for (const id of ids) {
        const p = pd[id]; if (!p) continue;
        p.mp++;
        const ps = r.playerStats?.[id];
        const pWon    = ps?.pairingWon    !== undefined ? ps.pairingWon    : teamWon;
        const pHalved = ps?.pairingHalved !== undefined ? ps.pairingHalved : halve;
        if (pHalved) p.H++; else if (pWon) p.W++; else p.L++;
        if (ps) { p.pts += ps.pointsContributed ?? 0; p.net += ps.netUnderPar ?? 0; }
        const sk = (r.playerSkins?.[id] ?? 0) as number;
        p.skins += sk;
        p.matchSkins[r.matchId] = sk;
        if (!p.fmtRec[m.format]) p.fmtRec[m.format]={W:0,L:0,H:0};
        if (pHalved) p.fmtRec[m.format].H++; else if (pWon) p.fmtRec[m.format].W++; else p.fmtRec[m.format].L++;
      }
    }
  }

  const wpNum = (s: typeof pd[string]) => {
    const t = s.W+s.L+s.H; return t ? (s.W+s.H*0.5)/t : 0;
  };
  const wpStr = (s: typeof pd[string]) => {
    const t = s.W+s.L+s.H; return t ? (((s.W+s.H*0.5)/t)*100).toFixed(1)+'%' : '—';
  };
  const recStr = (w:number,l:number,h:number) => `${w}-${l}${h?`-${h}`:''}`;

  // ══════════════════════════════════════════════════════════════════════════
  // SHEET 1 — Summary {year}
  // ══════════════════════════════════════════════════════════════════════════
  const s1: (string|number|null)[][] = [];
  const r1 = (...c: unknown[]) => s1.push(aoa(...c));
  const h1 = (...c: unknown[]) => s1.push(c.map(x=>String(x).toUpperCase()));

  h1('TOURNAMENT SUMMARY');
  r1('Tournament', tData.name); r1('Year', year);
  r1('Export Date', new Date().toLocaleDateString());
  r1('Tournament ID', tData.id);
  r1('Team 1', team1Name); r1('Team 2', team2Name);
  const t1pts = matchResults.reduce((s,r)=>s+(r.teamPoints?.team1??0),0);
  const t2pts = matchResults.reduce((s,r)=>s+(r.teamPoints?.team2??0),0);
  r1('Team 1 Total Points', t1pts.toFixed(1));
  r1('Team 2 Total Points', t2pts.toFixed(1));
  r1('Winner', t1pts > t2pts ? team1Name : t2pts > t1pts ? team2Name : 'Tied');
  r1('Matches Played', matchResults.length);
  r1('Matches Remaining', matches.length - matchResults.length);
  s1.push([]);

  h1('MATCH RESULTS');
  r1('Date','Format','Course','Tee','Start Hole','Holes',`${team1Name} Pts`,`${team2Name} Pts`,'Winner','T1 Holes Won','T2 Holes Won');
  for (const r of matchResults) {
    const m = matchMap.get(r.matchId);
    const course = tData.courses?.find(c=>c.id===m?.courseId);
    const t1p = r.teamPoints?.team1??0, t2p = r.teamPoints?.team2??0;
    r1(new Date(r.completedAt).toLocaleDateString(), FORMATS[m?.format??r.format]?.name??r.format,
       course?.name??'', m?.teeId??'', m?.startHole??'', r.holes,
       t1p.toFixed(1), t2p.toFixed(1), t1p>t2p?team1Name:t2p>t1p?team2Name:'Halved',
       r.team1HolesWon??'', r.team2HolesWon??'');
  }
  s1.push([]);

  h1('PARTNERSHIP RECORDS');
  r1('Player 1','Player 2','Team','Formats','Matches','W','L','H','Win %','Pts Avg');
  const pairMap: Record<string,{ids:string[];W:number;L:number;H:number;pts:number;fmts:string[]}> = {};
  for (const r of matchResults) {
    const m = matchMap.get(r.matchId); if (!m) continue;
    const t1p=r.teamPoints?.team1??0, t2p=r.teamPoints?.team2??0, tHalve=t1p===t2p;
    for (const [pk,rawIds] of Object.entries(m.pairings??{})) {
      const ids=(rawIds as string[]).filter(Boolean); if(ids.length<2) continue;
      const key=[...ids].sort().join('|');
      const isT1=pk.startsWith('t1'), tWon=isT1?t1p>t2p:t2p>t1p;
      const ps0=r.playerStats?.[ids[0]];
      const pW=ps0?.pairingWon!==undefined?ps0.pairingWon:tWon;
      const pH=ps0?.pairingHalved!==undefined?ps0.pairingHalved:tHalve;
      if(!pairMap[key]) pairMap[key]={ids,W:0,L:0,H:0,pts:0,fmts:[]};
      const pair=pairMap[key];
      if(pH) pair.H++; else if(pW) pair.W++; else pair.L++;
      pair.pts+=ids.reduce((s,id)=>s+(r.playerStats?.[id]?.pointsContributed??0),0)/ids.length;
      if(!pair.fmts.includes(m.format)) pair.fmts.push(m.format);
    }
  }
  for (const pair of Object.values(pairMap).sort((a,b)=>b.pts-a.pts)) {
    const tot=pair.W+pair.L+pair.H;
    const wp=tot?(((pair.W+pair.H*0.5)/tot)*100).toFixed(1)+'%':'—';
    const names=pair.ids.map(id=>pName(id));
    r1(names[0],names[1],team1Ids.has(pair.ids[0])?team1Name:team2Name,
       pair.fmts.map(f=>FORMATS[f]?.name??f).join(', '),tot,pair.W,pair.L,pair.H,wp,
       (pair.pts/Math.max(tot,1)).toFixed(2));
  }
  s1.push([]);

  h1('PLAYER ROSTER');
  r1('Name','Team','Handicap Index');
  for (const p of players) r1(p.name, team1Ids.has(p.id)?team1Name:team2Name, p.handicapIndex);

  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s1), `Summary ${year}`);

  // ══════════════════════════════════════════════════════════════════════════
  // SHEET 2 — MVP {year}
  // ══════════════════════════════════════════════════════════════════════════
  const s2: (string|number|null)[][] = [];
  const r2 = (...c: unknown[]) => s2.push(aoa(...c));

  s2.push(['MVP RANKINGS', tData.name, String(year)]);
  s2.push(['Ranked by Win %. Tiebreaker: Skins Won.']);
  s2.push([]);
  r2('Rank','Player','Team','Record','Win %','W','L','H','Matches','Points','Contrib %',
     'Skins','Net Birdies','Net/Match','Best Format','Best Format Record');

  const ranked = [...players].sort((a,b)=>{
    const pa=pd[a.id], pb=pd[b.id];
    const wpDiff = wpNum(pb)-wpNum(pa);
    return Math.abs(wpDiff)>0.0001 ? wpDiff : (pb?.skins??0)-(pa?.skins??0);
  });

  ranked.forEach((player, i) => {
    const s = pd[player.id]; if (!s) return;
    const isT1  = team1Ids.has(player.id);
    const tTot  = isT1 ? teamTotals.team1 : teamTotals.team2;
    const contrib = tTot > 0 ? ((s.pts/tTot)*100).toFixed(1)+'%' : '—';
    const netPM   = s.mp > 0 ? (s.net/s.mp).toFixed(2) : '—';
    const bestFmt = Object.entries(s.fmtRec).sort((a,b)=>(b[1].W+b[1].H*0.5)-(a[1].W+a[1].H*0.5))[0];
    r2(i+1, player.name, isT1?team1Name:team2Name,
       recStr(s.W,s.L,s.H), wpStr(s), s.W, s.L, s.H, s.mp,
       s.pts.toFixed(1), contrib, s.skins, s.net, netPM,
       bestFmt ? (FORMATS[bestFmt[0]]?.name??bestFmt[0]) : '—',
       bestFmt ? recStr(bestFmt[1].W,bestFmt[1].L,bestFmt[1].H) : '—');
  });

  s2.push([]);
  s2.push(['BY FORMAT']);
  r2('Player','Team',...Object.keys(FORMATS).map(f=>FORMATS[f].name));
  for (const player of ranked) {
    const s = pd[player.id]; if (!s) return;
    const isT1 = team1Ids.has(player.id);
    r2(player.name, isT1?team1Name:team2Name,
       ...Object.keys(FORMATS).map(f => s.fmtRec[f] ? recStr(s.fmtRec[f].W,s.fmtRec[f].L,s.fmtRec[f].H) : '—'));
  }

  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s2), `MVP ${year}`);

  // ══════════════════════════════════════════════════════════════════════════
  // SHEET 3 — Skins {year}
  // ══════════════════════════════════════════════════════════════════════════
  const s3: (string|number|null)[][] = [];
  const r3 = (...c: unknown[]) => s3.push(aoa(...c));

  s3.push(['SKINS LEADERBOARD', tData.name, String(year)]);
  s3.push([]);
  r3('Rank','Player','Team','Total Skins');
  [...players].sort((a,b)=>(pd[b.id]?.skins??0)-(pd[a.id]?.skins??0))
    .forEach((player, i) => {
      const s = pd[player.id]; if (!s) return;
      r3(i+1, player.name, team1Ids.has(player.id)?team1Name:team2Name, s.skins);
    });

  s3.push([]); s3.push([]);
  s3.push(['SKINS BY MATCH']);
  // Header: Player | Match1 | Match2 | ...
  const matchLabels = matchResults.map(r => {
    const m = matchMap.get(r.matchId);
    return `${FORMATS[m?.format??r.format]?.name??r.format} ${new Date(r.completedAt).toLocaleDateString()}`;
  });
  r3('Player','Team','Total',...matchLabels);
  for (const player of ranked) {
    const s = pd[player.id]; if (!s) return;
    const perMatch = matchResults.map(r => s.matchSkins[r.matchId] ?? 0);
    r3(player.name, team1Ids.has(player.id)?team1Name:team2Name, s.skins, ...perMatch);
  }

  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s3), `Skins ${year}`);

  // ══════════════════════════════════════════════════════════════════════════
  // SHEET 4 — Scorecards {year}
  // ══════════════════════════════════════════════════════════════════════════
  const sc: (string|number|null)[][] = [];

  const holeStrokes = (playerHcp: number, rank: number) =>
    Math.floor(playerHcp / 18) + (playerHcp % 18 >= rank && rank > 0 ? 1 : 0);

  for (const r of matchResults) {
    const m = matchMap.get(r.matchId); if (!m) continue;
    const scores = allMatchScores[m.id] ?? {};
    const course = tData.courses?.find(c => c.id === m.courseId);
    const tee    = course?.tees.find(t => t.name === m.teeId) ?? null;
    const start  = m.startHole ?? 1;
    const holes  = m.holes ?? 18;
    const hNums  = Array.from({length: holes}, (_, i) => ((start - 1 + i) % 18) + 1);
    const tHoles = hNums.map(h => tee?.holes.find(x => x.h === h) ?? null);
    const pHcp   = (id: string) => {
      const pl = players.find(p => p.id === id);
      return pl && tee ? courseHcp(pl.handicapIndex, effectiveSlope(tee, pl.gender)) : 0;
    };

    const t1p = r.teamPoints?.team1??0, t2p = r.teamPoints?.team2??0;
    const resultStr = t1p>t2p?`${team1Name} win (${t1p}–${t2p})`:t2p>t1p?`${team2Name} win (${t2p}–${t1p})`:`Halved (${t1p}–${t2p})`;
    sc.push([`${FORMATS[m.format]?.name??m.format}`, course?.name??'', `${tee?.name??''} tee`, new Date(r.completedAt).toLocaleDateString(), resultStr]);
    sc.push(['', ...hNums.map(String), 'TOTAL', 'NET TOT']);
    sc.push(['Par', ...tHoles.map(h=>h?.par??''), tHoles.reduce((s,h)=>s+(h?.par??0),0), '']);
    sc.push(['HCP Rank', ...tHoles.map(h=>h?.rank??''), '', '']);
    sc.push([]);

    for (const [aPk, bPk] of getMatchupPairs(m.format)) {
      const aIds = (m.pairings[aPk]??[]).filter(Boolean);
      const bIds = (m.pairings[bPk]??[]).filter(Boolean);
      if (!aIds.length && !bIds.length) continue;
      sc.push([`${aIds.map(pName).join(' & ')||'—'}  vs  ${bIds.map(pName).join(' & ')||'—'}`]);

      for (const ids of [aIds, bIds]) {
        for (const id of ids) {
          const hcp   = pHcp(id);
          const gross = hNums.map((_, i) => scores[id]?.[i] ?? null);
          const net   = tHoles.map((th, i) => {
            const g = gross[i]; if (g==null) return null;
            return g - (th ? holeStrokes(hcp, th.rank) : 0);
          });
          const gTot = gross.every(v=>v==null)?null:gross.reduce((s,v)=>s+(v??0),0);
          const nTot = net.every(v=>v==null)?null:net.reduce((s,v)=>s+(v??0),0);
          sc.push([`${pName(id)} (HC ${hcp})`, ...gross, gTot, nTot]);
        }
        sc.push([]);
      }
    }
    sc.push([]); sc.push([]);
  }

  if (!sc.length) sc.push(['No completed matches with scores yet.']);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sc), `Scorecards ${year}`);

  // ── Write file ─────────────────────────────────────────────────────────────
  XLSX.writeFile(wb, `${slug}-${year}-stats.xlsx`);
}

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN APP
// ═══════════════════════════════════════════════════════════════════════════════
function GolfScoringApp() {
  const [screen, setScreen]               = useState<string>('login');
  const [role, setRole]                   = useState<string|null>(null);
  const [tournId, setTournId]             = useState('');
  const [passcode, setPasscode]           = useState('');
  const [loginErr, setLoginErr]           = useState('');
  const [loading, setLoading]             = useState(false);
  const [tData, setTData]                 = useState<Tournament|null>(null);
  const [localScores, setLocalScores]     = useState<Record<string,(number|null)[]>>({});
  const [allMatchScores, setAllMatchScores] = useState<Record<string,Record<string,(number|null)[]>>>({});
  const [activeMatchId, setActiveMatchId] = useState<string|null>(null);
  const [currentHole, setCurrentHole]     = useState(1);
  const [showMatchBuilder, setShowMatchBuilder] = useState(false);
  const [viewingMatchId, setViewingMatchId]   = useState<string|null>(null);
  const [editingScores, setEditingScores]     = useState(false);
  const [expandedMatches, setExpandedMatches] = useState<Record<string,boolean>>({});
  const [selectedFormat, setSelectedFormat] = useState<string | null>(null);
  const [matchLoading, setMatchLoading] = useState(false);
  const [scoringLoading, setScoringLoading] = useState(false);
  const [enteringScores, setEnteringScores] = useState(false);
  const [showLiveCard, setShowLiveCard]     = useState(false);
  const [statsTab, setStatsTab]             = useState<'overview'|'players'|'partnerships'>('overview');
  const [autoRestoring, setAutoRestoring]   = useState(true); // true while attempting auto-restore on mount
  const [isLandscape, setIsLandscape]       = useState(false);
  
  // ── Toast Notifications ──────────────────────────────────────────────────────
  const [toasts, setToasts] = useState<Array<{id: string; message: string; type: 'success' | 'error' | 'info'}>>([]);
  
  const showToast = useCallback((message: string, type: 'success' | 'error' | 'info' = 'info') => {
    const id = Date.now().toString();
    setToasts(prev => [...prev, { id, message, type }]);
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, 4000); // Auto-dismiss after 4 seconds
  }, []);
  
  const dismissToast = useCallback((id: string) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  // ── Session Persistence ───────────────────────────────────────────────────────
  const SESSION_KEY = 'wc_session';
  const saveSession = (tid: string, pc: string, r: string) => {
    try { localStorage.setItem(SESSION_KEY, JSON.stringify({tournId:tid, passcode:pc, role:r})); } catch {}
  };
  const clearSession = () => { try { localStorage.removeItem(SESSION_KEY); } catch {} };
  const loadSession = (): {tournId:string;passcode:string;role:string}|null => {
    try { const s = localStorage.getItem(SESSION_KEY); return s ? JSON.parse(s) : null; } catch { return null; }
  };

  // Synchronous localStorage score backup — written on every tap so scores
  // survive Safari being killed before the async Firebase write completes.
  const scoreBackupKey = (tid: string, mid: string) => `wc_scores_${tid}_${mid}`;
  const saveScoreBackup = (tid: string, mid: string, scores: Record<string,(number|null)[]>) => {
    try { localStorage.setItem(scoreBackupKey(tid, mid), JSON.stringify(scores)); } catch {}
  };
  const loadScoreBackup = (tid: string, mid: string): Record<string,(number|null)[]> => {
    try { const s = localStorage.getItem(scoreBackupKey(tid, mid)); return s ? JSON.parse(s) : {}; } catch { return {}; }
  };
  const clearScoreBackup = (tid: string, mid: string) => {
    try { localStorage.removeItem(scoreBackupKey(tid, mid)); } catch {}
  };

  // ── Orientation detection (portrait ↔ landscape) ─────────────────────────────
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(orientation: landscape)');
    setIsLandscape(mq.matches);
    const handler = (e: MediaQueryListEvent) => setIsLandscape(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  // On mount: attempt silent auto-restore from cached session.
  // Uses normalizeTournament (same as the Firebase onValue listener) so the
  // restored tData is identical to what a live subscription would produce —
  // e.g. courses falls back to PRESET_COURSES not [], teamNames always present.
  // An abort-on-unmount guard (cancelled flag) prevents stale setState calls if
  // the component is torn down before the async Firebase read completes.
  useEffect(() => {
    const session = loadSession();
    if (!session) { setAutoRestoring(false); return; }

    let cancelled = false;

    (async () => {
      try {
        const raw = await loadTournament(session.tournId);
        if (cancelled) return;

        if (!raw) {
          // Tournament no longer exists in Firebase — stale session, drop it.
          clearSession();
          setAutoRestoring(false);
          return;
        }

        // Normalise with the same function the Firebase listener uses so tData
        // is consistent regardless of how we arrived at it.
        const data = normalizeTournament(raw);

        // Verify the cached passcode is still valid (admin may have rotated it).
        const isAdmin = session.role === 'admin';
        const isViewer = session.role === 'viewer';
        const pcOk = isAdmin
          ? session.passcode === data.adminPasscode
          : isViewer
            ? session.passcode === (data.viewerPasscode || 'view')
            : session.passcode === data.passcode;

        if (!pcOk) {
          clearSession();
          setAutoRestoring(false);
          return;
        }

        if (cancelled) return;

        // All checks passed — restore the session and navigate in.
        setTournId(session.tournId);
        setPasscode(session.passcode);
        setRole(session.role);
        setTData(data);
        setScreen(isAdmin ? 'admin' : 'tournament');
      } catch {
        if (!cancelled) clearSession();
      } finally {
        if (!cancelled) setAutoRestoring(false);
      }
    })();

    // Cleanup: mark any in-flight async work as stale if the component unmounts.
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  
  const toggleExpanded = useCallback((mid: string) => 
    setExpandedMatches(prev=>({...prev,[mid]:!prev[mid]})),
    []
  );
  const [manualCourse, setManualCourse]     = useState<Course>({id:'',name:'',location:'',tees:[blankTee()]});
  const [editingCourseId, setEditingCourseId] = useState<string|null>(null);
  const [scanImg, setScanImg]         = useState<string|null>(null);
  const [scanStatus, setScanStatus]   = useState<'idle'|'scanning'|'done'|'error'>('idle');
  const [scanPct, setScanPct]         = useState(0);
  const [rawOcrText, setRawOcrText]   = useState('');
  const [ocrWarning, setOcrWarning]   = useState('');
  const [showRawOcr, setShowRawOcr]   = useState(false);
  const scanInputRef = useRef<HTMLInputElement|null>(null);
  const [urlInput, setUrlInput]       = useState('');
  const [urlResults, setUrlResults]   = useState<{title:string;snippet:string}[]>([]);
  const [urlStatus, setUrlStatus]     = useState<'idle'|'searching'|'loading'|'done'|'error'>('idle');
  // Course search (S1) — calls /api/course-search; results load into the
  // manual form below with a source ('opengolfapi' | 'golfcore' |
  // 'ai-estimate') so the UI can label them.
  const [aiQuery, setAiQuery]         = useState('');
  const [aiResults, setAiResults]     = useState<Course[]>([]);
  const [aiExpanded, setAiExpanded]   = useState<number | null>(null);
  const [aiStatus, setAiStatus]       = useState<'idle'|'searching'|'done'|'error'>('idle');
  const [aiError, setAiError]         = useState('');
  const unsubRef = useRef<(()=>void)|null>(null);
  const activeMatchIdRef = useRef<string|null>(null);
  useEffect(() => { activeMatchIdRef.current = activeMatchId; }, [activeMatchId]);
  const scoreSaveTimerRef = useRef<ReturnType<typeof setTimeout>|null>(null);
  const localScoresRef = useRef<Record<string,(number|null)[]>>({});
  useEffect(() => { localScoresRef.current = localScores; }, [localScores]);

  // ── Migrate legacy match results: backfill pairingWon/pairingHalved ──────────
  // Old records only store team totals; derive per-pairing outcome from
  // pointsContributed (which was always computed per-pairing correctly).
  useEffect(() => {
    if (!tData || !tournId) return;
    const results = tData.matchResults ?? [];
    const needsMigration = results.some(r =>
      r.playerStats && Object.values(r.playerStats).some(ps => ps.pairingWon === undefined)
    );
    if (!needsMigration) return;

    updateTournament(d => {
      const migratedResults = (d.matchResults ?? []).map(r => {
        if (!r.playerStats) return r;
        const fmt = FORMATS[r.format];
        if (!fmt || fmt.perHole) return r; // perHole: team result already correct
        const fullShare = fmt.pointsPerMatchup / fmt.ppp; // pts a player earns for a win
        const newStats = Object.fromEntries(
          Object.entries(r.playerStats).map(([id, ps]) => {
            if (ps.pairingWon !== undefined) return [id, ps]; // already migrated
            const contrib = ps.pointsContributed ?? 0;
            const pairingWon    = contrib >= fullShare - 0.001;
            const pairingHalved = !pairingWon && contrib > 0.001;
            return [id, { ...ps, pairingWon, pairingHalved }];
          })
        );
        return { ...r, playerStats: newStats };
      });
      return { ...d, matchResults: migratedResults };
    }).catch(err => console.error('Pairing outcome migration failed:', err));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tData?.matchResults?.length, tournId]);

  // ── Global Error Handler ─────────────────────────────────────────────────────
  // Catch all unhandled promise rejections to prevent silent failures
  useEffect(() => {
    const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
      // Log detailed error information to console
      console.error('═══════════════════════════════════════════════════════════');
      console.error('⚠️  UNHANDLED PROMISE REJECTION');
      console.error('═══════════════════════════════════════════════════════════');
      console.error('Reason:', event.reason);
      console.error('Promise:', event.promise);
      
      // If the reason is an Error object, log additional details
      if (event.reason instanceof Error) {
        console.error('Error Message:', event.reason.message);
        console.error('Error Stack:', event.reason.stack);
      }
      
      console.error('Timestamp:', new Date().toISOString());
      console.error('Current Screen:', screen);
      console.error('Tournament ID:', tournId || 'none');
      console.error('═══════════════════════════════════════════════════════════');
      
      // Show user-friendly toast
      showToast('An unexpected error occurred. Please try refreshing the page.', 'error');
      
      // Prevent default browser behavior (console error)
      event.preventDefault();
    };

    // Add event listener
    window.addEventListener('unhandledrejection', handleUnhandledRejection);

    // Cleanup on unmount
    return () => {
      window.removeEventListener('unhandledrejection', handleUnhandledRejection);
    };
  }, [screen, tournId]); // Include dependencies for logging context

  // ── Firebase normalization ───────────────────────────────────────────────────
  const normalizeTournament = (data: Tournament): Tournament => ({
    ...data,
    players:      data.players      ?? [],
    matches:      (data.matches ?? []).map(m => {
      const {pairings: emptyP, pairingHcps: emptyH} = getEmptyPairings(m.format);
      return {
        ...m,
        pairings:    m.pairings    ? Object.fromEntries(Object.entries(m.pairings||{}).map(([k,v])=>[k,v??[]])) : emptyP,
        pairingHcps: m.pairingHcps ? Object.fromEntries(Object.entries(m.pairingHcps).map(([k,v])=>[k,v??0])) : emptyH,
      };
    }),
    matchResults: data.matchResults ?? [],
    courses:      data.courses      ?? PRESET_COURSES,
    teams:     { team1: data.teams?.team1 ?? [], team2: data.teams?.team2 ?? [] },
    teamNames: { team1: data.teamNames?.team1 ?? 'Team 1', team2: data.teamNames?.team2 ?? 'Team 2' },
  });

  // ── Flush scores on app background / tab switch / navigation away ────────────
  // iOS suspends JS when the user switches apps — visibilitychange fires first,
  // then pagehide. We flush immediately on either event so scores are never lost.
  useEffect(() => {
    const flush = () => {
      const mid = activeMatchIdRef.current;
      const scores = localScoresRef.current;
      if (!mid || !Object.keys(scores).length) return;
      // Cancel any pending debounce — we're saving now
      if (scoreSaveTimerRef.current) {
        clearTimeout(scoreSaveTimerRef.current);
        scoreSaveTimerRef.current = null;
      }
      saveMatchScores(mid, scores).catch(err => console.error('Flush save failed:', err));
    };

    const handleVisibility = () => { if (document.visibilityState === 'hidden') flush(); };
    const handlePageHide   = () => flush();

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', handlePageHide);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // runs once — always reads latest values via refs

  // ── Firebase listeners ───────────────────────────────────────────────────────
  useEffect(() => {
    if (!tournId) return;
    unsubRef.current?.();

    // Tournament metadata — live
    const tournRef = ref(db, `tournaments/${tournId}`);
    const unsubTourn = onValue(tournRef, snap => {
      const data = snap.val() as Tournament|null;
      if (data) setTData(normalizeTournament(data));
    });

    // ALL match scores — subscribe to the whole scores tree so every concurrent
    // update from every user is visible in real-time, regardless of which match
    // they are scoring. This keeps allMatchScores live for global skins calcs.
    const scoresRef = ref(db, `scores/${tournId}`);
    const unsubScores = onValue(scoresRef, snap => {
      const raw = snap.val() as Record<string, Record<string,unknown>> | null;
      if (!raw) return;
      // Normalise each player's score data: Firebase may return arrays or
      // numeric-keyed objects depending on the write path used.
      const matchLookup = Object.fromEntries((tData?.matches??[]).map(m=>[m.id,m.holes]));
      const allScores: Record<string, Record<string,(number|null)[]>> = {};
      for (const [mid, playerMap] of Object.entries(raw)) {
        const holeCount = matchLookup[mid] ?? 18;
        allScores[mid] = {};
        for (const [pid, val] of Object.entries(playerMap ?? {})) {
          allScores[mid][pid] = normalizeHoles(val, holeCount);
        }
      }

      // Always keep allMatchScores fully up to date
      setAllMatchScores(allScores);

      // Merge active match scores into localScores.
      // Rule: keep local value if already set (user may have unsaved changes);
      // fill in holes-not-yet-set from Firebase (another user may have entered them).
      const mid = activeMatchIdRef.current;
      if (mid && allScores[mid]) {
        setLocalScores(prev => {
          // Skip update entirely if we're not on the scoring screen (localScores={})
          // or if this match isn't currently being scored.
          if (!Object.keys(prev).length) return prev;
          const incoming = allScores[mid];
          const merged: Record<string,(number|null)[]> = { ...prev };
          let changed = false;
          for (const [pid, holes] of Object.entries(incoming)) {
            if (!merged[pid]) {
              merged[pid] = holes as (number|null)[];
              changed = true;
            } else {
              const next = (merged[pid] as (number|null)[]).map(
                (local, i) => local !== null ? local : ((holes as (number|null)[])[i] ?? null)
              );
              // Only replace array if a hole actually changed to avoid reference churn.
              if (next.some((v, i) => v !== (merged[pid] as (number|null)[])[i])) {
                merged[pid] = next;
                changed = true;
              }
            }
          }
          // Return prev unchanged if nothing new arrived — prevents spurious re-renders.
          return changed ? merged : prev;
        });
      }
    });

    unsubRef.current = () => { unsubTourn(); unsubScores(); };
    return () => { unsubRef.current?.(); };
  }, [tournId]); // intentionally only tournId — one subscription per session


  // ── Firebase CRUD ────────────────────────────────────────────────────────────
  // ─── Firebase Operations (Concurrent-Safe) ────────────────────────────────────
  const loadTournament = async (id: string) => { 
    const s=await get(ref(db,`tournaments/${id}`)); 
    const data = s.val() as Tournament|null;
    
    // FIX: Firebase converts empty arrays to null, so normalize the data
    if (data) {
      data.matches = data.matches || [];
      data.matchResults = data.matchResults || [];
      data.players = data.players || [];
      data.courses = data.courses || [];
      data.teams = data.teams || { team1: [], team2: [] };
      data.teams.team1 = data.teams.team1 || [];
      data.teams.team2 = data.teams.team2 || [];
      
      // FIX: Normalize each match's pairings and pairingHcps
      data.matches.forEach(m => {
        m.pairings = m.pairings || {};
        m.pairingHcps = m.pairingHcps || {};
        // Ensure each pairing slot is an array
        Object.keys(m.pairings??{}).forEach(k => {
          if (!Array.isArray(m.pairings?.[k])) {
            m.pairings[k] = [];
          }
        });
      });
    }
    
    return data;
  };
  const saveTournament = async (data: Tournament, id=tournId) => { await set(ref(db,`tournaments/${id}`),data); };
  // Load scores and normalise: handles both legacy array format and the newer
  // per-hole object format. Pass holeCount so short/sparse arrays are padded.
  const loadMatchScores = async (mid: string, holeCount = 18): Promise<Record<string,(number|null)[]>> => {
    const s = await get(ref(db, `scores/${tournId}/${mid}`));
    const raw = s.val() as Record<string,unknown> | null;
    if (!raw) return {};
    const result: Record<string,(number|null)[]> = {};
    for (const [pid, val] of Object.entries(raw)) {
      result[pid] = normalizeHoles(val, holeCount);
    }
    return result;
  };

  // Write scores at the individual hole level so concurrent saves from two
  // devices never clobber each other's data. Two devices entering different
  // holes for the same player each write to their own Firebase path and the
  // database merges them — last writer only wins for the exact hole they touched.
  //
  // IMPORTANT: only non-null values are written. Writing null via update()
  // would *delete* that Firebase key, erasing a score entered by another device.
  // To explicitly clear a scored hole, call clearHoleScore() instead.
  const saveMatchScores = async (mid: string, scores: Record<string,(number|null)[]>) => {
    try {
      if (!Object.keys(scores).length) return;
      const holeUpdates: Record<string, number> = {};
      for (const [pid, holes] of Object.entries(scores)) {
        holes.forEach((val, idx) => { if (val !== null) holeUpdates[`${pid}/${idx}`] = val; });
      }
      // Only issue the update if there is at least one score to write.
      if (Object.keys(holeUpdates).length > 0) {
        await update(ref(db, `scores/${tournId}/${mid}`), holeUpdates);
      }
      // Do NOT clear the backup here. The backup is cleared only when the user
      // explicitly navigates away or finishes the match, after all writes confirm.
      // Clearing it on every auto-save creates a race: if two writes are in-flight
      // and the first completes, it clears the backup for scores the second write
      // hasn't confirmed yet — those scores then have no recovery path if the
      // app is killed before the second write lands.
    } catch (err) {
      console.error('Error saving scores:', err);
      throw err;
    }
  };
  // Remove a single hole score from Firebase (used when the user taps "Clear").
  // saveMatchScores skips nulls deliberately, so we need an explicit remove for
  // clears to ensure the Firebase key is actually deleted.
  const clearHoleScore = async (mid: string, pid: string, holeIdx: number) => {
    try {
      await remove(ref(db, `scores/${tournId}/${mid}/${pid}/${holeIdx}`));
    } catch (err) {
      console.error('Error clearing hole score:', err);
    }
  };

  const loadAllMatchScores = async (): Promise<Record<string,Record<string,(number|null)[]>>> => {
    if (!tData?.matches) return {};
    const result: Record<string,Record<string,(number|null)[]>> = {};
    for (const m of tData.matches) {
      const scores = await loadMatchScores(m.id, m.holes);
      result[m.id] = scores;
    }
    return result;
  };

  // ── Create / Join ────────────────────────────────────────────────────────────
  const createTournament = async () => {
    setLoading(true);
    try {
      const id=genCode(6), pc=genCode(4), adminPc=genCode(4);
      const players: Player[] = [
        {id:'p1',name:'Ryan', handicapIndex:10,stats:{matchesPlayed:0,matchesWon:0,pointsContributed:0,netUnderPar:0,skinsWon:0}},
        {id:'p2',name:'Doby', handicapIndex:12,stats:{matchesPlayed:0,matchesWon:0,pointsContributed:0,netUnderPar:0,skinsWon:0}},
        {id:'p3',name:'Stevie',handicapIndex:23,stats:{matchesPlayed:0,matchesWon:0,pointsContributed:0,netUnderPar:0,skinsWon:0}},
        {id:'p4',name:'Erm',  handicapIndex:29,stats:{matchesPlayed:0,matchesWon:0,pointsContributed:0,netUnderPar:0,skinsWon:0}},
        {id:'p5',name:'Gibbs',handicapIndex:17,stats:{matchesPlayed:0,matchesWon:0,pointsContributed:0,netUnderPar:0,skinsWon:0}},
        {id:'p6',name:'Dief', handicapIndex:15,stats:{matchesPlayed:0,matchesWon:0,pointsContributed:0,netUnderPar:0,skinsWon:0}},
        {id:'p7',name:'Kev',  handicapIndex:20,stats:{matchesPlayed:0,matchesWon:0,pointsContributed:0,netUnderPar:0,skinsWon:0}},
        {id:'p8',name:'Geoff',handicapIndex:26,stats:{matchesPlayed:0,matchesWon:0,pointsContributed:0,netUnderPar:0,skinsWon:0}},
      ];
      const data: Tournament = {
        id, name:'Warrior Cup '+new Date().getFullYear(), passcode:pc, adminPasscode:adminPc, viewerPasscode:'view',
        courses:PRESET_COURSES, activeCourseId:'hawks_landing', activeTeeId:'Black',
        teamNames:{team1:'Team 1',team2:'Team 2'},
        players,
        teams:{ team2:['p1','p2','p3','p4'], team1:['p5','p6','p7','p8'] },
        matches:[], matchResults:[], createdAt:new Date().toISOString(),
      };
      await saveTournament(data, id);
      setTournId(id); setTData(data); setPasscode(adminPc); setRole('admin');
      saveSession(id, adminPc, 'admin');
      setScreen('admin');
    } catch (err) {
      console.error('Failed to create tournament:', err);
      showToast('Error creating tournament. Please try again.', 'error');
    } finally {
      setLoading(false);
    }
  };

  const joinTournament = async (asAdmin: boolean, asViewer = false) => {
    setLoginErr('');

    // Validate tournament ID
    const tournIdValidation = validation.tournamentId(tournId);
    if (!tournIdValidation.valid) {
      setLoginErr(tournIdValidation.error || 'Invalid tournament ID');
      return;
    }

    // Validate passcode
    const passcodeValidation = validation.passcode(passcode);
    if (!passcodeValidation.valid) {
      setLoginErr(passcodeValidation.error || 'Invalid passcode');
      return;
    }

    setLoading(true);
    const data = await loadTournament(tournId.toUpperCase().trim());
    if (!data) { setLoginErr('Tournament not found.'); setLoading(false); return; }
    if (asAdmin && passcode!==data.adminPasscode) { setLoginErr('Wrong admin passcode.'); setLoading(false); return; }
    if (asViewer) {
      const viewerPc = data.viewerPasscode || 'view';
      if (passcode !== viewerPc) { setLoginErr('Wrong viewer passcode.'); setLoading(false); return; }
    }
    const isViewer = asViewer || (!asAdmin && !!data.viewerPasscode && passcode===(data.viewerPasscode||'view'));
    if (!asAdmin && !isViewer && passcode!==data.passcode) { setLoginErr('Wrong passcode.'); setLoading(false); return; }
    const resolvedRole = asAdmin ? 'admin' : isViewer ? 'viewer' : 'player';
    setTData(data); setRole(resolvedRole);
    setTournId(tournId.toUpperCase().trim());
    saveSession(tournId.toUpperCase().trim(), passcode, resolvedRole);
    setScreen(asAdmin?'admin':'tournament'); setLoading(false);
  };

  // ── Error Handler Hook ───────────────────────────────────────────────────────
  // Custom hook for consistent async error handling across the app
  const useErrorHandler = () => {
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<Error | null>(null);

    const execute = async <T,>(
      operation: () => Promise<T>,
      errorMessage?: string
    ): Promise<T | null> => {
      setLoading(true);
      setError(null);

      try {
        const result = await operation();
        return result;
      } catch (err) {
        const error = err as Error;
        setError(error);
        
        // Log error details
        console.error('═══════════════════════════════════════════════════════════');
        console.error('⚠️  ERROR HANDLER CAUGHT AN ERROR');
        console.error('═══════════════════════════════════════════════════════════');
        console.error('Error:', error);
        console.error('Message:', error.message);
        console.error('Stack:', error.stack);
        console.error('Custom Message:', errorMessage || 'No custom message');
        console.error('Timestamp:', new Date().toISOString());
        console.error('═══════════════════════════════════════════════════════════');
        
        // Show user-friendly toast
        const userMessage = errorMessage || 'An error occurred. Please try again.';
        showToast(userMessage, 'error');
        
        throw error; // Re-throw so caller can handle if needed
      } finally {
        setLoading(false);
      }
    };

    const clearError = () => setError(null);

    return { loading, error, execute, clearError };
  };

  // Create error handler instance
  const errorHandler = useErrorHandler();

  // ── Tournament mutation ──────────────────────────────────────────────────────
  // ─── Tournament Updates (Transaction-Safe) ────────────────────────────────────
  // FIXED: Use Firebase transactions to prevent race conditions when multiple admins edit simultaneously
  // FIXED: Use error handler for consistent error handling and loading states
  const updateTournament = async (updater: (d:Tournament)=>Tournament) => {
    if (!tData) {
      console.error('updateTournament: No tournament data available');
      return;
    }
    
    return errorHandler.execute(
      async () => {
        
        // Use runTransaction for atomic read-modify-write operations
        const tournRef = ref(db, `tournaments/${tournId}`);
        const result = await runTransaction(tournRef, (current) => {
          if (!current) {
            console.error('Transaction aborted: tournament does not exist');
            return current; // Abort if tournament doesn't exist
          }
          
          // FIX: Normalize arrays that Firebase may have converted to null
          current.matches = current.matches || [];
          current.matchResults = current.matchResults || [];
          current.players = current.players || [];
          current.courses = current.courses || [];
          current.teams = current.teams || { team1: [], team2: [] };
          current.teams.team1 = current.teams.team1 || [];
          current.teams.team2 = current.teams.team2 || [];
          
          // FIX: Normalize each match's pairings and pairingHcps
          current.matches.forEach((m: any) => {
            m.pairings = m.pairings || {};
            m.pairingHcps = m.pairingHcps || {};
            // Ensure each pairing slot is an array
            Object.keys(m.pairings??{}).forEach((k: string) => {
              if (!Array.isArray(m.pairings?.[k])) {
                m.pairings[k] = [];
              }
            });
          });
          
          // Apply the update function to the current database value
          try {
            const updated = updater(current as Tournament);
            return updated;
          } catch (updateErr) {
            console.error('Error in updater function:', updateErr);
            throw updateErr;
          }
        });
        
        
        // Update local state with the committed value
        if (result.committed && result.snapshot.exists()) {
          const newData = result.snapshot.val() as Tournament;
          
          // Normalize the snapshot data too
          newData.matches = newData.matches || [];
          newData.matchResults = newData.matchResults || [];
          newData.players = newData.players || [];
          newData.courses = newData.courses || [];
          newData.teams = newData.teams || { team1: [], team2: [] };
          newData.teams.team1 = newData.teams.team1 || [];
          newData.teams.team2 = newData.teams.team2 || [];
          
          // Normalize each match's pairings
          newData.matches.forEach((m: any) => {
            m.pairings = m.pairings || {};
            m.pairingHcps = m.pairingHcps || {};
            Object.keys(m.pairings??{}).forEach((k: string) => {
              if (!Array.isArray(m.pairings?.[k])) {
                m.pairings[k] = [];
              }
            });
          });
          
          setTData(newData);
          return newData;
        }
        
        console.warn('Transaction not committed or snapshot does not exist');
        return tData;
      },
      'Failed to update tournament. Please try again.'
    ).catch(async (err) => {
      // Additional error recovery: reload from database
      try {
        const latest = await loadTournament(tournId);
        if (latest) {
          setTData(latest);
        }
      } catch (reloadErr) {
        console.error('Failed to reload tournament:', reloadErr);
      }
      
      // Re-throw to maintain error propagation
      throw err;
    });
  };

  // ── Tee helpers ──────────────────────────────────────────────────────────────
  const getTee = (data=tData): Tee|null => {
    if (!data) return null;
    return data.courses.find(c=>c.id===data.activeCourseId)?.tees.find(t=>t.name===data.activeTeeId) ?? null;
  };
  const getTeeForMatch = (m: Match|null, data=tData): Tee|null => {
    if (!data) return null;
    const cid = m?.courseId ?? data.activeCourseId;
    const tid = m?.teeId   ?? data.activeTeeId;
    return data.courses.find(c=>c.id===cid)?.tees.find(t=>t.name===tid) ?? null;
  };

  const getMatch  = (mid: string|null) => tData?.matches?.find(m=>m.id===mid) ?? null;
  const getResult = (mid: string)      => tData?.matchResults?.find(r=>r.matchId===mid) ?? null;
  const teamPoints = (team: string, data=tData) => (data?.matchResults??[]).reduce((s,r)=>s+(r.teamPoints?.[team]??0),0);
  const totalPossiblePts = (data=tData) => (data?.matches??[]).reduce((s,m)=>s+calcMatchPts(m),0);

  // ── Scoring helpers ──────────────────────────────────────────────────────────
  const setScore = (pid: string, hole: number, val: number|null) => {
    // Validate score if not null
    if (val !== null) {
      const scoreValidation = validation.score(val);
      if (!scoreValidation.valid) {
        showToast(scoreValidation.error || 'Invalid score', 'error');
        return;
      }
    }

    setLocalScores(prev => {
      const arr = prev[pid] ? [...prev[pid]] : Array(getMatch(activeMatchId)?.holes??9).fill(null);
      arr[hole-1] = val;
      const next = {...prev, [pid]: arr};

      // Synchronous localStorage backup — completes before iOS can kill the page.
      // Firebase write is async; if Safari is killed first, the backup survives.
      const mid = activeMatchIdRef.current;
      if (mid) {
        saveScoreBackup(tournId, mid, next);
        if (scoreSaveTimerRef.current) clearTimeout(scoreSaveTimerRef.current);
        if (val === null) {
          // Explicit clear: delete just this one hole key in Firebase.
          // saveMatchScores skips nulls (to avoid clobbering concurrent writes),
          // so we need an explicit remove here.
          clearHoleScore(mid, pid, hole - 1).catch(err => console.error('Clear failed:', err));
        } else {
          saveMatchScores(mid, next).catch(err => console.error('Auto-save failed:', err));
        }
      }

      return next;
    });
  };
  const saveScores = async () => { if (activeMatchId) await saveMatchScores(activeMatchId, localScores); };

  const pairRawScore = (m: Match, pk: string, hole: number, scores: Record<string,(number|null)[]>) => {
    const ids = m.pairings?.[pk] ?? [];
    if (!ids?.length) return null;
    const raw = ids.map(id=>scores[id]?.[hole-1]).filter((v): v is number => v!=null);
    if (!raw.length) return null;
    return (m.format==='bestball'||m.format==='singles'||m.format==='singles1v1') ? Math.min(...raw) : raw[0];
  };

  const calcHoleResults = (m: Match, hole: number, scores: Record<string,(number|null)[]>, tee: Tee|null) => {
    if (!m?.pairingHcps||!tee) return null;
    const actualHole = hole+(m.startHole-1);
    const hd = tee.holes.find(h=>h.h===actualHole);
    const rank = hd?.rank ?? hole;
    const skinSt = skinsStrokes(m.pairingHcps, rank);

    if (m.format==='modifiedscramble') {
      const netOf = (pk: string) => {
        const raw = pairRawScore(m, pk, hole, scores);
        return raw != null ? raw - (skinSt[pk]||0) : null;
      };
      const t1Nets = ['t1p1','t1p2'].map(netOf).filter((v): v is number => v!=null);
      const t2Nets = ['t2p1','t2p2'].map(netOf).filter((v): v is number => v!=null);
      const allSkinNets = ['t1p1','t1p2','t2p1','t2p2'].map(pk => {
        const raw = pairRawScore(m, pk, hole, scores);
        if (raw == null) return null;
        return { pk, ids: m.pairings[pk]??[], net: raw - (skinSt[pk]||0) };
      }).filter(Boolean) as {pk:string;ids:string[];net:number}[];
      let skinWinner = null;
      if (allSkinNets.length === 4) {
        const best = Math.min(...allSkinNets.map(x=>x.net));
        const winners = allSkinNets.filter(x=>x.net===best);
        if (winners.length === 1) skinWinner = winners[0];
      }
      if (!t1Nets.length || !t2Nets.length) {
        return {matchupResults:[{a:'t1',b:'t2',winner:null as string|null,netA:0,netB:0,isTeamResult:true}],skinWinner,rank,hd};
      }
      const t1Best = Math.min(...t1Nets);
      const t2Best = Math.min(...t2Nets);
      const winner = t1Best < t2Best ? 't1p' : t2Best < t1Best ? 't2p' : 'tie';
      return {matchupResults:[{a:'t1',b:'t2',winner,netA:t1Best,netB:t2Best,isTeamResult:true}],skinWinner,rank,hd};
    }

    // Best Ball - Individual player strokes within each pairing for match play
    // Skins use pairing handicaps (team level) across all pairings
    if (m.format === 'bestball') {
      const pairs = getMatchupPairs(m.format);
      const matchupResults = pairs.map(([a,b]) => {
        // Calculate strokes for THIS pairing only (independent from other pairings)
        const playerStrokes = bestBallStrokes(m, a, b, rank, tee, tData?.players ?? []);
        
        // Get all individual player scores for each team
        const idsA = m.pairings[a] ?? [];
        const idsB = m.pairings[b] ?? [];
        
        // Calculate net scores for each player (raw - strokes)
        const netsA = idsA.map(id => {
          const raw = scores[id]?.[hole-1];
          if (raw == null) return null;
          return raw - (playerStrokes[id] || 0);
        }).filter((v): v is number => v != null);
        
        const netsB = idsB.map(id => {
          const raw = scores[id]?.[hole-1];
          if (raw == null) return null;
          return raw - (playerStrokes[id] || 0);
        }).filter((v): v is number => v != null);
        
        if (!netsA.length || !netsB.length) return {a,b,winner:null as string|null,netA:0,netB:0};
        
        // Best ball: take the lowest net score from each team
        const netA = Math.min(...netsA);
        const netB = Math.min(...netsB);
        
        return {a,b,netA,netB,winner:netA<netB?'t1p':netB<netA?'t2p':'tie'};
      });
      
      // Skins for Best Ball - INDIVIDUAL COMPETITION across all players
      // Each individual player competes for skins, not pairings/teams
      const allPkKeys = Object.keys(m.pairings??{});
      const allIndividualScores: { playerId: string; net: number }[] = [];
      
      allPkKeys.forEach(pk => {
        const ids = m.pairings[pk] ?? [];
        const pairingStrokes = skinSt[pk] || 0;
        
        ids.forEach(playerId => {
          const raw = scores[playerId]?.[hole-1];
          if (raw != null) {
            // For Best Ball skins: individual raw score - pairing-level strokes
            // (strokes are applied at pairing level, but skins are won individually)
            const net = raw - pairingStrokes;
            allIndividualScores.push({ playerId, net });
          }
        });
      });
      
      let skinWinner = null;
      if (allIndividualScores.length >= 4) {
        const best = Math.min(...allIndividualScores.map(x => x.net));
        const winners = allIndividualScores.filter(x => x.net === best);
        // Only award skin if there's a single winner (no ties)
        if (winners.length === 1) {
          skinWinner = { pk: '', ids: [winners[0].playerId], net: best };
        }
      }
      
      return {matchupResults, skinWinner, rank, hd};
    }

    const pairs = getMatchupPairs(m.format);
    const matchupResults = pairs.map(([a,b]) => {
      const rawA=pairRawScore(m,a,hole,scores), rawB=pairRawScore(m,b,hole,scores);
      if(rawA==null||rawB==null) return {a,b,winner:null as string|null,netA:0,netB:0};
      const {t1,t2}=matchplayStrokes(m.pairingHcps[a]??0,m.pairingHcps[b]??0,rank);
      const netA=rawA-t1, netB=rawB-t2;
      return {a,b,netA,netB,winner:netA<netB?'t1p':netB<netA?'t2p':'tie'};
    });
    const allPkKeys = Object.keys(m.pairings??{});
    const skinNets = allPkKeys.map(pk=>{
      const raw=pairRawScore(m,pk,hole,scores); if(raw==null) return null;
      return {pk,ids:m.pairings[pk]??[],net:raw-(skinSt[pk]||0)};
    }).filter(Boolean) as {pk:string;ids:string[];net:number}[];
    let skinWinner=null;
    if(skinNets.length>0&&skinNets.length===allPkKeys.length){const best=Math.min(...skinNets.map(x=>x.net));const w=skinNets.filter(x=>x.net===best);if(w.length===1)skinWinner=w[0];}
    return {matchupResults,skinWinner,rank,hd};
  };

  const calcMatchStatus = (
    m: Match, 
    scores: Record<string,(number|null)[]>, 
    tee: Tee|null,
    allMatches?: Match[],
    allScores?: Record<string, Record<string,(number|null)[]>>,
    getTeeFunc?: (m: Match|null) => Tee|null
  ) => {
    if(!m||!tee) return {t1Holes:0,t2Holes:0,label:'AS',leader:null as string|null,playerSkins:{} as Record<string,number>};
    let t1=0,t2=0; const playerSkins: Record<string,number>={};
    Object.values(m.pairings??{}).filter(Array.isArray).flat().forEach(id=>{playerSkins[id]=0;});
    
    // Determine if we should use global skins (across all matches) or per-match skins
    const useGlobalSkins = allMatches && allMatches.length > 0 && allScores && getTeeFunc;
    
    let lastScoredHole = 0;
    for(let h=1;h<=m.holes;h++){
      const res=calcHoleResults(m,h,scores,tee); if(!res) continue;
      const hasResult = res.matchupResults.some(r=>r.winner!==null);
      if(hasResult) lastScoredHole=h;
      for(const r of res.matchupResults){if(r.winner==='t1p')t1++;else if(r.winner==='t2p')t2++;}
      
      // Calculate skins - use global calculation if available
      if (useGlobalSkins) {
        const actualHole = m.startHole + h - 1;
        const globalWinner = calcGlobalSkinsForHole(actualHole, [m], allScores, getTeeFunc, tData?.players);
        if (globalWinner && globalWinner.matchId === m.id) {
          // Determine points per player based on format
          // Team formats (scramble, alternate, greensomes, modifiedscramble): 0.5 per partner
          // Individual formats (bestball, singles): 1.0 per player
          const isTeamFormat = ['scramble', 'alternate', 'greensomes', 'modifiedscramble'].includes(m.format);
          const v = isTeamFormat 
            ? (globalWinner.playerIds.length > 0 ? 1 / globalWinner.playerIds.length : 0)
            : 1.0; // Full point for individual formats
          globalWinner.playerIds.forEach(id => { playerSkins[id] = (playerSkins[id] || 0) + v; });
        }
      } else if(res.skinWinner) {
        // Determine points per player based on format
        const isTeamFormat = ['scramble', 'alternate', 'greensomes', 'modifiedscramble'].includes(m.format);
        const v = isTeamFormat 
          ? (res.skinWinner.ids.length > 0 ? 1 / res.skinWinner.ids.length : 0)
          : 1.0; // Full point for individual formats
        res.skinWinner.ids.forEach(id=>{playerSkins[id]=(playerSkins[id]||0)+v;});
      }
    }
    const lead=Math.abs(t1-t2),rem=m.holes-lastScoredHole;
    let label='AS';
    if(t1>t2) label=(lead>rem&&rem>0)?`${lead}&${rem}`:`${lead}UP`;
    else if(t2>t1) label=(lead>rem&&rem>0)?`${lead}&${rem}`:`${lead}UP`;
    return{t1Holes:t1,t2Holes:t2,label,leader:t1>t2?'team1':t2>t1?'team2':null,playerSkins};
  };

  const finishMatch = async () => {
    const m=getMatch(activeMatchId); const tee=getTeeForMatch(m);
    if(!m||!tee) return;
    const fmt=FORMATS[m.format];

    // Always load the authoritative scores from Firebase and merge with local.
    // Local values win (the admin/scorer's intentional input), but Firebase fills
    // in any holes scored concurrently by another user that haven't propagated yet.
    let freshScores: Record<string,(number|null)[]> = {};
    try {
      freshScores = await loadMatchScores(activeMatchId!, m.holes);
    } catch (err) {
      console.error('Could not load fresh scores, proceeding with local:', err);
    }
    const computeScores: Record<string,(number|null)[]> = { ...freshScores };
    for (const [pid, holes] of Object.entries(localScores)) {
      if (!computeScores[pid]) {
        computeScores[pid] = holes;
      } else {
        computeScores[pid] = (computeScores[pid] as (number|null)[]).map(
          (fb, i) => (holes[i] !== null && holes[i] !== undefined) ? holes[i] : fb
        );
      }
    }

    const matchupPts={team1:0,team2:0};

    if(fmt.perHole) {
      let t1Holes=0, t2Holes=0;
      for(let h=1;h<=m.holes;h++){
        const res=calcHoleResults(m,h,computeScores,tee);
        const w=res?.matchupResults[0]?.winner;
        if(w==='t1p') t1Holes++;
        else if(w==='t2p') t2Holes++;
      }
      if(t1Holes>t2Holes) matchupPts.team1=0.5;
      else if(t2Holes>t1Holes) matchupPts.team2=0.5;
      else { matchupPts.team1=0.25; matchupPts.team2=0.25; }
    } else {
      const pairs = getMatchupPairs(m.format);
      for(const [a,b] of pairs){
        let at1=0,at2=0;
        for(let h=1;h<=m.holes;h++){
          const res=calcHoleResults(m,h,computeScores,tee);
          const mr=res?.matchupResults.find(x=>x.a===a&&x.b===b);
          if(mr?.winner==='t1p')at1++;else if(mr?.winner==='t2p')at2++;
        }
        const pts=fmt.pointsPerMatchup;
        if(at1>at2)matchupPts.team1+=pts;
        else if(at2>at1)matchupPts.team2+=pts;
        else{matchupPts.team1+=pts/2;matchupPts.team2+=pts/2;}
      }
    }

    // allMatchScores is kept live by the real-time subscription — no need to reload.
    // Just patch in the merged computeScores for the current match.
    const combinedAllScores = { ...allMatchScores, [activeMatchId!]: computeScores };
    const allMatches = tData?.matches ?? [];

    const ms=calcMatchStatus(m, computeScores, tee, allMatches, combinedAllScores, getTeeForMatch);

    try {
      await saveMatchScores(activeMatchId!, computeScores);
    } catch (err) {
      console.error('Failed to save match scores:', err);
      showToast('Error saving scores. Please try again.', 'error');
      return;
    }

    const t1Ids = ['t1p1','t1p2','t1p3','t1p4'].flatMap(k=>(m.pairings??{})[k]??[]).filter(Boolean);
    const t2Ids = ['t2p1','t2p2','t2p3','t2p4'].flatMap(k=>(m.pairings??{})[k]??[]).filter(Boolean);
    const allIds = [...t1Ids,...t2Ids];
    const winnerTeam = matchupPts.team1>matchupPts.team2?'team1':matchupPts.team2>matchupPts.team1?'team2':null;

    const playerPointsContrib: Record<string,number> = {};
    const playerNetUnderPar: Record<string,number> = {};
    const playerPairingOutcome: Record<string,{won:boolean;halved:boolean}> = {};
    allIds.forEach(id => { playerPointsContrib[id]=0; playerNetUnderPar[id]=0; });

    if (fmt.perHole) {
      for (let h=1;h<=m.holes;h++) {
        const res = calcHoleResults(m,h,computeScores,tee);
        const w = res?.matchupResults[0]?.winner;
        if (!w || w==='tie') continue;
        const winPks = w==='t1p' ? ['t1p1','t1p2'] : ['t2p1','t2p2'];
        const skinSt = skinsStrokes(m.pairingHcps, res.rank??h);
        const pairNets = winPks.map(pk => {
          const raw = pairRawScore(m,pk,h,computeScores);
          return raw!=null ? {pk, net: raw-(skinSt[pk]||0), ids: m.pairings[pk]??[]} : null;
        }).filter(Boolean) as {pk:string;net:number;ids:string[]}[];
        const bestNet = Math.min(...pairNets.map(x=>x.net));
        const bestPairs = pairNets.filter(x=>x.net===bestNet);
        bestPairs.forEach(pair => {
          const share = (bestPairs.length > 0 && pair.ids.length > 0) ? 0.5 / bestPairs.length / pair.ids.length : 0;
          pair.ids.filter(Boolean).forEach(id => { playerPointsContrib[id]=(playerPointsContrib[id]||0)+share; });
        });
      }
      // perHole: pairing outcome = team outcome
      const teamHalve = matchupPts.team1 === matchupPts.team2;
      allIds.forEach(id => {
        const isT1 = t1Ids.includes(id);
        playerPairingOutcome[id] = { won: teamHalve ? false : (isT1 ? matchupPts.team1 > matchupPts.team2 : matchupPts.team2 > matchupPts.team1), halved: teamHalve };
      });
    } else {
      const pairs = getMatchupPairs(m.format);
      for (const [a,b] of pairs) {
        let at1=0,at2=0;
        for (let h=1;h<=m.holes;h++) {
          const res = calcHoleResults(m,h,computeScores,tee);
          const mr = res?.matchupResults.find(x=>x.a===a&&x.b===b);
          if (mr?.winner==='t1p') at1++; else if (mr?.winner==='t2p') at2++;
        }
        const pts = fmt.pointsPerMatchup;
        const t1Won = at1>at2, t2Won = at2>at1, halved = at1===at2;
        const aIds = (m.pairings[a]??[]).filter(Boolean);
        const bIds = (m.pairings[b]??[]).filter(Boolean);
        if (t1Won)   aIds.forEach(id => { playerPointsContrib[id]=(playerPointsContrib[id]||0)+pts/aIds.length; });
        if (t2Won)   bIds.forEach(id => { playerPointsContrib[id]=(playerPointsContrib[id]||0)+pts/bIds.length; });
        if (halved) {
          aIds.forEach(id => { playerPointsContrib[id]=(playerPointsContrib[id]||0)+(pts/2)/aIds.length; });
          bIds.forEach(id => { playerPointsContrib[id]=(playerPointsContrib[id]||0)+(pts/2)/bIds.length; });
        }
        // Store per-pairing outcome so stats show the individual matchup result, not team totals
        aIds.forEach(id => { playerPairingOutcome[id] = { won: t1Won, halved }; });
        bIds.forEach(id => { playerPairingOutcome[id] = { won: t2Won, halved }; });
      }
    }

    for (let h=1;h<=m.holes;h++) {
      const actualHole = h+(m.startHole-1);
      const hd = tee?.holes.find(x=>x.h===actualHole);
      if (!hd) continue;
      const skinSt = skinsStrokes(m.pairingHcps, hd.rank);
      for (const pk of Object.keys(m.pairings??{})) {
        const ids = (m.pairings[pk]??[]).filter(Boolean);
        if (!ids.length) continue;
        const raw = pairRawScore(m, pk, h, computeScores);
        if (raw == null) continue;
        const net = raw - (skinSt[pk]||0);
        if (net < hd.par) ids.forEach(id => { playerNetUnderPar[id]=(playerNetUnderPar[id]||0)+1; });
      }
    }

    const playerStatsRecord: Record<string,{pointsContributed:number;netUnderPar:number;matchWon:boolean;pairingWon?:boolean;pairingHalved?:boolean}> = {};
    allIds.forEach(id => {
      playerStatsRecord[id] = {
        pointsContributed: playerPointsContrib[id] || 0,
        netUnderPar: playerNetUnderPar[id] || 0,
        matchWon: winnerTeam === (t1Ids.includes(id) ? 'team1' : 'team2'),
        pairingWon: playerPairingOutcome[id]?.won ?? false,
        pairingHalved: playerPairingOutcome[id]?.halved ?? false,
      };
    });

    const result: MatchResult={
      matchId:m.id,format:m.format,holes:m.holes,startHole:m.startHole,
      teamPoints:matchupPts,totalPoints:calcMatchPts(m),
      team1HolesWon:ms.t1Holes,team2HolesWon:ms.t2Holes,
      leader:ms.leader,playerSkins:ms.playerSkins,completedAt:new Date().toISOString(),
      playerStats:playerStatsRecord,
    };

    try {
      await updateTournament(d=>({
        ...d,
        matches:(d.matches||[]).map(mx=>mx.id===activeMatchId?{...mx,completed:true}:mx),
        matchResults:[...(d.matchResults||[]).filter(r=>r.matchId!==activeMatchId),result],
        players:(()=>{
          const allResults=[...(d.matchResults||[]).filter(r=>r.matchId!==activeMatchId),result];
          const hasAllStats=allResults.every(r=>r.playerStats!=null);
          return (d.players||[]).map(p=>{
            let totalPts=0,totalNet=0,totalSkins=0,mWon=0,mPlayed=0;
            allResults.forEach(r=>{
              totalSkins+=r.playerSkins?.[p.id]||0;
              if(r.playerStats){const ps=r.playerStats[p.id];if(ps){mPlayed++;if(ps.matchWon)mWon++;totalPts+=ps.pointsContributed||0;totalNet+=ps.netUnderPar||0;}}
            });
            if(!hasAllStats){const e=p.stats||{matchesPlayed:0,matchesWon:0,pointsContributed:0,netUnderPar:0,skinsWon:0};return{...p,stats:{...e,skinsWon:totalSkins}};}
            return{...p,stats:{matchesPlayed:mPlayed,matchesWon:mWon,pointsContributed:totalPts,netUnderPar:totalNet,skinsWon:totalSkins}};
          });
        })(),
      }));
      showToast('Match completed successfully!', 'success');
      // Match is fully saved — clear the localStorage backup for this match.
      if (activeMatchId) clearScoreBackup(tournId, activeMatchId);
      setActiveMatchId(null);setLocalScores({});setScreen('tournament');
    } catch (err) {
      console.error('Failed to finalize match:', err);
      showToast('Error finalizing match. Your scores are saved, but please try completing the match again.', 'error');
    }
  };

  // ── Course data import (URL or name search) ────────────────────────────

  /** Extract Tee[] from any HTML string containing a golf scorecard table */
  const parseHTMLScorecard = (html: string): Tee[] => {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    const tables = Array.from(doc.querySelectorAll('table'));

    const scorecardTables: Element[] = [];
    for (const tbl of tables) {
      const rows = Array.from(tbl.querySelectorAll('tr'));
      if (!rows.length) continue;
      const headers = Array.from(rows[0].querySelectorAll('th,td')).map(c => c.textContent?.trim() ?? '');
      const holeCount = headers.filter(h => /^\d+$/.test(h) && +h >= 1 && +h <= 18).length;
      const hasHoleLabel = headers.some(h => /^(hole|#|no\.?)$/i.test(h));
      if (holeCount >= 9 || hasHoleLabel) scorecardTables.push(tbl);
    }
    if (!scorecardTables.length) return [];

    const results: Tee[] = [];

    for (const tbl of scorecardTables) {
      const rows = Array.from(tbl.querySelectorAll('tr'));
      const headerCells = Array.from(rows[0].querySelectorAll('th,td')).map(c => c.textContent?.trim() ?? '');
      const holeIndices: {col:number; h:number}[] = [];
      headerCells.forEach((c, i) => {
        const n = parseInt(c);
        if (n >= 1 && n <= 18) holeIndices.push({col: i, h: n});
      });
      if (holeIndices.length < 9) continue;

      // Collect row label → per-hole values
      const rowData: Record<string, {vals: number[]; rawLabel: string}> = {};
      for (let ri = 1; ri < rows.length; ri++) {
        const cells = Array.from(rows[ri].querySelectorAll('th,td'))
          .map(c => c.textContent?.replace(/\u00a0/g, ' ').trim() ?? '');
        const rawLabel = cells[0] ?? '';
        if (!rawLabel) continue;
        const key = rawLabel.toLowerCase();
        const vals = holeIndices.map(({col}) => parseInt((cells[col] ?? '').replace(/[^\d]/g, '')) || 0);
        if (vals.some(v => v > 0) && !rowData[key]) rowData[key] = {vals, rawLabel};
      }

      const parKey  = Object.keys(rowData).find(k => /^par$/.test(k));
      const hcpKey  = Object.keys(rowData).find(k => /^(h\.?c\.?p\.?|hdcp|handicap|stroke index|si)$/i.test(k));
      const hcpWKey = Object.keys(rowData).find(k => /^(w\.?h\.?c\.?p\.?|women|ladies).*$/.test(k));
      const parVals  = parKey  ? rowData[parKey].vals  : [];
      const hcpVals  = hcpKey  ? rowData[hcpKey].vals  : [];
      const hcpWVals = hcpWKey ? rowData[hcpWKey].vals : hcpVals;

      const skipSet = new Set([parKey, hcpKey, hcpWKey,
        'total','out','in','totals','yardage','yards','distance','rating','slope',
      ].map(k => k?.toLowerCase()).filter(Boolean));

      for (const [key, {vals, rawLabel}] of Object.entries(rowData)) {
        if (skipSet.has(key)) continue;
        if (!vals.every(v => v === 0 || (v >= 60 && v <= 999))) continue;
        if (!vals.some(v => v >= 80)) continue;

        const ratingMatch = rawLabel.match(/\b(6[5-9]|7[0-9])\.(\d)\b/);
        const slopeMatch  = rawLabel.match(/\/(1[0-5][0-9]|[5-9]\d)\b/);
        const ratingM = ratingMatch ? parseFloat(ratingMatch[0]) : 72.0;
        const slopeM  = slopeMatch  ? parseInt(slopeMatch[1])    : 113;
        const teeName = rawLabel.replace(/\s*[\(\[].*$/, '').replace(/[\(\)\[\]\d\.\/\s]+$/, '').trim() || rawLabel;

        const holes: Hole[] = holeIndices.map(({h}, i) => ({
          h,
          par:   parVals[i]  ?? 4,
          yards: vals[i]     ?? 0,
          rank:  hcpVals[i]  ?? (i + 1),
          rankW: hcpWVals[i] ?? hcpVals[i] ?? (i + 1),
        }));
        const totalPar = parVals.length ? parVals.reduce((a,b)=>a+b,0) : holes.reduce((s,h)=>s+h.par,0);
        if (!results.find(t => t.name.toLowerCase() === teeName.toLowerCase())) {
          results.push({name: teeName, slope: slopeM, rating: ratingM, par: totalPar, holes});
        }
      }
    }
    return results;
  };

  /** Fetch HTML — direct first, CORS proxy fallback (allorigins.win, free) */
  const fetchHTML = async (url: string): Promise<string> => {
    try {
      const r = await fetch(url, {signal: AbortSignal.timeout(8000)});
      if (r.ok) {
        const ct = r.headers.get('content-type') ?? '';
        if (ct.includes('html') || ct.includes('text')) return await r.text();
      }
    } catch {}
    const proxy = `https://api.allorigins.win/get?url=${encodeURIComponent(url)}`;
    const r2 = await fetch(proxy, {signal: AbortSignal.timeout(15000)});
    if (!r2.ok) throw new Error('proxy failed');
    const data = await r2.json();
    return data.contents ?? '';
  };

  /** Import scorecard from any URL the user pastes */
  const loadFromUrl = async (rawUrl: string) => {
    setUrlStatus('loading');
    try {
      const url = rawUrl.startsWith('http') ? rawUrl : 'https://' + rawUrl;
      const html = await fetchHTML(url);
      if (!html) throw new Error('empty');
      const tees = parseHTMLScorecard(html);
      if (!tees.length) throw new Error('no table');
      const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
      const pageName = titleMatch?.[1]?.replace(/\s*[-|].*$/, '').trim() ?? '';
      setManualCourse(c => ({...c, name: c.name || pageName, tees}));
      setUrlStatus('done'); setUrlResults([]);
      showToast(`Loaded ${tees.length} tee${tees.length!==1?'s':''} from page`, 'success');
    } catch(e) { console.error('URL load:', e); setUrlStatus('error'); }
  };

  /** Wikipedia name search — shows article list; picks one to parse */
  const searchByName = async () => {
    if (!urlInput.trim()) return;
    const val = urlInput.trim();
    if (val.startsWith('http') || (val.includes('.') && !val.includes(' '))) {
      await loadFromUrl(val); return;
    }
    setUrlStatus('searching'); setUrlResults([]);
    try {
      const q = encodeURIComponent(val + ' golf course scorecard');
      const r = await fetch(`https://en.wikipedia.org/w/api.php?action=opensearch&search=${q}&limit=6&namespace=0&format=json&origin=*`);
      const [,titles,,urls] = await r.json() as [string,string[],string[],string[]];
      const res = titles.map((title,i) => ({title, snippet: urls[i]}));
      setUrlResults(res);
      setUrlStatus(res.length ? 'idle' : 'error');
    } catch { setUrlStatus('error'); }
  };

  const loadWikiArticle = async (title: string) => {
    setUrlStatus('loading');
    try {
      const r = await fetch(`https://en.wikipedia.org/w/api.php?action=parse&page=${encodeURIComponent(title)}&prop=text&format=json&origin=*`);
      const data = await r.json();
      const html: string = data?.parse?.text?.['*'] ?? '';
      if (!html) throw new Error('no content');
      const tees = parseHTMLScorecard(html);
      if (!tees.length) throw new Error('no table');
      const courseName = data?.parse?.title ?? title;
      setManualCourse(c => ({...c, name: c.name || courseName, tees}));
      setUrlStatus('done'); setUrlResults([]);
      showToast(`Loaded ${tees.length} tee${tees.length!==1?'s':''} from Wikipedia`, 'success');
    } catch(e) { console.error('Wiki article:', e); setUrlStatus('error'); }
  };

  /** Course search — POSTs to /api/course-search and normalises the
   *  returned scorecards into Course objects. The API serves free sources
   *  first (OpenGolfAPI, cross-checked against GolfCore) and falls back to
   *  an LLM estimate only when neither has the course, so every result
   *  carries its source and the UI labels it — "OpenGolfAPI" /
   *  "GolfCore" / "AI estimate" — with "verify before play" in all cases.
   *  Handles the rate-limit (429) and error responses without touching
   *  the scoring flow.
   *
   *  HANDICAP RULE: never invent handicap data. A missing slope, rating, par
   *  or hole HDCP stays 0 ("not found") and the UI flags it for manual entry
   *  — a defaulted slope (e.g. 113) or a sequential 1–18 HDCP would silently
   *  break every net score, because course handicap is round(HI × slope/113)
   *  and strokes fall on holes by HDCP rank. */
  const normalizeAiCourse = (raw: any): Course | null => {
    if (!raw || typeof raw.name !== 'string' || !raw.name.trim() || !Array.isArray(raw.tees) || !raw.tees.length) return null;
    const tees: Tee[] = [];
    for (const rt of raw.tees) {
      if (!rt || !Array.isArray(rt.holes) || !rt.holes.length) continue;
      const holes: Hole[] = rt.holes
        .filter((h: any) => h && typeof h.h === 'number')
        .sort((a: any, b: any) => a.h - b.h)
        .map((h: any) => ({
          h: h.h,
          par: typeof h.par === 'number' && h.par > 0 ? h.par : 0,
          yards: typeof h.yards === 'number' && h.yards > 0 ? h.yards : 0,
          // rank is the hole handicap index (1 = hardest). 0 in the API
          // response means unknown — keep it 0 so the UI flags it, never
          // substitute a sequential 1–18.
          rank: typeof h.rank === 'number' && h.rank >= 1 && h.rank <= 18 ? h.rank : 0,
          rankW: typeof h.rank === 'number' && h.rank >= 1 && h.rank <= 18 ? h.rank : 0,
        }));
      if (!holes.length) continue;
      const parTotal = holes.some(h => !h.par) ? 0 : holes.reduce((s, h) => s + h.par, 0);
      tees.push({
        name: String(rt.name ?? 'Blue'),
        slope: typeof rt.slope === 'number' && rt.slope > 0 ? rt.slope : 0,
        rating: typeof rt.rating === 'number' && rt.rating > 0 ? rt.rating : 0,
        par: typeof rt.par === 'number' && rt.par > 0 ? rt.par : parTotal,
        holes,
      });
    }
    if (!tees.length) return null;
    // Keep the API's own source label — 'opengolfapi' | 'golfcore' |
    // 'ai-estimate'. Anything else (or a missing source) is treated as an
    // AI estimate, so an unverified result is never shown as sourced data.
    const source = raw.source === 'opengolfapi' || raw.source === 'golfcore' ? raw.source : 'ai-estimate';
    return { id: '', name: raw.name.trim(), location: typeof raw.location === 'string' ? raw.location : '', tees, source };
  };

  const searchAiCourse = async () => {
    const q = aiQuery.trim();
    if (!q) return;
    setAiStatus('searching'); setAiResults([]); setAiError('');
    try {
      const r = await fetch('/api/course-search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: q }),
      });
      const data = await r.json().catch(() => ({} as any));
      if (!r.ok) {
        setAiError(typeof data?.error === 'string' && data.error
          ? data.error
          : r.status === 429
            ? 'Too many searches — please try again shortly.'
            : 'Search failed — please try again.');
        setAiStatus('error');
        return;
      }
      const courses = (Array.isArray(data?.courses) ? data.courses : [])
        .map(normalizeAiCourse)
        .filter((c: Course | null): c is Course => !!c);
      if (!courses.length) {
        setAiError('No course data found — try the full course name and city.');
        setAiStatus('error');
        return;
      }
      setAiResults(courses);
      setAiStatus('done');
    } catch {
      setAiError('Search failed — check your connection and try again.');
      setAiStatus('error');
    }
  };

  /** Load a search result into the manual form below for review before saving.
   *  Nothing is committed here — every hole's par/yardage stays editable
   *  inline in the form, so a wrong hole can be corrected before saving. */
  const loadAiCourse = (course: Course) => {
    setManualCourse({ ...course, id: '' });
    setAiResults([]);
    setAiExpanded(null);
    setAiStatus('done');
    showToast(`Loaded ${course.tees.length} tee${course.tees.length !== 1 ? 's' : ''} — ${sourceLabel(course.source)}, verify before play`, 'info');
  };

  const runScan = async () => {
    if (!scanImg) return;
    setScanStatus('scanning'); setScanPct(0);
    try {
      const processed = await preprocessForOCR(scanImg);
      // Dynamic import keeps tesseract.js out of the initial bundle
      const { createWorker } = await import('tesseract.js');
      const worker = await (createWorker as Function)('eng', 1, {
        logger: (m: {status:string;progress:number}) => {
          if (m.status === 'recognizing text') setScanPct(Math.round(m.progress * 100));
        },
      });
      const { data: { text } } = await (worker as any).recognize(processed);
      await (worker as any).terminate();

      setRawOcrText(text);
      setShowRawOcr(false);
      const parsedTees = parseScorecardOCR(text);
      setManualCourse(c => {
        // Merge all parsed tees — replace existing same-name tees, append new ones
        let merged = c.tees.filter(t => t.holes.some(h => h.yards > 0) || c.tees.length === 1);
        for (const pt of parsedTees) {
          const idx = merged.findIndex(t => t.name === pt.name);
          if (idx >= 0) merged = merged.map((t, i) => i === idx ? pt : t);
          else merged = [...merged, pt];
        }
        return { ...c, tees: merged.length ? merged : parsedTees };
      });
      // Detect quality issues
      const totalHoles = parsedTees.reduce((s, t) => s + t.holes.filter(h => h.yards > 0).length, 0);
      const missingPar = parsedTees.some(t => t.holes.every(h => h.par === 4));
      const missingHcp = parsedTees.some(t => t.holes.every((h, i) => h.rank === i + 1));
      const warnings: string[] = [];
      if (parsedTees.length === 0) warnings.push('No tee data found.');
      else if (totalHoles < 9) warnings.push(`Only ${totalHoles} hole${totalHoles !== 1 ? 's' : ''} detected — expected 18.`);
      if (missingPar) warnings.push('Par values may be incorrect (all holes show par 4).');
      if (missingHcp) warnings.push('Handicap ranks may be incorrect (sequential 1–18 detected).');
      setOcrWarning(warnings.join(' '));
      setScanStatus('done');
    } catch (e) {
      console.error('Scorecard scan failed:', e);
      setScanStatus('error');
    }
  };

  const addCourse = async (course: Course) => {
    const isUpdate = !!(tData?.courses ?? []).find(c => c.id === course.id);
    let affectedCount = 0;
    await updateTournament(d => {
      const updatedCourses = [...(d.courses||[]).filter(c=>c.id!==course.id), course];
      // Recalculate pairingHcps for every match that uses this course so any
      // slope/rank corrections immediately flow through to strokes & skins.
      const updatedMatches = (d.matches || []).map(m => {
        const cid = m.courseId ?? d.activeCourseId;
        if (cid !== course.id) return m;
        const tid = m.teeId ?? d.activeTeeId;
        const tee = course.tees.find(t => t.name === tid);
        if (!tee) return m;
        const newHcps: Record<string,number> = {};
        for (const [pk, ids] of Object.entries(m.pairings || {})) {
          if ((ids as string[])?.length)
            newHcps[pk] = pairingPlayingHcp(ids as string[], m.format, tee, d.players || []);
        }
        affectedCount++;
        return { ...m, pairingHcps: newHcps };
      });
      return { ...d, courses: updatedCourses, matches: updatedMatches };
    });
    if (isUpdate) {
      showToast(`Course updated · handicaps recalculated for ${affectedCount} match${affectedCount!==1?'es':''}`, 'success');
    } else {
      showToast('Course added successfully', 'success');
    }
    setManualCourse({id:'',name:'',location:'',tees:[blankTee()]});
    setEditingCourseId(null);
    setScreen('admin');
  };

  const logout = () => { unsubRef.current?.(); clearSession(); setRole(null);setTData(null);setTournId('');setPasscode('');setEditingScores(false);setScreen('login'); };

  const tee=getTee();
  const t1pts=teamPoints('team1');
  const t2pts=teamPoints('team2');
  const possiblePts=totalPossiblePts();
  const toWin=possiblePts/2+0.5;

  // ── Live augmented player stats ───────────────────────────────────────────────
  // tData.players[].stats only updates on finishMatch(). This memo adds live
  // in-progress contributions so every screen always reflects current scores.
  const livePlayerStats = useMemo(() => {
    try {
      const players = tData?.players ?? [];
      const completedMatchIds = new Set((tData?.matchResults ?? []).map(r => r.matchId));

      // Safely check if a score object has any non-null entries.
      // Firebase can return arrays as objects with numeric keys — handle both.
      const hasAnyScore = (scoreObj: unknown): boolean => {
        if (!scoreObj || typeof scoreObj !== 'object') return false;
        return Object.values(scoreObj as Record<string,unknown>).some(v =>
          Array.isArray(v) ? v.some(x => x != null) :
          (v !== null && v !== undefined && typeof v === 'number')
        );
      };

      const inProgressMatches = (tData?.matches ?? []).filter(m => {
        if (completedMatchIds.has(m.id)) return false;
        const matchScores = allMatchScores[m.id];
        if (!matchScores) return false;
        return hasAnyScore(matchScores);
      });

      if (!inProgressMatches.length) return players;


      const livePts:   Record<string,number> = {};
      const liveNet:   Record<string,number> = {};
      const liveSkins: Record<string,number> = {};
      players.forEach(p => { livePts[p.id]=0; liveNet[p.id]=0; liveSkins[p.id]=0; });
      for (const m of inProgressMatches) {
        const tee2 = getTeeForMatch(m);
        if (!tee2) continue;
        const fmt = FORMATS[m.format];
        if (!fmt) continue;

        // For the active match use localScores (reflects clears immediately,
        // no Firebase round-trip needed). For other matches use allMatchScores.
        const rawScores = m.id === activeMatchId ? localScores : (allMatchScores[m.id] ?? {});
        const scores: Record<string,(number|null)[]> = {};
        for (const [pid, val] of Object.entries(rawScores)) {
          scores[pid] = normalizeHoles(val, m.holes);
        }

        // Skins via calcMatchStatus
        try {
          const ms2 = calcMatchStatus(m, scores, tee2,
            tData?.matches ?? [], {[m.id]: scores}, getTeeForMatch);
          Object.entries(ms2.playerSkins).forEach(([id, s]) => {
            if (id in liveSkins) liveSkins[id] += (s as number);
          });
        } catch { /* skip skins for this match on error */ }

        // Net-under-par
        for (let h=1; h<=m.holes; h++) {
          try {
            const ah = h + (m.startHole-1);
            const hd2 = tee2.holes.find(x => x.h === ah);
            if (!hd2) continue;
            const skinSt2 = skinsStrokes(m.pairingHcps, hd2.rank);
            for (const pk of Object.keys(m.pairings ?? {})) {
              const pids = (m.pairings[pk] ?? []).filter(Boolean);
              if (!pids.length) continue;
              const raw = pairRawScore(m, pk, h, scores);
              if (raw == null) continue;
              const net = raw - (skinSt2[pk] || 0);
              if (net < hd2.par) pids.forEach(id => { if (id in liveNet) liveNet[id]++; });
            }
          } catch { /* skip this hole */ }
        }

        // Points contributed
        try {
          const pairs = getMatchupPairs(m.format);
          if (fmt.perHole) {
            for (let h=1; h<=m.holes; h++) {
              const res2 = calcHoleResults(m, h, scores, tee2);
              const w = res2?.matchupResults?.[0]?.winner;
              if (!w || w==='tie') continue;
              const winPks = w==='t1p' ? ['t1p1','t1p2'] : ['t2p1','t2p2'];
              const skinSt3 = skinsStrokes(m.pairingHcps, res2.rank ?? h);
              const pairNets = winPks.map(pk => {
                const r2 = pairRawScore(m, pk, h, scores);
                return r2!=null ? {pk, net:r2-(skinSt3[pk]||0), ids:(m.pairings[pk]??[]).filter(Boolean)} : null;
              }).filter(Boolean) as {pk:string;net:number;ids:string[]}[];
              if (!pairNets.length) continue;
              const bestNet = Math.min(...pairNets.map(x=>x.net));
              const winners = pairNets.filter(x=>x.net===bestNet);
              if (!winners.length) continue;
              winners.forEach(pair => {
                if (!pair.ids.length) return;
                const share = 0.5 / winners.length / pair.ids.length;
                pair.ids.forEach(id => { if (id in livePts) livePts[id]+=share; });
              });
            }
          } else {
            for (const [a,b] of pairs) {
              let at1=0,at2=0;
              for (let h=1; h<=m.holes; h++) {
                const res2 = calcHoleResults(m, h, scores, tee2);
                const mr = res2?.matchupResults?.find(x=>x.a===a&&x.b===b);
                if (mr?.winner==='t1p') at1++; else if (mr?.winner==='t2p') at2++;
              }
              const pts = fmt.pointsPerMatchup;
              const aIds = (m.pairings[a]??[]).filter(Boolean);
              const bIds = (m.pairings[b]??[]).filter(Boolean);
              if (at1>at2 && aIds.length) aIds.forEach(id=>{ if(id in livePts) livePts[id]+=pts/aIds.length; });
              else if (at2>at1 && bIds.length) bIds.forEach(id=>{ if(id in livePts) livePts[id]+=pts/bIds.length; });
              else {
                if (aIds.length) aIds.forEach(id=>{ if(id in livePts) livePts[id]+=(pts/2)/aIds.length; });
                if (bIds.length) bIds.forEach(id=>{ if(id in livePts) livePts[id]+=(pts/2)/bIds.length; });
              }
            }
          }
        } catch { /* skip pts for this match on error */ }
      }

      return players.map(p => ({
        ...p,
        stats: {
          matchesPlayed:     p.stats?.matchesPlayed  ?? 0,
          matchesWon:        p.stats?.matchesWon     ?? 0,
          pointsContributed: (p.stats?.pointsContributed ?? 0) + (livePts[p.id]   ?? 0),
          netUnderPar:       (p.stats?.netUnderPar       ?? 0) + (liveNet[p.id]   ?? 0),
          skinsWon:          (p.stats?.skinsWon           ?? 0) + (liveSkins[p.id] ?? 0),
        }
      }));
    } catch {
      // If anything unexpected goes wrong, fall back to stored stats silently
      return tData?.players ?? [];
    }
  }, [tData, allMatchScores, localScores, activeMatchId]);

  // ── Top Navigation Bar ────────────────────────────────────────────────────────
  const TopBar = ({title,back}:{title?:string;back?:()=>void}) => (
    <div className="flex items-center justify-between px-4 pb-3 border-b border-white/10" style={{background:'rgba(6,14,28,0.95)',backdropFilter:'blur(16px)',WebkitBackdropFilter:'blur(16px)',paddingTop:'calc(env(safe-area-inset-top) + 14px)',paddingLeft:'max(1rem, env(safe-area-inset-left))',paddingRight:'max(1rem, env(safe-area-inset-right))'}}>
      <div className="flex items-center gap-3 min-w-0">
        {back ? (
          <button onClick={back} className="flex items-center gap-1 text-[#C9A227] text-sm font-semibold shrink-0">
            <ChevronLeft className="w-4 h-4"/>Back
          </button>
        ) : (
          <div className="shrink-0"><BlockW size={38}/></div>
        )}
        <div className="min-w-0">
          <h1 className="font-bebas font-bold text-white text-lg leading-tight truncate">{title ?? tData?.name}</h1>
          {tee && !title && (
            <div className="text-xs text-white/35 truncate">
              {(tData?.courses??[]).find(c=>c.id===tData?.activeCourseId)?.name??''} · {tee.name} · Slope {tee.slope}
            </div>
          )}
        </div>
      </div>
      <div className="flex gap-1.5 items-center shrink-0">
        <Badge color={role==='admin'?'gold':role==='viewer'?'green':'blue'}>{role==='admin'?'Admin':role==='viewer'?'Viewer':'Player'}</Badge>
        {role==='admin'&&screen!=='admin'&&(
          <button onClick={()=>setScreen('admin')} className="text-white/40 hover:text-white text-sm min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg border border-white/10 hover:border-white/30">⚙</button>
        )}
        {screen!=='standings'&&(
          <button onClick={()=>setScreen('standings')} className="text-white/40 hover:text-white text-sm min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg border border-white/10 hover:border-white/30">📊</button>
        )}
        {screen!=='skins'&&(
          <button onClick={()=>setScreen('skins')} className="text-white/40 hover:text-white text-sm min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg border border-white/10 hover:border-white/30">💰</button>
        )}
        {screen!=='tournament'&&(
          <button onClick={()=>setScreen('tournament')} className="text-white/40 hover:text-white text-sm min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg border border-white/10 hover:border-white/30">📅</button>
        )}
        <button onClick={logout} className="text-white/30 hover:text-red-400 min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg border border-white/10 hover:border-red-400/40">
          <LogOut className="w-3.5 h-3.5"/>
        </button>
      </div>
    </div>
  );

  // ══════════════════════════════════════════════════════════════════════════════
  // LOGIN SCREEN
  // ══════════════════════════════════════════════════════════════════════════════
  // While silently restoring a cached session, show the logo splash — not the login form
  if (autoRestoring) {
    return (
      <BG>
        <div className="flex flex-col items-center justify-center min-h-[100dvh]" style={{paddingTop:'env(safe-area-inset-top)'}}>
          <div className="relative mb-6">
            <div className="absolute inset-0 rounded-full blur-2xl opacity-40" style={{background:'radial-gradient(circle,#C9A227,transparent 70%)'}}/>
            <div className="relative z-10 rounded-full p-1" style={{background:'linear-gradient(135deg,#B8860B,#C9A227,#E5C04A,#C9A227)',boxShadow:'0 0 40px rgba(201,162,39,0.4)'}}>
              <div className="rounded-full overflow-hidden" style={{width:90,height:90,background:'#0A1628'}}>
                <BlockW size={90}/>
              </div>
            </div>
          </div>
          <div className="font-bebas text-white tracking-widest mb-1" style={{fontSize:'2.4rem',lineHeight:'1'}}>WARRIOR CUP</div>
          <div className="text-white/30 text-xs tracking-[0.3em] uppercase mb-8">Ryder Cup Style Golf</div>
          <Spinner size={24} color="gold"/>
        </div>
      </BG>
    );
  }

  if (screen==='login') {
    const savedSession = loadSession();
    return (
      <BG>
      <div className="flex flex-col items-center justify-center min-h-[100dvh] p-5" style={{paddingTop:'calc(env(safe-area-inset-top) + 20px)',paddingBottom:'calc(env(safe-area-inset-bottom) + 20px)'}}>
        {/* Hero Header */}
        <div className="text-center mb-8">
          {/* Logo with gold glow ring */}
          <div className="flex justify-center mb-5">
            <div className="relative">
              <div className="absolute inset-0 rounded-full blur-2xl opacity-50" style={{background:'radial-gradient(circle,#C9A227,transparent 70%)'}}/>
              <div className="relative z-10 rounded-full p-1" style={{background:'linear-gradient(135deg,#B8860B,#C9A227,#E5C04A,#C9A227)',boxShadow:'0 0 40px rgba(201,162,39,0.5), 0 0 80px rgba(201,162,39,0.2)'}}>
                <div className="rounded-full overflow-hidden" style={{width:110,height:110,background:'#0A1628'}}>
                  <BlockW size={110}/>
                </div>
              </div>
            </div>
          </div>

          {/* WARRIOR CUP */}
          <h1 className="font-bebas text-white mb-1" style={{fontSize:'clamp(2.8rem,10vw,4.2rem)',lineHeight:'0.9',letterSpacing:'0.08em',textShadow:'0 2px 20px rgba(0,0,0,0.5)'}}>
            WARRIOR CUP
          </h1>

          {/* Decorative script W'boro */}
          <div className="flex items-center justify-center gap-3 my-2">
            <div className="h-px flex-1 max-w-[60px]" style={{background:'linear-gradient(90deg,transparent,rgba(201,162,39,0.6))'}}/>
            <ScriptWboro className="text-[#C9A227] text-2xl"/>
            <div className="h-px flex-1 max-w-[60px]" style={{background:'linear-gradient(270deg,transparent,rgba(201,162,39,0.6))'}}/>
          </div>

          <div className="text-white/40 text-xs tracking-[0.3em] uppercase font-medium">Ryder Cup Style Golf</div>
        </div>

        <div className="w-full max-w-sm space-y-3">

          {/* ── Saved Session Resume Card ─────────────────────────────── */}
          {savedSession && (
            <div className="rounded-2xl p-4 card-dark-accent">
              <div className="text-xs font-bold text-[#C9A227]/70 tracking-widest uppercase mb-3">Last Session</div>
              <div className="flex items-center justify-between gap-3 mb-3">
                <div>
                  <div className="text-white font-bold text-base leading-tight">{savedSession.tournId}</div>
                  <div className="flex items-center gap-2 mt-1">
                    <Badge color={savedSession.role==='admin'?'gold':savedSession.role==='viewer'?'green':'blue'}>{savedSession.role==='admin'?'Admin':savedSession.role==='viewer'?'Viewer':'Player'}</Badge>
                  </div>
                </div>
                <Btn color="gold" onClick={async()=>{
                  setLoading(true);
                  try {
                    const data = await loadTournament(savedSession.tournId);
                    if (!data) { clearSession(); setLoginErr('Tournament no longer found. Please join manually.'); setLoading(false); return; }
                    const isAdmin = savedSession.role==='admin';
                    const isViewerR = savedSession.role==='viewer';
                    const pcOk = isAdmin ? savedSession.passcode===data.adminPasscode : isViewerR ? savedSession.passcode===(data.viewerPasscode||'view') : savedSession.passcode===data.passcode;
                    if (!pcOk) { clearSession(); setLoginErr('Session expired. Please log in again.'); setLoading(false); return; }
                    setTournId(savedSession.tournId); setPasscode(savedSession.passcode); setRole(savedSession.role); setTData(data);
                    setScreen(isAdmin?'admin':'tournament');
                  } catch { setLoginErr('Connection error. Please try again.'); }
                  finally { setLoading(false); }
                }} loading={loading} disabled={loading} className="flex items-center gap-2 shrink-0">
                  Continue →
                </Btn>
              </div>
              <button onClick={()=>{ clearSession(); window.location.reload(); }}
                className="text-xs text-white/30 hover:text-white/60 underline underline-offset-2">
                Switch to a different tournament
              </button>
            </div>
          )}

          {/* ── Manual Join Form (hidden if saved session present) ──── */}
          {!savedSession && (<>
          <div className="rounded-2xl p-5 space-y-4 card-dark glow-blue">
            <Inp label="Tournament ID" value={tournId} onChange={v=>setTournId(v.toUpperCase())} placeholder="e.g. ABC123" onKeyDown={e=>e.key==='Enter'&&joinTournament(false)}/>
            <Inp label="Passcode" value={passcode} onChange={setPasscode} placeholder="Enter passcode" onKeyDown={e=>e.key==='Enter'&&joinTournament(false)}/>
            {loginErr && (
              <div className="text-sm text-red-300 font-semibold rounded-xl p-3 border border-red-700/40" style={{background:'rgba(200,16,46,0.15)'}}>
                ⚠ {loginErr}
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <Btn color="blue" onClick={()=>joinTournament(false,false)} disabled={loading||!tournId||!passcode} loading={loading} className="w-full flex items-center justify-center gap-2">
                <Users className="w-4 h-4"/><span>Player</span>
              </Btn>
              <Btn color="green" onClick={()=>joinTournament(false,true)} disabled={loading||!tournId||!passcode} loading={loading} className="w-full flex items-center justify-center gap-2">
                <BookOpen className="w-4 h-4"/><span>View Only</span>
              </Btn>
            </div>
            <Btn color="ghost" onClick={()=>joinTournament(true,false)} disabled={loading||!tournId||!passcode} loading={loading} className="w-full flex items-center justify-center gap-2">
              <Lock className="w-4 h-4"/><span>Admin</span>
            </Btn>
          </div>

          {/* Divider */}
          <div className="flex items-center gap-3 px-2">
            <div className="h-px flex-1 bg-white/10"/>
            <span className="text-white/25 text-xs tracking-widest">OR</span>
            <div className="h-px flex-1 bg-white/10"/>
          </div>

          {/* Create New */}
          <Btn color="gold" onClick={createTournament} disabled={loading} loading={loading} className="w-full flex items-center justify-center gap-2 py-4">
            <Trophy className="w-5 h-5"/>
            <span className="font-bebas text-xl tracking-wider">Create Warrior Cup</span>
          </Btn>
          </>)}

          {loginErr && savedSession && (
            <div className="text-sm text-red-300 font-semibold rounded-xl p-3 border border-red-700/40 text-center" style={{background:'rgba(200,16,46,0.15)'}}>
              ⚠ {loginErr}
            </div>
          )}

          <div className="text-center text-white/20 text-xs pt-1 tracking-[0.4em] font-bebas">GO BLUE</div>
        </div>
      </div>
    </BG>
  );
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // GLOSSARY SCREEN
  // ══════════════════════════════════════════════════════════════════════════════
  if (screen==='glossary') {
    const GlossSection = ({title,children,accent}:{title:string;children?:React.ReactNode;accent?:string})=>(
      <div className="rounded-2xl border p-4 space-y-3" style={{background:'rgba(255,255,255,0.04)',borderColor:accent||'rgba(255,255,255,0.10)'}}>
        <div className="font-bebas font-bold text-white text-xl tracking-wide">{title}</div>
        {children}
      </div>
    );
    const HcpBox = ({children}:{children?:React.ReactNode})=>(
      <div className="rounded-xl p-3 text-xs text-white/50 leading-relaxed space-y-1" style={{background:'rgba(255,255,255,0.05)'}}>
        {children}
      </div>
    );
    const FormulaRow = ({label,val}:{label:string;val:string})=>(
      <div className="flex items-start gap-2">
        <span className="text-white/30 shrink-0">▸</span>
        <span><span className="text-white/60">{label}</span> <span className="text-[#C9A227] font-mono font-bold">{val}</span></span>
      </div>
    );
    const ExRow = ({children}:{children?:React.ReactNode})=>(
      <div className="rounded-xl p-2.5 text-xs text-white/40 leading-relaxed mt-1" style={{background:'rgba(201,162,39,0.06)'}}>
        <span className="text-[#C9A227]/70 font-bold">Example · </span>{children}
      </div>
    );
    return (
      <BG>
        <TopBar title="Game Format Guide" back={()=>setScreen(tData?'tournament':'login')}/>
        <div className="max-w-2xl mx-auto p-4 space-y-4 pb-10" style={{paddingBottom:'calc(env(safe-area-inset-bottom) + 2.5rem)'}}>

          {/* ── Match Play Scoring ─────────────────────────────────────────── */}
          <GlossSection title="Ryder Cup Match Play" accent="rgba(201,162,39,0.35)">
            <p className="text-white/60 text-sm leading-relaxed">
              Every format uses <span className="text-white font-semibold">hole-by-hole match play</span> — you compete for each hole individually, not cumulative score. Win a hole → your side goes 1 UP. Lose a hole → opponent goes 1 UP. Tie a hole → it's <span className="text-white font-semibold">halved</span> (no change). The match ends when one side leads by more holes than remain, or after all holes are played.
            </p>
            <div className="grid grid-cols-3 gap-2 text-center text-xs">
              {([['1 UP','Lead by 1 hole','text-blue-300'],['2 DN','Trail by 2 holes','text-red-300'],['AS','All Square (tied)','text-white/50']] as const).map(([s,d,c])=>(
                <div key={s} className="rounded-xl p-2.5" style={{background:'rgba(255,255,255,0.06)'}}>
                  <div className={`font-bebas text-2xl font-bold ${c}`}>{s}</div>
                  <div className="text-white/35 mt-0.5">{d}</div>
                </div>
              ))}
            </div>
            <HcpBox>
              <FormulaRow label="Win match outright:" val="1 full point"/>
              <FormulaRow label="All Square after all holes:" val="½ point each"/>
              <FormulaRow label="Warrior Cup winner:" val="first team to majority of total available points"/>
            </HcpBox>
          </GlossSection>

          {/* ── Handicap Strokes (★) ───────────────────────────────────────── */}
          <GlossSection title="★  Handicap Strokes" accent="rgba(234,179,8,0.35)">
            <p className="text-white/60 text-sm leading-relaxed">
              A <span className="text-yellow-400 font-bold">★</span> on a hole means you receive a <span className="text-white font-semibold">handicap stroke</span> — your gross score is reduced by 1 to give your net score. Strokes are allocated starting from the <span className="text-white font-semibold">hardest hole</span> (Rank 1) down to the easiest (Rank 18). Only the higher-handicap side receives strokes; the lower-handicap side plays at scratch relative to their opponent.
            </p>
            <HcpBox>
              <div className="text-white/50 font-semibold mb-1">Course Handicap formula</div>
              <FormulaRow label="Course HC =" val="round( Handicap Index × Slope ÷ 113 )"/>
              <FormulaRow label="Strokes on hole =" val="⌊ diff ÷ 18 ⌋ + (1 if hole Rank ≤ diff mod 18)"/>
              <div className="text-white/30 mt-1 leading-relaxed">Where <em>diff</em> = |HC₁ − HC₂|. A 7-stroke difference means you get 1 stroke on Ranks 1–7, 0 on Ranks 8–18.</div>
            </HcpBox>
            <ExRow>Gibbs (HC 17) vs Ryan (HC 10) in Singles → diff = 7. Gibbs gets ★ on Ranks 1–7. On a Rank-3 hole Gibbs shoots 5 gross → 4 net.</ExRow>
          </GlossSection>

          {/* ── Skins ─────────────────────────────────────────────────────── */}
          <GlossSection title="🏆  Skins">
            <p className="text-white/60 text-sm leading-relaxed">
              All pairings (or players in Best Ball / Singles) compete for a skin on every hole. The side with the <span className="text-white font-semibold">unique lowest net score</span> wins that hole's skin. If two or more sides tie, <span className="text-white font-semibold">no skin is awarded</span> — it does not carry over.
            </p>
            <p className="text-white/60 text-sm leading-relaxed">
              Skins strokes are calculated relative to the <span className="text-white font-semibold">lowest-handicap pairing within the same match</span>. That pairing plays to scratch for skins; all others receive the difference in strokes using the same rank-based allocation as match play.
            </p>
            <ExRow>In a match with pairings at HC 4, 8, 12, 15 — the HC-4 pairing is baseline. HC-12 pairing gets strokes on the 8 hardest holes for skins.</ExRow>
          </GlossSection>

          {/* ── Score Colors ──────────────────────────────────────────────── */}
          <GlossSection title="Score Display Colours">
            <div className="flex flex-wrap gap-x-5 gap-y-2.5">
              {([['text-yellow-400','Eagle or better','−2 or better'],['text-red-300','Birdie','−1'],['text-white','Par','E'],['text-blue-300','Bogey','+1'],['text-blue-200/80','Double+','+2 or worse']] as const).map(([c,l,s])=>(
                <div key={l} className="flex items-center gap-2">
                  <span className={`font-bebas font-black text-2xl leading-none ${c}`}>4</span>
                  <div>
                    <div className={`text-xs font-semibold ${c}`}>{l}</div>
                    <div className="text-white/30 text-xs">{s}</div>
                  </div>
                </div>
              ))}
            </div>
          </GlossSection>

          <div className="text-xs font-bold text-white/25 tracking-widest uppercase px-1 pt-1">The 6 Game Formats</div>

          {/* ── Modified Scramble ──────────────────────────────────────────── */}
          <GlossSection title="Modified Scramble">
            <div className="flex items-center gap-2 -mt-1">
              <Badge color="gold">0.5 pts / hole</Badge>
              <Badge color="blue">All 4 pairings compete</Badge>
            </div>
            <p className="text-white/60 text-sm leading-relaxed">
              All 4 pairings play a scramble simultaneously — both partners hit every shot, the team picks the best ball, and both play from that spot. After all pairings hole out, the <span className="text-white font-semibold">pairing with the lowest net score</span> wins 0.5 pts for their team. This is the only format where all 4 pairings compete against each other on every hole rather than in separate head-to-head matchups.
            </p>
            <HcpBox>
              <div className="text-white/50 font-semibold mb-1">Handicap Calculation</div>
              <FormulaRow label="Step 1:" val="Convert each player's index to Course HC ( index × slope ÷ 113 )"/>
              <FormulaRow label="Step 2:" val="Pairing HC = round( lower × 0.35 + higher × 0.15 )"/>
              <FormulaRow label="Step 3:" val="Lower-HC pairing plays to scratch; others receive the difference in strokes by rank"/>
            </HcpBox>
            <ExRow>Player A (index 8) + Player B (index 16) on slope 131: Course HCs ≈ 9 and 19. Pairing HC = round(9×0.35 + 19×0.15) = round(3.15 + 2.85) = 6.</ExRow>
          </GlossSection>

          {/* ── Best Ball ─────────────────────────────────────────────────── */}
          <GlossSection title="Best Ball">
            <div className="flex items-center gap-2 -mt-1">
              <Badge color="gold">2 pts · two 1v1 matchups</Badge>
            </div>
            <p className="text-white/60 text-sm leading-relaxed">
              Every player competes individually — play your own ball all the way. The <span className="text-white font-semibold">best individual net score</span> of the two players in a pairing counts as that pairing's score for the hole. Two independent head-to-head matchups run simultaneously (Pairing 1 vs Pairing 1, Pairing 2 vs Pairing 2), each worth 1 pt.
            </p>
            <HcpBox>
              <div className="text-white/50 font-semibold mb-1">Handicap Calculation  (USGA Best Ball)</div>
              <FormulaRow label="Step 1:" val="Each player's Allowance HC = round( Course HC × 0.90 )"/>
              <FormulaRow label="Step 2:" val="Within each pairing matchup (4 players), find the lowest Allowance HC — that player gets 0 strokes"/>
              <FormulaRow label="Step 3:" val="All others get strokes based on 90% of the difference in Allowance HCs, by rank"/>
              <div className="text-white/30 mt-1">Skins use full Course HC (not 90%) against all pairings in the match.</div>
            </HcpBox>
            <ExRow>A=HC 6, B=HC 14, C=HC 10, D=HC 18 in one matchup. Allowances: 5, 13, 9, 16. Lowest = 5 (A plays scratch). B gets round((13−5)×0.9)=7 strokes on Ranks 1–7.</ExRow>
          </GlossSection>

          {/* ── 2-Man Scramble ────────────────────────────────────────────── */}
          <GlossSection title="2-Man Scramble">
            <div className="flex items-center gap-2 -mt-1">
              <Badge color="gold">2 pts · two 1v1 matchups</Badge>
            </div>
            <p className="text-white/60 text-sm leading-relaxed">
              Both partners hit every shot and the team picks the best ball — then both play from that spot for the next shot. Unlike Modified Scramble, this runs as <span className="text-white font-semibold">two separate pairing matchups</span> (Pair 1A vs Pair 1B, Pair 2A vs Pair 2B), each earning 1 pt.
            </p>
            <HcpBox>
              <div className="text-white/50 font-semibold mb-1">Handicap Calculation</div>
              <FormulaRow label="Step 1:" val="Convert each player's index to Course HC"/>
              <FormulaRow label="Step 2:" val="Pairing HC = round( lower × 0.35 + higher × 0.15 )"/>
              <FormulaRow label="Step 3:" val="In each matchup, lower-HC pairing plays to scratch; opponent gets the difference in strokes by rank"/>
            </HcpBox>
            <ExRow>Pair A/B: Course HCs 9 & 19 → Pairing HC = 6. Pair C/D: Course HCs 5 & 13 → Pairing HC = round(5×0.35+13×0.15) = round(1.75+1.95) = 4. Pair A/B gets 2 strokes on Ranks 1–2.</ExRow>
          </GlossSection>

          {/* ── Greensomes ────────────────────────────────────────────────── */}
          <GlossSection title="Greensomes">
            <div className="flex items-center gap-2 -mt-1">
              <Badge color="gold">2 pts · two 1v1 matchups</Badge>
            </div>
            <p className="text-white/60 text-sm leading-relaxed">
              Both partners tee off on every hole. The team <span className="text-white font-semibold">picks the best drive</span>, then the player whose ball was <em>not</em> chosen plays the second shot, and they alternate from there. A hybrid between scramble and alternate shot — you always get the best start but must commit to alternating afterward.
            </p>
            <HcpBox>
              <div className="text-white/50 font-semibold mb-1">Handicap Calculation  (World Handicap System Greensomes)</div>
              <FormulaRow label="Step 1:" val="Convert each player's index to Course HC"/>
              <FormulaRow label="Step 2:" val="Pairing HC = round( lower × 0.60 + higher × 0.40 )"/>
              <FormulaRow label="Step 3:" val="In each matchup, lower-HC pairing plays to scratch; opponent gets the difference by rank"/>
            </HcpBox>
            <ExRow>Player A (Course HC 8) + Player B (Course HC 20): Pairing HC = round(8×0.60 + 20×0.40) = round(4.8 + 8.0) = 13. Opponent Pairing HC 10 → they get 3 strokes on Ranks 1–3.</ExRow>
          </GlossSection>

          {/* ── Alternate Shot ────────────────────────────────────────────── */}
          <GlossSection title="Alternate Shot">
            <div className="flex items-center gap-2 -mt-1">
              <Badge color="gold">2 pts · two 1v1 matchups</Badge>
            </div>
            <p className="text-white/60 text-sm leading-relaxed">
              Partners take <span className="text-white font-semibold">strictly alternating shots</span> for the entire hole — one player tees off, the other hits the second shot, back and forth until the ball is holed. The assignment is locked per hole: one player tees off on odd holes (#1, 3, 5…), the other on even holes (#2, 4, 6…). The most demanding team format — poor shots cannot be rescued by your partner.
            </p>
            <HcpBox>
              <div className="text-white/50 font-semibold mb-1">Handicap Calculation  (World Handicap System Foursomes)</div>
              <FormulaRow label="Step 1:" val="Convert each player's index to Course HC"/>
              <FormulaRow label="Step 2:" val="Pairing HC = round( (HC₁ + HC₂) ÷ 2 )"/>
              <FormulaRow label="Step 3:" val="In each matchup, lower-HC pairing plays to scratch; opponent gets the difference by rank"/>
            </HcpBox>
            <ExRow>Player A (Course HC 6) + Player B (Course HC 14): Pairing HC = round((6+14)÷2) = 10. Vs Pairing HC 7 → difference = 3 strokes on Ranks 1–3.</ExRow>
          </GlossSection>

          {/* ── Singles ───────────────────────────────────────────────────── */}
          <GlossSection title="Singles">
            <div className="flex items-center gap-2 -mt-1">
              <Badge color="gold">4 pts · four 1v1 matchups</Badge>
            </div>
            <p className="text-white/60 text-sm leading-relaxed">
              Every player competes individually in a dedicated 1v1 matchup. Four simultaneous matches (P1 vs P1, P2 vs P2, P3 vs P3, P4 vs P4), each worth 1 pt. Play your own ball; lowest net score wins each hole. The culminating format — everyone has personal skin in the game.
            </p>
            <HcpBox>
              <div className="text-white/50 font-semibold mb-1">Handicap Calculation  (Full Course Handicap)</div>
              <FormulaRow label="Step 1:" val="Course HC = round( Handicap Index × Slope ÷ 113 )"/>
              <FormulaRow label="Step 2:" val="Lower-HC player plays to scratch; higher-HC player gets the full difference in strokes by rank"/>
              <div className="text-white/30 mt-1">Skins also use each player's full Course HC, compared to the lowest HC player in that match.</div>
            </HcpBox>
            <ExRow>Player A (index 4.2, slope 131): Course HC = round(4.2 × 131 ÷ 113) = round(4.87) = 5. Player B (index 14.8): Course HC = round(14.8 × 131 ÷ 113) = round(17.1) = 17. B gets 12 strokes on Ranks 1–12.</ExRow>
          </GlossSection>

          {/* ── Points Summary ────────────────────────────────────────────── */}
          <GlossSection title="Points at a Glance" accent="rgba(59,130,246,0.25)">
            <div className="space-y-2">
              {[
                ['Modified Scramble','0.5 pts × holes played','all 4 pairings compete each hole'],
                ['Best Ball','2 pts (1 per matchup)','2 independent pairings, own ball'],
                ['2-Man Scramble','2 pts (1 per matchup)','2 pairings, pick-best-shot'],
                ['Greensomes','2 pts (1 per matchup)','2 pairings, best drive then alternate'],
                ['Alternate Shot','2 pts (1 per matchup)','2 pairings, strict alternating shots'],
                ['Singles','4 pts (1 per matchup)','4 individual 1v1 matches'],
              ].map(([fmt,pts,note])=>(
                <div key={fmt} className="flex items-start justify-between gap-3 rounded-xl p-2.5" style={{background:'rgba(255,255,255,0.04)'}}>
                  <div>
                    <div className="text-white/80 text-xs font-semibold">{fmt}</div>
                    <div className="text-white/30 text-xs">{note}</div>
                  </div>
                  <div className="text-[#C9A227] font-bebas text-base shrink-0">{pts}</div>
                </div>
              ))}
            </div>
          </GlossSection>

        </div>
      </BG>
    );
  }
  if (!tData) return (
    <BG>
      <div className="flex items-center justify-center min-h-[100dvh]">
        <div className="text-center">
          <div className="mb-4 flex justify-center"><BlockW size={56}/></div>
          <div className="text-white/50 text-lg font-bebas tracking-widest">Loading…</div>
        </div>
      </div>
    </BG>
    );

  // ══════════════════════════════════════════════════════════════════════════════
  // ADMIN SCREEN
  // ══════════════════════════════════════════════════════════════════════════════
  if (screen==='admin') {
    if (!tData) {
      return (
        <BG><TopBar title="Admin"/><div className="p-4 text-white/50 text-center">Loading...</div></BG>
      );
    }
    return (
    <BG>
      <TopBar/>
      <div className="max-w-2xl mx-auto p-4 space-y-4 pb-8 safe-bottom">

        {/* Share Codes */}
        <div className="rounded-2xl p-4 card-dark-accent">
          <div className="text-xs font-bold text-[#C9A227] mb-3 tracking-widest uppercase flex items-center gap-2">
            <Shield className="w-3.5 h-3.5"/>Tournament Access Codes
          </div>
          <div className="grid grid-cols-3 gap-2 text-center">
            {[
              {label:'Tournament ID', value:tData.id, color:'text-[#C9A227]'},
              {label:'Player Code', value:tData.passcode, color:'text-blue-300'},
              {label:'Admin Code', value:tData.adminPasscode, color:'text-orange-300'},
              {label:'Viewer Code', value:tData.viewerPasscode||'(not set)', color:'text-green-300'},
            ].map(({label,value,color})=>(
              <div key={label} className="rounded-xl p-3" style={{background:'rgba(0,0,0,0.3)'}}>
                <div className="text-xs text-white/40 mb-1">{label}</div>
                <div className={`font-bebas font-bold text-xl ${color}`}>{value}</div>
              </div>
            ))}
          </div>
        </div>

        {/* Viewer Passcode */}
        <div className="rounded-2xl p-4 card-dark">
          <label className="text-xs font-semibold text-white/50 mb-2 block tracking-widest uppercase">Viewer Passcode <span className="normal-case text-white/30 font-normal">(share with spectators)</span></label>
          <input value={tData.viewerPasscode??''} onChange={e=>updateTournament(d=>({...d,viewerPasscode:e.target.value.trim()||undefined}))}
            placeholder="e.g. view (leave blank to disable viewer access)"
            className="w-full px-4 py-3 rounded-xl text-white font-mono border border-white/10 focus:border-green-500/60 outline-none"
            style={{background:'rgba(255,255,255,0.06)'}}/>
          <div className="text-xs text-white/30 mt-1.5">Viewers can see live scoring & stats but cannot enter or edit scores.</div>
        </div>

        {/* Tournament Name */}
        <div className="rounded-2xl p-4 card-dark">
          <label className="text-xs font-semibold text-white/50 mb-2 block tracking-widest uppercase">Tournament Name</label>
          <input value={tData.name} onChange={e=>updateTournament(d=>({...d,name:e.target.value}))}
            className="w-full px-4 py-3 rounded-xl text-white font-bebas font-bold text-lg border border-white/10 focus:border-[#006BB6] outline-none"
            style={{background:'rgba(255,255,255,0.06)'}}/>
        </div>

        {/* Teams */}
        <div className="grid grid-cols-2 gap-3">
          {(['team1','team2'] as const).map(key=>(
            <div key={key} className={`rounded-2xl p-4 ${key==='team1'?'card-blue':'card-red'}`}>
              <div className="text-xs text-white/40 mb-2 uppercase tracking-wider">{key==='team1'?'Team 1':'Team 2'}</div>
              <input value={tData?.teamNames?.[key]??''} onChange={e=>updateTournament(d=>({...d,teamNames:{...d.teamNames,[key]:e.target.value}}))}
                className={`w-full px-2 py-1.5 rounded-xl font-bebas font-bold text-base border outline-none ${key==='team1'?'text-blue-300 border-blue-500/30':'text-red-300 border-red-500/30'}`}
                style={{background:'rgba(0,0,0,0.3)'}}/>
              <div className="text-xs text-white/30 mt-2">{(tData?.teams?.[key]??[]).length}/4 players</div>
            </div>
          ))}
        </div>

        {/* Players */}
        <div className="rounded-2xl p-4 card-dark">
          <div className="flex items-center justify-between mb-4">
            <h2 className="font-bebas font-bold text-white text-lg">Players</h2>
            <Btn color="green" sm onClick={async()=>{
              try {
                await updateTournament(d=>({...d,players:[...(d.players||[]),{id:'p'+Date.now(),name:'New Player',handicapIndex:0,stats:{matchesPlayed:0,matchesWon:0,pointsContributed:0,netUnderPar:0,skinsWon:0}}]}));
                showToast('Player added successfully', 'success');
              } catch (err) {
                console.error('Failed to add player:', err);
                showToast('Error adding player. Please try again.', 'error');
              }
            }}>
              <span className="flex items-center gap-1"><Plus className="w-3 h-3"/>Add</span>
            </Btn>
          </div>
          <div className="space-y-2">
            {(tData.players??[]).map(p=>(
              <div key={p.id} className="flex items-center gap-2 p-2.5 rounded-xl border border-white/8 flex-wrap" style={{background:'rgba(255,255,255,0.04)'}}>
                <input value={p.name} onChange={e=>{
                  const newName = e.target.value;
                  const nameValidation = validation.playerName(newName);
                  if (!nameValidation.valid && newName.length > 0) {
                    // Show error but allow typing for real-time feedback
                    if (newName.length > 50) {
                      showToast(nameValidation.error, 'error');
                      return;
                    }
                  }
                  updateTournament(d=>({...d,players:(d.players||[]).map(x=>x.id===p.id?{...x,name:newName}:x)}));
                }} onBlur={e=>{
                  // Validate on blur and sanitize
                  const nameValidation = validation.playerName(e.target.value);
                  if (!nameValidation.valid) {
                    showToast(nameValidation.error || 'Invalid player name', 'error');
                    return;
                  }
                  const sanitized = validation.sanitizePlayerName(e.target.value);
                  updateTournament(d=>({...d,players:(d.players||[]).map(x=>x.id===p.id?{...x,name:sanitized}:x)}));
                }}
                  className="flex-1 min-w-0 px-3 py-1.5 rounded-lg text-white text-sm font-bold border border-white/10 outline-none" style={{background:'rgba(255,255,255,0.07)',minWidth:'80px'}}/>
                <span className="text-white/30 text-xs">HI:</span>
                <input type="number" step="0.1" value={p.handicapIndex} onChange={e=>{
                  const newValue = e.target.value;
                  const parsed = parseFloat(newValue);
                  if (newValue !== '' && !isNaN(parsed)) {
                    const hcpValidation = validation.handicapIndex(parsed);
                    if (!hcpValidation.valid) {
                      showToast(hcpValidation.error, 'error');
                      return;
                    }
                  }
                  updateTournament(d=>({...d,players:(d.players||[]).map(x=>x.id===p.id?{...x,handicapIndex:parsed||0}:x)}));
                }}
                  className="w-14 px-2 py-1.5 rounded-lg text-white text-sm text-center border border-white/10 outline-none" style={{background:'rgba(255,255,255,0.07)'}}/>
                <button onClick={()=>updateTournament(d=>({...d,players:(d.players||[]).map(x=>x.id===p.id?{...x,gender:x.gender==='F'?'M':'F'}:x)}))}
                  className={`px-2 py-1 rounded-lg text-xs font-bold border transition-all ${p.gender==='F'?'bg-pink-700 text-white border-pink-500':'border-white/10 text-white/40 hover:border-white/30'}`}
                  title="Toggle gender (affects women's slope/HCP rank)">{p.gender==='F'?'F':'M'}</button>
                {tee&&<span className="text-xs text-[#C9A227] font-bold">HC {courseHcp(p.handicapIndex,effectiveSlope(tee,p.gender))}</span>}
                <button onClick={()=>updateTournament(d=>({...d,teams:{team1:(d?.teams?.team1??[]).includes(p.id)?(d?.teams?.team1??[]).filter(x=>x!==p.id):[...(d?.teams?.team1??[]).filter(x=>x!==p.id),p.id],team2:(d?.teams?.team2??[]).filter(x=>x!==p.id)}}))}
                  className={`px-2.5 py-1 rounded-lg text-xs font-bold border transition-all ${(tData?.teams?.team1??[]).includes(p.id)?'bg-blue-600 text-white border-blue-500':'border-white/10 text-white/40 hover:border-blue-500/50'}`}>{tData?.teamNames?.team1??'Team 1'}</button>
                <button onClick={()=>updateTournament(d=>({...d,teams:{team2:(d?.teams?.team2??[]).includes(p.id)?(d?.teams?.team2??[]).filter(x=>x!==p.id):[...(d?.teams?.team2??[]).filter(x=>x!==p.id),p.id],team1:(d?.teams?.team1??[]).filter(x=>x!==p.id)}}))}
                  className={`px-2.5 py-1 rounded-lg text-xs font-bold border transition-all ${(tData?.teams?.team2??[]).includes(p.id)?'bg-red-600 text-white border-red-500':'border-white/10 text-white/40 hover:border-red-500/50'}`}>{tData?.teamNames?.team2??'Team 2'}</button>
                <button onClick={async()=>{
                  if (!confirm(`Delete ${p.name}? This cannot be undone.`)) return;
                  try {
                    await updateTournament(d=>({...d,players:(d.players||[]).filter(x=>x.id!==p.id),teams:{team1:(d.teams.team1||[]).filter(x=>x!==p.id),team2:(d.teams.team2||[]).filter(x=>x!==p.id)}}));
                  } catch (err) {
                    console.error('Failed to delete player:', err);
                    showToast('Error deleting player. Please try again.', 'error');
                  }
                }}
                  className="p-1.5 text-white/20 hover:text-red-400"><Trash2 className="w-3.5 h-3.5"/></button>
              </div>
            ))}
            {!tData.players?.length&&<div className="text-center text-white/30 py-6">No players yet</div>}
          </div>
        </div>

        {/* Courses */}
        <div className="rounded-2xl p-4 card-dark">
          <div className="flex items-center justify-between mb-1">
            <h2 className="font-bebas font-bold text-white text-lg">Courses & Tees</h2>
            <Btn color="teal" sm onClick={()=>{ setAiStatus('idle'); setAiResults([]); setAiExpanded(null); setAiError(''); setScreen('courseSearch'); }}>
              <span className="flex items-center gap-1"><Plus className="w-3 h-3"/>Add Course</span>
            </Btn>
          </div>
          <p className="text-xs text-white/30 mb-4">Default tee shown. Each match can override independently.</p>
          {(tData.courses??[]).map(c=>(
            <div key={c.id} className={`mb-3 p-3 rounded-xl border-2 transition-all ${tData.activeCourseId===c.id?'border-[#C9A227]/60':'border-white/8'}`}
              style={{background:tData.activeCourseId===c.id?'rgba(201,162,39,0.08)':'rgba(255,255,255,0.03)'}}>
              <div className="flex items-center justify-between mb-2">
                <div>
                  <div className="font-bold text-white text-sm">{c.name}
                    {c.source&&<span className="ml-2 px-1.5 py-0.5 rounded text-[10px] font-bold text-amber-300 align-middle" style={{background:'rgba(245,158,11,0.15)'}}>{sourceLabel(c.source)}</span>}
                    {c.tees?.some(t=>!t.slope)&&<span className="ml-1 px-1.5 py-0.5 rounded text-[10px] font-bold text-amber-300 align-middle" style={{background:'rgba(245,158,11,0.15)'}}>check slope</span>}
                  </div>
                  {c.location&&<div className="text-xs text-white/30">{c.location}</div>}
                </div>
                <div className="flex items-center gap-1">
                  <button onClick={()=>{
                    setManualCourse(c);
                    setEditingCourseId(c.id);
                    setAiStatus('idle'); setAiResults([]); setAiExpanded(null); setAiError('');
                    setScanImg(null); setScanStatus('idle'); setScanPct(0);
                    setScreen('courseSearch');
                  }} className="p-1.5 text-white/30 hover:text-teal-400" title="Edit course">
                    ✏️
                  </button>
                  <button onClick={async()=>{
                    if (!confirm(`Delete ${c.name}? This cannot be undone.`)) return;
                    try {
                      await updateTournament(d=>({...d,courses:(d.courses||[]).filter(x=>x.id!==c.id)}));
                    } catch (err) {
                      console.error('Failed to delete course:', err);
                      showToast('Error deleting course. Please try again.', 'error');
                    }
                  }} className="p-1.5 text-white/20 hover:text-red-400"><Trash2 className="w-3 h-3"/></button>
                </div>
              </div>
              <div className="flex gap-2 flex-wrap">
                {(c.tees??[]).map(t=>{
                  const isActive = tData.activeCourseId===c.id && tData.activeTeeId===t.name;
                  return (
                    <button key={t.name} onClick={()=>updateTournament(d=>({...d,activeCourseId:c.id,activeTeeId:t.name}))}
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all border ${isActive?'border-[#C9A227] text-[#C9A227]':'border-white/10 text-white/50 hover:border-white/30'}`}
                      style={{background:isActive?'rgba(201,162,39,0.12)':'rgba(255,255,255,0.04)'}}>
                      {t.name} · {t.slope}/{t.rating} · P{t.par}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>


        {/* ── Export Tournament Data ──────────────────────────────────── */}
        <div className="rounded-2xl p-4 card-dark">
          <div className="text-xs font-semibold text-white/50 mb-3 block tracking-widest uppercase">Export Tournament Data</div>
          <p className="text-xs text-white/30 mb-4">Download a complete snapshot of this tournament for historical records, year-by-year tracking, or external analysis.</p>
          <div className="flex gap-2">
            <button onClick={()=>exportTournamentJSON(tData)} className="flex-1 flex items-center justify-center gap-2 px-4 py-3 rounded-xl font-bold text-sm border border-white/10 hover:border-[#C9A227]/60 text-white/70 hover:text-[#C9A227] transition-all" style={{background:'rgba(255,255,255,0.05)'}}>
              <span>⬇</span> JSON
            </button>
            <button onClick={()=>exportTournamentXLSX(tData,allMatchScores)} className="flex-1 flex items-center justify-center gap-2 px-4 py-3 rounded-xl font-bold text-sm border border-white/10 hover:border-emerald-500/60 text-white/70 hover:text-emerald-400 transition-all" style={{background:'rgba(255,255,255,0.05)'}}>
              <span>⬇</span> Excel (.xlsx)
            </button>
          </div>
        </div>

        <Btn color="gold" onClick={()=>setScreen('tournament')} className="w-full flex items-center justify-center gap-2 py-4">
          <Flag className="w-5 h-5"/>
          <span className="font-bebas text-lg tracking-wide">Plan Matches →</span>
        </Btn>
      </div>
    </BG>
    );
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // COURSE SEARCH / MANUAL ENTRY
  // ══════════════════════════════════════════════════════════════════════════════
  if (screen==='courseSearch') {
    return (
      <BG>
      <TopBar title={editingCourseId ? 'Edit Course' : 'Add a Course'} back={()=>{ setEditingCourseId(null); setScreen('admin'); }}/>
      <div className="max-w-2xl mx-auto p-4 space-y-4 pb-8 safe-bottom">
        {/* ── AI Course Search ──────────────────────────────────────────── */}
        <div className="rounded-2xl p-4 border border-[#C9A227]/40" style={{background:'rgba(201,162,39,0.07)'}}>
          <div className="text-xs font-bold text-[#C9A227] tracking-widest uppercase mb-1 flex items-center gap-2">
            🤖 AI Course Search
          </div>
          <p className="text-xs text-white/40 mb-3">
            Type a course name — we&apos;ll fetch its scorecard (pars, yardages, slope &amp; rating, hole HDCP) and load it into the form below for review. Check the slope, rating and hole HDCP in the preview before loading: a wrong slope or a swapped HDCP breaks every net score.
          </p>
          <div className="flex gap-2">
            <input
              value={aiQuery} onChange={e=>setAiQuery(e.target.value)}
              onKeyDown={e=>e.key==='Enter'&&searchAiCourse()}
              placeholder="Course name, e.g. TPC Sawgrass…"
              className="flex-1 min-w-0 px-3 py-3 rounded-xl text-white text-base border border-white/10 outline-none"
              style={{background:'rgba(255,255,255,0.07)'}}/>
            <Btn color="gold" onClick={searchAiCourse} disabled={!aiQuery.trim()||aiStatus==='searching'} className="shrink-0 px-4">
              {aiStatus==='searching' ? 'Searching…' : 'Search'}
            </Btn>
          </div>
          {aiStatus==='searching'&&(
            <div className="mt-2 text-xs text-[#C9A227] font-bold text-center animate-pulse">Searching for scorecard…</div>
          )}
          {aiResults.length>0&&(
            <div className="mt-2 space-y-1.5">
              <p className="text-xs text-white/40">Tap a result to preview the full scorecard before loading it.</p>
              {aiResults.map((c,ci)=>{
                const expanded = aiExpanded===ci;
                return (
                  <div key={ci} className="rounded-xl border border-white/5 overflow-hidden" style={{background:'rgba(255,255,255,0.04)'}}>
                    <button onClick={()=>setAiExpanded(expanded?null:ci)}
                      className="w-full text-left px-3 py-3 text-sm text-white hover:bg-white/10 transition-all min-h-[44px]">
                      <span className="font-semibold text-white block">{c.name} <span className="text-white/40 font-normal">{expanded?'▾':'▸'}</span></span>
                      {c.location&&<span className="text-xs text-white/40 block">{c.location}</span>}
                      <span className="text-xs text-white/50 block mt-0.5">
                        {c.tees.map(t=>{
                          const yds=t.holes.reduce((s,h)=>s+(h.yards??0),0);
                          return `${t.name} · ${t.par>0?`P${t.par}`:'Par —'} · ${yds?`${yds.toLocaleString()}y`:'—'} · Slope ${t.slope>0?t.slope:'not found'} / Rating ${t.rating>0?t.rating:'not found'}`;
                        }).join('  |  ')}
                      </span>
                    </button>
                    {expanded&&(
                      <div className="px-3 pb-3 space-y-3">
                        {c.tees.map((t,ti)=>{
                          const front=t.holes.slice(0,9), back=t.holes.slice(9,18);
                          const sum=(hs: typeof front)=>({par:hs.some(h=>!h.par)?0:hs.reduce((s,h)=>s+(h.par??0),0),yds:hs.reduce((s,h)=>s+(h.yards??0),0)});
                          const f=sum(front), b=sum(back);
                          const missingHdcp=t.holes.filter(h=>!h.rank).map(h=>h.h);
                          return (
                            <div key={ti}>
                              <div className="text-xs font-bold text-[#C9A227] mb-1.5">
                                {t.name} · Slope {t.slope>0?t.slope:<span className="text-amber-300">not found</span>} · Rating {t.rating>0?t.rating:<span className="text-amber-300">not found</span>}
                              </div>
                              {([['Front 9',front,f],['Back 9',back,b]] as const).map(([label,hs,tot])=>(
                                <div key={label} className="mb-1.5">
                                  <div className="text-[11px] font-bold text-white/40 mb-1">{label} — Par {tot.par>0?tot.par:'—'} · {tot.yds?`${tot.yds.toLocaleString()}y`:'—'}</div>
                                  <div className="grid grid-cols-3 gap-1">
                                    {hs.map(h=>(
                                      <div key={h.h} className="rounded-md px-1.5 py-1 text-center text-[11px] text-white/70" style={{background:'rgba(255,255,255,0.05)'}}>
                                        <span className="text-white/40">H{h.h}</span> · P{h.par||'—'} · {h.yards?`${h.yards}y`:'—'} · <span className={h.rank?'':'text-amber-300 font-bold'}>HDCP {h.rank||'—'}</span>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              ))}
                              {(missingHdcp.length>0||!t.slope||!t.rating)&&(
                                <div className="text-[11px] font-bold text-amber-300">
                                  ⚠ Missing for this tee: {[
                                    !t.slope?'slope':'',
                                    !t.rating?'rating':'',
                                    missingHdcp.length?`hole HDCP (${missingHdcp.map(h=>'H'+h).join(', ')})`:'',
                                  ].filter(Boolean).join(' + ')} — enter manually in the form below after loading.
                                </div>
                              )}
                            </div>
                          );
                        })}
                        <p className="text-xs text-amber-300/80">⚠ {sourceLabel(c.source)} — check the slope, rating, pars, yardages &amp; hole HDCP above. After loading, any wrong value can be corrected in the table below before saving. {c.source!=='ai-estimate'&&<>Verify rating/slope at <a href="https://ncrdb.usga.org/" target="_blank" rel="noreferrer" className="underline">ncrdb.usga.org</a> — free sources are not the USGA record.</>}</p>
                        <div className="flex gap-2">
                          <Btn color="gold" onClick={()=>loadAiCourse(c)} className="flex-1">Load this course</Btn>
                          <Btn color="ghost" onClick={()=>setAiExpanded(null)} className="shrink-0 px-4">Close</Btn>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {aiStatus==='done'&&aiResults.length===0&&(
            <div className="mt-2 space-y-1.5">
              <div className="rounded-xl p-2 text-xs font-bold text-emerald-300 text-center" style={{background:'rgba(16,185,129,0.1)'}}>
                ✓ Scorecard loaded — review the table below then save
              </div>
              {manualCourse.source&&(
                <div className="rounded-xl p-2 text-xs font-bold text-amber-300 text-center" style={{background:'rgba(245,158,11,0.12)'}}>
                  ⚠ {sourceLabel(manualCourse.source)} — pars &amp; yardages are {sourceBlurb(manualCourse.source)}. Verify against the scorecard before play.
                </div>
              )}
            </div>
          )}
          {aiStatus==='error'&&(
            <div className="mt-2 rounded-xl p-2 text-xs font-bold text-orange-300 text-center" style={{background:'rgba(249,115,22,0.1)'}}>
              {aiError || 'Search failed — please try again.'}
            </div>
          )}
        </div>

        {/* ── Course Data Import ────────────────────────────────────────── */}
        <div className="rounded-2xl p-4 border border-blue-500/30" style={{background:'rgba(30,64,175,0.07)'}}>
          <div className="text-xs font-bold text-blue-300 tracking-widest uppercase mb-1 flex items-center gap-2">
            🔍 Import Course Data
          </div>
          <p className="text-xs text-white/40 mb-3">
            Paste the URL of your course's scorecard page or PDF — or type the course name to search Wikipedia.
            Most club websites and golf directories work. <span className="text-blue-300/70">No account or API key needed.</span>
          </p>
          <div className="flex gap-2">
            <input
              value={urlInput} onChange={e=>setUrlInput(e.target.value)}
              onKeyDown={e=>e.key==='Enter'&&searchByName()}
              placeholder="URL (e.g. myclub.com/scorecard) or course name…"
              className="flex-1 px-3 py-2 rounded-xl text-white text-sm border border-white/10 outline-none"
              style={{background:'rgba(255,255,255,0.07)'}}/>
            <Btn color="blue" sm onClick={searchByName} disabled={urlStatus==='searching'||urlStatus==='loading'}>
              {urlStatus==='searching'||urlStatus==='loading' ? '…' : 'Go'}
            </Btn>
          </div>
          <p className="text-xs text-white/30 mt-1.5">
            💡 Try: your club's website → scorecard page → copy URL above.
            Wikipedia works for major venues (TPC Sawgrass, Pebble Beach…).
          </p>
          {urlResults.length>0&&(
            <div className="mt-2 space-y-1">
              {urlResults.map(r=>(
                <button key={r.title} onClick={()=>loadWikiArticle(r.title)}
                  className="w-full text-left px-3 py-2 rounded-xl text-sm text-white hover:bg-white/10 border border-white/5 transition-all"
                  style={{background:'rgba(255,255,255,0.04)'}}>
                  <span className="font-semibold text-blue-200">{r.title}</span>
                </button>
              ))}
            </div>
          )}
          {urlStatus==='done'&&(
            <div className="mt-2 rounded-xl p-2 text-xs font-bold text-emerald-300 text-center" style={{background:'rgba(16,185,129,0.1)'}}>
              ✓ Scorecard data loaded — review the table below then save
            </div>
          )}
          {urlStatus==='error'&&urlResults.length===0&&(
            <div className="mt-2 space-y-1">
              <div className="rounded-xl p-2 text-xs font-bold text-orange-300 text-center" style={{background:'rgba(249,115,22,0.1)'}}>
                No scorecard table found — the page may require a login or use a non-table layout
              </div>
              <p className="text-xs text-white/30 text-center">Try the scorecard photo scan below, or enter data manually</p>
            </div>
          )}
        </div>

        {/* ── Scan from Photo ───────────────────────────────────────────── */}
        <div className="rounded-2xl p-4 border-2 border-dashed border-teal-500/40" style={{background:'rgba(20,184,166,0.05)'}}>
          <div className="text-xs font-bold text-teal-400 tracking-widest uppercase mb-3 flex items-center gap-2">
            📷 Scan Scorecard Photo
            <span className="text-teal-400/50 font-normal normal-case tracking-normal">— free, runs on your device</span>
          </div>

          {!scanImg ? (
            <label className="flex items-center gap-4 p-4 rounded-xl cursor-pointer border border-white/10 hover:border-teal-500/40 transition-all" style={{background:'rgba(255,255,255,0.04)'}}>
              <span className="text-4xl select-none">📷</span>
              <div className="flex-1">
                <div className="text-white font-semibold text-sm">Tap to take photo or upload</div>
                <div className="text-white/40 text-xs mt-0.5">Best results: flat on table · bright even light · no glare · full scorecard visible · all 18 holes in frame</div>
              </div>
              <input ref={scanInputRef} type="file" accept="image/*" className="hidden"
                onChange={e=>{
                  const file=e.target.files?.[0]; if(!file) return;
                  const reader=new FileReader();
                  reader.onload=ev=>{ setScanImg(ev.target?.result as string); setScanStatus('idle'); setScanPct(0); setOcrWarning(''); setRawOcrText(''); setShowRawOcr(false); };
                  reader.readAsDataURL(file);
                  // reset so same file can be re-selected
                  e.target.value='';
                }}/>
            </label>
          ) : (
            <div className="space-y-3">
              <img src={scanImg} alt="scorecard" className="w-full rounded-xl max-h-52 object-contain border border-white/10" style={{background:'rgba(0,0,0,0.4)'}}/>
              {scanStatus==='idle'&&(
                <div className="flex gap-2">
                  <Btn color="teal" onClick={runScan} className="flex-1 flex items-center justify-center gap-2">
                    🔍 Scan This Photo
                  </Btn>
                  <Btn color="ghost" onClick={()=>{setScanImg(null);setScanStatus('idle');}} className="shrink-0 px-4">✕</Btn>
                </div>
              )}
              {scanStatus==='scanning'&&(
                <div className="space-y-2">
                  <div className="text-xs text-teal-400 font-bold text-center animate-pulse">Reading scorecard… {scanPct}%</div>
                  <div className="h-2 rounded-full overflow-hidden" style={{background:'rgba(255,255,255,0.1)'}}>
                    <div className="h-full bg-teal-400 transition-all duration-300 rounded-full" style={{width:`${scanPct}%`}}/>
                  </div>
                </div>
              )}
              {scanStatus==='done'&&(
                <div className="space-y-2">
                  {ocrWarning ? (
                    <div className="rounded-xl p-3 text-xs font-bold text-amber-300" style={{background:'rgba(245,158,11,0.12)'}}>
                      ⚠ {ocrWarning}
                      <div className="font-normal mt-1 text-amber-200/70">Review the table below and correct any errors. Tips: lay scorecard flat, use bright even lighting, avoid glare, ensure all 18 holes are in frame.</div>
                    </div>
                  ) : (
                    <div className="rounded-xl p-3 text-xs font-bold text-emerald-300 text-center" style={{background:'rgba(16,185,129,0.12)'}}>
                      ✓ Extracted {manualCourse.tees.filter(t=>t.holes.some(h=>h.yards>0)).length} tee{manualCourse.tees.filter(t=>t.holes.some(h=>h.yards>0)).length!==1?'s':''} — review the table below and save
                    </div>
                  )}
                  {rawOcrText&&(
                    <div>
                      <button onClick={()=>setShowRawOcr(v=>!v)} className="text-xs text-white/40 underline">
                        {showRawOcr?'Hide':'Show'} raw OCR text
                      </button>
                      {showRawOcr&&(
                        <pre className="mt-1 p-2 rounded-lg text-xs text-white/50 overflow-x-auto max-h-40 whitespace-pre-wrap" style={{background:'rgba(0,0,0,0.4)',fontFamily:'monospace',fontSize:'10px'}}>
                          {rawOcrText}
                        </pre>
                      )}
                    </div>
                  )}
                </div>
              )}
              {scanStatus==='error'&&(
                <div className="rounded-xl p-3 text-xs font-bold text-red-300" style={{background:'rgba(239,68,68,0.12)'}}>
                  <div className="text-center mb-2">✕ Couldn't read scorecard — try again with a better photo</div>
                  <ul className="font-normal text-red-200/70 space-y-0.5">
                    <li>• Lay scorecard flat on a table</li>
                    <li>• Use bright, even lighting — no shadows</li>
                    <li>• Avoid glare and reflections</li>
                    <li>• Keep all 18 holes visible in frame</li>
                    <li>• Hold phone steady directly above card</li>
                  </ul>
                </div>
              )}
              {(scanStatus==='done'||scanStatus==='error')&&(
                <Btn color="ghost" sm onClick={()=>{setScanImg(null);setScanStatus('idle');setScanPct(0);setOcrWarning('');setRawOcrText('');setShowRawOcr(false);}} className="w-full">
                  Scan Another Photo
                </Btn>
              )}
            </div>
          )}
        </div>

        <Card className="p-5">
          <p className="text-xs text-white/40 mb-4">{editingCourseId ? 'Edit tee data below. Saving will instantly recalculate handicap strokes for all matches on this course.' : 'Review or enter course details manually. All preset courses are already available.'}</p>
          {manualCourse.source&&(
            <div className="rounded-xl p-2.5 text-xs font-bold text-amber-300 mb-4" style={{background:'rgba(245,158,11,0.12)'}}>
              ⚠ {sourceLabel(manualCourse.source)} — slope, rating, pars, yardages &amp; hole HDCP below are {sourceBlurb(manualCourse.source)}. Verify against the scorecard before saving: a wrong slope or swapped HDCP breaks every net score.
            </div>
          )}
          <div className="grid grid-cols-2 gap-3 mb-4">
            <Inp label="Course Name" value={manualCourse.name} onChange={v=>setManualCourse(c=>({...c,name:v}))} placeholder="e.g. Pebble Beach"/>
            <Inp label="Location" value={manualCourse.location} onChange={v=>setManualCourse(c=>({...c,location:v}))} placeholder="e.g. Pebble Beach, CA"/>
          </div>
          {manualCourse.tees.map((t,ti)=>(
            <div key={ti} className="mb-4 p-4 rounded-xl border border-blue-500/30" style={{background:'rgba(30,64,175,0.1)'}}>
              <div className="flex items-center justify-between mb-3">
                <span className="font-bebas font-bold text-blue-300">Tee {ti+1}: {t.name||'(unnamed)'}</span>
                {manualCourse.tees.length>1&&<button onClick={()=>setManualCourse(c=>({...c,tees:c.tees.filter((_,i)=>i!==ti)}))} className="text-xs text-red-400 font-semibold">Remove</button>}
              </div>
              {manualCourse.source&&(()=>{ 
                const missing: string[] = [];
                if (!t.slope) missing.push('slope');
                if (!t.rating) missing.push('rating');
                if (t.holes.some(h=>!h.rank)) missing.push('hole HDCP');
                if (t.holes.some(h=>!h.par)) missing.push('par');
                if (!missing.length) return null;
                return (
                  <div className="rounded-xl p-2.5 text-xs font-bold text-amber-300 mb-3" style={{background:'rgba(245,158,11,0.12)'}}>
                    ⚠ Missing handicap data — {missing.join(' + ')} not found. Enter manually below: handicaps can&apos;t be computed without them.
                  </div>
                );
              })()}
              <div className="grid grid-cols-4 gap-2 mb-2">
                {([['Color','name','text','Black'],['Slope (M)','slope','number','113'],['Rating (M)','rating','number','72.0'],['Par','par','number','72']] as const).map(([lbl,key,type,ph])=>(
                  <Inp key={key} label={lbl} type={type} value={(t as any)[key]} placeholder={ph}
                    onChange={v=>setManualCourse(c=>{const ts=[...c.tees];(ts[ti] as any)[key]=type==='number'?parseFloat(v)||0:v;return{...c,tees:ts};})}/>
                ))}
              </div>
              <div className="grid grid-cols-2 gap-2 mb-3">
                {([['Slope (W)','slopeW','number','113'],['Rating (W)','ratingW','number','72.0']] as const).map(([lbl,key,type,ph])=>(
                  <Inp key={key} label={lbl} type={type} value={(t as any)[key]??''} placeholder={ph+' (optional)'}
                    onChange={v=>setManualCourse(c=>{const ts=[...c.tees];(ts[ti] as any)[key]=v===''?undefined:parseFloat(v)||0;return{...c,tees:ts};})}/>
                ))}
              </div>
              <div className="overflow-x-auto rounded-xl border border-white/10">
                <table className="w-full text-xs">
                  <thead><tr className="bg-blue-900/60 text-blue-200">{['Hole','Par','Yards','HCP (M)','HCP (W)'].map(h=><th key={h} className="p-2 text-center font-bold">{h}</th>)}</tr></thead>
                  <tbody>{(t.holes??[]).map((h,hi)=>(
                    <tr key={hi} className={hi%2===0?'bg-white/3':'bg-white/5'}>
                      <td className="p-1.5 text-center font-bold text-white/60 border-r border-white/5">{h.h}</td>
                      {(['par','yards','rank'] as const).map(k=>(
                        <td key={k} className="p-1 border-r border-white/5 text-center">
                          <input type="number" value={h[k]||''} placeholder={String(k==='par'?4:k==='rank'?hi+1:0)}
                            onChange={e=>setManualCourse(c=>{const ts=[...c.tees];const hs=[...ts[ti].holes];hs[hi]={...hs[hi],[k]:parseInt(e.target.value)||0};ts[ti]={...ts[ti],holes:hs};return{...c,tees:ts};})}
                            className="w-12 px-1 py-1 rounded text-center text-white text-xs border border-white/10 outline-none" style={{background:'rgba(255,255,255,0.07)'}}/>
                        </td>
                      ))}
                      <td className="p-1 text-center">
                        <input type="number" value={h.rankW??''} placeholder={String(hi+1)}
                          onChange={e=>setManualCourse(c=>{const ts=[...c.tees];const hs=[...ts[ti].holes];hs[hi]={...hs[hi],rankW:parseInt(e.target.value)||undefined};ts[ti]={...ts[ti],holes:hs};return{...c,tees:ts};})}
                          className="w-12 px-1 py-1 rounded text-center text-white text-xs border border-white/10 outline-none" style={{background:'rgba(255,255,255,0.07)'}}/>
                      </td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              <div className="flex gap-4 mt-2 text-xs text-blue-300 font-bold">
                <span>Front: {(t.holes??[]).slice(0,9).reduce((s,h)=>s+(h.yards??0),0)}y · Par {(t.holes??[]).slice(0,9).reduce((s,h)=>s+(h.par??0),0)}</span>
                <span>Back: {(t.holes??[]).slice(9,18).reduce((s,h)=>s+(h.yards??0),0)}y · Par {(t.holes??[]).slice(9,18).reduce((s,h)=>s+(h.par??0),0)}</span>
              </div>
            </div>
          ))}
          <button onClick={()=>setManualCourse(c=>({...c,tees:[...c.tees,blankTee()]}))} className="flex items-center gap-1.5 text-sm text-teal-400 font-bold mb-5 hover:text-teal-300">
            <Plus className="w-4 h-4"/>Add tee box
          </button>
          <Btn color="gold" disabled={!manualCourse.name.trim()} onClick={()=>addCourse({...manualCourse, id: editingCourseId || 'm'+Date.now()})} className="w-full flex items-center justify-center gap-2 py-4">
            <Check className="w-5 h-5"/>
            <span className="font-bebas text-lg">{editingCourseId ? 'Save Changes & Recalculate' : 'Add Course to Tournament'}</span>
          </Btn>
        </Card>
      </div>
    </BG>
    );
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // TOURNAMENT SCHEDULE
  // ══════════════════════════════════════════════════════════════════════════════
  if (screen==='tournament') {
    if (!tData) {
      return <BG><TopBar title="Tournament"/><div className="p-4 text-white/50 text-center">Loading...</div></BG>;
    }
    const players=tData.players??[];
    
    // Team pool calculations
    const t1pool = (tData?.teams?.team1??[]).map(id=>players.find(p=>p.id===id)).filter(Boolean) as Player[];
    const t2pool = (tData?.teams?.team2??[]).map(id=>players.find(p=>p.id===id)).filter(Boolean) as Player[];

    // Tee options calculation
    const allTeeOpts = (tData.courses??[]).flatMap(c=>
      (c.tees??[]).map(t=>{
        const totalYards = (t.holes??[]).reduce((s,h)=>s+(h.yards??0),0);
        return {value:`${c.id}::${t.name}`,label:`${c.name} — ${t.name} (${t.slope}/${t.rating} · P${t.par} · ${totalYards.toLocaleString()}y)`};
      })
    );

    const MatchCard = ({m}:{m:Match}) => {
      if (!m) return null;
      const fmt=FORMATS[m.format];
      if (!fmt) return null;
      const result=getResult(m.id);
      const isSgl=fmt.ppp===1;
      const totalPts=calcMatchPts(m);
      const isExpanded=expandedMatches[m.id]??false;
      const matchTee=getTeeForMatch(m);
      const matchCourseName=(tData?.courses??[]).find(c=>c.id===(m.courseId??tData.activeCourseId))?.name??'';
      const pairings = m.pairings ?? {};
      const pairingHcps = m.pairingHcps ?? {};
      const usedIds=Object.values(pairings).filter(Array.isArray).flat().filter(Boolean);

      const setMatchCourseTee = async (val: string) => {
        const [cid,tid]=val.split('::');
        try {
          await updateTournament(d=>({...d,matches:(d.matches||[]).map(mx=>{
            if(mx.id!==m.id) return mx;
            const newTee=(tData?.courses??[]).find(c=>c.id===cid)?.tees.find(t=>t.name===tid)??null;
            const newHcps: Record<string,number>={};
            for(const [k,ids] of Object.entries(mx.pairings||{})){
              newHcps[k]=(ids?.length&&newTee)?pairingPlayingHcp(ids,mx.format,newTee,d.players):0;
            }
            return{...mx,courseId:cid,teeId:tid,pairingHcps:newHcps};
          })}));
        } catch (err) {
          console.error('Failed to update course/tee:', err);
          showToast('Error updating course. Please try again.', 'error');
        }
      };

      const setMatchPairing = async (pk: string, slot: number, playerId: string) => {
        try {
          await updateTournament(d=>({...d,matches:(d.matches||[]).map(mx=>{
            if(mx.id!==m.id) return mx;
            const newPairs={...mx.pairings};
            if(isSgl){newPairs[pk]=[playerId].filter(Boolean);}
            else{const arr=[...(newPairs[pk]??[])];arr[slot]=playerId||'';newPairs[pk]=arr.filter(Boolean);}
            const newHcps: Record<string,number>={};
            for(const [k,ids] of Object.entries(newPairs||{})){
              newHcps[k]=(ids?.length&&matchTee)?pairingPlayingHcp(ids,mx.format,matchTee,d.players):0;
            }
            return{...mx,pairings:newPairs,pairingHcps:newHcps};
          })}));
        } catch (err) {
          console.error('Failed to update pairing:', err);
          showToast('Error updating pairing. Please try again.', 'error');
        }
      };

      const playerOpts = (pool: Player[]) => [
        {value:'',label:'— TBD —'},
        ...pool.map(p=>({value:p.id,label:`${p.name} (HC ${matchTee?courseHcp(p.handicapIndex,matchTee.slope):p.handicapIndex})`}))
      ];

      const PairingPicker = ({pk,label,pool,isT1,oppPk}:{pk:string;label:string;pool:Player[];isT1:boolean;oppPk:string}) => (
        <div className={`p-3 rounded-xl ${isT1?'card-blue':'card-red'}`} style={{borderWidth:'2px'}}>
          <div className={`text-xs font-bold mb-2 tracking-wider ${isT1?'text-blue-300':'text-red-300'}`}>{label}</div>
          {isSgl?(
            <select value={m.pairings[pk]?.[0]??''} onChange={e=>setMatchPairing(pk,0,e.target.value)}
              className="w-full px-3 py-2 rounded-lg text-white text-sm border border-white/10 outline-none appearance-none" style={{background:'rgba(10,22,40,0.9)'}}>
              {playerOpts(pool).map(o=><option key={o.value} value={o.value} disabled={usedIds.includes(o.value)&&o.value!==m.pairings[pk]?.[0]}>{o.label}</option>)}
            </select>
          ):(
            <div className="space-y-1.5">
              {[0,1].map(slot=>(
                <select key={slot} value={m.pairings[pk]?.[slot]??''} onChange={e=>setMatchPairing(pk,slot,e.target.value)}
                  className="w-full px-3 py-2 rounded-lg text-white text-sm border border-white/10 outline-none appearance-none" style={{background:'rgba(10,22,40,0.9)'}}>
                  {playerOpts(pool).map(o=><option key={o.value} value={o.value} disabled={usedIds.includes(o.value)&&o.value!==m.pairings[pk]?.[slot]}>{o.label}</option>)}
                </select>
              ))}
            </div>
          )}
          {(m.pairingHcps[pk]??0)>0&&(
            <div className={`text-xs font-bold mt-1.5 ${isT1?'text-blue-300':'text-red-300'}`}>
              HC {m.pairingHcps[pk]}<span className="text-gray-500 font-normal ml-1">vs {m.pairingHcps[oppPk]??0} · diff {Math.abs((m.pairingHcps[pk]??0)-(m.pairingHcps[oppPk]??0))}</span>
            </div>
          )}
        </div>
      );

      const borderColor = m.completed ? 'border-emerald-500/50' : result ? 'border-yellow-500/40' : 'border-white/10';
      const bgStyle: React.CSSProperties = m.completed ? {background:'rgba(5,46,22,0.4)'} : result ? {background:'rgba(113,63,18,0.3)'} : {background:'rgba(255,255,255,0.05)'};

      return (
        <div className={`p-4 rounded-2xl border-2 ${borderColor}`} style={bgStyle}>
          <div className="flex items-start justify-between gap-3">
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap mb-1">
                <span className="font-bebas font-bold text-white">{fmt.name}</span>
                <Badge color={m.startHole===1?'blue':'purple'}>{m.startHole===1?'Front 9':'Back 9'}</Badge>
                <Badge color="gray">{m.holes}H</Badge>
                <Badge color="gold">{totalPts}pts</Badge>
                {m.completed&&<Badge color="green">✓ Done</Badge>}
              </div>
              {matchCourseName&&<div className="text-xs text-white/30 mb-1">{matchCourseName} · {matchTee?.name} Tees</div>}
              {result&&(
                <div className="text-sm font-bold">
                  <span className="text-blue-300">{tData?.teamNames?.team1??'Team 1'}: {result.teamPoints.team1}pt</span>
                  <span className="text-white/20 mx-2">|</span>
                  <span className="text-red-300">{tData?.teamNames?.team2??'Team 2'}: {result.teamPoints.team2}pt</span>
                </div>
              )}
            </div>
            <div className="flex gap-2 items-center flex-nowrap justify-end shrink-0">
              {role==='admin'&&!m.completed&&(
                <button onClick={()=>toggleExpanded(m.id)} className="text-white/40 hover:text-white text-xs font-bold border border-white/10 px-2.5 py-1.5 rounded-lg">
                  {isExpanded?'▲':'▼ Edit'}
                </button>
              )}
              {role==='admin'&&!m.completed&&(
                <Btn color="green" sm onClick={async()=>{
                  const init: Record<string,(number|null)[]>={};
                  Object.values(m.pairings??{}).filter(Array.isArray).flat().filter(Boolean).forEach(id=>{init[id]=Array(m.holes).fill(null);});
                  // Load any scores already entered by players so admin sees the
                  // current state immediately (same as the player "Enter Scores" path).
                  const saved=await loadMatchScores(m.id, m.holes);
                  const merged={...init,...saved};
                  const lastScored=Array.from({length:m.holes},(_,i)=>i).filter(i=>Object.values(merged).some(h=>h[i]!=null)).pop()??-1;
                  const resumeAt=lastScored===-1?1:Math.min(lastScored+2,m.holes);
                  setLocalScores(merged);setActiveMatchId(m.id);setCurrentHole(resumeAt);setScreen('scoring');
                }}>▶ Play</Btn>
              )}
              {role==='viewer'&&(
                <Btn color="ghost" sm onClick={async()=>{
                  const saved=await loadMatchScores(m.id, m.holes);
                  const init: Record<string,(number|null)[]>={};
                  Object.values(m.pairings??{}).filter(Array.isArray).flat().filter(Boolean).forEach(id=>{init[id]=Array(m.holes).fill(null);});
                  const merged={...init,...saved};
                  const lastScored=Array.from({length:m.holes},(_,i)=>i).filter(i=>Object.values(merged).some(h=>h[i]!=null)).pop()??-1;
                  const resumeAt=lastScored===-1?1:Math.min(lastScored+2,m.holes);
                  setLocalScores(merged);
                  setActiveMatchId(m.id);setCurrentHole(resumeAt);setScreen('scoring');
                }}>👁 Watch</Btn>
              )}
              {role==='player'&&!m.completed&&(
                <Btn color="blue" sm onClick={async()=>{
                  setEnteringScores(true);
                  try {
                    const saved=await loadMatchScores(m.id, m.holes);
                    const backup=loadScoreBackup(tournId,m.id);
                    const init: Record<string,(number|null)[]>={};
                    Object.values(m.pairings??{}).filter(Array.isArray).flat().filter(Boolean).forEach(id=>{init[id]=Array(m.holes).fill(null);});
                    // Merge: Firebase is authoritative. The backup (localStorage)
                    // only fills holes that Firebase does NOT have — i.e. scores
                    // entered on this device whose Firebase write was still in-flight
                    // when the app was suspended/killed.
                    // Backup NEVER overrides a non-null Firebase value so admin edits
                    // and concurrent device entries are always preserved.
                    const merged:{[id:string]:(number|null)[]}={...init,...saved};
                    for(const[pid,holes]of Object.entries(backup)){if(!merged[pid])merged[pid]=Array(m.holes).fill(null);holes.forEach((v,i)=>{if(v!==null&&merged[pid][i]===null)merged[pid][i]=v;});}
                    const lastScored=Array.from({length:m.holes},(_,i)=>i).filter(i=>Object.values(merged).some(h=>h[i]!=null)).pop()??-1;
                    const resumeAt=lastScored===-1?1:Math.min(lastScored+2,m.holes);
                    setLocalScores(merged);
                    setActiveMatchId(m.id);setCurrentHole(resumeAt);setScreen('scoring');
                  } finally {
                    setEnteringScores(false);
                  }
                }} loading={enteringScores} disabled={enteringScores}>Enter Scores</Btn>
              )}
              {role==='admin'&&<button onClick={async()=>{
                if (!confirm(`Delete this ${FORMATS[m.format]?.name} match? This cannot be undone.`)) return;
                try {
                  await updateTournament(d=>({...d,matches:(d.matches||[]).filter(x=>x.id!==m.id)}));
                } catch (err) {
                  console.error('Failed to delete match:', err);
                  showToast('Error deleting match. Please try again.', 'error');
                }
              }} className="p-1.5 text-gray-400 hover:text-red-600"><Trash2 className="w-4 h-4"/></button>}
              {m.completed&&<Btn color="ghost" sm onClick={()=>setViewingMatchId(m.id)}>📋 Card</Btn>}
              {m.completed&&role==='admin'&&(
                <Btn color="ghost" sm onClick={async()=>{
                  const saved=await loadMatchScores(m.id, m.holes);
                  const backup=loadScoreBackup(tournId,m.id);
                  const init: Record<string,(number|null)[]>={};
                  Object.values(m.pairings??{}).filter(Array.isArray).flat().filter(Boolean).forEach(id=>{init[id]=Array(m.holes).fill(null);});
                  const merged:{[id:string]:(number|null)[]}={...init,...saved};
                  // Same Firebase-first merge: backup only fills holes Firebase lacks.
                  for(const[pid,holes]of Object.entries(backup)){if(!merged[pid])merged[pid]=Array(m.holes).fill(null);holes.forEach((v,i)=>{if(v!==null&&merged[pid][i]===null)merged[pid][i]=v;});}
                  setLocalScores(merged);
                  setActiveMatchId(m.id);setCurrentHole(1);setEditingScores(true);setScreen('scoring');
                }}>✏️</Btn>
              )}
            </div>
          </div>

          {isExpanded&&role==='admin'&&(
            <div className="mt-4 space-y-3 border-t border-white/10 pt-4">
              <Sel label="Course & Tee for this match" value={`${m.courseId??tData.activeCourseId}::${m.teeId??tData.activeTeeId}`}
                onChange={setMatchCourseTee} options={allTeeOpts}/>
              {isSgl ? (
                <div>
                  <div className="text-xs font-bold text-gray-600 mb-2 tracking-wider uppercase">
                    {fmt.numMatchups === 1 ? '1v1 Match Play (1pt)' : `${fmt.numMatchups} Individual Matchups (1pt each)`}
                  </div>
                  <div className="grid grid-cols-1 gap-2">
                    {getMatchupPairs(m.format).map(([a,b],i)=>(
                      <div key={i} className="p-3 rounded-xl border border-white/10" style={{background:'rgba(255,255,255,0.04)'}}>
                        {fmt.numMatchups > 1 && <div className="text-xs font-bold text-white/40 mb-2">Match {i+1}</div>}
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <div className="text-xs text-blue-300 font-bold mb-1">{tData?.teamNames?.team1??'Team 1'}</div>
                            <select value={m.pairings[a]?.[0]??''} onChange={e=>setMatchPairing(a,0,e.target.value)}
                              className="w-full px-2 py-2 rounded-lg text-white text-xs border border-white/10 outline-none appearance-none" style={{background:'rgba(10,22,40,0.9)'}}>
                              {playerOpts(t1pool).map(o=><option key={o.value} value={o.value} disabled={usedIds.includes(o.value)&&o.value!==m.pairings[a]?.[0]}>{o.label}</option>)}
                            </select>
                          </div>
                          <div>
                            <div className="text-xs text-red-300 font-bold mb-1">{tData?.teamNames?.team2??'Team 2'}</div>
                            <select value={m.pairings[b]?.[0]??''} onChange={e=>setMatchPairing(b,0,e.target.value)}
                              className="w-full px-2 py-2 rounded-lg text-white text-xs border border-white/10 outline-none appearance-none" style={{background:'rgba(10,22,40,0.9)'}}>
                              {playerOpts(t2pool).map(o=><option key={o.value} value={o.value} disabled={usedIds.includes(o.value)&&o.value!==m.pairings[b]?.[0]}>{o.label}</option>)}
                            </select>
                          </div>
                        </div>
                        {((m.pairingHcps?.[a]??0)||(m.pairingHcps?.[b]??0))&&(
                          <div className="text-xs text-white/30 mt-1 text-center">HC {m.pairingHcps[a]??0} vs {m.pairingHcps[b]??0}</div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  {/* Pairing 1 */}
                  <div className="p-3 rounded-xl border border-white/10" style={{background:'rgba(255,255,255,0.04)'}}>
                    <div className="text-xs font-bold text-white/40 mb-2">Pairing 1</div>
                    <div className="grid grid-cols-2 gap-2">
                      <PairingPicker pk="t1p1" label={tData?.teamNames?.team1??'Team 1'} pool={t1pool} isT1 oppPk="t2p1"/>
                      <PairingPicker pk="t2p1" label={tData?.teamNames?.team2??'Team 2'} pool={t2pool} isT1={false} oppPk="t1p1"/>
                    </div>
                  </div>
                  {/* Pairing 2 */}
                  <div className="p-3 rounded-xl border border-white/10" style={{background:'rgba(255,255,255,0.04)'}}>
                    <div className="text-xs font-bold text-white/40 mb-2">Pairing 2</div>
                    <div className="grid grid-cols-2 gap-2">
                      <PairingPicker pk="t1p2" label={tData?.teamNames?.team1??'Team 1'} pool={t1pool} isT1 oppPk="t2p2"/>
                      <PairingPicker pk="t2p2" label={tData?.teamNames?.team2??'Team 2'} pool={t2pool} isT1={false} oppPk="t1p2"/>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      );
    };

    const AddMatchForm = () => {
      const defaultCourse = (tData?.courses??[])[0];
      const defaultTee = defaultCourse?.tees?.[0];
      const [f,setF] = useState({
        format:'bestball', startHole:1, holes:9,
        courseId: tData.activeCourseId??defaultCourse?.id??'',
        teeId:    tData.activeTeeId??defaultTee?.name??'',
      });
      const fmt = FORMATS[f.format];
      const pts = fmt.pointsPerMatchup * fmt.numMatchups * (f.holes===18?2:1);
      return (
        <div className="p-4 rounded-2xl card-dark-accent">
          <div className="font-bebas font-bold text-[#C9A227] mb-3 text-lg">New Match</div>
          <div className="grid grid-cols-3 gap-3 mb-3">
            <Sel label="Format" value={f.format} onChange={v=>setF(x=>({...x,format:v}))}
              options={Object.entries(FORMATS).map(([k,v])=>({value:k,label:v.name}))}/>
            <Sel label="Starting Hole" value={f.startHole} onChange={v=>setF(x=>({...x,startHole:parseInt(v)}))}
              options={[{value:1,label:'Front 9 (1–9)'},{value:10,label:'Back 9 (10–18)'}]}/>
            <Sel label="Holes" value={f.holes} onChange={v=>setF(x=>({...x,holes:parseInt(v)}))}
              options={fmt.holesOpts.map(h=>({value:h,label:`${h} holes`}))}/>
          </div>
          <Sel label="Course & Tee" value={`${f.courseId}::${f.teeId}`}
            onChange={v=>{const[cid,tid]=v.split('::');setF(x=>({...x,courseId:cid,teeId:tid}));}}
            options={allTeeOpts} className="mb-3"/>
          <div className="text-sm font-bold text-[#C9A227]/80 mb-3">
            {fmt.perHole ? '0.5 pts — winner of most holes' : `${pts} pts available`}
          </div>
          <div className="flex gap-2">
            <Btn color="gold" onClick={async()=>{
              setMatchLoading(true);
              try {
                const {pairings,pairingHcps} = getEmptyPairings(f.format);
                const m: Match={
                  id:'m'+Date.now(),format:f.format,startHole:f.startHole,holes:f.holes,
                  pairings,pairingHcps,completed:false,courseId:f.courseId,teeId:f.teeId,
                };
                // FIX: Handle Firebase converting empty arrays to null
                await updateTournament(d=>({...d,matches:[...(d.matches||[]),m]}));
                setShowMatchBuilder(false);
              } catch (err) {
                console.error('Failed to add match:', err);
                showToast('Error adding match. Please try again.', 'error');
              } finally {
                setMatchLoading(false);
              }
            }} loading={matchLoading} disabled={matchLoading}>Add Match</Btn>
            <Btn color="ghost" onClick={()=>setShowMatchBuilder(false)} disabled={matchLoading}>Cancel</Btn>
          </div>
        </div>
      );
    };

    return (
      <BG>
        <TopBar/>
        <div className="max-w-2xl mx-auto p-4 space-y-4 pb-8 safe-bottom">
          {/* Scoreboard */}
          <div className="grid grid-cols-3 gap-3">
            <Card blue className="p-4 text-center">
              <div className="font-bebas font-bold text-white text-5xl leading-none">{t1pts}</div>
              <div className="font-bold text-white text-sm mt-1 truncate">{tData?.teamNames?.team1??'Team 1'}</div>
              {possiblePts>0&&<div className="text-xs text-white/60 mt-1">{Math.max(0,toWin-t1pts).toFixed(1)} to win</div>}
            </Card>
            <Card className="p-4 text-center flex flex-col justify-center">
              <div className="text-white/30 text-xs font-bold tracking-widest uppercase mb-1">Total</div>
              <div className="font-bebas font-bold text-white text-2xl">{possiblePts}</div>
              <div className="text-xs text-[#C9A227]/70">Win at {toWin.toFixed(1)}</div>
            </Card>
            <div className="p-4 rounded-2xl text-center card-red">
              <div className="font-bebas font-bold text-red-300 text-5xl leading-none">{t2pts}</div>
              <div className="font-bold text-red-200 text-sm mt-1 truncate">{tData?.teamNames?.team2??'Team 2'}</div>
              {possiblePts>0&&<div className="text-xs text-white/30 mt-1">{Math.max(0,toWin-t2pts).toFixed(1)} to win</div>}
            </div>
          </div>

          {/* Matches */}
          <Card className="p-4">
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-bebas font-bold text-white text-xl">Match Schedule</h2>
              <div className="flex items-center gap-2">
                <button 
                  onClick={()=>setScreen('glossary')}
                  className="px-2.5 py-1.5 rounded-lg text-xs text-white/60 hover:text-white hover:bg-white/5 transition-all flex items-center gap-1.5"
                  title="Game Format Guide"
                >
                  <BookOpen className="w-3.5 h-3.5"/>
                  <span className="hidden sm:inline">Guide</span>
                </button>
                {role==='admin'&&<Btn color="green" sm onClick={()=>setShowMatchBuilder(true)} disabled={showMatchBuilder}><span className="flex items-center gap-1"><Plus className="w-3 h-3"/>Add Match</span></Btn>}
              </div>
            </div>
            {showMatchBuilder&&role==='admin'&&<div className="mb-4"><AddMatchForm/></div>}
            {!tData.matches?.length&&!showMatchBuilder&&(
              <div className="text-center text-white/30 py-12">
                <Flag className="w-10 h-10 mx-auto mb-3 text-white/20"/>
                <div>{role==='admin'?'No matches yet — add one above':'No matches scheduled yet'}</div>
              </div>
            )}
            <div className="space-y-3">{(tData.matches??[]).filter(m=>m?.id).map(m=><MatchCard key={m.id} m={m}/>)}</div>
          </Card>

          {/* Scorecard Modal */}
          {viewingMatchId&&(()=>{
            const vm=getMatch(viewingMatchId);
            if(!vm) return null;
            const vfmt=FORMATS[vm.format];
            const vtee=getTeeForMatch(vm);
            const vresult=getResult(viewingMatchId);
            const vplayers=tData.players??[];
            const ScorecardModal = () => {
              const [vscores,setVscores] = useState<Record<string,(number|null)[]>>({});
              useEffect(()=>{loadMatchScores(viewingMatchId, vm.holes).then(setVscores);},[]);
              const allIds = Object.values(vm.pairings||{}).filter(Array.isArray).flat().filter(Boolean);
              return (
                <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4" style={{background:'rgba(0,0,0,0.85)'}} onClick={()=>setViewingMatchId(null)}>
                  <div className="w-full sm:max-w-4xl rounded-t-3xl sm:rounded-2xl shadow-2xl max-h-[92vh] overflow-y-auto" style={{background:'#0D1B2A',border:'1px solid rgba(255,255,255,0.1)',paddingBottom:'env(safe-area-inset-bottom)'}} onClick={e=>e.stopPropagation()}>
                    <div className="p-4 border-b border-white/10 sticky top-0 flex items-center justify-between" style={{background:'#0D1B2A'}}>
                      <div>
                        <div className="font-bebas font-bold text-white text-lg">{vfmt.name} · {vm.startHole===1?'Front':'Back'} 9</div>
                        <div className="text-xs text-white/30">{(tData?.courses??[]).find(c=>c.id===(vm.courseId??tData.activeCourseId))?.name} · {vtee?.name} Tees</div>
                      </div>
                      <button onClick={()=>setViewingMatchId(null)} className="text-white/40 hover:text-white text-2xl leading-none">✕</button>
                    </div>
                    {vresult&&(
                      <div className="px-4 py-3 border-b border-white/10 flex gap-8 justify-center text-center">
                        <div><div className="font-bebas font-bold text-3xl text-blue-300">{vresult.teamPoints.team1}</div><div className="text-xs text-blue-300/60">{tData?.teamNames?.team1??'Team 1'}</div></div>
                        <div className="text-white/20 text-3xl self-center">/</div>
                        <div><div className="font-bebas font-bold text-3xl text-red-300">{vresult.teamPoints.team2}</div><div className="text-xs text-red-300/60">{tData?.teamNames?.team2??'Team 2'}</div></div>
                      </div>
                    )}
                    <div className="p-4 overflow-x-auto">
                      <table className="w-full text-xs border-collapse">
                        <thead>
                          <tr style={{background:'rgba(201,162,39,0.2)'}}>
                            <th className="p-2 text-left text-yellow-300 font-bold sticky left-0" style={{background:'rgba(13,27,42,0.95)'}}>Player</th>
                            {Array.from({length:vm.holes},(_,i)=>i+1).map(h=>{
                              const ah=h+(vm.startHole-1);
                              const hd=vtee?.holes.find(x=>x.h===ah);
                              return <th key={h} className="p-1.5 text-center text-yellow-300/70 min-w-[2.5rem]"><div>{ah}</div>{hd&&<div className="text-white/30 font-normal">P{hd.par}</div>}</th>;
                            })}
                            <th className="p-2 text-center text-yellow-300">Tot</th>
                          </tr>
                        </thead>
                        <tbody>
                          {allIds.map((id,ri)=>{
                            const p=vplayers.find(x=>x.id===id);
                            const isT1=(tData?.teams?.team1??[]).includes(id);
                            const scores=vscores[id]??[];
                            const total=scores.filter((v): v is number=>v!=null).reduce((a,b)=>a+b,0);
                            return (
                              <tr key={id} className="border-b border-white/5" style={{background:ri%2===0?'rgba(255,255,255,0.03)':'rgba(255,255,255,0.01)'}}>
                                <td className={`p-2 font-bold sticky left-0 truncate max-w-[120px] ${isT1?'text-blue-300':'text-red-300'}`} style={{background:ri%2===0?'rgba(13,27,42,0.97)':'rgba(13,27,42,0.95)'}}>{p?.name??id}</td>
                                {Array.from({length:vm.holes},(_,i)=>i+1).map(h=>{
                                  const sc=scores[h-1];
                                  const ah=h+(vm.startHole-1);
                                  const hd=vtee?.holes.find(x=>x.h===ah);
                                  const par=hd?.par??4;
                                  const diff=sc!=null?sc-par:null;
                                  const color=diff==null?'text-white/20':diff<=-2?'text-yellow-400 font-black':diff===-1?'text-red-400 font-bold':diff===0?'text-white/70':diff===1?'text-blue-400':'text-blue-300 font-bold';
                                  return <td key={h} className={`p-1 text-center ${color}`}>{sc??'—'}</td>;
                                })}
                                <td className="p-2 text-center font-black text-white">{total||'—'}</td>
                              </tr>
                            );
                          })}
                          <tr style={{background:'rgba(5,46,22,0.5)'}}>
                            <td className="p-2 font-bold text-emerald-300 sticky left-0" style={{background:'rgba(5,46,22,0.9)'}}>Par</td>
                            {Array.from({length:vm.holes},(_,i)=>i+1).map(h=>{
                              const ah=h+(vm.startHole-1);
                              const hd=vtee?.holes.find(x=>x.h===ah);
                              return <td key={h} className="p-1 text-center text-emerald-300/70">{hd?.par??'—'}</td>;
                            })}
                            <td className="p-2 text-center text-emerald-300 font-bold">{vtee?Array.from({length:vm.holes},(_,i)=>i+1).reduce((s,h)=>{const ah=h+(vm.startHole-1);return s+(vtee.holes.find(x=>x.h===ah)?.par??0);},0):'—'}</td>
                          </tr>
                        </tbody>
                      </table>
                      {/* Hole results */}
                      <div className="mt-4">
                        <div className="text-xs font-bold text-white/40 mb-2 tracking-wider uppercase">Hole Results</div>
                        <div className="flex flex-wrap gap-1.5">
                          {Array.from({length:vm.holes},(_,i)=>i+1).map(h=>{
                            const res=calcHoleResults(vm,h,vscores,vtee);
                            const wins={t1:0,t2:0};
                            res?.matchupResults?.forEach(r=>{if(r.winner==='t1p')wins.t1++;else if(r.winner==='t2p')wins.t2++;});
                            const ah=h+(vm.startHole-1);
                            const bg=wins.t1>wins.t2?'bg-blue-600 text-white':wins.t2>wins.t1?'bg-red-600 text-white':'bg-white/10 text-white/40';
                            return (
                              <div key={h} className={`w-12 h-12 rounded-xl flex flex-col items-center justify-center text-xs font-bold ${bg}`}>
                                <div className="text-base font-bebas font-bold">{ah}</div>
                                <div className="text-xs opacity-75">{wins.t1>wins.t2?(tData?.teamNames?.team1??'Team 1').slice(0,1):wins.t2>wins.t1?(tData?.teamNames?.team2??'Team 2').slice(0,1):'—'}</div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              );
            };
            return <ScorecardModal key={viewingMatchId}/>;
          })()}
        </div>
      </BG>
    );
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // SCORING SCREEN
  // ══════════════════════════════════════════════════════════════════════════════
  if (screen==='scoring') {
    if (!tData) {
      return <BG><TopBar title="Scoring"/><div className="p-4 text-white/50 text-center">Loading...</div></BG>;
    }
    const m=getMatch(activeMatchId);
    if (!m) {
      return (
        <BG><div className="flex items-center justify-center min-h-[100dvh] p-8 text-center">
          <div><div className="text-white/40 text-lg mb-4">Match not found.</div>
          <Btn color="gold" onClick={()=>setScreen('tournament')}>Back to Schedule</Btn></div>
        </div></BG>
      );
    }
    const matchTee=getTeeForMatch(m);
    const players=tData.players??[];
    const actualHoleNum=currentHole+(m.startHole-1);
    const hd=matchTee?.holes.find(h=>h.h===actualHoleNum);
    const rank=hd?.rank??currentHole;
    
    // Calculate global skin winner for this hole (across all matches)
    const allMatches = tData.matches ?? [];
    const combinedAllScores = { ...allMatchScores, [activeMatchId!]: localScores };
    
    // Use global skins for match status
    const ms=calcMatchStatus(m, localScores, matchTee, allMatches, combinedAllScores, getTeeForMatch);
    const holeRes=calcHoleResults(m,currentHole,localScores,matchTee);
    const fmt=FORMATS[m.format];
    const isSgl = fmt.ppp===1;
    const matchPairs = getMatchupPairs(m.format);
    const globalSkinWinner = calcGlobalSkinsForHole(actualHoleNum, [m], combinedAllScores, getTeeForMatch, players);

    // ── Running round stats (net vs par through holes with scores entered) ──────
    const allScoringIds = Object.values(m.pairings??{}).filter(Array.isArray).flat().filter(Boolean) as string[];
    const runningNetVsPar: Record<string,number> = {};
    allScoringIds.forEach(id=>{runningNetVsPar[id]=0;});
    let runningHolesCount = 0;
    for (let h=1; h<=m.holes; h++) {
      const ah2=h+(m.startHole-1);
      const hd2=matchTee?.holes.find(x=>x.h===ah2);
      if (!hd2) continue;
      const rank2=hd2.rank;
      const hasScore=allScoringIds.some(id=>localScores[id]?.[h-1]!=null);
      if (!hasScore) continue;
      runningHolesCount=h;
      for (const pk2 of Object.keys(m.pairings??{})) {
        const pIds2=((m.pairings??{})[pk2]??[]).filter(Boolean) as string[];
        if (!pIds2.length) continue;
        if (m.format==='bestball') {
          const oppPk2=pk2.startsWith('t1')?pk2.replace('t1','t2'):pk2.replace('t2','t1');
          const pSt2=matchTee?bestBallStrokes(m,pk2,oppPk2,rank2,matchTee,players):{};
          for (const id of pIds2){const sc=localScores[id]?.[h-1];if(sc==null)continue;runningNetVsPar[id]=(runningNetVsPar[id]??0)+(sc-(pSt2[id]??0))-hd2.par;}
        } else if (m.format==='singles'||m.format==='singles1v1') {
          const oppPk2=pk2.startsWith('t1')?pk2.replace('t1','t2'):pk2.replace('t2','t1');
          const{t1:st1,t2:st2}=matchplayStrokes(m.pairingHcps[pk2]??0,m.pairingHcps[oppPk2]??0,rank2);
          const myStrk2=pk2.startsWith('t1')?st1:st2;
          for (const id of pIds2){const sc=localScores[id]?.[h-1];if(sc==null)continue;runningNetVsPar[id]=(runningNetVsPar[id]??0)+(sc-myStrk2)-hd2.par;}
        } else {
          let matchStrk2=0;
          if (['scramble','greensomes','alternateshot'].includes(m.format)){
            const oppPk2=pk2.startsWith('t1')?pk2.replace('t1','t2'):pk2.replace('t2','t1');
            const{t1:st1,t2:st2}=matchplayStrokes(m.pairingHcps[pk2]??0,m.pairingHcps[oppPk2]??0,rank2);
            matchStrk2=pk2.startsWith('t1')?st1:st2;
          } else {
            matchStrk2=skinsStrokes(m.pairingHcps,rank2)[pk2]??0;
          }
          const teamRaw=localScores[pIds2[0]]?.[h-1];
          if (teamRaw==null) continue;
          const netDiff=(teamRaw-matchStrk2)-hd2.par;
          for (const id of pIds2){runningNetVsPar[id]=(runningNetVsPar[id]??0)+netDiff;}
        }
      }
    }

    const PairEntry = ({pk}:{pk:string}) => {
      const ids=(m.pairings[pk]??[]).filter(Boolean);
      const isT1=pk.startsWith('t1');
      const oppPk = pk.startsWith('t1') ? pk.replace('t1','t2') : pk.replace('t2','t1');
      // Per-match minimum: ★ only appears for pairings that get strokes
      // relative to the lowest HC in THIS match, consistent with the award.
      const skinSt=skinsStrokes(m.pairingHcps,rank);
      const myHcp = m.pairingHcps?.[pk] ?? 0;
      const oppHcp = m.pairingHcps?.[oppPk] ?? 0;
      const myStrokes = matchplayStrokes(myHcp, oppHcp, rank).t1;
      const isScramble=['scramble','alternateshot','modifiedscramble','greensomes'].includes(m.format);
      const isBestBall = m.format === 'bestball';
      
      // For Best Ball: calculate individual player strokes WITHIN this pairing
      // Each pairing is independent - strokes calculated relative to lowest in THAT pairing only
      const playerStrokes = isBestBall && matchTee ? bestBallStrokes(m, pk, oppPk, rank, matchTee, players) : {};
      
      const names=ids.map(id=>players.find(p=>p.id===id)?.name||'?');
      const raw=ids.map(id=>localScores[id]?.[currentHole-1]).filter((v):v is number=>v!=null);
      const teamScore=raw.length?(isScramble?raw[0]:Math.min(...raw)):null;

      if (!ids.length) return (
        <div className={`p-4 rounded-2xl border-2 mb-3 ${isT1?'border-blue-500/30':'border-red-500/30'}`}
          style={{background:isT1?'rgba(30,64,175,0.1)':'rgba(185,28,28,0.1)'}}>
          <div className={`text-sm font-bold ${isT1?'text-blue-400':'text-red-400'}`}>{pk==='t1p1'||pk==='t2p1'?'Pairing 1':'Pairing 2'} — TBD</div>
        </div>
      );

      return (
        <div className={`p-4 rounded-2xl border-2 mb-3 ${isT1?'border-blue-500/40':'border-red-500/40'}`}
          style={{background:isT1?'rgba(30,64,175,0.15)':'rgba(185,28,28,0.15)'}}>
          <div className="flex items-start justify-between gap-3 mb-3">
            <div className="flex-1 min-w-0">
              {isBestBall ? (
                // Best Ball: Show individual player names with their strokes
                <div className={`font-bebas font-bold text-lg leading-tight ${isT1?'text-blue-200':'text-red-200'}`}>
                  {ids.map((id, idx) => {
                    const p = players.find(x => x.id === id);
                    const hasStroke = playerStrokes[id] > 0;
                    return (
                      <span key={id} className="inline-block">
                        <span className="truncate max-w-[140px] inline-block align-bottom">{p?.name || '?'}</span>
                        {hasStroke && <span className="text-yellow-400 ml-1 text-sm">★</span>}
                        {idx < ids.length - 1 && <span className="text-white/40 mx-1">&</span>}
                      </span>
                    );
                  })}
                </div>
              ) : (
                // Other formats: Show team name with team strokes
                // Modified Scramble: all 4 pairings compete together, strokes = skinSt (relative to min)
                // Other scramble/alt: head-to-head matchplay strokes
                <div className={`font-bebas font-bold text-lg leading-tight break-words ${isT1?'text-blue-200':'text-red-200'}`}>
                  {names.join(' & ')}
                  {m.format==='modifiedscramble'
                    // Modified scramble: match & skin both use global-game relative formula — single indicator
                    ? skinSt[pk]>0&&<span className="text-yellow-400 ml-2 text-sm whitespace-nowrap">{'★'.repeat(skinSt[pk])} stroke{skinSt[pk]>1?'s':''} this hole</span>
                    : <>
                        {/* Match stroke: head-to-head relative (scramble / greensomes / singles etc.) */}
                        {!fmt.perHole&&myStrokes>0&&<span className="text-yellow-400 ml-2 text-sm whitespace-nowrap">{'★'.repeat(myStrokes)} match stroke{myStrokes>1?'s':''}</span>}
                        {/* Skin stroke: global-game relative — shown for all formats */}
                        {skinSt[pk]>0&&<span className="text-yellow-400 ml-2 text-sm whitespace-nowrap">{'★'.repeat(skinSt[pk])} skin stroke{skinSt[pk]>1?'s':''}</span>}
                      </>
                  }
                </div>
              )}
              <div className="text-xs text-white/30 mt-1">
                {isBestBall ? (
                  // Best Ball: Show individual handicaps
                  <span className="flex flex-wrap gap-x-2 gap-y-0.5">
                    {ids.map((id, idx) => {
                      const p = players.find(x => x.id === id);
                      const ch = matchTee ? courseHcp(p?.handicapIndex ?? 0, matchTee.slope) : 0;
                      const hcp90 = Math.round(ch * 0.9);
                      return (
                        <span key={id} className="whitespace-nowrap">
                          HC {hcp90} (90%){idx < ids.length - 1 && <span className="ml-1">·</span>}
                        </span>
                      );
                    })}
                    <span className="whitespace-nowrap text-white/20">Rank {rank}</span>
                  </span>
                ) : (
                  <span className="block">
                    <span className="whitespace-nowrap">HC {m.pairingHcps[pk]??0}</span>
                    {m.format==='modifiedscramble'
                      ? <span className="whitespace-nowrap"> vs all 4 · Rank {rank}</span>
                      : !fmt.perHole&&<span className="whitespace-nowrap"> vs {m.pairingHcps[oppPk]??0} · Rank {rank}</span>
                    }
                  </span>
                )}
              </div>
            </div>
            {teamScore!=null&&(
              <div className={`font-bebas font-black text-4xl flex-shrink-0 ${isT1?'text-blue-200':'text-red-200'}`}>{teamScore}</div>
            )}
          </div>
          {isScramble?(
            <div>
              <div className="flex items-center justify-between mb-2">
                <div className="text-xs text-white/30 font-bold tracking-wider uppercase">Team Score</div>
                {teamScore!=null&&role!=='viewer'&&(
                  <button onClick={()=>ids.forEach(id=>setScore(id,currentHole,null))}
                    className="text-xs text-white/30 hover:text-red-400 font-bold px-2 py-1 rounded-lg border border-white/10 hover:border-red-400/40 transition-all min-h-[36px]">
                    Clear
                  </button>
                )}
              </div>
              {role==='viewer' ? (
                <div className="text-center py-3 text-2xl font-bebas font-bold text-white/60">
                  {teamScore!=null ? teamScore : '—'}
                </div>
              ) : (
              <div className={`grid gap-2 ${isLandscape?'grid-cols-6':'grid-cols-5'}`}>
                {(()=>{
                  const par=hd?.par??4;
                  const maxSt=Math.max(myStrokes,skinSt[pk]??0);
                  const maxScore=2*par+maxSt;
                  return Array.from({length:maxScore},(_,i)=>i+1).map(n=>{
                  const diff = n - par;
                  const relColor = diff <= -2 ? 'text-yellow-400' : diff === -1 ? 'text-red-300' : diff === 0 ? 'text-white' : diff === 1 ? 'text-blue-300' : 'text-blue-200';
                  return (
                    <button key={n} onClick={()=>ids.forEach(id=>setScore(id,currentHole,n))}
                      className={`score-btn rounded-xl font-bebas font-bold text-lg border-2 transition-all ${teamScore===n?'border-yellow-400 scale-105':'border-white/10'} ${relColor}`}
                      style={{background:teamScore===n?'rgba(201,162,39,0.3)':'rgba(255,255,255,0.07)'}}>
                      {n}
                    </button>
                  );
                  });
                })()}
              </div>
              )}
            </div>
          ):(
            <div className="space-y-3">
              {ids.map(id=>{
                const p=players.find(x=>x.id===id);
                const sc=localScores[id]?.[currentHole-1]??null;
                const hasStroke = isBestBall && playerStrokes[id] > 0;

                // Per-player skins stroke: per-match minimum (only players in this match), no carryover.
                let playerSkinStrokes = skinSt[pk] ?? 0;
                if (isBestBall && matchTee) {
                  // For bestball, pairingHcps are combined-pair values; compute per-individual instead.
                  // Minimum = lowest individual HC among all players in THIS match.
                  const matchPlayerIds = Object.values(m.pairings||{}).flat().filter(Boolean) as string[];
                  const matchMin = Math.min(...matchPlayerIds.map(pid => {
                    const pl2 = players.find(x => x.id === pid);
                    return pl2 ? courseHcp(pl2.handicapIndex ?? 0, matchTee.slope) : Infinity;
                  }).filter(v => v < Infinity));
                  const myHcp = courseHcp(p?.handicapIndex ?? 0, matchTee.slope);
                  const diff = myHcp - matchMin;
                  if (diff > 0) {
                    const base = Math.floor(diff / 18);
                    const extra = (diff % 18 > 0 && rank <= (diff % 18)) ? 1 : 0;
                    playerSkinStrokes = base + extra;
                  }
                }

                return (
                  <div key={id}>
                    <div className="text-xs text-white/40 mb-2 font-bold tracking-wider flex items-center gap-2 flex-wrap">
                      <span className="truncate">{p?.name?.toUpperCase()}</span>
                      {hasStroke && <span className="text-yellow-400 whitespace-nowrap">★ stroke on this hole</span>}
                      <span className={`whitespace-nowrap ${playerSkinStrokes > 0 ? 'text-yellow-300' : 'text-white/20'}`}>
                        🏆 {playerSkinStrokes > 0 ? `Skin hdcp −${playerSkinStrokes}` : 'No skin stroke'}
                      </span>
                      {sc !== null && role!=='viewer' && (
                        <button onClick={()=>setScore(id,currentHole,null)}
                          className="ml-auto text-xs text-white/25 hover:text-red-400 font-bold px-2 py-0.5 rounded-lg border border-white/10 hover:border-red-400/40 transition-all min-h-[28px]">
                          Clear
                        </button>
                      )}
                    </div>
                    {role==='viewer' ? (
                      <div className="text-center py-3 text-2xl font-bebas font-bold text-white/60">
                        {sc!=null ? sc : '—'}
                      </div>
                    ) : (
                    <div className={`grid gap-2 ${isLandscape?'grid-cols-6':'grid-cols-5'}`}>
                      {(()=>{
                        const par=hd?.par??4;
                        const maxSt=Math.max(playerStrokes[id]??0,playerSkinStrokes);
                        const maxScore=2*par+maxSt;
                        return Array.from({length:maxScore},(_,i)=>i+1).map(n=>{
                        const diff = n - par;
                        const relColor = diff <= -2 ? 'text-yellow-400' : diff === -1 ? 'text-red-300' : diff === 0 ? 'text-white' : diff === 1 ? 'text-blue-300' : 'text-blue-200';
                        return (
                          <button key={n} onClick={()=>setScore(id,currentHole,n)}
                            className={`score-btn rounded-xl font-bebas font-bold text-lg border-2 transition-all active:scale-95 ${sc===n?'border-yellow-400 scale-105':'border-white/10'} ${relColor}`}
                            style={{background:sc===n?'rgba(201,162,39,0.3)':'rgba(255,255,255,0.07)'}}>
                            {n}
                          </button>
                        );
                        });
                      })()}
                    </div>
                    )}
                    {sc !== null && (
                      <div className="text-xs text-white/30 mt-1">
                        Skin net: <span className={playerSkinStrokes > 0 ? 'text-yellow-300 font-bold' : 'text-white/50'}>{sc - playerSkinStrokes}</span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      );
    };

    return (
      <BG>
        {/* ── Live Scorecard Modal ─────────────────────────────────────────── */}
        {showLiveCard&&(
          <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center" style={{background:'rgba(0,0,0,0.85)'}} onClick={()=>setShowLiveCard(false)}>
            <div className="w-full sm:max-w-3xl rounded-t-3xl sm:rounded-2xl shadow-2xl max-h-[88vh] flex flex-col" style={{background:'#0D1B2A',border:'1px solid rgba(255,255,255,0.1)',paddingBottom:'env(safe-area-inset-bottom)'}} onClick={e=>e.stopPropagation()}>
              {/* Modal header */}
              <div className="px-4 pt-4 pb-3 border-b border-white/10 flex items-center justify-between shrink-0">
                <div>
                  <div className="font-bebas font-bold text-white text-lg">{fmt.name} · {m.startHole===1?'Front':'Back'} 9</div>
                  <div className="text-xs text-white/30">
                    Through {runningHolesCount} hole{runningHolesCount!==1?'s':''} · {
                      ms.leader==='team1'?`${tData?.teamNames?.team1??'Team 1'} leads ${ms.label}`:
                      ms.leader==='team2'?`${tData?.teamNames?.team2??'Team 2'} leads ${ms.label}`:'All Square'
                    }
                  </div>
                </div>
                <button onClick={()=>setShowLiveCard(false)} className="min-w-[44px] min-h-[44px] flex items-center justify-center text-white/40 hover:text-white text-2xl">✕</button>
              </div>
              {/* Score table */}
              <div className="overflow-auto flex-1">
                <table className="w-full text-xs border-collapse" style={{minWidth:'420px'}}>
                  <thead>
                    <tr style={{background:'rgba(201,162,39,0.15)'}}>
                      <th className="p-2 text-left text-yellow-300 font-bold sticky left-0 z-10" style={{background:'rgba(13,27,42,0.98)',minWidth:'80px'}}>Player</th>
                      {Array.from({length:m.holes},(_,i)=>i+1).map(mh=>{
                        const ah=mh+(m.startHole-1);
                        const hd2=matchTee?.holes.find(x=>x.h===ah);
                        const res2=calcHoleResults(m,mh,localScores,matchTee);
                        const wins={t1:0,t2:0};
                        res2?.matchupResults?.forEach(r=>{if(r.winner==='t1p')wins.t1++;else if(r.winner==='t2p')wins.t2++;});
                        const scored=res2?.matchupResults?.some(r=>r.winner!=null);
                        const hdrBg=scored?(wins.t1>wins.t2?'rgba(29,78,216,0.4)':wins.t2>wins.t1?'rgba(185,28,28,0.4)':'rgba(255,255,255,0.08)'):'transparent';
                        return (
                          <th key={mh} className="p-1.5 text-center font-bold" style={{minWidth:'2.25rem',background:hdrBg}}>
                            <div className={scored?(wins.t1>wins.t2?'text-blue-300':wins.t2>wins.t1?'text-red-300':'text-white/50'):'text-yellow-300/60'}>{ah}</div>
                            {hd2&&<div className="text-white/25 font-normal text-xs">P{hd2.par}</div>}
                          </th>
                        );
                      })}
                      <th className="p-2 text-center text-yellow-300 font-bold sticky right-0 z-10" style={{background:'rgba(13,27,42,0.98)'}}>Tot</th>
                    </tr>
                  </thead>
                  <tbody>
                    {allScoringIds.map((id,ri)=>{
                      const p2=players.find(x=>x.id===id);
                      const isT1=(tData?.teams?.team1??[]).includes(id);
                      const rowScores=localScores[id]??[];
                      const total=rowScores.filter((v):v is number=>v!=null).reduce((a,b)=>a+b,0);
                      const hasAny=rowScores.some(v=>v!=null);
                      return (
                        <tr key={id} className="border-b border-white/5" style={{background:ri%2===0?'rgba(255,255,255,0.03)':'rgba(255,255,255,0.01)'}}>
                          <td className={`p-2 font-bold sticky left-0 z-10 truncate ${isT1?'text-blue-300':'text-red-300'}`} style={{background:ri%2===0?'rgba(13,27,42,0.97)':'rgba(13,27,42,0.95)',maxWidth:'80px'}}>{p2?.name??id}</td>
                          {Array.from({length:m.holes},(_,i)=>i+1).map(mh=>{
                            const ah=mh+(m.startHole-1);
                            const hd2=matchTee?.holes.find(x=>x.h===ah);
                            const par=hd2?.par??4;
                            const sc=rowScores[mh-1];
                            const diff=sc!=null?sc-par:null;
                            const color=diff==null?'text-white/15':diff<=-2?'text-yellow-400 font-black':diff===-1?'text-red-400 font-bold':diff===0?'text-white/60':diff===1?'text-blue-400':'text-blue-300 font-bold';
                            return <td key={mh} className={`p-1 text-center ${color}`}>{sc??'·'}</td>;
                          })}
                          <td className="p-2 text-center font-black text-white sticky right-0 z-10" style={{background:ri%2===0?'rgba(13,27,42,0.97)':'rgba(13,27,42,0.95)'}}>{hasAny?total:'—'}</td>
                        </tr>
                      );
                    })}
                    <tr style={{background:'rgba(5,46,22,0.4)'}}>
                      <td className="p-2 font-bold text-emerald-300 sticky left-0 z-10" style={{background:'rgba(5,46,22,0.9)'}}>Par</td>
                      {Array.from({length:m.holes},(_,i)=>i+1).map(mh=>{
                        const ah=mh+(m.startHole-1);
                        const hd2=matchTee?.holes.find(x=>x.h===ah);
                        return <td key={mh} className="p-1 text-center text-emerald-300/60">{hd2?.par??'—'}</td>;
                      })}
                      <td className="p-2 text-center text-emerald-300 font-bold sticky right-0 z-10" style={{background:'rgba(5,46,22,0.9)'}}>
                        {matchTee?Array.from({length:m.holes},(_,i)=>i+1).reduce((s,mh)=>{const ah=mh+(m.startHole-1);return s+(matchTee.holes.find(x=>x.h===ah)?.par??0);},0):'—'}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              {/* Hole-winner strip */}
              <div className="px-4 pt-3 pb-2 border-t border-white/10 shrink-0">
                <div className="text-xs font-bold text-white/30 tracking-widest uppercase mb-2">Hole Results</div>
                <div className="flex gap-1.5 overflow-x-auto scrollbar-hide pb-1">
                  {Array.from({length:m.holes},(_,i)=>i+1).map(mh=>{
                    const ah=mh+(m.startHole-1);
                    const res2=calcHoleResults(m,mh,localScores,matchTee);
                    const wins={t1:0,t2:0};
                    res2?.matchupResults?.forEach(r=>{if(r.winner==='t1p')wins.t1++;else if(r.winner==='t2p')wins.t2++;});
                    const scored=res2?.matchupResults?.some(r=>r.winner!=null);
                    const bg=!scored?'bg-white/5 text-white/20':wins.t1>wins.t2?'bg-blue-600 text-white':wins.t2>wins.t1?'bg-red-600 text-white':'bg-white/15 text-white/60';
                    const label=!scored?'·':wins.t1>wins.t2?(tData?.teamNames?.team1??'T1').slice(0,1):wins.t2>wins.t1?(tData?.teamNames?.team2??'T2').slice(0,1):'AS';
                    return (
                      <div key={mh} className={`flex-shrink-0 w-11 h-11 rounded-xl flex flex-col items-center justify-center ${bg}`}>
                        <div className="font-bebas font-bold text-sm leading-none">{ah}</div>
                        <div className="text-xs leading-none mt-0.5 font-bold">{label}</div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        )}
        {/* Hole Header */}
        <div className="sticky top-0 z-20 border-b border-white/10" style={{background:'rgba(11,22,40,0.98)',backdropFilter:'blur(16px)',WebkitBackdropFilter:'blur(16px)'}}>
          <div className="flex items-center justify-between px-4 pb-2 scoring-header-pt">
            <button onClick={async()=>{
                if(activeMatchId){
                  await saveMatchScores(activeMatchId, localScores);
                  // Firebase confirmed — safe to clear the backup now that
                  // all scores are durably saved and the session is ending.
                  clearScoreBackup(tournId, activeMatchId);
                }
                // Clear scoring state so the onValue merger doesn't keep running
                // for this match after we've left the scoring screen.
                setActiveMatchId(null);
                setLocalScores({});
                setScreen('tournament');
                if(editingScores)setEditingScores(false);
              }}
              className="flex items-center gap-1 text-yellow-400 text-sm font-bold min-h-[44px]">
              <ChevronLeft className="w-4 h-4"/>Schedule
            </button>
            <div className="text-center">
              <div className="font-bebas font-bold text-white text-xl">
                Hole {actualHoleNum}
                <span className="text-white/40 font-normal text-base ml-2">Par {hd?.par??'—'}</span>
              </div>
              <div className="text-xs text-white/30">{hd?.yards??'—'}yds · Rank {rank}</div>
            </div>
            <div className="flex items-center gap-2">
              <div className="text-center">
                <div className={`font-bebas font-black text-2xl ${ms.leader==='team1'?'text-blue-300':ms.leader==='team2'?'text-red-300':'text-white/60'}`}>{ms.label}</div>
                <div className="text-xs text-white/30">{ms.t1Holes}–{ms.t2Holes}</div>
              </div>
              {runningHolesCount>0&&(
                <button onClick={()=>setShowLiveCard(true)}
                  className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl border border-white/15 text-white/50 hover:text-white hover:border-white/30 text-base"
                  title="View scorecard">
                  📋
                </button>
              )}
            </div>
          </div>

          {/* Match details row — hidden in landscape to save vertical space */}
          {!isLandscape&&(
          <div className="px-4 pb-2 flex items-center gap-2 flex-wrap">
            <span className="text-xs text-white/30">{fmt.name}</span>
            <span className="text-white/10">·</span>
            <span className="text-xs text-white/30">{(tData?.courses??[]).find(c=>c.id===(m.courseId??tData.activeCourseId))?.name} {matchTee?.name}</span>
            {editingScores&&<Badge color="orange">Editing</Badge>}
          </div>
          )}

          {/* Hole Navigator */}
          <div className="flex gap-1.5 overflow-x-auto px-4 pb-3 scrollbar-hide">
            {Array.from({length:m.holes},(_,i)=>i+1).map(mh=>{
              const ah=mh+(m.startHole-1);
              const hd2=matchTee?.holes.find(h=>h.h===ah);
              const res=calcHoleResults(m,mh,localScores,matchTee);
              const wins={team1:0,team2:0};
              res?.matchupResults?.forEach(r=>{if(r.winner==='t1p')wins.team1++;else if(r.winner==='t2p')wins.team2++;});
              const scored=res?.matchupResults?.some(r=>r.winner!=null);
              const bg=scored?(wins.team1>wins.team2?'bg-blue-600 text-white':wins.team2>wins.team1?'bg-red-600 text-white':'bg-white/20 text-white'):'bg-white/5 text-white/40';
              return (
                <button key={mh} onClick={()=>setCurrentHole(mh)}
                  className={`hole-chip flex-shrink-0 rounded-xl flex flex-col items-center justify-center transition-all ${bg}`}
                  style={currentHole===mh?{outline:'2px solid #C9A227',outlineOffset:'2px'}:{}}>
                  <div className="font-bebas font-bold text-base leading-none">{ah}</div>
                  {hd2&&<div className="text-xs opacity-60 leading-none">P{hd2.par}</div>}
                </button>
              );
            })}
          </div>
        </div>

        <div className={`mx-auto p-4 space-y-3 pb-8 safe-bottom ${isLandscape?'max-w-4xl':'max-w-2xl'}`}>

          {/* ── Running Match Status ─────────────────────────────────────── */}
          {runningHolesCount>0&&(
            <div className={`rounded-2xl border border-white/10 ${isLandscape?'p-2':'p-3'}`} style={{background:'rgba(255,255,255,0.04)'}}>
              {!isLandscape&&<div className="text-xs font-bold text-white/30 tracking-widest uppercase mb-2.5">
                Through {runningHolesCount} hole{runningHolesCount!==1?'s':''} · match status
              </div>}
              <div className="space-y-2">
                {matchPairs.map(([a,b],i)=>{
                  const aIds=(m.pairings[a]??[]).filter(Boolean);
                  const bIds=(m.pairings[b]??[]).filter(Boolean);
                  if(!aIds.length&&!bIds.length) return null;
                  let pT1=0,pT2=0;
                  for(let h=1;h<=runningHolesCount;h++){
                    const res2=calcHoleResults(m,h,localScores,matchTee);
                    const mr=res2?.matchupResults?.find(r=>r.a===a&&r.b===b);
                    if(!mr||mr.winner==null)continue;
                    if(mr.winner==='t1p')pT1++;else if(mr.winner==='t2p')pT2++;
                  }
                  const pLead=Math.abs(pT1-pT2),pRem=m.holes-runningHolesCount;
                  let pLabel='AS';
                  if(pT1>pT2)pLabel=(pLead>pRem&&pRem>=0)?`${pLead}&${pRem}`:`${pLead}UP`;
                  else if(pT2>pT1)pLabel=(pLead>pRem&&pRem>=0)?`${pLead}&${pRem}`:`${pLead}DN`;
                  const aName=aIds.map(id=>players.find(p=>p.id===id)?.name).filter(Boolean).join(' & ');
                  const bName=bIds.map(id=>players.find(p=>p.id===id)?.name).filter(Boolean).join(' & ');
                  const labelColor=pT1>pT2?'text-blue-300':pT2>pT1?'text-red-300':'text-white/50';
                  return (
                    <div key={i} className="flex items-center justify-between gap-2">
                      <span className="text-blue-400/80 text-sm font-semibold truncate" style={{maxWidth:'38%'}}>{aName||'TBD'}</span>
                      <span className={`font-bebas font-bold text-xl shrink-0 ${labelColor}`}>{pLabel}</span>
                      <span className="text-red-400/80 text-sm font-semibold truncate text-right" style={{maxWidth:'38%'}}>{bName||'TBD'}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Hole result indicators */}
          {holeRes?.matchupResults?.some(r=>r.winner!=null)&&(
            <div className="space-y-1.5">
              {holeRes.matchupResults.map((r,i)=>{
                const isTeam=(r as any).isTeamResult;
                const aLabel=isTeam?tData?.teamNames?.team1??'Team 1':(m.pairings[r.a]??[]).map(id=>players.find(p=>p.id===id)?.name).filter(Boolean).join(' & ');
                const bLabel=isTeam?tData?.teamNames?.team2??'Team 2':(m.pairings[r.b]??[]).map(id=>players.find(p=>p.id===id)?.name).filter(Boolean).join(' & ');
                return r.winner&&(
                  <div key={i} className={`px-4 py-2.5 rounded-xl text-sm font-bold text-center border ${r.winner==='tie'?'border-white/20 text-white/60 bg-white/5':r.winner==='t1p'?'border-blue-500/40 text-blue-300 bg-blue-950/40':'border-red-500/40 text-red-300 bg-red-950/40'}`}>
                    {r.winner==='tie'
                      ? `⚡ Tied · Net ${r.netA} / ${r.netB}`
                      : r.winner==='t1p'
                        ? `🔵 ${aLabel} wins · Net ${r.netA} vs ${r.netB}`
                        : `🔴 ${bLabel} wins · Net ${r.netB} vs ${r.netA}`}
                  </div>
                );
              })}
              {globalSkinWinner && (
                <div className="px-4 py-2.5 rounded-xl text-sm font-bold text-center border border-yellow-500/40 text-yellow-300 bg-yellow-950/40">
                  🏆 Skin → {globalSkinWinner.playerIds.map(id=>players.find(p=>p.id===id)?.name).join(' & ')} · Net {globalSkinWinner.net}
                  {globalSkinWinner.matchId !== activeMatchId && <span className="text-yellow-400/60 ml-2">(other match)</span>}
                </div>
              )}
            </div>
          )}

          {/* Score Entry */}
          {isSgl ? (
            <div className={`grid gap-3 ${isLandscape?'grid-cols-2':'grid-cols-1'}`}>
              {matchPairs.map(([a,b],i)=>(
                <div key={i} className="p-4 rounded-2xl card-dark">
                  {matchPairs.length > 1 && <div className="text-xs font-bold text-white/30 mb-3 tracking-widest uppercase">Match {i+1}</div>}
                  <PairEntry pk={a}/>
                  <div className="text-center text-white/20 text-xs my-2 font-bold">VS</div>
                  <PairEntry pk={b}/>
                </div>
              ))}
            </div>
          ) : (
            <div className={`grid gap-3 ${isLandscape?'grid-cols-2':'grid-cols-1'}`}>
              {matchPairs.map(([a,b],i)=>(
                <div key={i} className="p-4 rounded-2xl card-dark">
                  <div className="text-xs font-bold text-white/30 mb-3 tracking-widest uppercase">Pairing {i+1}</div>
                  <PairEntry pk={a}/>
                  <div className="text-center text-white/20 text-xs my-2 font-bold">VS</div>
                  <PairEntry pk={b}/>
                </div>
              ))}
            </div>
          )}

          {/* Navigation buttons */}
          <div className="flex gap-3 pt-2">
            <Btn color="ghost" onClick={()=>setCurrentHole(h=>Math.max(1,h-1))} disabled={currentHole===1||scoringLoading} className="flex-1 flex items-center justify-center gap-1">
              <ChevronLeft className="w-4 h-4"/>Prev
            </Btn>
            {currentHole<m.holes
              ? <Btn color="gold" onClick={async()=>{
                  setScoringLoading(true);
                  try {
                    await saveScores();
                    setCurrentHole(h=>h+1);
                  } finally {
                    setScoringLoading(false);
                  }
                }} loading={scoringLoading} disabled={scoringLoading} className="flex-1 flex items-center justify-center gap-1">
                  Next<ChevronRight className="w-4 h-4"/>
                </Btn>
              : !editingScores && role!=='viewer'
                ? <Btn color="green" disabled={role==='player'||scoringLoading} loading={scoringLoading} onClick={async()=>{
                    if (!confirm('Mark this match as complete? Scores will be final.')) return;
                    setScoringLoading(true);
                    try { await saveScores(); await finishMatch(); }
                    finally { setScoringLoading(false); }
                  }} className="flex-1 flex items-center justify-center gap-1">
                    <Save className="w-4 h-4"/>{role==='admin'?'Complete Match':'Save & Exit'}
                  </Btn>
                : null
            }
            {editingScores&&<Btn color="orange" onClick={async()=>{
              // Confirm before re-completing already completed match
              if (!confirm('Save changes to this completed match? This will update the final scores.')) {
                return;
              }
              setScoringLoading(true);
              try {
                await saveScores();
                await finishMatch();
                setEditingScores(false);
              } finally {
                setScoringLoading(false);
              }
            }} loading={scoringLoading} disabled={scoringLoading} className="flex-1 flex items-center justify-center gap-1">
              <Save className="w-4 h-4"/>Save Changes
            </Btn>}
          </div>
          {role==='player'&&currentHole===m.holes&&<div className="text-center text-xs text-white/30">Only the admin can finalize the match</div>}
          {role==='viewer'&&<div className="text-center text-xs text-white/30">Viewing in read-only mode</div>}
        </div>
      </BG>
    );
  }

  // ══════════════════════════════════════════════════════════════════════════════
  // STANDINGS / STATS
  // ══════════════════════════════════════════════════════════════════════════════
  if (screen==='standings') {
    if (!tData) return <BG><TopBar title="Stats"/><div className="p-4 text-white/50 text-center">Loading...</div></BG>;

    const allPlayers   = tData.players ?? [];
    const completedResults = tData.matchResults ?? [];
    const matchMap     = new Map<string,Match>((tData.matches ?? []).map(m => [m.id, m]));
    const team1Ids     = new Set(tData.teams?.team1 ?? []);
    const team2Ids     = new Set(tData.teams?.team2 ?? []);
    const team1Name    = tData.teamNames?.team1 ?? 'Team 1';
    const team2Name    = tData.teamNames?.team2 ?? 'Team 2';

    // ── Team-level aggregates ────────────────────────────────────────────────
    const teamRec = {
      team1: {W:0,L:0,H:0,holes:0,skins:0,pts:0},
      team2: {W:0,L:0,H:0,holes:0,skins:0,pts:0},
    };
    const fmtBreak: Record<string,{name:string;t1pts:number;t2pts:number;t1W:number;t2W:number;H:number;count:number}> = {};

    for (const r of completedResults) {
      const m = matchMap.get(r.matchId); if (!m) continue;
      const t1p = r.teamPoints.team1 ?? 0;
      const t2p = r.teamPoints.team2 ?? 0;
      teamRec.team1.pts += t1p; teamRec.team2.pts += t2p;
      if (t1p > t2p)      { teamRec.team1.W++; teamRec.team2.L++; }
      else if (t2p > t1p) { teamRec.team2.W++; teamRec.team1.L++; }
      else                { teamRec.team1.H++; teamRec.team2.H++; }
      teamRec.team1.holes += r.team1HolesWon ?? 0;
      teamRec.team2.holes += r.team2HolesWon ?? 0;
      Object.entries(r.playerSkins ?? {}).forEach(([id,s]) => {
        if (team1Ids.has(id)) teamRec.team1.skins += s as number;
        else teamRec.team2.skins += s as number;
      });
      const fmt = m.format;
      if (!fmtBreak[fmt]) fmtBreak[fmt] = {name:FORMATS[fmt]?.name??fmt,t1pts:0,t2pts:0,t1W:0,t2W:0,H:0,count:0};
      const fb = fmtBreak[fmt];
      fb.t1pts += t1p; fb.t2pts += t2p; fb.count++;
      if (t1p > t2p) fb.t1W++; else if (t2p > t1p) fb.t2W++; else fb.H++;
    }
    const totalHoles = teamRec.team1.holes + teamRec.team2.holes;

    // ── Per-player aggregates ────────────────────────────────────────────────
    interface PDetail {
      W:number; L:number; H:number; pts:number; skins:number; net:number;
      matchesPlayed:number; holesPlayed:number;
      fmtRec: Record<string,{W:number;L:number;H:number}>;
      partners: Record<string,{W:number;L:number;H:number;pts:number}>;
    }
    const pd: Record<string,PDetail> = {};
    allPlayers.forEach(p => { pd[p.id]={W:0,L:0,H:0,pts:0,skins:0,net:0,matchesPlayed:0,holesPlayed:0,fmtRec:{},partners:{}}; });

    for (const r of completedResults) {
      const m = matchMap.get(r.matchId); if (!m) continue;
      const t1p = r.teamPoints.team1 ?? 0;
      const t2p = r.teamPoints.team2 ?? 0;
      const teamHalve = t1p === t2p;
      for (const [pk, rawIds] of Object.entries(m.pairings ?? {})) {
        const ids = (rawIds as string[]).filter(Boolean);
        if (!ids.length) continue;
        const isT1 = pk.startsWith('t1');
        const teamWon = isT1 ? t1p > t2p : t2p > t1p;
        for (const id of ids) {
          const p = pd[id]; if (!p) continue;
          p.matchesPlayed++;
          p.holesPlayed += m.holes;
          const ps = r.playerStats?.[id];
          // Use per-pairing outcome when available; fall back to team result for legacy records.
          const pWon    = ps?.pairingWon    !== undefined ? ps.pairingWon    : teamWon;
          const pHalved = ps?.pairingHalved !== undefined ? ps.pairingHalved : teamHalve;
          if (pHalved) p.H++; else if (pWon) p.W++; else p.L++;
          if (ps) { p.pts += ps.pointsContributed ?? 0; p.net += ps.netUnderPar ?? 0; }
          p.skins += (r.playerSkins?.[id] ?? 0) as number;
          if (!p.fmtRec[m.format]) p.fmtRec[m.format]={W:0,L:0,H:0};
          if (pHalved) p.fmtRec[m.format].H++; else if (pWon) p.fmtRec[m.format].W++; else p.fmtRec[m.format].L++;
          for (const pid2 of ids) {
            if (pid2===id) continue;
            if (!p.partners[pid2]) p.partners[pid2]={W:0,L:0,H:0,pts:0};
            if (pHalved) p.partners[pid2].H++; else if (pWon) p.partners[pid2].W++; else p.partners[pid2].L++;
            p.partners[pid2].pts += ps?.pointsContributed ?? 0;
          }
        }
      }
    }

    // ── Partnerships list ────────────────────────────────────────────────────
    const pairMap: Record<string,{ids:string[];names:string[];W:number;L:number;H:number;pts:number;fmts:string[]}> = {};
    for (const r of completedResults) {
      const m = matchMap.get(r.matchId); if (!m) continue;
      const t1p = r.teamPoints.team1 ?? 0; const t2p = r.teamPoints.team2 ?? 0; const teamHalve = t1p===t2p;
      for (const [pk, rawIds] of Object.entries(m.pairings ?? {})) {
        const ids = (rawIds as string[]).filter(Boolean); if (ids.length < 2) continue;
        const key = [...ids].sort().join('|');
        const isT1 = pk.startsWith('t1'); const teamWon = isT1 ? t1p>t2p : t2p>t1p;
        const ps0 = r.playerStats?.[ids[0]];
        const pWon    = ps0?.pairingWon    !== undefined ? ps0.pairingWon    : teamWon;
        const pHalved = ps0?.pairingHalved !== undefined ? ps0.pairingHalved : teamHalve;
        if (!pairMap[key]) pairMap[key]={ids,names:ids.map(id=>allPlayers.find(p=>p.id===id)?.name??'?'),W:0,L:0,H:0,pts:0,fmts:[]};
        const pair = pairMap[key];
        if (pHalved) pair.H++; else if (pWon) pair.W++; else pair.L++;
        pair.pts += ids.reduce((s,id)=>s+(r.playerStats?.[id]?.pointsContributed??0),0)/ids.length;
        if (!pair.fmts.includes(m.format)) pair.fmts.push(m.format);
      }
    }
    const partnerships = Object.values(pairMap).sort((a,b)=>b.pts-a.pts||b.W-a.W);

    // ── Sorted player list ───────────────────────────────────────────────────
    const calcWinPct = (p: PDetail|undefined) => {
      if (!p) return 0;
      const t = p.W + p.L + p.H; if (!t) return 0;
      return (p.W + p.H * 0.5) / t;
    };
    const sortedPlayers = [...allPlayers].sort((a,b)=>{
      const pa=pd[a.id], pb=pd[b.id];
      const wpDiff = calcWinPct(pb) - calcWinPct(pa);
      if (Math.abs(wpDiff) > 0.0001) return wpDiff;
      return (pb?.skins??0)-(pa?.skins??0);
    });

    const recLabel = (w:number,l:number,h:number) => `${w}-${l}${h?`-${h}`:''}`;
    const winPct   = (w:number,l:number,h:number) => {
      const t = w+l+h; if (!t) return '—';
      return Math.round(((w+(h*0.5))/t)*100)+'%';
    };

    const TabBtn = ({id,label}:{id:'overview'|'players'|'partnerships';label:string}) => (
      <button onClick={()=>setStatsTab(id)}
        className={`flex-1 py-2 text-sm font-bold rounded-xl transition-all ${statsTab===id?'bg-white/15 text-white':'text-white/40 hover:text-white/70'}`}>
        {label}
      </button>
    );

    return (
      <BG>
        <TopBar title="Stats"/>
        <div className="max-w-2xl mx-auto p-4 pb-8 safe-bottom space-y-3">

          {/* Tab bar */}
          <div className="flex gap-1 p-1 rounded-2xl" style={{background:'rgba(255,255,255,0.06)'}}>
            <TabBtn id="overview"      label="Overview"/>
            <TabBtn id="players"       label="Players"/>
            <TabBtn id="partnerships"  label="Partnerships"/>
          </div>

          {/* ── OVERVIEW TAB ─────────────────────────────────────────────── */}
          {statsTab==='overview'&&(<>

            {/* Championship scoreboard */}
            <div className="relative rounded-3xl overflow-hidden p-6 card-dark glow-blue">
              <div className="relative flex items-center justify-between">
                <div className="text-center flex-1">
                  <div className="font-bebas font-black text-6xl text-blue-200 leading-none">{t1pts}</div>
                  <div className="font-bebas font-bold text-blue-300 text-lg mt-1">{team1Name}</div>
                </div>
                <div className="text-center px-4">
                  <div className="text-white/20 font-bebas text-2xl font-bold">VS</div>
                  <div className="text-[#C9A227]/70 text-xs mt-1">{possiblePts}pts total</div>
                  <div className="text-white/30 text-xs">{completedResults.length} played</div>
                </div>
                <div className="text-center flex-1">
                  <div className="font-bebas font-black text-6xl text-red-200 leading-none">{t2pts}</div>
                  <div className="font-bebas font-bold text-red-300 text-lg mt-1">{team2Name}</div>
                </div>
              </div>
              <div className="mt-3 text-center text-xs text-[#C9A227]/60 font-bold tracking-widest">WIN AT {toWin.toFixed(1)} POINTS</div>
            </div>

            {/* Team comparison */}
            {completedResults.length>0&&(
              <div className="rounded-2xl card-dark p-4 space-y-3">
                <div className="text-xs font-bold text-white/30 tracking-widest uppercase mb-1">Team Comparison</div>
                {([
                  ['Match Record', recLabel(teamRec.team1.W,teamRec.team1.L,teamRec.team1.H), recLabel(teamRec.team2.W,teamRec.team2.L,teamRec.team2.H)],
                  ['Win %', winPct(teamRec.team1.W,teamRec.team1.L,teamRec.team1.H), winPct(teamRec.team2.W,teamRec.team2.L,teamRec.team2.H)],
                  ['Points', teamRec.team1.pts.toFixed(1), teamRec.team2.pts.toFixed(1)],
                  ['Skins Won', teamRec.team1.skins.toFixed(1), teamRec.team2.skins.toFixed(1)],
                ] as const).map(([label,v1,v2])=>(
                  <div key={label} className="flex items-center gap-2">
                    <span className={`text-sm font-bold w-20 text-right ${String(v1)>String(v2)?'text-blue-300':'text-white/60'}`}>{v1}</span>
                    <span className="flex-1 text-center text-xs text-white/30">{label}</span>
                    <span className={`text-sm font-bold w-20 ${String(v2)>String(v1)?'text-red-300':'text-white/60'}`}>{v2}</span>
                  </div>
                ))}
                {/* Holes won bar */}
                {totalHoles>0&&(
                  <div>
                    <div className="flex items-center gap-2 mb-1.5">
                      <span className="text-sm font-bold w-20 text-right text-blue-300">{teamRec.team1.holes}</span>
                      <span className="flex-1 text-center text-xs text-white/30">Holes Won</span>
                      <span className="text-sm font-bold w-20 text-red-300">{teamRec.team2.holes}</span>
                    </div>
                    <div className="flex rounded-full overflow-hidden h-2">
                      <div className="bg-blue-500 transition-all" style={{width:`${(teamRec.team1.holes/totalHoles)*100}%`}}/>
                      <div className="bg-red-500 transition-all" style={{width:`${(teamRec.team2.holes/totalHoles)*100}%`}}/>
                    </div>
                    <div className="flex justify-between text-xs text-white/20 mt-1">
                      <span>{Math.round((teamRec.team1.holes/totalHoles)*100)}%</span>
                      <span>{Math.round((teamRec.team2.holes/totalHoles)*100)}%</span>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Format breakdown */}
            {Object.keys(fmtBreak).length>0&&(
              <div className="rounded-2xl card-dark p-4">
                <div className="text-xs font-bold text-white/30 tracking-widest uppercase mb-3">Points by Format</div>
                <div className="space-y-2">
                  {Object.entries(fmtBreak).map(([fmt,fb])=>{
                    const total = fb.t1pts+fb.t2pts; if (!total) return null;
                    const t1w = (fb.t1pts/total)*100;
                    return (
                      <div key={fmt}>
                        <div className="flex justify-between text-xs mb-1">
                          <span className="text-blue-300 font-bold">{fb.t1pts.toFixed(1)}</span>
                          <span className="text-white/50">{fb.name} <span className="text-white/30">({fb.count})</span></span>
                          <span className="text-red-300 font-bold">{fb.t2pts.toFixed(1)}</span>
                        </div>
                        <div className="flex rounded-full overflow-hidden h-1.5">
                          <div className="bg-blue-500" style={{width:`${t1w}%`}}/>
                          <div className="bg-red-500" style={{width:`${100-t1w}%`}}/>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Match results */}
            {completedResults.map((r,i)=>{
              const m=getMatch(r.matchId); if(!m) return null;
              const t1won=r.teamPoints.team1>r.teamPoints.team2;
              const t2won=r.teamPoints.team2>r.teamPoints.team1;
              return (
                <div key={i} className="p-4 rounded-2xl card-dark">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="font-bold text-white text-sm">{FORMATS[m.format]?.name} · {m.startHole===1?'Front':'Back'} 9</div>
                      <div className="text-xs text-white/30">{new Date(r.completedAt).toLocaleDateString()}</div>
                      <div className="text-xs text-white/20 mt-0.5">Holes: {team1Name} {r.team1HolesWon}–{r.team2HolesWon} {team2Name}</div>
                    </div>
                    <div className="flex items-center gap-3 text-center">
                      <div><div className={`font-bebas font-black text-2xl ${t1won?'text-blue-400':'text-gray-500'}`}>{r.teamPoints.team1}</div><div className="text-xs text-blue-400/70">{team1Name}</div></div>
                      <div className="text-white/20 font-bold">–</div>
                      <div><div className={`font-bebas font-black text-2xl ${t2won?'text-red-400':'text-gray-500'}`}>{r.teamPoints.team2}</div><div className="text-xs text-red-400/70">{team2Name}</div></div>
                    </div>
                  </div>
                </div>
              );
            })}
            {!completedResults.length&&<div className="text-center text-white/30 py-12 text-sm">No completed matches yet</div>}
          </>)}

          {/* ── PLAYERS TAB ──────────────────────────────────────────────── */}
          {statsTab==='players'&&(<>
            {sortedPlayers.map((player,rank)=>{
              const p = pd[player.id];
              const isT1 = team1Ids.has(player.id);
              const teamTotal = isT1 ? teamRec.team1.pts : teamRec.team2.pts;
              const contribPct = teamTotal>0 ? Math.round((p.pts/teamTotal)*100) : 0;
              const netPerMatch = p.matchesPlayed>0 ? (p.net/p.matchesPlayed).toFixed(1) : '—';
              const bestPartner = Object.entries(p.partners).sort((a,b)=>
                (b[1].W+(b[1].H*0.5))-(a[1].W+(a[1].H*0.5))
              )[0];
              const bestPartnerName = bestPartner ? allPlayers.find(x=>x.id===bestPartner[0])?.name : null;
              return (
                <div key={player.id} className="rounded-2xl card-dark overflow-hidden">
                  {/* Header */}
                  <div className={`px-4 py-3 flex items-center justify-between border-b border-white/5`}>
                    <div className="flex items-center gap-3">
                      <span className="font-bebas font-bold text-2xl text-white/20">#{rank+1}</span>
                      <div>
                        <div className="font-bebas font-bold text-white text-lg leading-none">{player.name}</div>
                        <div className={`text-xs font-semibold ${isT1?'text-blue-400':'text-red-400'}`}>{isT1?team1Name:team2Name}</div>
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="font-bebas font-black text-2xl text-emerald-400 leading-none">{winPct(p.W,p.L,p.H)}</div>
                      <div className="text-xs text-white/30">win %</div>
                    </div>
                  </div>
                  {/* Stats grid */}
                  <div className="grid grid-cols-4 divide-x divide-white/5">
                    {([
                      ['Record', recLabel(p.W,p.L,p.H), p.W>p.L?'text-emerald-400':p.L>p.W?'text-red-400':'text-white/60'],
                      ['Pts', p.pts.toFixed(1), 'text-white'],
                      ['Skins', p.skins.toFixed(1), 'text-yellow-400'],
                      ['Contrib', teamTotal>0?`${contribPct}%`:'—', 'text-purple-400'],
                    ] as const).map(([lbl,val,col])=>(
                      <div key={lbl} className="py-3 text-center">
                        <div className={`font-bebas font-bold text-lg leading-none ${col}`}>{val}</div>
                        <div className="text-xs text-white/30 mt-0.5">{lbl}</div>
                      </div>
                    ))}
                  </div>
                  {/* Secondary stats */}
                  {p.matchesPlayed>0&&(
                    <div className="px-4 py-3 border-t border-white/5 space-y-2">
                      {/* Net under par */}
                      <div className="flex justify-between text-xs">
                        <span className="text-white/40">Net birdies or better</span>
                        <span className="font-bold text-purple-300">{p.net} holes ({netPerMatch}/match)</span>
                      </div>
                      {/* Best partner */}
                      {bestPartnerName&&(
                        <div className="flex justify-between text-xs">
                          <span className="text-white/40">Best partner</span>
                          <span className="font-bold text-white/70">{bestPartnerName} <span className="text-white/30">({recLabel(bestPartner![1].W,bestPartner![1].L,bestPartner![1].H)})</span></span>
                        </div>
                      )}
                      {/* Format breakdown */}
                      {Object.keys(p.fmtRec).length>0&&(
                        <div>
                          <div className="text-xs text-white/30 mb-1.5">By Format</div>
                          <div className="flex flex-wrap gap-1.5">
                            {Object.entries(p.fmtRec).map(([fmt,rec])=>(
                              <span key={fmt} className={`text-xs px-2 py-0.5 rounded-lg font-bold ${rec.W>rec.L?'bg-emerald-900/40 text-emerald-300':rec.L>rec.W?'bg-red-900/40 text-red-300':'bg-white/5 text-white/40'}`}>
                                {FORMATS[fmt]?.name??fmt}: {recLabel(rec.W,rec.L,rec.H)}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                  {p.matchesPlayed===0&&<div className="px-4 py-3 text-xs text-white/20 text-center border-t border-white/5">No matches played yet</div>}
                </div>
              );
            })}
          </>)}

          {/* ── PARTNERSHIPS TAB ─────────────────────────────────────────── */}
          {statsTab==='partnerships'&&(<>
            {partnerships.length===0&&<div className="text-center text-white/30 py-12 text-sm">No partnerships recorded yet</div>}
            {partnerships.map((pair,i)=>{
              const isT1 = team1Ids.has(pair.ids[0]);
              const total = pair.W+pair.L+pair.H;
              const wpct = total ? Math.round(((pair.W+(pair.H*0.5))/total)*100) : 0;
              return (
                <div key={i} className="rounded-2xl card-dark overflow-hidden">
                  <div className="px-4 py-3 flex items-center justify-between">
                    <div>
                      <div className="font-bebas font-bold text-white text-lg leading-tight">{pair.names.join(' & ')}</div>
                      <div className={`text-xs font-semibold ${isT1?'text-blue-400':'text-red-400'}`}>{isT1?team1Name:team2Name}</div>
                      <div className="flex flex-wrap gap-1 mt-1">
                        {pair.fmts.map(f=>(
                          <span key={f} className="text-xs text-white/30 bg-white/5 px-1.5 py-0.5 rounded">{FORMATS[f]?.name??f}</span>
                        ))}
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <div className="font-bebas font-black text-2xl text-emerald-400 leading-none">{pair.pts.toFixed(1)}</div>
                      <div className="text-xs text-white/30">pts avg</div>
                    </div>
                  </div>
                  <div className="grid grid-cols-4 divide-x divide-white/5 border-t border-white/5">
                    {([
                      ['Record', recLabel(pair.W,pair.L,pair.H), pair.W>pair.L?'text-emerald-400':pair.L>pair.W?'text-red-400':'text-white/60'],
                      ['W', String(pair.W), 'text-emerald-400'],
                      ['L', String(pair.L), 'text-red-400'],
                      ['Win %', `${wpct}%`, 'text-white'],
                    ] as const).map(([lbl,val,col])=>(
                      <div key={lbl} className="py-2.5 text-center">
                        <div className={`font-bebas font-bold text-lg leading-none ${col}`}>{val}</div>
                        <div className="text-xs text-white/30 mt-0.5">{lbl}</div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </>)}

        </div>
      </BG>
    );
  }


    // SKINS SCREEN - Per-course skins breakdown with pot calculation
  // ══════════════════════════════════════════════════════════════════════════════
  if (screen==='skins') {
    if (!tData) return <BG><TopBar title="Skins"/><div className="p-4 text-white/50 text-center">Loading...</div></BG>;
    const courses    = tData.courses ?? [];
    const allMatches = tData.matches ?? [];
    const completedIds = new Set((tData.matchResults ?? []).map(r => r.matchId));
    const skinsPots  = tData.skinsPots ?? {};

    const courseSkinsData = courses.map(course => {
      const courseMatches = allMatches.filter(m =>
        (m.courseId ?? tData.activeCourseId) === course.id
      );
      const completedCourseMatches = courseMatches.filter(m => completedIds.has(m.id));

      // Include in-progress matches that have at least one score entered.
      // Firebase may return score arrays as objects — check both forms safely.
      // For the active match, check localScores directly.
      const hasScore = (matchId: string): boolean => {
        const src = matchId === activeMatchId ? localScores : (allMatchScores[matchId] ?? {});
        if (!src || typeof src !== 'object') return false;
        return Object.values(src).some((v: unknown) => {
          if (Array.isArray(v)) return v.some(x => x != null);
          if (v && typeof v === 'object') return Object.values(v as Record<string,unknown>).some(x => typeof x === 'number');
          return false;
        });
      };
      const scoredCourseMatches = courseMatches.filter(m =>
        completedIds.has(m.id) || hasScore(m.id)
      );
      const inProgressCount = scoredCourseMatches.filter(m => !completedIds.has(m.id)).length;

      const holesPlayed = new Set<number>();
      scoredCourseMatches.forEach(m => {
        for (let i = 0; i < m.holes; i++) holesPlayed.add(m.startHole + i);
      });
      const displayHoles = holesPlayed.size > 0
        ? Array.from(holesPlayed).sort((a,b) => a - b)
        : Array.from({length:9}, (_,i) => i+1);

      const courseScores: Record<string, Record<string,(number|null)[]>> = {};
      scoredCourseMatches.forEach(m => {
        // Use localScores for the active match so cleared holes reflect immediately
        courseScores[m.id] = m.id === activeMatchId ? localScores : (allMatchScores[m.id] ?? {});
      });

      const holeResults = displayHoles.map(hole => ({
        hole,
        entry: scoredCourseMatches.length > 0
          ? calcGlobalSkinsForHole(hole, scoredCourseMatches, courseScores, getTeeForMatch, tData.players)
          : null,
      }));

      const skinsByPlayer: Record<string, number> = {};
      holeResults.forEach(({ entry }) => {
        if (!entry) return;
        const pts = entry.playerIds.length > 1 ? 0.5 : 1.0;
        entry.playerIds.forEach(id => { skinsByPlayer[id] = (skinsByPlayer[id] || 0) + pts; });
      });

      const playerSummary = Object.entries(skinsByPlayer)
        .map(([id, skins]) => ({ id, name: tData.players?.find(p => p.id === id)?.name ?? id, skins }))
        .sort((a, b) => b.skins - a.skins);

      const totalSkins   = holeResults.filter(r => r.entry !== null).length;
      const potUnits     = skinsPots[course.id] ?? 0;
      const unitsPerSkin = totalSkins > 0 && potUnits > 0 ? potUnits / totalSkins : 0;

      return { course, holeResults, playerSummary, totalSkins, potUnits, unitsPerSkin,
               completedMatches: completedCourseMatches.length, totalMatches: courseMatches.length,
               inProgressCount };
    });

    const savePot = (courseId: string, val: number) =>
      updateTournament(d => ({ ...d, skinsPots: { ...(d.skinsPots ?? {}), [courseId]: val } }));

    return (
      <BG>
        <TopBar title="Skins"/>
        <div className="max-w-2xl mx-auto p-4 space-y-6 pb-8 safe-bottom">

          {courseSkinsData.length === 0 && (
            <Card className="p-6 text-center"><div className="text-white/50">No courses added yet</div></Card>
          )}

          {courseSkinsData.map(({ course, holeResults, playerSummary, totalSkins, potUnits, unitsPerSkin, completedMatches, totalMatches, inProgressCount }) => (
            <SkinsCard key={course.id}
              course={course} holeResults={holeResults} playerSummary={playerSummary}
              totalSkins={totalSkins} potUnits={potUnits} unitsPerSkin={unitsPerSkin}
              completedMatches={completedMatches} totalMatches={totalMatches} inProgressCount={inProgressCount}
              players={tData.players ?? []} savePot={savePot}/>
          ))}

          {courseSkinsData.length > 1 && (
            <Card className="p-4">
              <h2 className="font-bebas font-bold text-white text-xl mb-4">Tournament Totals</h2>
              {(() => {
                const totals: Record<string, { name: string; skins: number; payout: number }> = {};
                courseSkinsData.forEach(({ playerSummary, unitsPerSkin }) => {
                  playerSummary.forEach(({ id, name, skins }) => {
                    if (!totals[id]) totals[id] = { name, skins: 0, payout: 0 };
                    totals[id].skins += skins;
                    totals[id].payout += skins * unitsPerSkin;
                  });
                });
                const sorted = Object.entries(totals).sort((a,b) => b[1].skins - a[1].skins);
                if (!sorted.length) return <div className="text-center text-white/40 py-4">No skins won yet</div>;
                return (
                  <div className="space-y-2">
                    {sorted.map(([id, { name, skins, payout }]) => (
                      <div key={id} className="flex items-center justify-between p-2.5 rounded-xl bg-white/5 border border-white/10">
                        <div className="flex items-center gap-2">
                          <span className="text-yellow-400 text-lg">🏆</span>
                          <span className="text-white text-sm font-bold">{name}</span>
                        </div>
                        <div className="flex items-center gap-4 text-sm">
                          <span className="text-white/60">{skins % 1 === 0 ? skins : skins.toFixed(1)} skin{skins !== 1 ? 's' : ''}</span>
                          {payout > 0 && <span className="text-emerald-400 font-bold">{payout.toFixed(2)} units</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                );
              })()}
            </Card>
          )}
        </div>
      </BG>
    );
  }

  return (
    <div>
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// ERROR BOUNDARY
// ═══════════════════════════════════════════════════════════════════════════════
interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  errorInfo: React.ErrorInfo | null;
}

class ErrorBoundary extends Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
      errorInfo: null
    };
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { hasError: true };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    // Log error details to console for debugging
    console.error('═══════════════════════════════════════════════════════════');
    console.error('⚠️  ERROR BOUNDARY CAUGHT AN ERROR');
    console.error('═══════════════════════════════════════════════════════════');
    console.error('Error:', error);
    console.error('Error Message:', error.message);
    console.error('Error Stack:', error.stack);
    console.error('Component Stack:', errorInfo.componentStack);
    console.error('Timestamp:', new Date().toISOString());
    console.error('═══════════════════════════════════════════════════════════');

    // Update state with error details
    this.setState({
      error,
      errorInfo
    });
  }

  handleReload = () => {
    // Clear error state and reload the page
    window.location.reload();
  };

  render() {
    if (this.state.hasError) {
      return (
        <div style={{
          minHeight: '100vh',
          background: 'linear-gradient(135deg, #0A1628 0%, #1E3A5F 50%, #0D1B2A 100%)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '20px'
        }}>
          <div style={{
            maxWidth: '500px',
            width: '100%',
            background: 'rgba(13, 27, 42, 0.95)',
            border: '2px solid rgba(255, 255, 255, 0.1)',
            borderRadius: '24px',
            padding: '40px',
            textAlign: 'center',
            boxShadow: '0 20px 60px rgba(0, 0, 0, 0.5)'
          }}>
            {/* Logo */}
            <div style={{
              display: 'flex',
              justifyContent: 'center',
              marginBottom: '24px'
            }}>
              <div style={{
                position: 'relative',
                width: '80px',
                height: '80px'
              }}>
                <div style={{
                  position: 'absolute',
                  inset: 0,
                  borderRadius: '50%',
                  background: 'radial-gradient(circle, #C9A227, transparent 70%)',
                  filter: 'blur(20px)',
                  opacity: 0.5
                }} />
                <div style={{
                  position: 'relative',
                  zIndex: 10,
                  borderRadius: '50%',
                  padding: '2px',
                  background: 'linear-gradient(135deg, #B8860B, #C9A227, #E5C04A, #C9A227)',
                  boxShadow: '0 0 30px rgba(201, 162, 39, 0.5)'
                }}>
                  <div style={{
                    borderRadius: '50%',
                    overflow: 'hidden',
                    width: '76px',
                    height: '76px',
                    background: '#0A1628',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center'
                  }}>
                    <svg width="76" height="76" viewBox="0 0 110 110">
                      <text
                        x="55"
                        y="75"
                        fontFamily="Bebas Neue, Arial Black, sans-serif"
                        fontSize="70"
                        fontWeight="900"
                        fill="#C9A227"
                        textAnchor="middle"
                      >
                        W
                      </text>
                    </svg>
                  </div>
                </div>
              </div>
            </div>

            {/* Error Icon */}
            <div style={{
              fontSize: '48px',
              marginBottom: '16px'
            }}>
              ⚠️
            </div>

            {/* Title */}
            <h1 style={{
              fontFamily: 'Bebas Neue, Arial Black, sans-serif',
              fontSize: '32px',
              color: 'white',
              marginBottom: '16px',
              letterSpacing: '0.05em'
            }}>
              SOMETHING WENT WRONG
            </h1>

            {/* Message */}
            <p style={{
              color: 'rgba(255, 255, 255, 0.6)',
              fontSize: '16px',
              lineHeight: '1.6',
              marginBottom: '8px'
            }}>
              The Warrior Cup app encountered an unexpected error.
            </p>
            <p style={{
              color: 'rgba(255, 255, 255, 0.6)',
              fontSize: '16px',
              lineHeight: '1.6',
              marginBottom: '32px'
            }}>
              Please reload the app to continue.
            </p>

            {/* Error Details (collapsed by default) */}
            {this.state.error && (
              <details style={{
                marginBottom: '24px',
                textAlign: 'left',
                background: 'rgba(255, 255, 255, 0.05)',
                border: '1px solid rgba(255, 255, 255, 0.1)',
                borderRadius: '12px',
                padding: '16px'
              }}>
                <summary style={{
                  color: 'rgba(255, 255, 255, 0.4)',
                  fontSize: '12px',
                  cursor: 'pointer',
                  textTransform: 'uppercase',
                  letterSpacing: '0.1em',
                  fontWeight: 'bold',
                  marginBottom: '8px'
                }}>
                  Technical Details
                </summary>
                <div style={{
                  marginTop: '12px',
                  color: 'rgba(255, 255, 255, 0.5)',
                  fontSize: '12px',
                  fontFamily: 'monospace',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word'
                }}>
                  <div style={{ marginBottom: '8px' }}>
                    <strong style={{ color: '#C9A227' }}>Error:</strong> {this.state.error.message}
                  </div>
                  {this.state.error.stack && (
                    <div style={{
                      maxHeight: '200px',
                      overflow: 'auto',
                      background: 'rgba(0, 0, 0, 0.3)',
                      padding: '8px',
                      borderRadius: '4px',
                      fontSize: '10px'
                    }}>
                      {this.state.error.stack}
                    </div>
                  )}
                </div>
              </details>
            )}

            {/* Reload Button */}
            <button
              onClick={this.handleReload}
              style={{
                width: '100%',
                padding: '16px',
                background: 'linear-gradient(135deg, #B8860B, #C9A227)',
                border: 'none',
                borderRadius: '12px',
                fontFamily: 'Bebas Neue, Arial Black, sans-serif',
                fontSize: '18px',
                letterSpacing: '0.1em',
                color: '#0A1628',
                cursor: 'pointer',
                boxShadow: '0 4px 12px rgba(201, 162, 39, 0.3)',
                transition: 'all 0.2s ease',
                fontWeight: 'bold'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.transform = 'translateY(-2px)';
                e.currentTarget.style.boxShadow = '0 6px 16px rgba(201, 162, 39, 0.4)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.transform = 'translateY(0)';
                e.currentTarget.style.boxShadow = '0 4px 12px rgba(201, 162, 39, 0.3)';
              }}
            >
              RELOAD APP
            </button>

            {/* Subtitle */}
            <p style={{
              marginTop: '24px',
              color: 'rgba(255, 255, 255, 0.3)',
              fontSize: '12px',
              letterSpacing: '0.3em',
              textTransform: 'uppercase',
              fontFamily: 'Bebas Neue, Arial, sans-serif'
            }}>
              GO BLUE
            </p>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// EXPORT WITH ERROR BOUNDARY
// ═══════════════════════════════════════════════════════════════════════════════
export default function WarriorCupApp() {
  return (
    <ErrorBoundary>
      <GolfScoringApp />
    </ErrorBoundary>
  );
}
