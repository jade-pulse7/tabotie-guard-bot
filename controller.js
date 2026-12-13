// tabotie-guard v4 — pure objective-holder strategy
// Lesson from scrimmages: 3xMBT (v2) beat brawler 2-0 but lost to holder 0-2.
// Score comes from HELD objectives every tick, not kills. So hold ALL the points.
// Draft: 2xMBT+APC (11 pts): APC holds best point permanently, MBTs fight, fallback scout.
// Each unit gets its own point and STAYS there; fight only when an enemy is inside our point.
const FP = 65536;
const FULL = 4096;

let rules, map, side, hill;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function passable(x, y) {
  const ix = Math.floor(x / FP), iy = Math.floor(y / FP);
  if (ix < 0 || iy < 0 || ix >= map.width || iy >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[iy * map.width + ix]] ?? 0) > 0;
}
function insideObj(o, x, y) { return dist(x, y, o.x, o.y) <= (o.radius || 2 * FP); }

function steerToward(u, goal) {
  let want = angleTo(u.x, u.y, goal[0], goal[1]);
  const offs = [0, 256, -256, 512, -512, 768, -768, 1024, -1024, 1365, -1365];
  for (const off of offs) {
    const a = (want + off) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    if (passable(u.x + Math.cos(rad) * FP * 1.6, u.y + Math.sin(rad) * FP * 1.6)) { want = a; break; }
  }
  return want;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "apc"];  // 4+4+3 = 11 <= 12; APC is the holder
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    hill = [Math.floor(map.width / 2) * FP + FP / 2, Math.floor(map.height / 2) * FP + FP / 2];
  },

  tick(o) {
    const orders = [];
    const objs = (o.objectives || []).slice();
    const alive = o.units.filter(u => u.alive);

    // Assign one distinct objective per alive unit, APCs get the most valuable first.
    // Sort objectives by weight desc.
    objs.sort((a, b) => b.weight - a.weight);
    const order_units = alive.slice().sort((a, b) => (b.kind === "apc" ? 1 : 0) - (a.kind === "apc" ? 1 : 0));
    const targets = new Map();
    for (let i = 0; i < order_units.length; i++) {
      const u = order_units[i];
      const ob = objs.length ? objs[i % objs.length] : null;
      targets.set(u.id, ob ? [ob.x, ob.y] : hill);
    }

    for (const u of alive) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };

      // Enemy inside our assigned point => fight it, else keep moving to the point.
      let goal = targets.get(u.id) || hill;
      let target = null, bestScore = -1;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        if (d > spec.gun.maxRange * 1.1) continue;
        const weakness = 1 - (c.hpFrac / 65536);
        const prox = 1 - d / (spec.gun.maxRange * 1.1 + 1);
        const s = weakness * 2 + prox;
        if (s > bestScore) { bestScore = s; target = c; }
      }

      // LOW-HP RETREAT: keep the squad alive. A dead unit scores nothing, so a badly
      // hurt unit backs off toward our spawn/backfield instead of trading shots.
      const hpFrac = u.hp / Math.max(1, u.maxHp);
      let retreat = null;
      if (hpFrac < 0.3) {
        // back off directly away from the nearest contact
        if (target) retreat = [u.x + (u.x - target.x) * 3, u.y + (u.y - target.y) * 3];
        else retreat = [map.spawns[side][0] * FP + FP / 2, map.spawns[side][1] * FP + FP / 2];
      }

      // artillery dodge
      let dodge = null;
      for (const sh of (o.incoming || [])) {
        if (sh.ticks <= 30 && dist(u.x, u.y, sh.x, sh.y) < FP * 2.2) {
          dodge = [u.x + (u.x - sh.x), u.y + (u.y - sh.y)];
          break;
        }
      }

      // movement
      const atPoint = insideObj({ x: goal[0], y: goal[1], radius: 2 * FP }, u.x, u.y);
      let moveGoal = null;
      if (retreat) moveGoal = retreat;             // survive first
      else if (dodge) moveGoal = dodge;            // then dodge shells
      else if (!atPoint) moveGoal = goal;          // otherwise take the point
      // if at point and healthy, hold; if enemy close, stand & fight.

      if (moveGoal && o.canMove) {
        const want = steerToward(u, moveGoal);
        const d = angDiff(u.heading, want);
        order.steer = Math.max(-FP, Math.min(FP, Math.round((d / Math.max(1, spec.turnRate)) * FP)));
        order.throttle = Math.abs(d) > 700 ? Math.round(FP * 0.4) : FP;
        if (u.blocked) { order.throttle = -FP; order.steer = FP; }
      }

      // weapons
      if (target && spec.gun.mode !== "none") {
        if (spec.gun.mode === "direct") {
          order.aimAt = [target.x, target.y];
          const wantA = angleTo(u.x, u.y, target.x, target.y);
          const aimed = Math.abs(angDiff(u.turret, wantA)) <= spec.gun.aimTolerance;
          if (u.reload === 0 && aimed) order.fire = true;
        } else {
          const d = dist(u.x, u.y, target.x, target.y);
          if (u.reload === 0 && d >= spec.gun.minRange && d <= spec.gun.maxRange) order.fire = [target.x, target.y];
        }
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
