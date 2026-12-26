// Pure spy shootout game logic (no DOM or Three.js dependencies).
// Model coordinates: X east, Y north, Z up.

import {
  SPAWN_POS,
  WALK_SPEED,
  SPRINT_SPEED,
  EYE_HEIGHT,
  clamp,
  surfaceAt,
  resolveCollisions,
  SECRET_DOOR_IDS,
} from './physics.mjs';

// ---- Constants ----
export const MAG_SIZE = 12;
export const RELOAD_TIME = 1.4;
export const PLAYER_MAX_HP = 100;
export const PISTOL_DAMAGE = 34;
export const GUARD_HP = 68; // 2 shots to disperse
export const GUARD_RESPAWN = 120;
export const SIGHT_RANGE = 18;
export const SIGHT_HALF_ANGLE = 1.05; // rad
export const GUARD_SHOOT_RANGE = 16;
export const GUARD_DAMAGE = 9;
export const GUARD_FIRE_INTERVAL = 0.9;
export const DOC_PICK_RADIUS = 2.3;
export const EXTRACT_RADIUS = 4.5;

const MAX_SUBSTEP = 0.08;
const PLAYER_RADIUS = 0.35;
const GUARD_PATROL_SPEED = 2.0;
const GUARD_CHASE_SPEED = 5.2;
const GUARD_RETURN_SPEED = 3.5;
const GUARD_LOSE_TIME = 4.0;
const GUARD_HIT_RADIUS = 0.6;
const GUARD_HIT_Z_OFFSET = 1.3;
const GUARD_EYE_Z_OFFSET = 1.5;
const PLAYER_TARGET_Z_OFFSET = 1.4;
const PLAYER_DEAD_RESPAWN_TIME = 2.0;
const BULLET_MAX_DIST = 60;
const BULLET_WALL_STEP = 0.25;

export const FLOORS = Object.freeze([
  { label: 'B2', z: -9.2 },
  { label: 'B1', z: -4.6 },
  { label: 'F1', z: 0.0 },
  { label: 'F2', z: 4.85 },
  { label: 'F3', z: 9.55 },
  { label: 'F4', z: 14.2 },
  { label: 'F5', z: 18.75 },
  { label: 'Roof', z: 23.3 },
]);

export const DOC_CANDIDATES = Object.freeze([
  // F1
  { id: 'f1_libraryE', floor: 'F1', p: [47, 34.6, 0] },
  { id: 'f1_guardW', floor: 'F1', p: [-68, -5.5, 0] },
  { id: 'f1_chapel', floor: 'F1', p: [13.5, 24, 0] },
  { id: 'f1_kitchen', floor: 'F1', p: [-13.5, 24, 0] },
  // F2
  { id: 'f2_east', floor: 'F2', p: [47, 34.6, 4.85] },
  { id: 'f2_west', floor: 'F2', p: [-41.5, 26.9, 4.85] },
  { id: 'f2_kitchen', floor: 'F2', p: [-13.5, 24, 4.85] },
  // F3
  { id: 'f3_east', floor: 'F3', p: [47, 34.6, 9.55] },
  { id: 'f3_west', floor: 'F3', p: [-47, 34.6, 9.55] },
  { id: 'f3_center', floor: 'F3', p: [10, 4, 9.55] },
  // F4
  { id: 'f4_east', floor: 'F4', p: [44, 34.6, 14.2] },
  { id: 'f4_west', floor: 'F4', p: [-43, 26.9, 14.2] },
  { id: 'f4_center', floor: 'F4', p: [11, 4, 14.2] },
  // F5
  { id: 'f5_north', floor: 'F5', p: [13.5, 28, 18.75] },
  { id: 'f5_south', floor: 'F5', p: [-13.5, 4, 18.75] },
  // Roof
  { id: 'roof_main', floor: 'Roof', p: [8, 21, 23.3] },
  // B1
  { id: 'b1_crypt', floor: 'B1', p: [12, 23, -4.6] },
  { id: 'b1_inquisition', floor: 'B1', p: [12, 2.5, -4.6] },
  { id: 'b1_wine', floor: 'B1', p: [-12, 23, -4.6] },
  // B2
  { id: 'b2_rotunda', floor: 'B2', p: [0, 16, -9.2] },
  { id: 'b2_sanctum', floor: 'B2', p: [0, 30, -9.2] },
  { id: 'b2_west', floor: 'B2', p: [-13, 16, -9.2] },
]);

export const AUTOWALK_ROUTE = Object.freeze([
  [0, -72, 0],
  [0, -44.5, 0],
  [0, -20, 0],
  [0, -3.5, 0],
  [0, 4.5, 0],
]);

// ---- Helpers ----
function createPhysShim() {
  return {
    openDoors: [...SECRET_DOOR_IDS],
    ironGateB1Open: true,
    escapeGateB2Open: true,
    magicOpen: ['MagicDoor_01', 'MagicDoor_02'],
    frozen: ['gear_gate', 'b1_water_platform'],
    puzzles: { sluice: { level: 0 } },
  };
}

function floorIndex(z) {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < FLOORS.length; i++) {
    const d = Math.abs(z - FLOORS[i].z);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

export function floorLabel(z) {
  return FLOORS[floorIndex(z)].label;
}

function yawToward(dx, dy) {
  // forward = [-sin(yaw), cos(yaw)]
  return Math.atan2(-dx, dy);
}

function normalizeAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function isPreopenedTag(tag) {
  if (!tag) return false;
  if (tag.startsWith('secret_door_')) return true;
  if (tag.startsWith('magic_door_')) return true;
  return (
    tag === 'iron_gate_b1' ||
    tag === 'escape_gate_b2' ||
    tag === 'b1_water_gate' ||
    tag === 'freeze_gear_gate' ||
    tag === 'Boundary_South_IronGate'
  );
}

// ---- Document & Guards ----
export function pickDocument(rng = Math.random) {
  const r = clamp(Number(rng()) || 0, 0, 0.999999999);
  const idx = Math.floor(r * DOC_CANDIDATES.length);
  const c = DOC_CANDIDATES[idx];
  return {
    id: c.id,
    floor: c.floor,
    p: [c.p[0], c.p[1], c.p[2]],
  };
}

function makeGuard(id, role, floor, route, wi = 0) {
  const start = route[wi];
  const next = route[(wi + 1) % route.length];
  const yaw = next ? yawToward(next[0] - start[0], next[1] - start[1]) : 0;
  return {
    id,
    role,
    floor,
    x: start[0],
    y: start[1],
    z: start[2],
    yaw,
    route: route.map((p) => [p[0], p[1], p[2]]),
    wi,
    mode: 'patrol',
    hp: GUARD_HP,
    respawnTimer: 0,
    fireTimer: 0,
    loseTimer: 0,
    flash: 0,
    alerted: false,
    home: { x: start[0], y: start[1], z: start[2], wi },
  };
}

export function createGuards(doc) {
  const guards = [
    // Hall (2, opposite directions)
    makeGuard('hall_1', 'hall', 'F1', [
      [-6, -1.5, 0],
      [-6, 8, 0],
      [6, 8, 0],
      [6, -1.5, 0],
    ], 0),
    makeGuard('hall_2', 'hall', 'F1', [
      [6, 8, 0],
      [-6, 8, 0],
      [-6, -1.5, 0],
      [6, -1.5, 0],
    ], 0),
    // Corridors (5: F1..F5)
    makeGuard('corridor_f1', 'corridor', 'F1', [
      [24, 30.75, 0],
      [46, 30.75, 0],
    ], 0),
    makeGuard('corridor_f2', 'corridor', 'F2', [
      [24, 30.75, 4.85],
      [46, 30.75, 4.85],
    ], 0),
    makeGuard('corridor_f3', 'corridor', 'F3', [
      [24, 30.75, 9.55],
      [46, 30.75, 9.55],
    ], 0),
    makeGuard('corridor_f4', 'corridor', 'F4', [
      [24, 30.75, 14.2],
      [46, 30.75, 14.2],
    ], 0),
    makeGuard('corridor_f5', 'corridor', 'F5', [
      [-14, 15.4, 18.75],
      [-7, 15.4, 18.75],
    ], 0),
    // Basement (2: B1, B2)
    makeGuard('basement_b1', 'basement', 'B1', [
      [-12, 13.8, -4.6],
      [12, 13.8, -4.6],
    ], 0),
    makeGuard('basement_b2', 'basement', 'B2', [
      [-10, 20, -9.2],
      [10, 20, -9.2],
    ], 0),
    // Roof (1)
    makeGuard('roof_1', 'roof', 'Roof', [
      [-8, -1.2, 23.3],
      [8, -1.2, 23.3],
    ], 0),
  ];

  // Doc guards (2): patrol small loop ±3m around doc position
  const dp = doc?.p || [0, 0, 0];
  const df = doc?.floor || floorLabel(dp[2]);
  guards.push(
    makeGuard('doc_1', 'doc', df, [
      [dp[0] - 3, dp[1] - 3, dp[2]],
      [dp[0] + 3, dp[1] - 3, dp[2]],
      [dp[0] + 3, dp[1] + 3, dp[2]],
      [dp[0] - 3, dp[1] + 3, dp[2]],
    ], 0),
    makeGuard('doc_2', 'doc', df, [
      [dp[0] + 3, dp[1] + 3, dp[2]],
      [dp[0] - 3, dp[1] + 3, dp[2]],
      [dp[0] - 3, dp[1] - 3, dp[2]],
      [dp[0] + 3, dp[1] - 3, dp[2]],
    ], 0)
  );

  return guards;
}

export function createSpyGame({ rng = Math.random } = {}) {
  const picked = pickDocument(rng);
  const doc = { ...picked, taken: false };
  return {
    phase: 'playing',
    time: 0,
    player: {
      x: SPAWN_POS[0],
      y: SPAWN_POS[1],
      z: SPAWN_POS[2],
      yaw: 0,
      pitch: 0,
      hp: PLAYER_MAX_HP,
      ammo: MAG_SIZE,
      reloading: 0,
      hasDoc: false,
      deadTimer: 0,
    },
    doc,
    guards: createGuards(doc),
    stats: {
      kills: 0,
      spotted: 0,
      deaths: 0,
      shots: 0,
      hits: 0,
    },
    phys: createPhysShim(),
    rng,
  };
}

// ---- Line of Sight / Collision ----
function segHitsBox2D(ax, ay, bx, by, x0, y0, x1, y1) {
  const dx = bx - ax;
  const dy = by - ay;
  let tmin = 0;
  let tmax = 1;

  if (Math.abs(dx) < 1e-9) {
    if (ax < x0 || ax > x1) return false;
  } else {
    let t1 = (x0 - ax) / dx;
    let t2 = (x1 - ax) / dx;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }

  if (Math.abs(dy) < 1e-9) {
    if (ay < y0 || ay > y1) return false;
  } else {
    let t1 = (y0 - ay) / dy;
    let t2 = (y1 - ay) / dy;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }

  return tmin <= tmax && tmax >= 0 && tmin <= 1;
}

export function segmentBlocked(ax, ay, az, bx, by, bz, colliders) {
  const boxes = colliders?.boxes;
  if (!boxes || boxes.length === 0) return false;
  const segZ0 = Math.min(az, bz);
  const segZ1 = Math.max(az, bz);

  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i];
    const x0 = b[0], y0 = b[1], x1 = b[2], y1 = b[3], z0 = b[4], z1 = b[5];
    const tag = b[6] || '';
    if (tag.startsWith('furn_')) continue;
    if (z1 - z0 < 1.1) continue;
    if (isPreopenedTag(tag)) continue;
    if (z1 < segZ0 || z0 > segZ1) continue;
    if (segHitsBox2D(ax, ay, bx, by, x0, y0, x1, y1)) {
      return true;
    }
  }
  return false;
}

export function canSee(guard, player, colliders) {
  if (!guard || guard.mode === 'dispersed') return false;
  const dx = player.x - guard.x;
  const dy = player.y - guard.y;
  const dz = player.z - guard.z;
  const dist = Math.hypot(dx, dy);
  if (dist > SIGHT_RANGE) return false;
  if (Math.abs(dz) > 2.6) return false;

  if (dist >= 2.5) {
    const fx = -Math.sin(guard.yaw);
    const fy = Math.cos(guard.yaw);
    const dot = (fx * dx + fy * dy) / dist;
    const angle = Math.acos(clamp(dot, -1, 1));
    if (angle > SIGHT_HALF_ANGLE) return false;
  }

  if (segmentBlocked(
    guard.x, guard.y, guard.z + GUARD_EYE_Z_OFFSET,
    player.x, player.y, player.z + PLAYER_TARGET_Z_OFFSET,
    colliders
  )) {
    return false;
  }
  return true;
}

// ---- Combat ----
export function damageGuard(state, guard, dmg) {
  if (!guard || guard.mode === 'dispersed') return null;
  guard.hp -= dmg;
  guard.flash = 0.15;
  if (guard.hp <= 0) {
    guard.hp = 0;
    guard.mode = 'dispersed';
    guard.respawnTimer = GUARD_RESPAWN;
    guard.alerted = false;
    state.stats.kills += 1;
    return { type: 'guard_dispersed', guardId: guard.id };
  }
  return { type: 'guard_hurt', guardId: guard.id, hp: guard.hp };
}

export function damagePlayer(state, dmg) {
  const p = state.player;
  if (p.deadTimer > 0) return null;
  p.hp = Math.max(0, p.hp - dmg);
  if (p.hp <= 0) {
    state.stats.deaths += 1;
    p.deadTimer = PLAYER_DEAD_RESPAWN_TIME;
    if (p.hasDoc) {
      p.hasDoc = false;
      state.doc.taken = false;
    }
    return { type: 'player_dead' };
  }
  return { type: 'player_hurt', hp: p.hp };
}

export function firePistol(state, colliders) {
  if (state.phase !== 'playing') return { fired: false, reason: 'not_playing' };
  const p = state.player;
  if (p.deadTimer > 0) return { fired: false, reason: 'dead' };
  if (p.reloading > 0) return { fired: false, reason: 'reloading' };
  if (p.ammo <= 0) return { fired: false, reason: 'empty' };

  p.ammo -= 1;
  state.stats.shots += 1;

  const ox = p.x;
  const oy = p.y;
  const oz = p.z + EYE_HEIGHT;
  const cp = Math.cos(p.pitch);
  const dx = -Math.sin(p.yaw) * cp;
  const dy = Math.cos(p.yaw) * cp;
  const dz = Math.sin(p.pitch);

  // Closest guard sphere hit (center z+1.3, r=0.6)
  let tGuard = Infinity;
  let hitGuard = null;
  for (const g of state.guards) {
    if (g.mode === 'dispersed') continue;
    const cx = g.x - ox;
    const cy = g.y - oy;
    const cz = (g.z + GUARD_HIT_Z_OFFSET) - oz;
    const proj = cx * dx + cy * dy + cz * dz;
    if (proj < 0 || proj > BULLET_MAX_DIST) continue;
    const distSq = (cx * cx + cy * cy + cz * cz) - proj * proj;
    const rSq = GUARD_HIT_RADIUS * GUARD_HIT_RADIUS;
    if (distSq <= rSq) {
      const t = Math.max(0, proj - Math.sqrt(Math.max(0, rSq - distSq)));
      if (t < tGuard) {
        tGuard = t;
        hitGuard = g;
      }
    }
  }

  // Approximate wall distance by marching along the ray
  let tWall = BULLET_MAX_DIST;
  if (colliders?.boxes?.length) {
    let prevX = ox;
    let prevY = oy;
    let prevZ = oz;
    for (let t = BULLET_WALL_STEP; t <= BULLET_MAX_DIST; t += BULLET_WALL_STEP) {
      const nx = ox + dx * t;
      const ny = oy + dy * t;
      const nz = oz + dz * t;
      if (segmentBlocked(prevX, prevY, prevZ, nx, ny, nz, colliders)) {
        tWall = t;
        break;
      }
      prevX = nx;
      prevY = ny;
      prevZ = nz;
    }
  }

  if (hitGuard && tGuard < tWall) {
    state.stats.hits += 1;
    const ev = damageGuard(state, hitGuard, PISTOL_DAMAGE);
    return {
      fired: true,
      hit: hitGuard.id,
      killed: ev?.type === 'guard_dispersed',
    };
  }
  return { fired: true, hit: null };
}

export function startReload(state) {
  const p = state.player;
  if (state.phase !== 'playing' || p.deadTimer > 0) return false;
  if (p.ammo >= MAG_SIZE || p.reloading > 0) return false;
  p.reloading = RELOAD_TIME;
  return true;
}

// ---- Movement helper (mirrors physics.mjs substep + slide) ----
function trySubstep(prevX, prevY, prevZ, nextX, nextY, phys, colliders) {
  const pos = { x: nextX, y: nextY, z: prevZ };
  resolveCollisions(pos, phys, colliders, PLAYER_RADIUS);
  const surf = surfaceAt(pos.x, pos.y, prevZ, colliders, phys);
  if (!surf) return { x: pos.x, y: pos.y, z: prevZ };
  if (surf.nearH !== null && surf.nearH !== undefined) {
    return { x: pos.x, y: pos.y, z: surf.nearH };
  }
  if (surf.hasLowerSurface) {
    return null;
  }
  return { x: pos.x, y: pos.y, z: prevZ };
}

// ---- Simulation tick ----
export function stepSpy(state, colliders, dt, input = {}) {
  const events = [];
  const safeDt = Math.min(Math.max(dt, 0), 0.1);
  if (state.phase !== 'playing') return events;

  state.time += safeDt;
  const p = state.player;

  // Decay guard hit flash
  for (const g of state.guards) {
    if (g.flash > 0) g.flash = Math.max(0, g.flash - safeDt);
  }

  // Reload timer
  if (p.reloading > 0) {
    p.reloading = Math.max(0, p.reloading - safeDt);
    if (p.reloading <= 0) {
      p.ammo = MAG_SIZE;
      events.push('reload_done');
    }
  }

  // Death / respawn handling
  if (p.deadTimer > 0) {
    p.deadTimer = Math.max(0, p.deadTimer - safeDt);
    if (p.deadTimer <= 0) {
      p.x = SPAWN_POS[0];
      p.y = SPAWN_POS[1];
      p.z = SPAWN_POS[2];
      p.yaw = 0;
      p.pitch = 0;
      p.hp = PLAYER_MAX_HP;
      p.ammo = MAG_SIZE;
      p.reloading = 0;
      events.push('respawn');
    }
    return events;
  }

  // Player movement
  let fwd = Number(input.forward) || 0;
  let right = Number(input.right) || 0;
  const mag = Math.hypot(fwd, right);
  if (mag > 1) {
    fwd /= mag;
    right /= mag;
  }
  if (mag > 0) {
    const speed = input.sprint ? SPRINT_SPEED : WALK_SPEED;
    const fx = -Math.sin(p.yaw);
    const fy = Math.cos(p.yaw);
    const rx = Math.cos(p.yaw);
    const ry = Math.sin(p.yaw);
    const dx = (fx * fwd + rx * right) * speed * safeDt;
    const dy = (fy * fwd + ry * right) * speed * safeDt;
    const dist = Math.hypot(dx, dy);
    const steps = Math.max(1, Math.ceil(dist / MAX_SUBSTEP));
    const stepDx = dx / steps;
    const stepDy = dy / steps;

    for (let s = 0; s < steps; s++) {
      let accepted = trySubstep(p.x, p.y, p.z, p.x + stepDx, p.y + stepDy, state.phys, colliders);
      if (!accepted) {
        accepted =
          trySubstep(p.x, p.y, p.z, p.x + stepDx, p.y, state.phys, colliders) ||
          trySubstep(p.x, p.y, p.z, p.x, p.y + stepDy, state.phys, colliders);
      }
      if (accepted) {
        p.x = accepted.x;
        p.y = accepted.y;
        p.z = accepted.z;
      }
    }
  }

  // Guards AI
  for (const g of state.guards) {
    if (g.mode === 'dispersed') {
      g.respawnTimer -= safeDt;
      if (g.respawnTimer <= 0) {
        g.x = g.home.x;
        g.y = g.home.y;
        g.z = g.home.z;
        g.wi = g.home.wi;
        g.hp = GUARD_HP;
        g.mode = 'patrol';
        g.loseTimer = 0;
        g.fireTimer = 0;
        g.alerted = false;
        events.push({ type: 'guard_respawn', guardId: g.id });
      }
      continue;
    }

    const sees = canSee(g, p, colliders);

    if (g.mode === 'patrol') {
      if (sees) {
        g.mode = 'chase';
        g.loseTimer = 0;
        if (!g.alerted) {
          g.alerted = true;
          state.stats.spotted += 1;
          events.push({ type: 'spotted', guardId: g.id });
        }
      } else {
        const wp = g.route[g.wi];
        const wx = wp[0] - g.x;
        const wy = wp[1] - g.y;
        const wd = Math.hypot(wx, wy);
        if (wd < 0.25) {
          g.wi = (g.wi + 1) % g.route.length;
        } else {
          const step = Math.min(wd, GUARD_PATROL_SPEED * safeDt);
          g.x += (wx / wd) * step;
          g.y += (wy / wd) * step;
          g.yaw = yawToward(wx, wy);
        }
      }
    } else if (g.mode === 'chase') {
      const dx = p.x - g.x;
      const dy = p.y - g.y;
      const dist = Math.hypot(dx, dy);

      if (dist > 0.1) {
        g.yaw = yawToward(dx, dy);
        if (dist > 1.2) {
          const step = Math.min(dist - 1.2, GUARD_CHASE_SPEED * safeDt);
          g.x += (dx / dist) * step;
          g.y += (dy / dist) * step;
        }
      }
      g.z += (p.z - g.z) * Math.min(1, safeDt * 2.5);

      if (sees) {
        g.loseTimer = 0;
      } else {
        g.loseTimer += safeDt;
        if (g.loseTimer > GUARD_LOSE_TIME) {
          g.mode = 'return';
          g.loseTimer = 0;
          g.alerted = false;
        }
      }

      if (g.fireTimer > 0) g.fireTimer -= safeDt;
      if (g.fireTimer <= 0 && dist <= GUARD_SHOOT_RANGE && sees) {
        const hitChance = clamp(0.85 - dist * 0.03, 0.25, 0.85);
        if (state.rng() < hitChance) {
          const ev = damagePlayer(state, GUARD_DAMAGE);
          if (ev) events.push({ ...ev, guardId: g.id });
        } else {
          events.push({ type: 'guard_shot', guardId: g.id, hit: false });
        }
        g.fireTimer = GUARD_FIRE_INTERVAL;
      }
    } else if (g.mode === 'return') {
      if (sees) {
        g.mode = 'chase';
        g.loseTimer = 0;
        if (!g.alerted) {
          g.alerted = true;
          state.stats.spotted += 1;
          events.push({ type: 'spotted', guardId: g.id });
        }
      } else {
        // Return to nearest route waypoint
        let bestWi = 0;
        let bestD = Infinity;
        for (let i = 0; i < g.route.length; i++) {
          const d = Math.hypot(g.route[i][0] - g.x, g.route[i][1] - g.y);
          if (d < bestD) {
            bestD = d;
            bestWi = i;
          }
        }
        const wp = g.route[bestWi];
        const wx = wp[0] - g.x;
        const wy = wp[1] - g.y;
        const wz = wp[2] - g.z;
        const wd = Math.hypot(wx, wy);
        if (wd < 0.35) {
          g.x = wp[0];
          g.y = wp[1];
          g.z = wp[2];
          g.wi = bestWi;
          g.mode = 'patrol';
        } else {
          const step = Math.min(wd, GUARD_RETURN_SPEED * safeDt);
          g.x += (wx / wd) * step;
          g.y += (wy / wd) * step;
          g.z += wz * Math.min(1, safeDt * 2.5);
          g.yaw = yawToward(wx, wy);
        }
      }
    }
  }

  // Document pickup
  if (!state.doc.taken) {
    const dxy = Math.hypot(p.x - state.doc.p[0], p.y - state.doc.p[1]);
    const dz = Math.abs(p.z - state.doc.p[2]);
    if (dxy <= DOC_PICK_RADIUS && dz <= 2.2) {
      state.doc.taken = true;
      p.hasDoc = true;
      events.push('doc_taken');
    }
  }

  // Extraction victory
  if (p.hasDoc) {
    const exy = Math.hypot(p.x - SPAWN_POS[0], p.y - SPAWN_POS[1]);
    if (exy <= EXTRACT_RADIUS && Math.abs(p.z - SPAWN_POS[2]) <= 2.0) {
      state.phase = 'won';
      events.push('won');
    }
  }

  return events;
}

// ---- UI / Utility Helpers ----
export function worldToMinimap(x, y, size) {
  const px = ((x + 110) / 220) * size;
  const py = ((80 - y) / 160) * size;
  return [px, py];
}

export function targetInfo(state) {
  const p = state.player;
  const target = p.hasDoc ? SPAWN_POS : state.doc.p;
  const dx = target[0] - p.x;
  const dy = target[1] - p.y;
  const dz = target[2] - p.z;
  const distXY = Math.hypot(dx, dy);
  const dist = Math.hypot(dx, dy, dz);
  const targetYaw = yawToward(dx, dy);
  const bearing = normalizeAngle(targetYaw - p.yaw);
  const tFloorIdx = floorIndex(target[2]);
  const pFloorIdx = floorIndex(p.z);
  return {
    dist,
    distXY,
    bearing,
    floor: FLOORS[tFloorIdx].label,
    floorDiff: tFloorIdx - pFloorIdx,
  };
}

export function runAutowalk(colliders, { maxTicks = 2000 } = {}) {
  const state = createSpyGame({ rng: () => 0.1 });
  let wi = 0;
  let stuckTicks = 0;
  let lastX = state.player.x;
  let lastY = state.player.y;

  for (let tick = 0; tick < maxTicks && wi < AUTOWALK_ROUTE.length; tick++) {
    const wp = AUTOWALK_ROUTE[wi];
    const dx = wp[0] - state.player.x;
    const dy = wp[1] - state.player.y;
    const d = Math.hypot(dx, dy);
    if (d < 1.0) {
      wi += 1;
      stuckTicks = 0;
      continue;
    }
    state.player.yaw = yawToward(dx, dy);
    stepSpy(state, colliders, 1 / 60, { forward: 1, sprint: true });

    const moved = Math.hypot(state.player.x - lastX, state.player.y - lastY);
    if (moved < 0.001) {
      stuckTicks += 1;
      if (stuckTicks >= 90) {
        return {
          allReached: false,
          reached: wi,
          total: AUTOWALK_ROUTE.length,
          stuckAt: wi,
          finalPos: [state.player.x, state.player.y, state.player.z],
        };
      }
    } else {
      stuckTicks = 0;
    }
    lastX = state.player.x;
    lastY = state.player.y;
  }

  return {
    allReached: wi >= AUTOWALK_ROUTE.length,
    reached: wi,
    total: AUTOWALK_ROUTE.length,
    stuckAt: wi >= AUTOWALK_ROUTE.length ? null : wi,
    finalPos: [state.player.x, state.player.y, state.player.z],
  };
}

export function settlement(state) {
  const { kills, spotted, deaths, shots, hits } = state.stats;
  return {
    time: state.time,
    kills,
    spotted,
    deaths,
    shots,
    hits,
    accuracy: shots > 0 ? hits / shots : 0,
  };
}
