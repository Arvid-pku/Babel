// Constructs the visitor builds on the stage: lines (solid, kill zone, bounce pad, portal),
// fans and gravity wells. Each construct is one record; a line owns one static body per segment.
const { Bodies, Body, Composite, Vector, Sleeping } = Matter;

export const PALETTE = ['#e9e3d6', '#c9a27a', '#b5523b', '#6b86b8'];
export const TYPE_COLORS = { kill: '#c0503f', bounce: '#7d9be0', portal: '#86d4c6' };
// Thin lines are drawn thin, but collide as at least this thick, so a letter moving at the
// speed limit (0.9 x its smallest side per step) cannot be pushed through them.
export const MIN_SOLID = 10;
// Fan and well strengths are stored in Matter force units; 0.001 equals the pull of gravity 1.0.
export const GRAVITY_FORCE = 0.001;
const MAX_CONSTRUCTS = 120;
export const BOUNCE_RESTITUTION = 0.9;

// Matter 0.19 combines the friction of two bodies as the smaller value but its static friction
// as the larger, so a line's friction setting alone barely changes how letters slide. For
// contacts with a solid line, use the line's own friction for both.
const pairUpdate = Matter.Pair.update;
Matter.Pair.update = function (pair, collision, timestamp) {
    pairUpdate.call(this, pair, collision, timestamp);
    const a = collision.parentA, b = collision.parentB;
    const c = (a.plugin && a.plugin.construct) || (b.plugin && b.plugin.construct);
    if (c && c.lineType === 'standard') {
        pair.friction = c.friction;
        pair.frictionStatic = c.friction * 2;
    }
};

const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);

function segDistance(p, a, b) {
    const ab = Vector.sub(b, a);
    const len2 = Vector.magnitudeSquared(ab) || 1;
    const t = Math.max(0, Math.min(1, Vector.dot(Vector.sub(p, a), ab) / len2));
    return dist(p, Vector.add(a, Vector.mult(ab, t)));
}

export class Architect {
    constructor(world) {
        this.world = world;
        this.items = [];
        this.nextId = 1;
        this.nextPortal = 1;
        this.visible = true;
        this.onChange = () => {};
    }

    // ------------------------------------------------------------ creation
    addLine(points, { lineType = 'standard', thickness = 6, friction = 0.1, color = PALETTE[0], portalSide = -1, portalId, portalRole } = {}, quiet = false) {
        const pts = points.map(p => ({ x: p.x, y: p.y }));
        if (lineType === 'portal' && pts.length > 2) pts.splice(1, pts.length - 2);   // portals are straight
        let length = 0;
        for (let i = 1; i < pts.length; i++) length += dist(pts[i - 1], pts[i]);
        if (pts.length < 2 || length < 8) return null;
        const c = { id: this.nextId++, kind: 'line', lineType, points: pts, thickness, friction, color, bodies: [] };
        if (lineType === 'portal') {
            c.portalSide = portalSide === 1 ? 1 : -1;
            if (portalId !== undefined) {
                c.portalId = portalId;
                c.portalRole = portalRole === 'exit' ? 'exit' : 'entry';
                this.nextPortal = Math.max(this.nextPortal, portalId + 1);
            } else {
                // The first portal of a pair is the entrance; the next one drawn becomes its exit.
                const open = this.items.find(o => o.lineType === 'portal' && o.portalRole === 'entry' && !this.partner(o));
                if (open) { c.portalId = open.portalId; c.portalRole = 'exit'; }
                else { c.portalId = this.nextPortal++; c.portalRole = 'entry'; }
            }
        }
        const solid = Math.max(thickness, MIN_SOLID);
        for (let i = 1; i < pts.length; i++) {
            const a = pts[i - 1], b = pts[i];
            const len = dist(a, b);
            if (len < 0.5) continue;
            // Overlap freehand segments by half a thickness so there is no gap at the joints.
            const extra = pts.length > 2 ? solid * 0.5 : 0;
            const body = Bodies.rectangle((a.x + b.x) / 2, (a.y + b.y) / 2, len + extra, solid, {
                isStatic: true,
                angle: Math.atan2(b.y - a.y, b.x - a.x),
                isSensor: lineType === 'kill' || lineType === 'portal',
                friction: lineType === 'bounce' ? 0.05 : friction,
                // Bounce pads reflect letters explicitly (see app.js); Matter's restitution
                // gave no measurable rebound for these light bodies.
                restitution: 0,
                label: 'construct'
            });
            // Assigned after creation: Matter deep-copies options, and the body must point at
            // this very record (portal pairing compares records by identity).
            body.plugin.construct = c;
            c.bodies.push(body);
        }
        Composite.add(this.world, c.bodies);
        return this.push(c, quiet);
    }

    addFan(x, y, { dir = { x: 0, y: -1 }, strength = 0.6 * GRAVITY_FORCE, radius = 180 } = {}, quiet = false) {
        return this.push({ id: this.nextId++, kind: 'fan', x, y, dir: { x: dir.x, y: dir.y }, strength, radius, bodies: [] }, quiet);
    }

    // strength > 0 pulls letters in, strength < 0 pushes them away.
    addWell(x, y, { strength = 0.9 * GRAVITY_FORCE, radius = 220 } = {}, quiet = false) {
        return this.push({ id: this.nextId++, kind: 'well', x, y, strength, radius, bodies: [] }, quiet);
    }

    push(c, quiet) {
        this.items.push(c);
        if (this.items.length > MAX_CONSTRUCTS) this.remove(this.items[0], true);
        if (!quiet) this.onChange();
        return c;
    }

    // ------------------------------------------------------------ removal
    remove(c, quiet = false) {
        const i = this.items.indexOf(c);
        if (i < 0) return false;
        this.items.splice(i, 1);
        if (c.bodies.length) Composite.remove(this.world, c.bodies);
        if (!quiet) this.onChange();
        return true;
    }

    undo() {
        const last = this.items[this.items.length - 1];
        return last ? this.remove(last) : false;
    }

    clear(quiet = false) {
        while (this.items.length) this.remove(this.items[this.items.length - 1], true);
        this.nextPortal = 1;
        if (!quiet) this.onChange();
    }

    // Construct nearest to a point, within reach (for the erase tool).
    pick(pt, reach) {
        let best = null, bestD = reach;
        for (const c of this.items) {
            let d;
            if (c.kind === 'line') {
                d = Infinity;
                for (let i = 1; i < c.points.length; i++) d = Math.min(d, segDistance(pt, c.points[i - 1], c.points[i]));
                d -= c.thickness / 2;
            } else {
                d = dist(pt, c) - 12;
            }
            if (d < bestD) { best = c; bestD = d; }
        }
        return best;
    }

    translate(dx, dy) {
        for (const c of this.items) {
            if (c.kind === 'line') {
                for (const p of c.points) { p.x += dx; p.y += dy; }
                for (const b of c.bodies) Body.setPosition(b, { x: b.position.x + dx, y: b.position.y + dy });
            } else {
                c.x += dx; c.y += dy;
            }
        }
    }

    // ------------------------------------------------------------ portals
    partner(c) {
        if (c.lineType !== 'portal') return null;
        return this.items.find(o => o !== c && o.lineType === 'portal' && o.portalId === c.portalId) || null;
    }

    // Unit normal pointing out of the portal's open face. The line direction is first made to
    // point rightwards (or downwards when vertical), so side 1 is below/left and -1 above/right.
    static openNormal(c) {
        const a = c.points[0], b = c.points[c.points.length - 1];
        let ax = b.x - a.x, ay = b.y - a.y;
        const len = Math.hypot(ax, ay) || 1;
        ax /= len; ay /= len;
        if (ax < 0 || (Math.abs(ax) < 1e-6 && ay < 0)) { ax = -ax; ay = -ay; }
        return { x: -ay * c.portalSide, y: ax * c.portalSide };
    }

    // Where a body that hit the entrance at `hit` with velocity `vel` comes out, or null when it
    // hit the closed face, is moving away from the open face, or the portal has no exit yet.
    portalTransfer(entry, hit, vel, clearance) {
        if (entry.portalRole !== 'entry') return null;
        const exit = this.partner(entry);
        if (!exit) return null;
        const n = Architect.openNormal(entry);
        const a = entry.points[0], b = entry.points[entry.points.length - 1];
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        if (Vector.dot(Vector.sub(hit, mid), n) < -entry.thickness) return null;   // came from behind
        if (Vector.dot(vel, n) > 0) return null;                                    // moving outwards
        const ab = Vector.sub(b, a);
        const t = Math.max(0, Math.min(1, Vector.dot(Vector.sub(hit, a), ab) / (Vector.magnitudeSquared(ab) || 1)));
        const ea = exit.points[0], eb = exit.points[exit.points.length - 1];
        const en = Architect.openNormal(exit);
        const base = Vector.add(ea, Vector.mult(Vector.sub(eb, ea), t));
        const offset = Math.max(exit.thickness, MIN_SOLID) / 2 + clearance;
        return { point: Vector.add(base, Vector.mult(en, offset)), normal: en };
    }

    // ------------------------------------------------------------ fields
    applyFields(letters) {
        for (const c of this.items) {
            if (c.kind !== 'fan' && c.kind !== 'well') continue;
            const r2 = c.radius * c.radius;
            for (const b of letters) {
                const dx = b.position.x - c.x, dy = b.position.y - c.y;
                const d2 = dx * dx + dy * dy;
                if (d2 > r2) continue;
                const d = Math.sqrt(d2) || 0.0001;
                const falloff = 1 - d / c.radius;
                let fx, fy;
                if (c.kind === 'fan') {
                    fx = c.dir.x; fy = c.dir.y;
                } else {
                    fx = -dx / d; fy = -dy / d;           // towards the centre; a negative strength reverses it
                }
                const m = c.strength * falloff * b.mass;
                if (b.isSleeping) Sleeping.set(b, false);
                Body.applyForce(b, b.position, { x: fx * m, y: fy * m });
            }
        }
    }

    // ------------------------------------------------------------ save and load
    serialize(stage) {
        return {
            format: 'babel-layout',
            version: 2,
            stage,
            constructs: this.items.map(c => {
                if (c.kind === 'fan') return { kind: 'fan', x: c.x, y: c.y, dir: c.dir, strength: c.strength, radius: c.radius };
                if (c.kind === 'well') return { kind: 'well', x: c.x, y: c.y, strength: c.strength, radius: c.radius };
                const o = { kind: 'line', lineType: c.lineType, points: c.points.map(p => [Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10]), thickness: c.thickness, friction: c.friction, color: c.color };
                if (c.lineType === 'portal') Object.assign(o, { portalId: c.portalId, portalRole: c.portalRole, portalSide: c.portalSide });
                return o;
            })
        };
    }

    // Accepts this format (version 2) and the array the earlier "Architect Mode" version kept in
    // localStorage under "babel_architect_v1". Returns the number of constructs loaded.
    load(data, stage) {
        let list, dx = 0, dy = 0;
        if (Array.isArray(data)) {
            list = data.map(fromV1).filter(Boolean);
        } else if (data && data.format === 'babel-layout' && Array.isArray(data.constructs)) {
            list = data.constructs;
            if (data.stage && stage) {
                dx = (stage.width - data.stage.width) / 2;
                dy = stage.groundY - data.stage.groundY;
            }
        } else {
            throw new Error('not a Babel layout');
        }
        this.clear(true);
        const ids = new Map();
        let n = 0;
        for (const it of list) {
            const num = v => (v !== null && v !== '' && Number.isFinite(+v) ? +v : undefined);
            if ((it.kind === 'fan' || it.kind === 'well') && (num(it.x) === undefined || num(it.y) === undefined)) continue;
            if (it.kind === 'fan') {
                const dir = it.dir && Number.isFinite(it.dir.x) ? it.dir : { x: 0, y: -1 };
                if (this.addFan(num(it.x) + dx, num(it.y) + dy, { dir, strength: num(it.strength) ?? 0.6 * GRAVITY_FORCE, radius: num(it.radius) ?? 180 }, true)) n++;
            } else if (it.kind === 'well') {
                if (this.addWell(num(it.x) + dx, num(it.y) + dy, { strength: num(it.strength) ?? 0.9 * GRAVITY_FORCE, radius: num(it.radius) ?? 220 }, true)) n++;
            } else if (it.kind === 'line' && Array.isArray(it.points)) {
                const pts = it.points.map(p => ({ x: +p[0] + dx, y: +p[1] + dy })).filter(p => Number.isFinite(p.x) && Number.isFinite(p.y));
                const opts = {
                    lineType: ['standard', 'kill', 'bounce', 'portal'].includes(it.lineType) ? it.lineType : 'standard',
                    thickness: Math.min(40, Math.max(2, num(it.thickness) ?? 6)),
                    friction: Math.min(1, Math.max(0, num(it.friction) ?? 0.1)),
                    color: typeof it.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(it.color) ? it.color : PALETTE[0],
                    portalSide: it.portalSide === 1 ? 1 : -1
                };
                if (opts.lineType === 'portal' && Number.isFinite(it.portalId)) {
                    if (!ids.has(it.portalId)) ids.set(it.portalId, ids.size + 1);
                    opts.portalId = ids.get(it.portalId);
                    opts.portalRole = it.portalRole;
                }
                if (this.addLine(pts, opts, true)) n++;
            }
        }
        this.onChange();
        return n;
    }

    // ------------------------------------------------------------ drawing
    draw(ctx, hover, now) {
        if (!this.visible) return;
        for (const c of this.items) {
            ctx.save();
            if (c.kind === 'line') drawLine(ctx, c, this.partner(c));
            else if (c.kind === 'fan') drawFan(ctx, c, now);
            else drawWell(ctx, c);
            if (c === hover) drawHover(ctx, c);
            ctx.restore();
        }
    }
}

function strokePath(ctx, pts) {
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.stroke();
}

function drawLine(ctx, c, partner) {
    ctx.lineCap = c.points.length > 2 ? 'round' : 'butt';
    ctx.lineJoin = 'round';
    ctx.lineWidth = c.thickness;
    if (c.lineType === 'standard') {
        ctx.strokeStyle = c.color;
        strokePath(ctx, c.points);
    } else if (c.lineType === 'kill') {
        ctx.strokeStyle = TYPE_COLORS.kill;
        ctx.globalAlpha = 0.8;
        strokePath(ctx, c.points);
        // Hatching reads as "danger" without relying on colour alone.
        ctx.globalAlpha = 1;
        ctx.strokeStyle = '#0c0b09';
        ctx.lineWidth = Math.max(1, c.thickness * 0.25);
        ctx.setLineDash([3, 7]);
        strokePath(ctx, c.points);
        ctx.setLineDash([]);
    } else if (c.lineType === 'bounce') {
        ctx.strokeStyle = TYPE_COLORS.bounce;
        strokePath(ctx, c.points);
    } else {
        const a = c.points[0], b = c.points[c.points.length - 1];
        const n = Architect.openNormal(c);
        ctx.strokeStyle = TYPE_COLORS.portal;
        ctx.lineWidth = Math.max(3, c.thickness * 0.6);
        if (!partner) ctx.setLineDash([8, 6]);       // still waiting for its exit
        strokePath(ctx, [a, b]);
        ctx.setLineDash([]);
        // An arc on the open face, and a word saying which end of the pair this is.
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const len = dist(a, b);
        const along = { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
        const half = Math.min(26, len * 0.4);
        const bulge = Math.min(22, half);
        ctx.lineWidth = 1.5;
        ctx.globalAlpha = 0.8;
        ctx.beginPath();
        ctx.moveTo(mid.x - along.x * half, mid.y - along.y * half);
        ctx.quadraticCurveTo(mid.x + n.x * bulge, mid.y + n.y * bulge, mid.x + along.x * half, mid.y + along.y * half);
        ctx.stroke();
        ctx.globalAlpha = 0.9;
        ctx.fillStyle = TYPE_COLORS.portal;
        ctx.font = 'italic 14px "EB Garamond", Georgia, serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(`${c.portalRole === 'entry' ? 'in' : 'out'} ${c.portalId}`, mid.x + n.x * (bulge + 14), mid.y + n.y * (bulge + 14));
    }
}

function drawFan(ctx, c, now) {
    ctx.translate(c.x, c.y);
    ctx.strokeStyle = TYPE_COLORS.bounce;
    ctx.globalAlpha = 0.22;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(0, 0, c.radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.rotate(Math.atan2(c.dir.y, c.dir.x));
    // Three short streaks drifting in the wind direction.
    ctx.globalAlpha = 0.35;
    const t = ((now || 0) / 1400) % 1;
    for (let i = 0; i < 3; i++) {
        const x = ((t + i / 3) % 1) * c.radius * 0.8 + 18;
        ctx.beginPath();
        ctx.moveTo(x, (i - 1) * 14);
        ctx.lineTo(x + 16, (i - 1) * 14);
        ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#14130f';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, 11, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = TYPE_COLORS.bounce;
    ctx.beginPath();
    ctx.moveTo(-5, 4.5); ctx.lineTo(6, 0); ctx.lineTo(-5, -4.5);
    ctx.closePath();
    ctx.fill();
}

function drawWell(ctx, c) {
    const pull = c.strength >= 0;
    ctx.translate(c.x, c.y);
    ctx.strokeStyle = '#a78bd8';
    ctx.globalAlpha = 0.22;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(0, 0, c.radius, 0, Math.PI * 2);
    ctx.stroke();
    // Eight ticks pointing in (pull) or out (push).
    ctx.globalAlpha = 0.45;
    for (let i = 0; i < 8; i++) {
        const a = i * Math.PI / 4;
        const r0 = c.radius * 0.55, r1 = c.radius * 0.7;
        const [from, to] = pull ? [r1, r0] : [r0, r1];
        const ux = Math.cos(a), uy = Math.sin(a);
        ctx.beginPath();
        ctx.moveTo(ux * from, uy * from);
        ctx.lineTo(ux * to, uy * to);
        ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, 12, 0, Math.PI * 2);
    if (pull) { ctx.fillStyle = '#a78bd8'; ctx.fill(); } else { ctx.stroke(); }
}

function drawHover(ctx, c) {
    ctx.globalAlpha = 1;
    ctx.strokeStyle = '#e9e3d6';
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1;
    if (c.kind === 'line') {
        for (const b of c.bodies) {
            ctx.beginPath();
            const v = b.vertices;
            ctx.moveTo(v[0].x, v[0].y);
            for (let i = 1; i < v.length; i++) ctx.lineTo(v[i].x, v[i].y);
            ctx.closePath();
            ctx.stroke();
        }
    } else {
        ctx.beginPath();
        ctx.arc(0, 0, 18, 0, Math.PI * 2);
        ctx.stroke();
    }
    ctx.setLineDash([]);
}

// Convert one item of the earlier localStorage format into this one.
function fromV1(it) {
    if (!it || typeof it !== 'object') return null;
    if (it.kind === 'fan' || it.kind === 'well') return it;
    if (!Number.isFinite(it.x) || !Number.isFinite(it.length)) return null;
    const ang = Number.isFinite(it.angle) ? it.angle : 0;
    const hx = Math.cos(ang) * it.length / 2, hy = Math.sin(ang) * it.length / 2;
    const out = {
        kind: 'line',
        lineType: it.lineType || 'standard',
        points: [[it.x - hx, it.y - hy], [it.x + hx, it.y + hy]],
        thickness: it.thickness,
        friction: 0.1,
        color: it.lineType === 'standard' || !it.lineType ? it.color : undefined,
        portalSide: it.portalGlowSide === -1 ? -1 : 1
    };
    if (out.lineType === 'portal' && Number.isFinite(it.portalId)) {
        out.portalId = it.portalId;
        out.portalRole = it.portalRole === 'exit' ? 'exit' : 'entry';
    }
    return out;
}
