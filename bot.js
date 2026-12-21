// battle.training Armor bot "cuandarihp-test" v1
// Ideas beyond the starter:
//  - Dijkstra distance fields from every objective precomputed in hello()
//    (terrain-speed aware, buildings/water/rock/ruin impassable via rules),
//    so hulls route around city blocks and rivers instead of fan-steering.
//  - Split squad across objectives by weight; fastest hulls take far points.
//  - Focus fire: one shared target scored by low HP, kind value and range;
//    shells led by target velocity / shell speed.
//  - Range bands per kind (MBT stands off, scout kites, artillery keeps
//    min-range clear), hull turned toward the enemy for front armor,
//    low-HP hulls fall back toward their objective, dodge incoming arty.
const FP = 65536, FULL = 4096;
let rules, map, side, fields = [], objectives0 = [], spawn = null, memory = {};

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tileAt(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return -1;
  return ty * map.width + tx;
}
function passableTile(i) { return i >= 0 && (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0; }

// Dijkstra from a goal tile; cost = 1/speedFactor so roads are preferred.
function makeField(gx, gy) {
  const W = map.width, H = map.height, N = W * H;
  const cost = new Float64Array(N).fill(Infinity);
  let start = gy * W + gx;
  if (!passableTile(start)) { // nudge to nearest passable tile (spiral-ish scan)
    let best = -1, bd = 1e9;
    for (let y = Math.max(0, gy - 6); y < Math.min(H, gy + 7); y++)
      for (let x = Math.max(0, gx - 6); x < Math.min(W, gx + 7); x++) {
        const i = y * W + x;
        if (passableTile(i)) { const d = (x - gx) ** 2 + (y - gy) ** 2; if (d < bd) { bd = d; best = i; } }
      }
    if (best < 0) return cost;
    start = best;
  }
  cost[start] = 0;
  const heap = new Int32Array(N + 1), hc = new Float64Array(N + 1);
  let hn = 0;
  heap[0] = start; hc[0] = 0; hn = 1;
  const terr = map.terrain, speeds = rules.terrainSpeed;
  while (hn > 0) {
    const i = heap[0], c = hc[0];
    hn--;
    if (hn > 0) { heap[0] = heap[hn]; hc[0] = hc[hn]; let n = 0;
      for (;;) { let l = 2 * n + 1, r = l + 1, m = n;
        if (l < hn && hc[l] < hc[m]) m = l;
        if (r < hn && hc[r] < hc[m]) m = r;
        if (m === n) break;
        const ti = heap[m]; heap[m] = heap[n]; heap[n] = ti;
        const tc2 = hc[m]; hc[m] = hc[n]; hc[n] = tc2; n = m; } }
    if (c > cost[i]) continue;
    const x = i % W, y = (i / W) | 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const ni = ny * W + nx;
      const sp = speeds[terr[ni]];
      if (!(sp > 0)) continue;
      if (dx && dy && (!(speeds[terr[y * W + nx]] > 0) || !(speeds[terr[ny * W + x]] > 0))) continue;
      const nc = c + (dx && dy ? 1.414 : 1) * FP / Math.max(FP * 0.2, sp);
      if (nc < cost[ni]) { cost[ni] = nc;
        let n = hn++; heap[n] = ni; hc[n] = nc;
        while (n > 0) { const p = (n - 1) >> 1; if (hc[p] <= hc[n]) break;
          const ti = heap[p]; heap[p] = heap[n]; heap[n] = ti;
          const tc2 = hc[p]; hc[p] = hc[n]; hc[n] = tc2; n = p; } }
    }
  }
  return cost;
}

// steer toward a point, following the distance field when one is given
function drive(order, u, gx, gy, field, speedFrac) {
  let tx = gx, ty = gy;
  if (field && u.kind !== "drone") {
    const W = map.width;
    const ux = Math.floor(u.x / FP), uy = Math.floor(u.y / FP);
    // look at tiles in a ring ~3 tiles out, pick lowest field cost reachable in line
    let bestC = Infinity;
    for (let a = 0; a < 16; a++) {
      const rad = a / 16 * 2 * Math.PI;
      const nx = Math.round(ux + Math.cos(rad) * 3), ny = Math.round(uy + Math.sin(rad) * 3);
      if (nx < 0 || ny < 0 || nx >= W || ny >= map.height) continue;
      const i = ny * W + nx;
      if (!passableTile(i)) continue;
      // whole segment must be passable (sampled), so we never aim through a building
      let clear = true;
      for (let t = 0.5; t < 3; t += 0.5) {
        const mx = Math.round(ux + Math.cos(rad) * t), my = Math.round(uy + Math.sin(rad) * t);
        if (!passableTile(my * W + mx)) { clear = false; break; }
      }
      if (!clear) continue;
      if (field[i] < bestC) { bestC = field[i]; tx = nx * FP + FP / 2; ty = ny * FP + FP / 2; }
    }
    if (dist(u.x, u.y, gx, gy) < 4 * FP) { tx = gx; ty = gy; }
  }
  const want = angleTo(u.x, u.y, tx, ty);
  const d = angDiff(u.heading, want);
  const spec = rules.units[u.kind];
  order.steer = Math.max(-FP, Math.min(FP, Math.round(d / spec.turnRate * FP)));
  order.throttle = Math.round(FP * speedFrac * (Math.abs(d) > 700 ? 0.15 : Math.abs(d) > 350 ? 0.55 : 1));
  if (u.blocked) { order.throttle = -FP; order.steer = (u.id % 2 ? FP : -FP); }
}
function faceHull(order, u, tx, ty) {
  const want = angleTo(u.x, u.y, tx, ty);
  const d = angDiff(u.heading, want);
  const spec = rules.units[u.kind];
  order.steer = Math.max(-FP, Math.min(FP, Math.round(d / spec.turnRate * FP)));
  order.throttle = 0;
}

const KIND_VALUE = { artillery: 5, missile: 5, mbt: 4, apc: 3, engineer: 3, scout: 2, drone: 1 };

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    objectives0 = h.objectives || [];
    spawn = map.spawns && map.spawns[side]
      ? [map.spawns[side][0] * FP + FP / 2, map.spawns[side][1] * FP + FP / 2] : null;
    fields = objectives0.map(o => makeField(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    memory = {};
  },
  tick(o) {
    const alive = o.units.filter(u => u.alive);
    const contacts = o.contacts || [];
    // shared focus target: low hp, valuable kind, reachable
    let focus = null, focusScore = -Infinity;
    for (const c of contacts) {
      let nearest = Infinity;
      for (const u of alive) nearest = Math.min(nearest, dist(u.x, u.y, c.x, c.y));
      const s = (1 - c.hpFrac / FP) * 6 + (KIND_VALUE[c.kind] || 2)
        - Math.max(0, nearest / FP - 30) * 0.15 - (c.kind === "drone" ? 2 : 0);
      if (s > focusScore) { focusScore = s; focus = c; }
    }
    // objective assignment: sort by weight desc; assign round-robin weighted,
    // fastest units to the farthest assigned point
    const objs = (o.objectives || []).map((ob, i) => ({ ...ob, i }));
    const wanted = objs.filter(ob => !(ob.owner === side && ob.state === "held"));
    const pool = wanted.length ? wanted : objs;
    const sortedUnits = [...alive].sort((a, b) =>
      rules.units[b.kind].maxSpeed - rules.units[a.kind].maxSpeed);
    const assign = {};
    if (pool.length) {
      // expand pool by weight so heavy points get more hulls
      const slots = [];
      for (const ob of [...pool].sort((a, b) => b.weight - a.weight))
        for (let k = 0; k < Math.max(1, ob.weight); k++) slots.push(ob);
      sortedUnits.forEach((u, idx) => { assign[u.id] = slots[idx % slots.length]; });
      // keep at least the slowest/heaviest hull on the heaviest point
    }

    const orders = [];
    for (const u of alive) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const ob = assign[u.id];
      // target for this unit: focus if in/near range, else nearest
      let target = null, td = Infinity;
      for (const c of contacts) { const d = dist(u.x, u.y, c.x, c.y); if (d < td) { td = d; target = c; } }
      if (focus && dist(u.x, u.y, focus.x, focus.y) <= (spec.gun.maxRange || 0) * 1.15) {
        target = focus; td = dist(u.x, u.y, focus.x, focus.y);
      }
      const hpFrac = u.hp / u.maxHp;
      // dodge incoming artillery landing near us
      let dodge = null;
      for (const inc of o.incoming || [])
        if (inc.ticks <= 25 && dist(u.x, u.y, inc.x, inc.y) < 3.5 * FP) dodge = inc;

      // ---- movement ----
      if (o.canMove) {
        if (dodge) {
          const away = angleTo(dodge.x, dodge.y, u.x, u.y) + 1024; // perpendicular-ish
          drive(order, u, u.x + Math.cos(away / FULL * 2 * Math.PI) * 6 * FP,
                u.y + Math.sin(away / FULL * 2 * Math.PI) * 6 * FP, null, 1);
        } else if (u.kind === "artillery" || u.kind === "missile") {
          const minR = spec.gun.minRange, maxR = spec.gun.maxRange;
          if (target && td < minR * 1.4) {
            drive(order, u, u.x * 2 - target.x, u.y * 2 - target.y, null, 1);
          } else if (u.ammo === 0 && spawn) {
            drive(order, u, spawn[0], spawn[1], null, 1);
          } else if (ob && dist(u.x, u.y, ob.x, ob.y) > 22 * FP) {
            // trail behind: stop short of the objective
            const a = angleTo(ob.x, ob.y, u.x, u.y);
            drive(order, u, ob.x + Math.cos(a / FULL * 2 * Math.PI) * 16 * FP,
                  ob.y + Math.sin(a / FULL * 2 * Math.PI) * 16 * FP, fields[ob.i], 0.9);
          } else if (target) faceHull(order, u, target.x, target.y);
        } else if (target && td <= (spec.gun.maxRange || 0) * 1.05 && u.kind !== "drone") {
          // in a fight: hold preferred range band, front armor to enemy
          const pref = u.kind === "scout" ? 13 * FP : u.kind === "apc" ? 11 * FP : 22 * FP;
          if (hpFrac < 0.28 && td < pref) {
            // fall back toward objective/spawn while still facing-ish
            const gx = ob ? ob.x : (spawn ? spawn[0] : u.x), gy = ob ? ob.y : (spawn ? spawn[1] : u.y);
            drive(order, u, gx, gy, ob ? fields[ob.i] : null, 1);
          } else if (td < pref * 0.75) {
            // kite: reverse away, hull facing enemy
            faceHull(order, u, target.x, target.y);
            order.throttle = -Math.round(FP * 0.7);
          } else if (td > pref * 1.25) {
            drive(order, u, target.x, target.y, null, 1);
          } else {
            faceHull(order, u, target.x, target.y);
            // slight strafe orbit for scouts to spoil aim
            if (u.kind === "scout") order.throttle = Math.round(FP * 0.35);
          }
        } else if (ob) {
          const dOb = dist(u.x, u.y, ob.x, ob.y);
          if (dOb > Math.max(2 * FP, (ob.radius || 3 * FP) * 0.5)) {
            // offset per unit so hulls don't stack on one tile
            const off = ((u.id * 137) % 360) / 360 * 2 * Math.PI;
            drive(order, u, ob.x + Math.cos(off) * 1.5 * FP, ob.y + Math.sin(off) * 1.5 * FP,
                  fields[ob.i], 1);
          } else if (target) faceHull(order, u, target.x, target.y);
          else { // on point, face likely enemy approach (map centre)
            faceHull(order, u, map.width / 2 * FP, map.height / 2 * FP);
          }
        }
      }

      // ---- weapons ----
      if (target) {
        // lead the target
        let ax = target.x, ay = target.y;
        if (spec.gun.shellSpeed > 0 && target.speed) {
          const t = td / spec.gun.shellSpeed;
          const rad = target.heading / FULL * 2 * Math.PI;
          ax += Math.cos(rad) * target.speed * t;
          ay += Math.sin(rad) * target.speed * t;
        }
        if (spec.gun.mode === "direct" && u.kind !== "missile") {
          order.aimAt = [Math.round(ax), Math.round(ay)];
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, ax, ay))) <= spec.gun.aimTolerance * 0.95;
          if (u.reload === 0 && aimed && td <= spec.gun.maxRange) order.fire = true;
        } else if (spec.gun.mode === "indirect") {
          if (u.reload === 0 && td >= spec.gun.minRange && td <= spec.gun.maxRange && u.ammo !== 0) {
            // lead by shell flight time: 40 ticks + 1 tick/tile approx
            const ft = 40 + td / FP;
            const rad = target.heading / FULL * 2 * Math.PI;
            order.fire = [Math.round(target.x + Math.cos(rad) * (target.speed || 0) * ft),
                          Math.round(target.y + Math.sin(rad) * (target.speed || 0) * ft)];
          } else if (spec.secondary && u.reload2 === 0 && td <= spec.secondary.maxRange) order.fire = true;
        } else if (u.kind === "missile") {
          order.target = target.id;
          if (u.reload === 0 && td >= spec.gun.minRange && td <= spec.gun.maxRange && u.ammo !== 0
              && (u.lockTicks || 0) >= (spec.gun.lockTicks || 40)) order.fire = true;
        } else if (spec.secondary && u.reload2 === 0 && td <= spec.secondary.maxRange) {
          order.fire = true;
        }
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
