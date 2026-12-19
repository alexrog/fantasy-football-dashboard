// fantasy.alexrog.com/api/fantasy-now
// Small live summary of my Sleeper matchups for the Now Card widget.
// Always answers 200 with JSON; the whole response is edge-cached ~60s.

const SLEEPER = 'https://api.sleeper.app/v1';
const SLEEPER_PLAYER = 'https://api.sleeper.com/players/nfl/';
const ESPN_SCOREBOARD = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard';

const DEFAULT_USERNAME = 'acrogers';
const RESPONSE_TTL = 60;           // seconds the full response is reused
const PLAYER_TEAM_TTL = 24 * 3600; // a player's NFL team barely changes
const LAST_GOOD_TTL = 7 * 24 * 3600;

const LEAGUE_SHORT_NAMES = {
  'Yes Fun League': 'Yes Fun',
  "The Ramily's Family friends": 'Ramily',
};

// ESPN and Sleeper disagree on a few team abbreviations.
const ESPN_TO_SLEEPER = { WSH: 'WAS' };

const CACHE_ORIGIN = 'https://fantasy-now.cache.internal';

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders() });
    if (url.pathname !== '/api/fantasy-now' || (req.method !== 'GET' && req.method !== 'HEAD')) {
      return json({ error: 'not found' }, 404, 'no-store');
    }

    const cache = caches.default;
    const freshKey = new Request(`${CACHE_ORIGIN}/fresh`);
    const lastGoodKey = new Request(`${CACHE_ORIGIN}/last-good`);

    const hit = await cache.match(freshKey);
    if (hit) return withCors(hit);

    try {
      const body = await buildNow(env.SLEEPER_USERNAME || DEFAULT_USERNAME);
      const res = json(body, 200, `public, max-age=${RESPONSE_TTL}`);
      ctx.waitUntil(Promise.all([
        cache.put(freshKey, res.clone()),
        cache.put(lastGoodKey, json(body, 200, `public, max-age=${LAST_GOOD_TTL}`)),
      ]));
      return res;
    } catch (err) {
      // Serve the last good payload (its "updated" shows how old it is).
      const stale = await cache.match(lastGoodKey);
      if (stale) {
        const body = await stale.json();
        return json({ ...body, stale: true }, 200, 'no-store');
      }
      return json({
        updated: isoNow(), week: null, seasonType: 'off', leagues: [],
        error: 'upstream unavailable',
      }, 200, 'no-store');
    }
  },
};

async function buildNow(username) {
  const state = await getJSON(`${SLEEPER}/state/nfl`);
  const season = state.season;
  const week = Number(state.display_week || state.week) || null;
  const seasonType = state.season_type === 'regular' || state.season_type === 'post'
    ? state.season_type
    : 'off'; // "pre" and "off" both count as offseason for the card

  if (seasonType === 'off') return { updated: isoNow(), week, seasonType, leagues: [] };

  const user = await getJSON(`${SLEEPER}/user/${encodeURIComponent(username)}`);
  if (!user || !user.user_id) throw new Error('user not found');
  const userId = user.user_id;

  const [allLeagues, schedule] = await Promise.all([
    getJSON(`${SLEEPER}/user/${userId}/leagues/nfl/${season}`),
    loadSchedule(season, week, seasonType).catch(() => null),
  ]);
  const leagues = (allLeagues || []).filter(lg => lg.status !== 'complete');

  const data = await Promise.all(leagues.map(lg => leagueData(lg, userId, week)));
  const starters = data.flatMap(d => (d && d.myEntry && d.myEntry.starters) || []);
  const teamOf = schedule ? await playerTeams(starters).catch(() => null) : null;
  const rows = data.filter(Boolean).map(d => leagueRow(d, schedule, teamOf));
  return { updated: isoNow(), week, seasonType, leagues: rows };
}

async function leagueData(lg, userId, week) {
  const [rosters, users, matchups] = await Promise.all([
    getJSON(`${SLEEPER}/league/${lg.league_id}/rosters`),
    getJSON(`${SLEEPER}/league/${lg.league_id}/users`),
    getJSON(`${SLEEPER}/league/${lg.league_id}/matchups/${week}`),
  ]);
  const myRoster = (rosters || []).find(r => r.owner_id === userId);
  if (!myRoster) return null;

  const myEntry = (matchups || []).find(m => m.roster_id === myRoster.roster_id);
  const oppEntry = myEntry && myEntry.matchup_id != null
    ? matchups.find(m => m.matchup_id === myEntry.matchup_id && m.roster_id !== myRoster.roster_id)
    : null;
  return { lg, rosters, users, myEntry, oppEntry };
}

function leagueRow({ lg, rosters, users, myEntry, oppEntry }, schedule, teamOf) {
  const row = {
    name: LEAGUE_SHORT_NAMES[lg.name] || lg.name,
    me: round2(myEntry ? myEntry.points : 0),
    them: oppEntry ? round2(oppEntry.points) : null,
  };

  if (oppEntry) {
    const oppRoster = rosters.find(r => r.roster_id === oppEntry.roster_id);
    const oppUser = oppRoster && (users || []).find(u => u.user_id === oppRoster.owner_id);
    const name = oppUser && ((oppUser.metadata && oppUser.metadata.team_name) || oppUser.display_name);
    if (name && name.trim()) row.opponent = name.trim();
  }

  if (schedule && teamOf && myEntry && Array.isArray(myEntry.starters)) {
    const counts = starterCounts(myEntry.starters, teamOf, schedule);
    if (counts) Object.assign(row, counts);
  }
  return row;
}

// Counts starters whose game is live ("in") or hasn't kicked off ("pre").
function starterCounts(starters, teamOf, schedule) {
  let playing = 0, yetToPlay = 0;
  for (const pid of starters) {
    const team = teamOf[pid];
    if (team === undefined) return null; // lookup failed: leave counts out rather than guess
    if (!team) continue;                 // empty slot or free agent
    const state = schedule[team];        // missing => bye week
    if (state === 'in') playing++;
    else if (state === 'pre') yetToPlay++;
  }
  return { playing, yetToPlay };
}

// { pid: team|null } for every id given. Sleeper's full player list is ~15 MB,
// too big to parse here, so players are looked up one by one and remembered in
// a single cache entry (one read, at most one write, per request).
async function playerTeams(pids) {
  const cache = caches.default;
  const key = new Request(`${CACHE_ORIGIN}/player-teams`);
  const hit = await cache.match(key);
  const known = hit ? await hit.json().catch(() => ({})) : {};
  const out = {};
  const missing = [];
  for (const pid of new Set(pids)) {
    if (!pid || pid === '0') out[pid] = null;
    else if (/^[A-Z]{2,3}$/.test(pid)) out[pid] = pid; // team defense id is the team
    else if (pid in known) out[pid] = known[pid];
    else missing.push(pid);
  }
  if (missing.length) {
    const found = await Promise.all(missing.map(pid =>
      getJSON(SLEEPER_PLAYER + encodeURIComponent(pid)).then(p => (p && p.team) || null, () => undefined)));
    let added = false;
    missing.forEach((pid, i) => {
      out[pid] = found[i];
      if (found[i] !== undefined) { known[pid] = found[i]; added = true; }
    });
    if (added) await cache.put(key, json(known, 200, `public, max-age=${PLAYER_TEAM_TTL}`));
  }
  return out;
}

// { TEAM: "pre" | "in" | "post" } for this NFL week.
async function loadSchedule(season, week, seasonType) {
  const espnType = seasonType === 'post' ? 3 : 2;
  const data = await getJSON(`${ESPN_SCOREBOARD}?week=${week}&dates=${season}&seasontype=${espnType}`);
  const map = {};
  for (const ev of data.events || []) {
    const comp = ev.competitions && ev.competitions[0];
    const state = comp && comp.status && comp.status.type && comp.status.type.state;
    if (!state) continue;
    for (const c of comp.competitors || []) {
      const abbr = c.team && c.team.abbreviation;
      if (abbr) map[ESPN_TO_SLEEPER[abbr] || abbr] = state;
    }
  }
  return map;
}

async function getJSON(url) {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function isoNow() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  };
}

function withCors(res) {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(corsHeaders())) out.headers.set(k, v);
  return out;
}

function json(body, status, cacheControl) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
      ...corsHeaders(),
    },
  });
}
