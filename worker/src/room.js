/**
 * PlayoffRoom — Cloudflare Durable Object
 *
 * One instance per playoff pool, keyed by roomId.
 * Manages room state, WebSocket connections, and snake draft logic.
 *
 * Roster limits per team: QB×2, RB×3, WR×3, TE×2 (10 total).
 * One NFL team per fantasy team — can't draft two players from the same NFL team.
 *
 * Who is asking comes from two headers the main worker sets after reading the
 * FF Historian session (it strips any the client sent): X-PF-User (user id) and
 * X-PF-Admin ('1' for the Site Lead). A commissioner is whoever holds the
 * commissioner code, the account that created the pool, or the Site Lead.
 *
 * HTTP routes (all under /api/playoff/rooms/:id):
 *   POST /init      → initialize room state (internal)
 *   GET             → public state
 *   DELETE          → delete room (commissioner)
 *   GET  /summary   → name, season, status, picks (for pool lists)
 *   GET  /session   → the caller's team token + commissioner flag (+ codes)
 *   GET  /admin     → full state incl. codes (Site Lead)
 *   POST /claim     → claim a team slot, get sessionToken
 *   POST /undo      → undo last pick (commissioner)
 *   POST /scoring   → replace the pool's scoring (commissioner)
 *   GET  /ws        → WebSocket for live draft
 */

// ── Scoring ───────────────────────────────────────────────────────────────────
// Points per unit. Keys are Sleeper's stat names; bonus_rec_* is added per catch
// for that position on top of `rec`.
export const DEFAULT_SCORING = {
  pass_yd: 0.05, pass_td: 6, pass_int: -2,
  rush_yd: 0.1, rush_td: 6, fum_lost: -2,
  rec_yd: 0.1, rec_td: 6, rec: 1,
  bonus_rec_rb: 0, bonus_rec_wr: 0, bonus_rec_te: 0.75,
};

// Any missing or unreadable value falls back to the default; values are capped
// so a typo (60 per yard) can't produce absurd totals.
export function sanitizeScoring(input) {
  const out = {};
  for (const [k, def] of Object.entries(DEFAULT_SCORING)) {
    const v = Number(input?.[k]);
    out[k] = Number.isFinite(v) ? Math.max(-20, Math.min(20, Math.round(v * 1000) / 1000)) : def;
  }
  return out;
}

export class PlayoffRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Map(); // sessionId -> WebSocket
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === '/init' && request.method === 'POST') {
      const room = await request.json();
      await this.state.storage.put('room', room);
      await this.state.storage.setAlarm(room.expiresAt);
      return ok({ ok: true });
    }

    if (request.headers.get('Upgrade') === 'websocket') {
      return this.handleWebSocket(request);
    }

    const parts = url.pathname.split('/').filter(Boolean);
    // /api/playoff/rooms/:id        → parts[3] = id, parts[4] = undefined
    // /api/playoff/rooms/:id/claim  → parts[4] = 'claim'
    const action = parts[4] || '';
    const m = request.method;

    if (!action) {
      if (m === 'GET') return this.getState();
      if (m === 'DELETE') return this.deleteRoom(request);
    }
    if (action === 'summary' && m === 'GET') return this.getSummary();
    if (action === 'session' && m === 'GET') return this.getSession(request);
    if (action === 'admin'   && m === 'GET') return this.getAdmin(request);
    if (action === 'claim'   && m === 'POST') return this.claimSlot(request);
    if (action === 'undo'    && m === 'POST') return this.undoPick(request);
    if (action === 'scoring' && m === 'POST') return this.setScoring(request);

    return new Response('Not found', { status: 404 });
  }

  // ── Who is asking ──────────────────────────────────────────────────────────

  isCommish(room, request, body) {
    const user = request.headers.get('X-PF-User');
    if (request.headers.get('X-PF-Admin') === '1') return true;
    if (user && room.ownerUserId && room.ownerUserId === user) return true;
    return !!body?.commissionerCode && body.commissionerCode === room.commissionerCode;
  }

  // ── State ──────────────────────────────────────────────────────────────────

  async getState() {
    const room = await this.state.storage.get('room');
    if (!room) return new Response('Room not found', { status: 404 });
    return ok(this.publicState(room));
  }

  async getSummary() {
    const room = await this.state.storage.get('room');
    if (!room) return new Response('Room not found', { status: 404 });
    return ok({
      roomId: room.roomId, name: room.name, season: room.season, numTeams: room.numTeams,
      status: room.status, picks: room.picks.length, totalPicks: room.numTeams * PICKS_PER_TEAM,
      claimed: room.teamSlots.filter(s => s.claimed).length, expiresAt: room.expiresAt,
    });
  }

  // The caller's identity in this room, for a signed-in user or the Site Lead
  async getSession(request) {
    const room = await this.state.storage.get('room');
    if (!room) return new Response('Room not found', { status: 404 });
    const user = request.headers.get('X-PF-User');
    const commish = this.isCommish(room, request, null);
    const slot = user ? room.teamSlots.find(s => s.userId === user && s.sessionToken) : null;
    return ok({
      commissioner: commish,
      admin: request.headers.get('X-PF-Admin') === '1',
      owner: !!(user && room.ownerUserId === user),
      sessionToken: slot?.sessionToken || null,
      slotIndex: slot ? slot.index : -1,
      codes: commish ? room.teamSlots.map(s => ({ name: s.name, claimCode: s.claimCode, claimed: !!s.claimed })) : null,
    });
  }

  // Everything except live session tokens, for troubleshooting
  async getAdmin(request) {
    if (request.headers.get('X-PF-Admin') !== '1') return new Response('Unauthorized', { status: 401 });
    const room = await this.state.storage.get('room');
    if (!room) return new Response('Room not found', { status: 404 });
    return ok({
      ...room,
      scoring: room.scoring || DEFAULT_SCORING,
      teamSlots: room.teamSlots.map(({ sessionToken, ...rest }) => ({ ...rest, hasToken: !!sessionToken })),
      connections: this.sessions.size,
    });
  }

  async deleteRoom(request) {
    const body = await request.json().catch(() => ({}));
    const room = await this.state.storage.get('room');
    if (!room) return new Response('Room not found', { status: 404 });
    if (!this.isCommish(room, request, body)) return new Response('Unauthorized', { status: 401 });
    for (const ws of this.sessions.values()) {
      try { ws.close(1000, 'Room deleted'); } catch {}
    }
    this.sessions.clear();
    await this.state.storage.deleteAll();
    return ok({ ok: true });
  }

  async claimSlot(request) {
    const { claimCode } = await request.json().catch(() => ({}));
    const room = await this.state.storage.get('room');
    if (!room) return new Response('Room not found', { status: 404 });

    const slot = room.teamSlots.find(s => s.claimCode === String(claimCode || '').toUpperCase());
    if (!slot) return new Response('Invalid claim code', { status: 403 });

    if (!slot.sessionToken) {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      slot.sessionToken = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
      slot.claimed = true;
    }
    // A signed-in user's team follows their account to any device. One team per
    // account per pool: claiming another moves them.
    const user = request.headers.get('X-PF-User');
    if (user) {
      for (const s of room.teamSlots) if (s.userId === user && s !== slot) s.userId = null;
      slot.userId = user;
    }
    await this.state.storage.put('room', room);
    this.broadcast({ type: 'state', room: this.publicState(room) });

    return ok({ sessionToken: slot.sessionToken, slotIndex: slot.index, slotName: slot.name });
  }

  async undoPick(request) {
    const body = await request.json().catch(() => ({}));
    const room = await this.state.storage.get('room');
    if (!room) return new Response('Room not found', { status: 404 });
    if (!this.isCommish(room, request, body)) return new Response('Unauthorized', { status: 401 });
    if (!room.picks.length) return new Response('No picks to undo', { status: 400 });

    const last = room.picks.pop();
    const asset = room.assets.find(a => a.id === last.assetId);
    if (asset) asset.pickedBy = null;
    room.currentOverallPick = last.overallPick;
    if (room.status === 'complete') room.status = 'active';

    await this.state.storage.put('room', room);
    this.broadcast({ type: 'state', room: this.publicState(room) });
    return ok({ ok: true });
  }

  // Scores are computed in the browser from box scores, so a change applies to
  // every game, past ones included.
  async setScoring(request) {
    const body = await request.json().catch(() => ({}));
    const room = await this.state.storage.get('room');
    if (!room) return new Response('Room not found', { status: 404 });
    if (!this.isCommish(room, request, body)) return new Response('Unauthorized', { status: 401 });
    room.scoring = sanitizeScoring(body.scoring);
    await this.state.storage.put('room', room);
    this.broadcast({ type: 'state', room: this.publicState(room) });
    return ok({ ok: true, scoring: room.scoring });
  }

  // ── WebSocket ──────────────────────────────────────────────────────────────

  async handleWebSocket(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    const sid = Math.random().toString(36).slice(2);
    this.sessions.set(sid, server);

    const room = await this.state.storage.get('room');
    if (!room) {
      server.send(JSON.stringify({ type: 'error', message: 'Room not found' }));
      server.close(1008, 'Room not found');
    } else {
      server.send(JSON.stringify({ type: 'state', room: this.publicState(room) }));
    }

    server.addEventListener('message', async evt => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === 'pick') await this.processPick(msg.assetId, msg.sessionToken, server);
      } catch {}
    });

    server.addEventListener('close', () => this.sessions.delete(sid));
    server.addEventListener('error', () => this.sessions.delete(sid));

    return new Response(null, { status: 101, webSocket: client });
  }

  // ── Draft Logic ────────────────────────────────────────────────────────────

  async processPick(assetId, sessionToken, senderWs) {
    const room = await this.state.storage.get('room');
    if (!room || room.status === 'complete') return;

    const slot = sessionToken ? room.teamSlots.find(s => s.sessionToken === sessionToken) : null;
    if (!slot) {
      senderWs?.send(JSON.stringify({ type: 'error', message: 'Unauthorized' }));
      return;
    }

    const expectedSlot = snakeSlot(room.currentOverallPick, room.numTeams, room.draftOrder);
    if (slot.index !== expectedSlot) {
      senderWs?.send(JSON.stringify({ type: 'error', message: 'Not your turn' }));
      return;
    }

    const asset = room.assets.find(a => a.id === assetId && a.pickedBy === null);
    if (!asset) {
      senderWs?.send(JSON.stringify({ type: 'error', message: 'Player not available' }));
      return;
    }

    // Position limit check
    const myPicks = room.assets.filter(a => a.pickedBy === slot.index);
    const posCount = myPicks.filter(a => a.position === asset.position).length;
    if (posCount >= (POS_LIMITS[asset.position] ?? 99)) {
      senderWs?.send(JSON.stringify({ type: 'error', message: `Position limit reached for ${asset.position}` }));
      return;
    }

    // NFL team uniqueness check
    const myNflTeams = new Set(myPicks.map(a => a.nflTeam).filter(Boolean));
    if (asset.nflTeam && myNflTeams.has(asset.nflTeam)) {
      senderWs?.send(JSON.stringify({ type: 'error', message: `Already have a player from ${asset.nflTeam}` }));
      return;
    }

    asset.pickedBy = slot.index;
    const pick0 = room.currentOverallPick - 1;
    room.picks.push({
      overallPick: room.currentOverallPick,
      round: Math.floor(pick0 / room.numTeams) + 1,
      pickInRound: (pick0 % room.numTeams) + 1,
      slotIndex: slot.index,
      assetId,
      timestamp: Date.now(),
    });
    room.currentOverallPick++;

    // Draft ends when every team has 10 players (numTeams * 10 total picks)
    if (room.picks.length >= room.numTeams * PICKS_PER_TEAM) {
      room.status = 'complete';
    }

    await this.state.storage.put('room', room);
    this.broadcast({ type: 'state', room: this.publicState(room) });
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  publicState(room) {
    return {
      ...room,
      commissionerCode: undefined,
      ownerUserId: undefined,
      scoring: room.scoring || DEFAULT_SCORING,
      teamSlots: room.teamSlots.map(({ claimCode, sessionToken, userId, ...rest }) => rest),
    };
  }

  broadcast(msg) {
    const text = JSON.stringify(msg);
    for (const [sid, ws] of this.sessions) {
      try { ws.send(text); } catch { this.sessions.delete(sid); }
    }
  }

  async alarm() {
    const room = await this.state.storage.get('room');
    await this.state.storage.deleteAll();
    if (room?.roomId && this.env.DB) {
      await this.env.DB.prepare('UPDATE playoff_pools SET deleted_at = ? WHERE room_id = ?')
        .bind(Date.now(), room.roomId).run().catch(() => {});
    }
  }
}

// ── Constants ─────────────────────────────────────────────────────────────────

const PICKS_PER_TEAM = 10; // 2 QB + 3 RB + 3 WR + 2 TE
const POS_LIMITS = { QB: 2, RB: 3, WR: 3, TE: 2 };

// ── Pure helpers ──────────────────────────────────────────────────────────────

function snakeSlot(overallPick, numTeams, draftOrder) {
  const pick0 = overallPick - 1;
  const round = Math.floor(pick0 / numTeams);
  const pos   = pick0 % numTeams;
  const idx   = round % 2 === 0 ? pos : (numTeams - 1 - pos);
  return draftOrder[idx];
}

function ok(body) {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
  });
}
