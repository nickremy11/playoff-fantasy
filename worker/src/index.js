import { PlayoffRoom, sanitizeScoring } from './room.js';
export { PlayoffRoom };

// ── Sign-in ───────────────────────────────────────────────────────────────────
// The FF Historian account: helper signs people in and sets sh_session on
// .ffhistorian.com; this worker only reads it from the shared D1 database.
// Pools work signed out too — then the commissioner code and claim codes are
// the only identity.

async function getAuthUser(request, env) {
  const m = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)sh_session=([^;]+)/);
  if (!m || !env.DB) return null;
  const row = await env.DB.prepare(
    `SELECT s.user_id, s.expires_at, u.email, u.name, u.is_admin
     FROM sessions s JOIN users u ON s.user_id = u.id WHERE s.id = ?`
  ).bind(m[1]).first().catch(() => null);
  if (!row || row.expires_at < Date.now()) return null;
  return { id: row.user_id, email: row.email, name: row.name, isAdmin: !!row.is_admin };
}

// A Durable Object request carrying who is asking. Client-sent X-PF-* headers
// are dropped first so nobody can claim to be someone else.
function doRequest(request, user, body) {
  const headers = new Headers(request.headers);
  headers.delete('X-PF-User'); headers.delete('X-PF-Admin');
  if (user) headers.set('X-PF-User', user.id);
  if (user?.isAdmin) headers.set('X-PF-Admin', '1');
  return new Request(request.url, { method: request.method, headers, body });
}

async function roomSummary(env, roomId) {
  const stub = env.PLAYOFF_ROOM.get(env.PLAYOFF_ROOM.idFromName(roomId));
  const r = await stub.fetch(new Request(`http://do/api/playoff/rooms/${roomId}/summary`)).catch(() => null);
  return r?.ok ? r.json() : null;
}


// ── CORS ──────────────────────────────────────────────────────────────────────

function corsHeaders(origin) {
  const allowed = ['https://playoff.ffhistorian.com', 'https://ffhistorian.com'];
  const o = allowed.includes(origin) ? origin : '*';
  return {
    'Access-Control-Allow-Origin': o,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}

function jsonResp(data, status = 200, origin = '') {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
  });
}

function errResp(msg, status = 400, origin = '') {
  return jsonResp({ error: msg }, status, origin);
}

// ESPN abbreviation → Sleeper's, where they differ
const sleeperTeam = abbr => (abbr === 'WSH' ? 'WAS' : abbr);

// ESPN playoff week numbers (4 is the Pro Bowl)
const PLAYOFF_WEEKS = [
  [1, 'Wild Card'], [2, 'Divisional'], [3, 'Conference Championship'], [5, 'Super Bowl'],
];

// `dates` picks the season; ESPN ignores `season` and returns the current one
const scoreboardUrl = (week, season) =>
  `https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?seasontype=3&week=${week}&dates=${encodeURIComponent(season)}`;

// ── Main fetch ────────────────────────────────────────────────────────────────

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    const user = await getAuthUser(request, env);

    // POST /api/playoff/rooms  — create a new league
    if (path === '/api/playoff/rooms' && request.method === 'POST') {
      return handleCreateRoom(request, env, origin, user);
    }

    // GET /api/playoff/me  — who is signed in (null when nobody)
    if (path === '/api/playoff/me' && request.method === 'GET') {
      return jsonResp({ user: user && { email: user.email, name: user.name, isAdmin: user.isAdmin } }, 200, origin);
    }

    // GET /api/playoff/my-pools  — pools I created or joined
    if (path === '/api/playoff/my-pools' && request.method === 'GET') {
      if (!user) return errResp('Sign in to see your pools', 401, origin);
      return handleMyPools(env, origin, user);
    }

    // Site Lead: every pool, and one pool's full state
    if (path === '/api/playoff/admin/pools' && request.method === 'GET') {
      if (!user?.isAdmin) return errResp('Site Lead only', 403, origin);
      return handleAdminPools(env, origin);
    }
    const adminMatch = path.match(/^\/api\/playoff\/admin\/pools\/([a-z0-9]+)$/);
    if (adminMatch && request.method === 'GET') {
      if (!user?.isAdmin) return errResp('Site Lead only', 403, origin);
      return handleAdminPool(request, env, origin, user, adminMatch[1]);
    }

    // GET /api/playoff/schedule
    if (path === '/api/playoff/schedule' && request.method === 'GET') {
      return handleSchedule(request, env, origin);
    }

    // GET /api/playoff/boxscore
    if (path === '/api/playoff/boxscore' && request.method === 'GET') {
      return handleBoxscore(request, env, origin);
    }

    // /api/playoff/rooms/:id[/action]  — proxy to Durable Object
    const roomMatch = path.match(/^\/api\/playoff\/rooms\/([^/]+)(\/.*)?$/);
    if (roomMatch) {
      return handleRoomProxy(request, env, origin, roomMatch[1], roomMatch[2] || '', user);
    }

    return new Response('Not found', { status: 404 });
  },
};

// ── Create Room ───────────────────────────────────────────────────────────────

async function handleCreateRoom(request, env, origin, user) {
  let body;
  try { body = await request.json(); } catch { return errResp('Invalid JSON', 400, origin); }

  const { name, numTeams, teamNames, season } = body;
  if (!name || !numTeams || !teamNames || !season) {
    return errResp('Missing required fields: name, numTeams, teamNames, season', 400, origin);
  }
  if (!Number.isInteger(numTeams) || numTeams < 4 || numTeams > 6) {
    return errResp('numTeams must be 4, 5 or 6', 400, origin);
  }
  if (!Array.isArray(teamNames) || teamNames.length !== numTeams) {
    return errResp('teamNames must be an array with numTeams entries', 400, origin);
  }

  // Build player pool from Sleeper + ESPN
  let assets;
  try {
    assets = await buildPlayerPool(String(season), env);
  } catch (e) {
    return errResp(`Failed to build player pool: ${e.message}`, 502, origin);
  }

  if (!assets.length) {
    return errResp('No players found. Playoff teams may not be set yet for this season.', 404, origin);
  }

  // Generate room
  const roomId = generateId(10);
  const commissionerCode = generateCode(8);
  const teamSlots = teamNames.map((tname, i) => ({
    index: i,
    name: String(tname).slice(0, 40),
    claimCode: generateCode(6),
    sessionToken: null,
    claimed: false,
  }));

  const room = {
    roomId,
    commissionerCode,
    name: String(name).slice(0, 60),
    season: String(season),
    numTeams,
    status: 'active',
    currentOverallPick: 1,
    expiresAt: Date.now() + 90 * 24 * 60 * 60 * 1000, // 90 days
    teamSlots,
    draftOrder: teamSlots.map((_, i) => i),
    assets,
    picks: [],
    scoring: sanitizeScoring(body.scoring),
    ownerUserId: user?.id || null,
    createdAt: Date.now(),
  };

  const doId = env.PLAYOFF_ROOM.idFromName(roomId);
  const stub = env.PLAYOFF_ROOM.get(doId);
  await stub.fetch(new Request('http://do/init', {
    method: 'POST',
    body: JSON.stringify(room),
    headers: { 'Content-Type': 'application/json' },
  }));

  // The pool index (My Pools, Site Lead). Guest pools are listed too, owner null.
  if (env.DB) {
    await env.DB.prepare(
      `INSERT INTO playoff_pools (room_id, owner_user_id, name, season, num_teams, created_at) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(roomId, room.ownerUserId, room.name, room.season, numTeams, room.createdAt).run()
      .catch(e => console.log('[playoff] pool index insert failed', e.message));
  }

  return jsonResp({
    roomId,
    commissionerCode,
    teamSlots: teamSlots.map(s => ({ name: s.name, claimCode: s.claimCode })),
  }, 200, origin);
}

// ── Room Proxy ────────────────────────────────────────────────────────────────

async function handleRoomProxy(request, env, origin, roomId, rest, user) {
  const doId = env.PLAYOFF_ROOM.idFromName(roomId);
  const stub = env.PLAYOFF_ROOM.get(doId);

  // WebSocket upgrade — forward directly
  if (request.headers.get('Upgrade') === 'websocket') {
    return stub.fetch(request);
  }

  const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await request.text();
  const resp = await stub.fetch(doRequest(request, user, body));

  // Keep the pool index in step
  if (resp.ok && env.DB) {
    if (rest === '/claim' && user) {
      const res = await resp.clone().json().catch(() => null);
      if (res) {
        await env.DB.prepare('DELETE FROM playoff_pool_members WHERE room_id = ? AND user_id = ?').bind(roomId, user.id).run().catch(() => {});
        await env.DB.prepare('INSERT INTO playoff_pool_members (room_id, user_id, slot_index, joined_at) VALUES (?, ?, ?, ?)')
          .bind(roomId, user.id, res.slotIndex, Date.now()).run().catch(() => {});
      }
    }
    if (!rest && request.method === 'DELETE') {
      await env.DB.prepare('UPDATE playoff_pools SET deleted_at = ? WHERE room_id = ?').bind(Date.now(), roomId).run().catch(() => {});
    }
  }

  // Pass through non-JSON responses (errors, 404, etc.)
  const ct = resp.headers.get('Content-Type') || '';
  if (!ct.includes('application/json')) {
    return new Response(resp.body, {
      status: resp.status,
      headers: { ...Object.fromEntries(resp.headers), ...corsHeaders(origin) },
    });
  }

  const data = await resp.json();
  return jsonResp(data, resp.status, origin);
}

// ── Pool lists ────────────────────────────────────────────────────────────────

async function handleMyPools(env, origin, user) {
  const { results } = await env.DB.prepare(
    `SELECT p.room_id, p.name, p.season, p.num_teams, p.created_at, p.owner_user_id, m.slot_index
     FROM playoff_pools p LEFT JOIN playoff_pool_members m ON m.room_id = p.room_id AND m.user_id = ?
     WHERE p.deleted_at IS NULL AND (p.owner_user_id = ? OR m.user_id IS NOT NULL)
     ORDER BY p.created_at DESC LIMIT 100`
  ).bind(user.id, user.id).all();
  const pools = await Promise.all(results.map(async r => {
    const sum = await roomSummary(env, r.room_id);
    return {
      roomId: r.room_id, name: r.name, season: r.season, numTeams: r.num_teams, createdAt: r.created_at,
      commissioner: r.owner_user_id === user.id, slotIndex: r.slot_index ?? -1,
      status: sum ? sum.status : 'gone', picks: sum?.picks ?? null, totalPicks: sum?.totalPicks ?? null,
    };
  }));
  return jsonResp({ pools: pools.filter(p => p.status !== 'gone') }, 200, origin);
}

async function handleAdminPools(env, origin) {
  const { results } = await env.DB.prepare(
    `SELECT p.*, u.email AS owner_email,
       (SELECT COUNT(*) FROM playoff_pool_members m WHERE m.room_id = p.room_id) AS members
     FROM playoff_pools p LEFT JOIN users u ON u.id = p.owner_user_id
     ORDER BY p.created_at DESC LIMIT 500`
  ).all();
  const pools = await Promise.all(results.map(async r => {
    const sum = r.deleted_at ? null : await roomSummary(env, r.room_id);
    return {
      roomId: r.room_id, name: r.name, season: r.season, numTeams: r.num_teams,
      createdAt: r.created_at, deletedAt: r.deleted_at, ownerEmail: r.owner_email || null,
      members: r.members, status: r.deleted_at ? 'deleted' : (sum ? sum.status : 'gone'),
      picks: sum?.picks ?? null, totalPicks: sum?.totalPicks ?? null, claimed: sum?.claimed ?? null,
      expiresAt: sum?.expiresAt ?? null,
    };
  }));
  return jsonResp({ pools }, 200, origin);
}

async function handleAdminPool(request, env, origin, user, roomId) {
  const stub = env.PLAYOFF_ROOM.get(env.PLAYOFF_ROOM.idFromName(roomId));
  const resp = await stub.fetch(doRequest(new Request(`http://do/api/playoff/rooms/${roomId}/admin`, { headers: request.headers }), user));
  if (!resp.ok) return errResp(await resp.text() || 'Room not found', resp.status, origin);
  const room = await resp.json();

  // Account emails for the commissioner and each claimed team
  const ids = [...new Set([room.ownerUserId, ...room.teamSlots.map(s => s.userId)].filter(Boolean))];
  const emails = {};
  if (ids.length) {
    const { results } = await env.DB.prepare(
      `SELECT id, email FROM users WHERE id IN (${ids.map(() => '?').join(',')})`
    ).bind(...ids).all();
    for (const r of results) emails[r.id] = r.email;
  }
  room.ownerEmail = emails[room.ownerUserId] || null;
  for (const s of room.teamSlots) s.email = emails[s.userId] || null;
  return jsonResp(room, 200, origin);
}

// ── Playoff Schedule ──────────────────────────────────────────────────────────

async function handleSchedule(request, env, origin) {
  const url = new URL(request.url);
  const season = url.searchParams.get('season') || new Date().getFullYear();
  const cacheKey = `sched2_${season}`;

  const cached = await env.PLAYOFF_KV.get(cacheKey, 'json').catch(() => null);
  if (cached) return jsonResp(cached, 200, origin);

  const fetches = PLAYOFF_WEEKS.map(([w]) =>
    fetch(scoreboardUrl(w, season))
      .then(r => r.ok ? r.json() : { events: [] })
      .catch(() => ({ events: [] }))
  );

  const results = await Promise.all(fetches);
  const games = [];

  for (const [i, data] of results.entries()) {
    const weekName = PLAYOFF_WEEKS[i][1];
    const weekNum = i + 1;
    for (const event of (data.events || [])) {
      const comp = event.competitions?.[0];
      if (!comp) continue;
      const home = comp.competitors?.find(c => c.homeAway === 'home');
      const away = comp.competitors?.find(c => c.homeAway === 'away');
      games.push({
        id: event.id,
        week: weekNum,
        weekName,
        date: event.date,
        completed: event.status?.type?.completed ?? false,
        homeTeam: sleeperTeam(home?.team?.abbreviation),
        awayTeam: sleeperTeam(away?.team?.abbreviation),
        homeScore: home?.score ?? null,
        awayScore: away?.score ?? null,
      });
    }
  }

  // Cache for 5 min while games are live; longer once SB is done
  const allDone = games.length > 0 && games.every(g => g.completed);
  await env.PLAYOFF_KV.put(cacheKey, JSON.stringify(games), {
    expirationTtl: allDone ? 86400 * 30 : 300,
  });

  return jsonResp(games, 200, origin);
}

// ── Box Score ─────────────────────────────────────────────────────────────────

async function handleBoxscore(request, env, origin) {
  const url = new URL(request.url);
  const eventId = url.searchParams.get('event');
  if (!eventId) return errResp('Missing event ID', 400, origin);

  const cacheKey = `box2_${eventId}`;
  const cached = await env.PLAYOFF_KV.get(cacheKey, 'json').catch(() => null);
  if (cached) return jsonResp(cached, 200, origin);

  const r = await fetch(
    `https://site.api.espn.com/apis/site/v2/sports/football/nfl/summary?event=${encodeURIComponent(eventId)}`
  );
  if (!r.ok) return errResp('ESPN fetch failed', 502, origin);

  const data = await r.json();
  const completed = data.header?.competitions?.[0]?.status?.type?.completed ?? false;

  // Build player stats map: fullName -> { team, passing, rushing, receiving, fumbles }
  const playerStats = {};
  for (const teamData of (data.boxscore?.players || [])) {
    const teamAbbr = teamData.team?.abbreviation;
    for (const group of (teamData.statistics || [])) {
      const groupName = group.name; // 'passing', 'rushing', 'receiving', 'fumbles'
      const keys = group.keys || [];
      for (const entry of (group.athletes || [])) {
        const name = entry.athlete?.displayName;
        if (!name) continue;
        if (!playerStats[name]) playerStats[name] = { team: teamAbbr };
        const stats = {};
        (entry.stats || []).forEach((val, i) => { stats[keys[i]] = val; });
        playerStats[name][groupName] = stats;
      }
    }
  }

  await env.PLAYOFF_KV.put(cacheKey, JSON.stringify(playerStats), {
    expirationTtl: completed ? 86400 * 30 : 60,
  });

  return jsonResp(playerStats, 200, origin);
}

// ── Player Pool Builder ───────────────────────────────────────────────────────

async function buildPlayerPool(season, env) {
  const [playoffTeams, players, seasonStats] = await Promise.all([
    getPlayoffTeams(season, env),
    getSleeperPlayers(env),
    getSeasonStats(season, env),
  ]);

  if (!playoffTeams.length) throw new Error('Playoff teams not yet available for this season');

  const playoffSet = new Set(playoffTeams.map(t => t.toUpperCase()));
  const POSITIONS = new Set(['QB', 'RB', 'WR', 'TE']);
  const assets = [];

  for (const [pid, player] of Object.entries(players)) {
    const pos = normalizePos(player);
    if (!POSITIONS.has(pos)) continue;

    const playerTeam = (player.team || '').toUpperCase();
    if (!playerTeam || !playoffSet.has(playerTeam)) continue;

    // Skip players on IR or inactive without active designation
    if (player.injury_status === 'IR' || player.status === 'Inactive') continue;

    const stats = seasonStats[pid] || {};
    const seasonPts = calcFpts(stats, pos);
    const gp = stats.gp || 0;
    const line = {};
    for (const k of STAT_KEYS) if (stats[k]) line[k] = Math.round(stats[k] * 10) / 10;

    assets.push({
      id: pid,
      name: player.full_name || `${player.first_name || ''} ${player.last_name || ''}`.trim(),
      position: pos,
      nflTeam: player.team || '',
      age: player.age || null,
      seasonPts: Math.round(seasonPts * 10) / 10,
      gp,
      stats: line,
      pickedBy: null,
    });
  }

  // Sort by FPts/game descending, then by name
  assets.sort((a, b) => {
    const aGpg = a.gp > 0 ? a.seasonPts / a.gp : 0;
    const bGpg = b.gp > 0 ? b.seasonPts / b.gp : 0;
    return bGpg - aGpg || a.name.localeCompare(b.name);
  });

  return assets;
}

// Season stat line kept on every asset (Sleeper names; scoring keys match)
const STAT_KEYS = ['pass_yd','pass_td','pass_int','rush_yd','rush_td','rec','rec_yd','rec_td','fum_lost'];

function normalizePos(player) {
  const pos = (player.fantasy_positions?.[0] || player.position || '').toUpperCase();
  // Collapse any edge-case position strings
  if (pos === 'FB') return 'RB';
  return pos;
}

function calcFpts(stats, position) {
  const recPerReception = position === 'TE' ? 1.75 : 1.0; // TEP: +0.75 for TEs
  return (
    (stats.pass_yd  || 0) * 0.05 +
    (stats.pass_td  || 0) * 6 +
    (stats.pass_int || 0) * -2 +
    (stats.rush_yd  || 0) * 0.1 +
    (stats.rush_td  || 0) * 6 +
    (stats.rec      || 0) * recPerReception +
    (stats.rec_yd   || 0) * 0.1 +
    (stats.rec_td   || 0) * 6 +
    (stats.fum_lost || 0) * -2
  );
}

// ── ESPN Playoff Teams ────────────────────────────────────────────────────────

async function getPlayoffTeams(season, env) {
  const cacheKey = `pteams2_${season}`;
  const cached = await env.PLAYOFF_KV.get(cacheKey, 'json').catch(() => null);
  if (cached) return cached;

  // Wild Card (week 1) lists 12 teams; the two top seeds have a bye
  const teams = new Set();
  const sbResp = await fetch(scoreboardUrl(1, season)).catch(() => null);
  if (sbResp?.ok) {
    const sbData = await sbResp.json();
    for (const event of (sbData.events || [])) {
      for (const comp of (event.competitions || [])) {
        for (const c of (comp.competitors || [])) {
          const abbr = c.team?.abbreviation;
          if (abbr && abbr !== 'TBD') teams.add(sleeperTeam(abbr.toUpperCase()));
        }
      }
    }
  }
  const bracketSet = teams.size >= 12;

  // Standings give the bye teams, or all seeds 1–7 before the bracket is set
  const stResp = await fetch(
    `https://site.api.espn.com/apis/v2/sports/football/nfl/standings?season=${encodeURIComponent(season)}`
  ).catch(() => null);

  if (!stResp?.ok) return [];

  const stData = await stResp.json();
  for (const conference of (stData.children || [])) {
    // Standings may be nested by division
    const entries = conference.standings?.entries ||
      (conference.children || []).flatMap(d => d.standings?.entries || []);
    for (const entry of entries) {
      const abbr = entry.team?.abbreviation;
      const seed = entry.stats?.find(s => s.name === 'playoffSeed')?.value;
      if (abbr && seed >= 1 && seed <= (bracketSet ? 1 : 7)) teams.add(sleeperTeam(abbr.toUpperCase()));
    }
  }

  const playoffTeams = [...teams];
  if (playoffTeams.length < 14) return [];

  // Cache 30 days once the bracket is real, 1 hour for the estimate
  await env.PLAYOFF_KV.put(cacheKey, JSON.stringify(playoffTeams), {
    expirationTtl: bracketSet ? 86400 * 30 : 3600,
  });

  return playoffTeams;
}

// ── Sleeper Players ───────────────────────────────────────────────────────────

async function getSleeperPlayers(env) {
  const cacheKey = 'sleeper_players';
  const cached = await env.PLAYOFF_KV.get(cacheKey, 'json').catch(() => null);
  if (cached) return cached;

  const r = await fetch('https://api.sleeper.app/v1/players/nfl');
  if (!r.ok) throw new Error('Sleeper players fetch failed');
  const data = await r.json();

  // Cache 2 hours
  await env.PLAYOFF_KV.put(cacheKey, JSON.stringify(data), { expirationTtl: 7200 });
  return data;
}

// ── Sleeper Season Stats ──────────────────────────────────────────────────────

async function getSeasonStats(season, env) {
  const cacheKey = `szn_stats_${season}`;
  const cached = await env.PLAYOFF_KV.get(cacheKey, 'json').catch(() => null);
  if (cached) return cached;

  // Fetch all 18 regular season weeks in parallel
  const statKeys = [...STAT_KEYS, 'gp'];
  const weekFetches = Array.from({ length: 18 }, (_, i) =>
    fetch(`https://api.sleeper.app/v1/stats/nfl/regular/${season}/${i + 1}`)
      .then(r => r.ok ? r.json() : {})
      .catch(() => ({}))
  );

  const weekResults = await Promise.all(weekFetches);
  const agg = {};

  for (const weekData of weekResults) {
    for (const [pid, stats] of Object.entries(weekData)) {
      if (!agg[pid]) agg[pid] = {};
      for (const k of statKeys) {
        agg[pid][k] = (agg[pid][k] || 0) + (Number(stats[k]) || 0);
      }
    }
  }

  // Cache 24 hours
  await env.PLAYOFF_KV.put(cacheKey, JSON.stringify(agg), { expirationTtl: 86400 });
  return agg;
}

// ── Utilities ─────────────────────────────────────────────────────────────────

function generateId(len = 10) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map(b => chars[b % chars.length]).join('');
}

function generateCode(len = 6) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1 lookalikes
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map(b => chars[b % chars.length]).join('');
}
