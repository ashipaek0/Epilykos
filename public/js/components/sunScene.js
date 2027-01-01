/**
 * The Sun tracker's picture, as SVG markup: a house with its solar panels, its shadow, and the sun on its path over it.
 *
 * Everything is placed in a small 3D world (east, north, up; the horizon is a circle of radius 1) and looked at from
 * 22° above the ground. Directions and tilts are true; the house is drawn large against the sky. Only numbers go into
 * the markup, never text from settings.
 *
 * Which array goes where (`planHouse`): the biggest one sits on the roof, which takes its tilt and direction; one facing
 * the opposite way shares the roof; any other stands on its own frame beside the house, so its direction stays true.
 *
 * @module components/sunScene
 */
import { directShare } from './sunMath.js';

const RAD = Math.PI / 180, { sin, cos, tan, max, min, abs } = Math;
const PITCH = 22 * RAD, R = 270, CX = 320, CY = 296;
const HX = 0.31, HY = 0.2, WALL = 0.2, EAVE = 0.03, THICK = 0.014;   // the house: half width, half depth, wall height, overhang, roof thickness
const STAND_AT = 0.68, MAX_STANDS = 6;
export const SCENE_BOX = '8 22 624 396';

const gap = (a, b) => abs(((a - b) % 360 + 540) % 360 - 180);

/** { azimuth, front, back, stands }: the roof's direction, the arrays on its two sides (or null), and the rest with where they stand. */
export function planHouse(arrays, lat = 50) {
  const list = arrays.slice().sort((a, b) => b.kwp - a.kwp);
  const onRoof = a => a.tilt <= 45;
  const front = list.find(onRoof) || null;
  const azimuth = front ? front.azimuth : lat < 0 ? 0 : 180;
  const back = front && front.tilt >= 5 ? list.find(a => a !== front && onRoof(a) && a.tilt >= 5 && gap(a.azimuth, azimuth) >= 155) || null : null;
  const used = [azimuth], stands = [];
  for (const a of list) {
    if (a === front || a === back) continue;
    if (front && gap(a.azimuth, azimuth) <= 10 && abs(a.tilt - front.tilt) <= 5) continue;   // more of the same roof
    if (stands.length === MAX_STANDS) break;
    const turn = [0, 50, -50, 100, -100, 150, -150, 180].find(t => used.every(u => gap(u, a.azimuth + t) >= 44));
    if (turn === undefined) break;
    const at = (a.azimuth + turn + 360) % 360;
    used.push(at); stands.push({ array: a, at });
  }
  const trees = [158, 206, 252, 112, 300, 62].map(t => (azimuth + t) % 360).filter(t => used.every(u => gap(u, t) >= 36)).slice(0, 3);
  return { azimuth, front, back, stands, trees };
}

/** The bearing to look along at first: at the panels, or at the end of a house with panels on both sides. */
export function defaultView(plan, lat) {
  if (plan.back) return lat < 0 ? 198 : 18;
  return (plan.azimuth + 198) % 360;
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const mix = (a, b, t) => [0, 1, 2].map(i => a[i] + (b[i] - a[i]) * t);
const centre = pts => [0, 1, 2].map(i => pts.reduce((t, p) => t + p[i], 0) / pts.length);
/** The direction a flat face points, away from `inside`. */
function facing(f, inside) {
  const a = sub(f[1], f[0]), b = sub(f[2], f[0]);
  const n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], l = Math.hypot(...n) || 1;
  const s = dot(n, sub(f[0], inside)) < 0 ? -1 : 1;
  return n.map(x => s * x / l);
}
/** The outline around a set of flat points. */
function outline(points) {
  const q = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = list => {
    const o = [];
    for (const p of list) {
      while (o.length > 1 && (o[o.length - 1][0] - o[o.length - 2][0]) * (p[1] - o[o.length - 2][1]) - (o[o.length - 1][1] - o[o.length - 2][1]) * (p[0] - o[o.length - 2][0]) <= 0) o.pop();
      o.push(p);
    }
    o.pop();
    return o;
  };
  return half(q).concat(half(q.reverse()));
}

/**
 * The picture's contents. `o`: { site, arrays, plan, view (bearing looked along), sun, day, june, december, id (unique
 * on the page, for the gradients) }; the paths are sunDay() results.
 */
export function sceneMarkup({ plan, view, sun, day, june, december, id }) {
  const b = view * RAD, cb = cos(b), sb = sin(b), sp = sin(PITCH), cp = cos(PITCH), up = sun.alt > 0;
  const light = [sun.E, sun.N, sun.U], eye = [-sb * cp, -cb * cp, sp];
  const project = v => [CX + (v[0] * cb - v[1] * sb) * R, CY - (v[2] * cp + (v[0] * sb + v[1] * cb) * sp) * R];
  const depth = v => v[0] * sb + v[1] * cb;
  const xy = v => project(v).map(n => n.toFixed(1)).join(' ');
  const area = pts => `M${pts.map(xy).join('L')}Z`;
  const poly = (pts, fill, more = '') => `<path d="${area(pts)}" fill="${fill}"${more}/>`;
  const line = (pts, more) => `<path d="M${pts.map(xy).join('L')}" fill="none" ${more}/>`;
  /** A surface's colour for how squarely the sun meets it. */
  const lit = n => (up ? max(0, dot(n, light)) * min(1, 0.35 + sun.U * 1.6) : 0);
  const shaded = (colour, n) => `color-mix(in srgb, var(--sun-dark) ${(up ? 46 - 46 * lit(n) : 62).toFixed(0)}%, ${colour})`;
  const seen = n => dot(n, eye) > 0.001;
  const solid = (faces, colour) => {
    const c = centre(faces.flat());
    return faces.map(f => { const n = facing(f, c); return seen(n) ? poly(f, shaded(colour, n)) : ''; }).join('');
  };
  const box = (w, x0, x1, y0, y1, z0, z1) => [
    [w(x0, y0, z1), w(x1, y0, z1), w(x1, y1, z1), w(x0, y1, z1)], [w(x0, y0, z0), w(x1, y0, z0), w(x1, y0, z1), w(x0, y0, z1)],
    [w(x0, y1, z0), w(x1, y1, z0), w(x1, y1, z1), w(x0, y1, z1)], [w(x0, y0, z0), w(x0, y1, z0), w(x0, y1, z1), w(x0, y0, z1)],
    [w(x1, y0, z0), w(x1, y1, z0), w(x1, y1, z1), w(x1, y0, z1)]];
  /** A frame of its own: x across, y the way `azimuth` points, z up. */
  const frame = (azimuth, at = [0, 0]) => {
    const fx = sin(azimuth * RAD), fy = cos(azimuth * RAD);
    return (x, y, z) => [at[0] + fy * x + fx * y, at[1] - fx * x + fy * y, z];
  };
  /** Panels on a slope: A, B along its low edge, C, D along its high one. */
  const panels = (A, B, C, D, cols, rows, n, [u0, u1, v0, v1] = [0.08, 0.92, 0.14, 0.88]) => {
    const q = (u, v) => mix(mix(A, B, u), mix(D, C, u), v);
    let frames = '', cells = '', shine = '';
    const du = (u1 - u0) / cols, dv = (v1 - v0) / rows, m = 0.06;
    for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) {
      const a = u0 + du * (i + m), c = u0 + du * (i + 1 - m), e = v0 + dv * (j + m), f = v0 + dv * (j + 1 - m);
      frames += area([q(a, e), q(c, e), q(c, f), q(a, f)]);
      cells += `M${xy(q((a + c) / 2, e))}L${xy(q((a + c) / 2, f))}`;
      for (const t of [0.25, 0.5, 0.75]) cells += `M${xy(q(a, e + (f - e) * t))}L${xy(q(c, e + (f - e) * t))}`;
      shine += area([q(a, e + (f - e) * 0.55), q(a + (c - a) * 0.55, f), q(a, f)]);
    }
    const l = lit(n);
    return `<path d="${frames}" fill="color-mix(in srgb, #8fbdf0 ${(l * 34).toFixed(0)}%, var(--sun-panel))" stroke="#c9d6e4" stroke-opacity="${up ? 0.75 : 0.3}" stroke-width="0.9"/>`
      + `<path d="${cells}" fill="none" stroke="#fff" stroke-opacity="${up ? 0.22 : 0.1}" stroke-width="0.6"/><path d="${shine}" fill="#fff" fill-opacity="${(0.03 + l * 0.16).toFixed(2)}"/>`;
  };
  const shadows = [];
  const castBy = pts => {
    if (!up) return;
    const k = max(sun.U, 0.08);
    shadows.push(outline(pts.map(p => [p[0] - light[0] / k * p[2], p[1] - light[1] / k * p[2]])).map(p => [...p, 0]));
  };

  // ── The house ──
  const w = frame(plan.azimuth);
  const t1 = plan.front ? plan.front.tilt : 20, single = !plan.back && t1 <= 15;
  const a1 = tan(t1 * RAD), a2 = single ? 0 : tan((plan.back ? plan.back.tilt : t1) * RAD);
  const run = single ? 2 * HY : 2 * HY * a2 / (a1 + a2), ridgeY = HY - run, ridge = WALL + run * a1;
  const X = HX + EAVE;
  const slope = (y0, z0, y1, z1) => ({ top: [w(-X, y0, z0), w(X, y0, z0), w(X, y1, z1), w(-X, y1, z1)] });
  const over = single ? EAVE : 0;
  const slabs = [{ ...slope(HY + EAVE, WALL - EAVE * a1, ridgeY - over, ridge + over * a1), array: plan.front }];
  if (!single) { const s = slope(-HY - EAVE, WALL - EAVE * a2, ridgeY, ridge); slabs.push({ top: [s.top[1], s.top[0], s.top[3], s.top[2]], array: plan.back }); }
  const wallShape = {
    front: [w(-HX, HY, 0), w(HX, HY, 0), w(HX, HY, WALL), w(-HX, HY, WALL)],
    back: single ? [w(HX, -HY, 0), w(-HX, -HY, 0), w(-HX, -HY, ridge), w(HX, -HY, ridge)] : [w(HX, -HY, 0), w(-HX, -HY, 0), w(-HX, -HY, WALL), w(HX, -HY, WALL)],
    right: single ? [w(HX, HY, 0), w(HX, -HY, 0), w(HX, -HY, ridge), w(HX, HY, WALL)] : [w(HX, HY, 0), w(HX, -HY, 0), w(HX, -HY, WALL), w(HX, ridgeY, ridge), w(HX, HY, WALL)],
    left: single ? [w(-HX, -HY, 0), w(-HX, HY, 0), w(-HX, HY, WALL), w(-HX, -HY, ridge)] : [w(-HX, -HY, 0), w(-HX, HY, 0), w(-HX, HY, WALL), w(-HX, ridgeY, ridge), w(-HX, -HY, WALL)],
  };
  castBy([...Object.values(wallShape).flat(), ...slabs.flatMap(s => s.top)]);
  const glass = up ? 'var(--sun-glass)' : '#f8cf70';
  const houseMarkup = () => {
    const inside = [0, 0, WALL / 2];
    let out = '';
    const wall = (key, draw) => {
      const f = wallShape[key], n = facing(f, inside);
      if (!seen(n)) return;
      out += poly(f, shaded('var(--sun-wall)', n));
      const [A, B] = f, at = (u, z) => { const p = mix(A, B, u); return [p[0], p[1], z]; };
      const rect = (u0, u1, z0, z1, fill, more) => poly([at(u0, z0), at(u1, z0), at(u1, z1), at(u0, z1)], fill, more);
      out += rect(0, 1, 0, 0.022, shaded('var(--sun-plinth)', n));
      const window = (u0, u1, z0, z1) => rect(u0 - 0.012, u1 + 0.012, z0 - 0.008, z1 + 0.008, shaded('var(--sun-trim)', n)) + rect(u0, u1, z0, z1, glass)
        + (up ? poly([at(u0, z1), at(u0 + (u1 - u0) * 0.6, z1), at(u0, z0 + (z1 - z0) * 0.3)], '#fff', ' fill-opacity=".22"') : '')
        + line([at((u0 + u1) / 2, z0), at((u0 + u1) / 2, z1)], 'stroke="var(--sun-trim)" stroke-width="1.3"') + line([at(u0, (z0 + z1) / 2), at(u1, (z0 + z1) / 2)], 'stroke="var(--sun-trim)" stroke-width="1"')
        + rect(u0 - 0.025, u1 + 0.025, z0 - 0.018, z0 - 0.008, shaded('var(--sun-trim)', n));
      out += draw({ n, at, rect, window });
    };
    wall('back', ({ window }) => window(0.16, 0.3, 0.075, 0.14) + window(0.43, 0.57, 0.075, 0.14) + window(0.7, 0.84, 0.075, 0.14));
    wall('left', ({ window }) => window(0.2, 0.4, 0.075, 0.145) + window(0.6, 0.8, 0.075, 0.145));
    wall('right', ({ window, at }) => window(0.62, 0.84, 0.075, 0.145)
      // The inverter and the battery on the wall, with their cables.
      + line([at(0.28, 0.2), at(0.28, 0.16)], 'stroke="var(--sun-cable)" stroke-width="1.6"') + line([at(0.28, 0.1), at(0.28, 0.08)], 'stroke="var(--sun-cable)" stroke-width="1.6"')
      + solid(box(w, HX, HX + 0.025, HY - 0.16, HY - 0.065, 0.1, 0.165), 'var(--sun-unit)') + solid(box(w, HX, HX + 0.04, HY - 0.17, HY - 0.055, 0, 0.082), 'var(--sun-unit)')
      + line([w(HX + 0.026, HY - 0.135, 0.145), w(HX + 0.026, HY - 0.095, 0.145)], 'stroke="#22c55e" stroke-width="2" stroke-linecap="round"')
      + line([w(HX + 0.041, HY - 0.135, 0.062), w(HX + 0.041, HY - 0.09, 0.062)], 'stroke="#22c55e" stroke-width="2" stroke-linecap="round"'));
    wall('front', ({ window, rect, at, n }) => window(0.1, 0.25, 0.07, 0.145) + window(0.28, 0.38, 0.07, 0.145) + window(0.68, 0.9, 0.07, 0.145)
      + rect(0.455, 0.585, 0, 0.158, shaded('var(--sun-trim)', n)) + rect(0.468, 0.572, 0.008, 0.15, shaded('var(--sun-door)', n))
      + rect(0.485, 0.555, 0.095, 0.138, glass) + line([at(0.557, 0.068), at(0.557, 0.078)], 'stroke="#f5d78a" stroke-width="2" stroke-linecap="round"')
      + solid(box(w, -0.07, 0.07, HY, HY + 0.035, 0, 0.01), 'var(--sun-plinth)'));
    slabs.slice().sort((p, q) => depth(centre(q.top)) - depth(centre(p.top))).forEach(s => {
      const [A, B, C, D] = s.top, low = p => [p[0], p[1], p[2] - THICK], c = low(centre(s.top)), n = facing(s.top, c);
      const edges = [[A, B], [B, C], [D, A]].concat(single ? [[C, D]] : []);
      for (const [p, q] of edges) { const f = [p, q, low(q), low(p)], m = facing(f, c); if (seen(m)) out += poly(f, shaded('var(--sun-trim)', m)); }
      if (!seen(n)) return;
      out += poly(s.top, shaded('var(--sun-roof)', n));
      let tiles = '';
      for (let i = 1; i < 12; i++) tiles += `M${xy(mix(A, D, i / 12))}L${xy(mix(B, C, i / 12))}`;
      out += `<path d="${tiles}" fill="none" stroke="#000" stroke-opacity=".16" stroke-width=".9"/>`;
      if (s.array) out += panels(A, B, C, D, 8, single ? 3 : 2, n);
      if (!single) out += line([C, D], `stroke="${shaded('var(--sun-roof)', [0, 0, 1])}" stroke-width="3.4" stroke-linecap="round"`);
    });
    return out;
  };

  // ── What stands around it ──
  const items = [{ d: 0, draw: houseMarkup }];
  for (const s of plan.stands) {
    const at = [sin(s.at * RAD) * STAND_AT, cos(s.at * RAD) * STAND_AT], v = frame(s.array.azimuth, at), t = s.array.tilt * RAD;
    const y = 0.085 * cos(t), z0 = 0.035, z1 = z0 + 0.17 * sin(t), A = v(-0.15, y, z0), B = v(0.15, y, z0), C = v(0.15, -y, z1), D = v(-0.15, -y, z1);
    castBy([A, B, C, D]);
    items.push({ d: depth([...at, 0]), draw: () => {
      const legs = [[-0.12, 1, z0], [0.12, 1, z0], [-0.12, -1, z1], [0.12, -1, z1]].map(([x, k, z]) => line([v(x, y * k * 0.9, 0), v(x, y * k * 0.9, z)], 'stroke="var(--sun-cable)" stroke-width="2.2"')).join('');
      const n = facing([A, B, C, D], [at[0], at[1], -9]), top = s.array.tilt >= 89.9 ? [sin(s.array.azimuth * RAD), cos(s.array.azimuth * RAD), 0] : n;
      return legs + (seen(top) ? poly([A, B, C, D], shaded('var(--sun-trim)', top)) + panels(A, B, C, D, 5, 2, top, [0.02, 0.98, 0.03, 0.97]) : poly([A, B, C, D], 'var(--sun-cable)'));
    } });
  }
  plan.trees.forEach((bearing, i) => {
    const r = [0.74, 0.66, 0.78][i], h = [0.17, 0.13, 0.15][i], s = [0.085, 0.065, 0.075][i], at = [sin(bearing * RAD) * r, cos(bearing * RAD) * r];
    if (up) castBy([0, 45, 90, 135, 180, 225, 270, 315].flatMap(a => [[at[0] + s * cos(a * RAD), at[1] + s * sin(a * RAD), h], [at[0] + s * 0.6 * cos(a * RAD), at[1] + s * 0.6 * sin(a * RAD), h + s]]));
    items.push({ d: depth([...at, 0]), draw: () => {
      const [x, y] = project([...at, h]), q = s * R, ball = (dx, dy, k, c) => `<circle cx="${(x + dx * q).toFixed(1)}" cy="${(y + dy * q).toFixed(1)}" r="${(k * q).toFixed(1)}" fill="${c}"/>`;
      const side = up ? Math.sign(light[0] * cb - light[1] * sb) || 1 : 1;
      const leaf = k => `color-mix(in srgb, var(--sun-dark) ${up ? k : k + 30}%, var(--sun-leaf))`;
      return line([[...at, 0], [...at, h]], 'stroke="var(--sun-trunk)" stroke-width="4" stroke-linecap="round"')
        + ball(0, 0.1, 1, leaf(34)) + ball(-0.55 * side, 0.35, 0.62, leaf(40)) + ball(0.5 * side, 0.3, 0.64, leaf(18)) + ball(0.18 * side, -0.35, 0.72, leaf(10)) + ball(0.36 * side, -0.48, 0.36, leaf(0));
    } });
  });
  for (const [x, y, s] of [[-0.26, 0.245, 0.03], [-0.19, 0.25, 0.024], [0.2, 0.25, 0.03], [0.27, 0.245, 0.024]]) {
    const p = w(x, y, s * 0.7);
    items.push({ d: depth(w(0, y > 0 ? HY + 0.05 : 0, 0)) + 0.0001 * x, draw: () => { const [cx, cy] = project(p); return `<ellipse cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" rx="${(s * R).toFixed(1)}" ry="${(s * R * 0.75).toFixed(1)}" fill="color-mix(in srgb, var(--sun-dark) ${up ? 16 : 52}%, var(--sun-leaf))"/>`; } });
  }

  // ── Put together, from the back to the front ──
  const ground = more => `<ellipse cx="${CX}" cy="${CY}" rx="${R}" ry="${(R * sp).toFixed(1)}"${more}`;
  const arc = (d, cls, near) => {
    let p = '', on = false;
    for (const s of d.points) { const v = [s.E, s.N, s.U], ok = s.alt >= 0 && (depth(v) < 0) === near; if (ok) p += (on ? 'L' : 'M') + xy(v); on = ok; }
    return p ? `<path class="${cls}" d="${p}"/>` : '';
  };
  const paths = near => (june ? arc(june, 'sun-june', near) : '') + (december ? arc(december, 'sun-december', near) : '') + arc(day, 'sun-path', near);
  const [sx, sy] = project(light), ball = `<circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="40" fill="url(#${id}-glow)"/><circle class="sun-ball" cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="11"/>`;
  const sunNear = depth(light) < 0;
  const letters = [['N', 0], ['E', 90], ['S', 180], ['W', 270]].map(([t, a]) => { const [x, y] = project([sin(a * RAD) * 1.08, cos(a * RAD) * 1.08, 0]); return `<text x="${x.toFixed(1)}" y="${(y + 5).toFixed(1)}" text-anchor="middle" font-size="15">${t}</text>`; }).join('');
  const walk = poly([w(-0.035, HY, 0), w(0.035, HY, 0), w(0.06, 0.8, 0), w(-0.02, 0.8, 0)], `color-mix(in srgb, var(--sun-dark) ${up ? 8 : 45}%, var(--sun-walk))`);
  return `<defs><radialGradient id="${id}-glow"><stop offset="0" stop-color="#fbbf24" stop-opacity=".75"/><stop offset="1" stop-color="#fbbf24" stop-opacity="0"/></radialGradient><clipPath id="${id}-ground">${ground('/>')}</clipPath></defs>`
    + ground(` fill="color-mix(in srgb, var(--sun-dark) ${up ? 0 : 30}%, var(--sun-ground))"/>`)
    + `<g clip-path="url(#${id}-ground)">${walk}<path class="sun-shadow" d="${shadows.map(area).join('')}"/></g>${letters}`
    + paths(false) + (up && !sunNear ? ball : '')
    + items.sort((p, q) => q.d - p.d).map(i => i.draw()).join('')
    + paths(true) + (up && sunNear ? ball : '');
}

/** The Sky map's contents: the sky laid flat, the horizon at the rim and straight overhead at the centre. */
export function skyMarkup({ arrays, sun, day, june, december, id }) {
  const C = 200, M = 158;
  const at = (alt, az, k = 1) => { const r = (1 - alt / 90) * M * k; return [C + r * sin(az * RAD), C - r * cos(az * RAD)].map(n => Number(n.toFixed(1))); };
  const flat = (d, cls) => {
    let p = '', on = false;
    for (const s of d.points) { if (s.alt >= 0) p += (on ? 'L' : 'M') + at(s.alt, s.az).join(' '); on = s.alt >= 0; }
    return p ? `<path class="${cls}" d="${p}"/>` : '';
  };
  let m = `<defs><radialGradient id="${id}-glow"><stop offset="0" stop-color="#fbbf24" stop-opacity=".75"/><stop offset="1" stop-color="#fbbf24" stop-opacity="0"/></radialGradient></defs><circle class="sun-sky" cx="${C}" cy="${C}" r="${M}"/>`
    + `<g class="sun-rings"><circle cx="${C}" cy="${C}" r="${M}"/><circle cx="${C}" cy="${C}" r="${(M * 2 / 3).toFixed(1)}"/><circle cx="${C}" cy="${C}" r="${(M / 3).toFixed(1)}"/><path d="M${C - M} ${C}H${C + M}M${C} ${C - M}V${C + M}"/></g>`
    + `<text x="${C + 5}" y="${(C - M * 2 / 3 + 14).toFixed(0)}" font-size="11">30°</text><text x="${C + 5}" y="${(C - M / 3 + 14).toFixed(0)}" font-size="11">60°</text>`;
  for (const [t, a] of [['N', 0], ['E', 90], ['S', 180], ['W', 270]]) { const p = at(0, a, 1.17); m += `<text x="${p[0]}" y="${p[1] + 5}" text-anchor="middle" font-size="15">${t}</text>`; }
  for (const a of arrays) {
    if (a.tilt < 1) continue;   // flat panels face no direction
    const r = (M * 1.045).toFixed(1);
    m += `<path class="sun-facing${directShare(sun, a) > 0 ? ' is-lit' : ''}" d="M${at(0, a.azimuth - 14, 1.045).join(' ')}A${r} ${r} 0 0 1 ${at(0, a.azimuth + 14, 1.045).join(' ')}"/>`;
  }
  m += (june ? flat(june, 'sun-june') : '') + (december ? flat(december, 'sun-december') : '') + flat(day, 'sun-path');
  const south = day.top.az > 90 && day.top.az < 270;
  for (let h = 0; h < 24; h++) {
    const s = day.points[h * 12];
    if (s.alt < 1) continue;
    const p = at(s.alt, s.az);
    m += `<circle class="sun-hour" cx="${p[0]}" cy="${p[1]}" r="3.2"/>`;
    if (h % 2 === 0 && s.alt > 7 && abs(h * 60 - sun.minute) > 50) m += `<text x="${p[0]}" y="${p[1] + (south ? 18 : -9)}" text-anchor="middle" font-size="11.5">${h}</text>`;
  }
  if (sun.alt > 0) {
    const p = at(sun.alt, sun.az), e = at(0, sun.az);
    m += `<path class="sun-bearing" d="M${p.join(' ')}L${e.join(' ')}"/><circle cx="${p[0]}" cy="${p[1]}" r="30" fill="url(#${id}-glow)"/><circle class="sun-ball" cx="${p[0]}" cy="${p[1]}" r="10"/>`;
  }
  return m;
}
