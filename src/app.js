// Babel: every typed letter becomes a rigid body that falls, stacks, collides and topples.
// Matter.js 0.19 is loaded as a global by index.html.
import { Sound } from './audio.js';
import { STRINGS, GENESIS_11 } from './i18n.js';

const { Engine, Bodies, Body, Composite, Constraint, Query, Sleeping, Events, Vector } = Matter;

// ---------------------------------------------------------------- constants
// Fixed physics step at Matter's native 60 Hz, decoupled from the display refresh rate.
// (Smaller steps made Matter 0.19 eject letters from piles.)
const STEP_MS = 1000 / 60;
const BASE_MS = 1000 / 60;          // Matter's velocity unit (displacement per 16.7 ms)
const MAX_STEPS_PER_FRAME = 8;      // after a long frame, drop the backlog instead of spiralling
const MAX_LETTERS = 320;            // older letters fade out once this many exist
const MAX_LEDGES = 40;
const LEDGE_PX = 14;               // ledge thickness, drawn and simulated
const DYING_MS = 450;
const DROP_PX = 320;               // longest free fall onto the pile below               // length of the fade before a letter is removed
const TAP_MOVE_PX = 8;
const TAP_MS = 350;
const FONT_STACK = '"EB Garamond", Garamond, Georgia, "Times New Roman", serif';
// Letters a scattered word turns into: other scripts, for the confusion of tongues.
const CONFUSION = 'ΑΒΓΔΘΛΞΠΣΦΨΩБГДЖЗИЛПФЦЧШЩЮЯאבגדהוזחטכלמנסעפצקרשתابتثجحخدذرزسشصضطظعغفقكلمنهوي';
const COLORS = {
    bg: '#0c0b09',
    letter: '#e9e3d6',
    hebrew: '#d9b98c',
    confused: '#8f8676',
    ground: '#3a362f',
    ledge: '#4d473e',
    caret: '#c9a27a',
    dust: '#8f8676'
};

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const coarsePointer = window.matchMedia('(pointer: coarse)');

// ---------------------------------------------------------------- state
const settings = {
    gravity: 1,
    scatter: 1,
    size: 32,
    lifetime: 0,        // seconds; 0 = letters never fade
    tool: 'throw',      // 'throw' | 'draw'
    lang: 'en'
};

const canvas = document.getElementById('stage');
const ctx = canvas.getContext('2d');
const measureCtx = document.createElement('canvas').getContext('2d');
const sound = new Sound();

const engine = Engine.create({ enableSleeping: true, positionIterations: 8, velocityIterations: 6 });
const world = engine.world;

let width = 0, height = 0, groundY = 0, dpr = 1;
let walls = [];
const letters = [];             // every live letter body, oldest first
const ledges = [];              // static bodies drawn by the visitor, oldest first
const particles = [];
let history = [];               // typing actions, for Backspace
const MAX_HISTORY = 400;

// Typing position. siteX is the centre of the current tower; caretX is where the next letter drops.
const caret = { x: 0, siteX: 0, wordWidth: 0, lastWordWidth: 0, started: false, prev: null };

// Stats for tests and the frame-time report.
const stats = { frameMs: 0, stepsLastFrame: 0, removedOffscreen: 0, removedByCap: 0, created: 0 };

// ---------------------------------------------------------------- layout and walls
function groundInset() {
    return Math.round(Math.max(28, Math.min(56, height * 0.05)));
}

function buildWalls() {
    if (walls.length) Composite.remove(world, walls);
    const thick = 400;
    const tall = height * 8 + 2000;
    const opts = { isStatic: true, friction: 0.8, label: 'wall' };
    walls = [
        Bodies.rectangle(width / 2, groundY + thick / 2, width + thick * 2, thick, { ...opts, label: 'ground' }),
        Bodies.rectangle(-thick / 2, groundY - tall / 2 + thick, thick, tall, opts),
        Bodies.rectangle(width + thick / 2, groundY - tall / 2 + thick, thick, tall, opts)
    ];
    Composite.add(world, walls);
}

function resize() {
    const oldW = width, oldGround = groundY;
    width = window.innerWidth;
    height = window.innerHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    canvas.style.width = width + 'px';
    canvas.style.height = height + 'px';
    groundY = height - groundInset();
    buildWalls();

    if (oldW) {
        // Keep the pile standing on the new ground and centred in the new width.
        const dx = (width - oldW) / 2;
        const dy = groundY - oldGround;
        for (const b of letters) {
            const { w, h } = b.plugin;
            const half = Math.max(w, h) / 2 + 1;
            const x = Math.min(width - half, Math.max(half, b.position.x + dx));
            Body.setPosition(b, { x, y: b.position.y + dy });
            Body.setVelocity(b, { x: 0, y: 0 });
            Sleeping.set(b, false);
        }
        for (const l of ledges) Body.setPosition(l, { x: l.position.x + dx, y: l.position.y + dy });
        caret.siteX = clampX(caret.siteX + dx);
        caret.x = clampX(caret.x + dx);
    } else {
        caret.siteX = width / 2;
        caret.x = width / 2;
    }
}

function clampX(x) {
    const m = margin();
    return Math.min(width - m, Math.max(m, x));
}

function margin() {
    return Math.max(16, Math.min(48, width * 0.05));
}

// ---------------------------------------------------------------- letters
function fontFor(size) {
    return `${size}px ${FONT_STACK}`;
}

function measure(ch, size) {
    measureCtx.font = fontFor(size);
    return measureCtx.measureText(ch).width;
}

function isHebrew(ch) {
    return /[֐-׿]/.test(ch);
}

// Letters are squat bricks as wide as their advance, so the letters of a word
// stand shoulder to shoulder and a word rests like one course of masonry.
function letterBox(ch, size) {
    const w = Math.max(measure(ch, size), size * 0.42) + size * 0.04;
    return { w, h: size * 0.62 };
}

function makeLetter(ch, x, y, size) {
    const { w, h } = letterBox(ch, size);
    const body = Bodies.rectangle(x, y, w, h, {
        friction: 0.7,
        frictionStatic: 1,
        frictionAir: 0.004,
        restitution: 0.02,
        density: 0.002,
        label: 'letter',
        plugin: {
            char: ch, size, w, h,
            born: performance.now(),
            dying: 0,
            confused: false,
            landed: false,
            joints: [],
            color: isHebrew(ch) ? COLORS.hebrew : COLORS.letter,
            // Largest displacement per physics step that cannot skip through another letter.
            maxStep: 0.9 * Math.min(w, h)
        }
    });
    Composite.add(world, body);
    letters.push(body);
    stats.created++;
    return body;
}

// Height at which a new letter can appear above column [x0, x1] without overlapping anything.
function spawnY(x0, x1, h) {
    // Fall from at most DROP_PX above the highest letter below, so letters land instead of crash.
    let top = groundY;
    for (const b of ledges.length ? letters.concat(ledges) : letters) {
        if (b.bounds.max.x < x0 || b.bounds.min.x > x1) continue;
        top = Math.min(top, b.bounds.min.y);
    }
    const drop = Math.max(120, Math.min(DROP_PX, height * 0.45));
    // Centre y of the new letter: DROP_PX above the pile, but not under the top bar
    // unless the pile itself has grown that high.
    return Math.max(top - drop, Math.min(96, top - h * 1.5));
}

function dropLetter(ch) {
    const size = settings.size;
    const { w, h } = letterBox(ch, size);
    const advance = w + 1;
    const m = margin();
    const before = { type: 'letter', caretX: caret.x, wordWidth: caret.wordWidth, prev: caret.prev };
    let body;
    const prev = caret.prev;
    if (caret.x + advance > width - m) {
        caret.x = m;                                                  // wrap at the right edge
    } else if (prev && letters.includes(prev) && !prev.plugin.landed && !prev.plugin.confused && Math.abs(prev.angle) < 0.3) {
        // The previous letter of this word is still in the air: attach the new letter beside it,
        // so a word typed at normal speed falls and lands as one jointed piece.
        const dir = { x: Math.cos(prev.angle), y: Math.sin(prev.angle) };
        const off = prev.plugin.w / 2 + 1 + w / 2;
        body = makeLetter(ch, prev.position.x + dir.x * off, prev.position.y + dir.y * off, size);
        Body.setAngle(body, prev.angle);
        Body.setVelocity(body, Body.getVelocity(prev));
        joinLetters(prev, body);
        caret.x = body.position.x - w / 2;
    }
    if (!body) {
        const x = caret.x + w / 2;
        body = makeLetter(ch, x, spawnY(x - w / 2, x + w / 2, h), size);
    }
    before.body = body;
    pushHistory(before);
    caret.prev = body;
    caret.x += advance;
    caret.wordWidth += advance;
    sound.key((body.position.x / width) * 2 - 1);
    return body;
}

// Two short springs between facing corners act as a bendable mortar joint.
function joinLetters(a, b) {
    for (const k of [-0.38, 0.38]) {
        const j = Constraint.create({
            bodyA: a, bodyB: b,
            pointA: Vector.rotate({ x: a.plugin.w / 2, y: k * a.plugin.h }, a.angle),
            pointB: Vector.rotate({ x: -b.plugin.w / 2, y: k * b.plugin.h }, b.angle),
            length: 1,
            stiffness: 0.6,
            damping: 0.05,
            label: 'joint'
        });
        a.plugin.joints.push(j);
        b.plugin.joints.push(j);
        Composite.add(world, j);
    }
}

function cutJoints(body) {
    for (const j of body.plugin.joints) {
        Composite.remove(world, j);
        const other = j.bodyA === body ? j.bodyB : j.bodyA;
        other.plugin.joints = other.plugin.joints.filter(x => x !== j);
    }
    body.plugin.joints = [];
}

// Every removal of a letter goes through here, so joints never outlive their bodies.
function detachLetter(body) {
    const i = letters.indexOf(body);
    if (i < 0) return false;
    letters.splice(i, 1);
    cutJoints(body);
    Composite.remove(world, body);
    return true;
}

// Space: the next word starts centred over the current tower, so words pile up like courses of brick.
function nextWord() {
    pushHistory({ type: 'space', caretX: caret.x, wordWidth: caret.wordWidth, lastWordWidth: caret.lastWordWidth, prev: caret.prev });
    caret.prev = null;
    if (caret.wordWidth > 0) caret.lastWordWidth = caret.wordWidth;
    caret.wordWidth = 0;
    const jitter = (Math.random() - 0.5) * settings.size * 0.8;
    caret.x = clampX(caret.siteX - caret.lastWordWidth / 2 + jitter);
}

// Enter: start a new tower somewhere else on the ground.
function newTower() {
    pushHistory({ type: 'enter', caretX: caret.x, siteX: caret.siteX, wordWidth: caret.wordWidth, lastWordWidth: caret.lastWordWidth, prev: caret.prev });
    caret.prev = null;
    const m = margin() + settings.size * 2;
    const span = Math.max(1, width - 2 * m);
    let site = caret.siteX;
    for (let i = 0; i < 8 && Math.abs(site - caret.siteX) < span * 0.25; i++) site = m + Math.random() * span;
    caret.siteX = site;
    caret.lastWordWidth = caret.wordWidth || caret.lastWordWidth;
    caret.wordWidth = 0;
    caret.x = clampX(site - Math.min(caret.lastWordWidth, settings.size * 3) / 2);
}

// Backspace: undo the last typing action; a letter that still exists is taken away.
function backspace() {
    const last = history.pop();
    if (!last) return false;
    caret.x = last.caretX;
    caret.wordWidth = last.wordWidth;
    caret.prev = last.prev && letters.includes(last.prev) ? last.prev : null;
    if (last.type === 'letter') {
        removeLetter(last.body, true);
    } else {
        if ('lastWordWidth' in last) caret.lastWordWidth = last.lastWordWidth;
        if ('siteX' in last) caret.siteX = last.siteX;
    }
    return true;
}

function pushHistory(entry) {
    history.push(entry);
    if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);
}

function removeLetter(body, puff) {
    if (!detachLetter(body)) return;
    if (puff) emitDust(body.position.x, body.position.y, 6);
    // Letters resting on it must notice that it is gone.
    wakeNear(body.bounds);
}

function wakeNear(bounds) {
    const grown = {
        min: { x: bounds.min.x - 40, y: bounds.min.y - 400 },
        max: { x: bounds.max.x + 40, y: bounds.max.y + 10 }
    };
    for (const b of Query.region(letters, grown)) Sleeping.set(b, false);
}

function wakeAll() {
    for (const b of letters) Sleeping.set(b, false);
}

function clearLetters() {
    while (letters.length) detachLetter(letters[letters.length - 1]);
    caret.prev = null;
    history = [];
    particles.length = 0;
    caret.siteX = width / 2;
    caret.x = width / 2;
    caret.wordWidth = 0;
    caret.lastWordWidth = 0;
    stopRecite();
    showPrompt(true);
}

// ---------------------------------------------------------------- scatter (the confusion of tongues)
function scatterAt(pt) {
    const radius = Math.max(60, settings.size * 2.4);
    let hit = 0;
    for (const b of letters) {
        const d = Vector.sub(b.position, pt);
        const dist = Vector.magnitude(d);
        if (dist > radius) continue;
        hit++;
        const dir = dist > 0.001 ? Vector.div(d, dist) : { x: Math.random() - 0.5, y: -1 };
        const falloff = 1 - dist / radius * 0.6;
        const kick = 7 * settings.scatter * falloff;                     // in Matter velocity units
        const v = Body.getVelocity(b);
        Body.setVelocity(b, { x: v.x + dir.x * kick, y: v.y + dir.y * kick - 2 * settings.scatter });
        Body.setAngularVelocity(b, (Math.random() - 0.5) * 0.4 * settings.scatter);
        Sleeping.set(b, false);
        cutJoints(b);
        if (!b.plugin.confused) {
            b.plugin.confused = true;
            b.plugin.char = CONFUSION[Math.floor(Math.random() * CONFUSION.length)];
        }
        emitDust(b.position.x, b.position.y, 2);
    }
    if (hit) sound.burst((pt.x / width) * 2 - 1);
    return hit;
}

// ---------------------------------------------------------------- ledges
function addLedge(a, b) {
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 12) return null;
    // Thick enough that a letter moving at the speed limit cannot be pushed through it.
    const body = Bodies.rectangle((a.x + b.x) / 2, (a.y + b.y) / 2, len, LEDGE_PX, {
        isStatic: true, friction: 0.8, label: 'ledge',
        angle: Math.atan2(b.y - a.y, b.x - a.x)
    });
    Composite.add(world, body);
    ledges.push(body);
    if (ledges.length > MAX_LEDGES) removeLedge(ledges[0]);
    return body;
}

function removeLedge(body) {
    const i = ledges.indexOf(body);
    if (i < 0) return;
    ledges.splice(i, 1);
    Composite.remove(world, body);
    wakeAll();
}

function clearLedges() {
    while (ledges.length) removeLedge(ledges[ledges.length - 1]);
}

// ---------------------------------------------------------------- particles
function emitDust(x, y, n) {
    if (reduceMotion.matches) return;
    for (let i = 0; i < n && particles.length < 240; i++) {
        particles.push({ x, y, vx: (Math.random() - 0.5) * 0.18, vy: (Math.random() - 0.7) * 0.18, life: 1 });
    }
}

// ---------------------------------------------------------------- simulation
let accumulator = 0;
let lastTime = performance.now();

function step() {
    engine.gravity.y = settings.gravity;
    Engine.update(engine, STEP_MS);
    // Speed limit: Matter.js has no continuous collision detection, so a body that moves further
    // than its own thickness in one step could pass through another. Clamp the displacement.
    const toBase = BASE_MS / STEP_MS;
    const tear = [];
    for (const b of letters) {
        const disp = Vector.magnitude(b.velocity);           // displacement in this step
        if (disp > b.plugin.maxStep) {
            const v = Body.getVelocity(b);
            Body.setVelocity(b, Vector.mult(v, b.plugin.maxStep / disp));
        }
        // A joint stretched far beyond its rest length tears, so a toppling word can break apart.
        for (const j of b.plugin.joints) {
            if (j.bodyA !== b) continue;
            const pa = Vector.add(j.bodyA.position, j.pointA);
            const pb = Vector.add(j.bodyB.position, j.pointB);
            if (Vector.magnitude(Vector.sub(pa, pb)) > b.plugin.size * 0.5) { tear.push(j); }
        }
        if (b.angularSpeed > 0.25) Body.setAngularVelocity(b, Math.sign(b.angularVelocity) * 0.25 * toBase);
    }
    for (const j of tear) {
        Composite.remove(world, j);
        j.bodyA.plugin.joints = j.bodyA.plugin.joints.filter(x => x !== j);
        j.bodyB.plugin.joints = j.bodyB.plugin.joints.filter(x => x !== j);
    }
}

function housekeeping(now) {
    // Remove bodies that left the stage, letters past their lifetime, and the oldest beyond the cap.
    const lifeMs = settings.lifetime * 1000;
    const alive = letters.filter(b => !b.plugin.dying).length;
    let excess = alive - MAX_LETTERS;
    for (let i = letters.length - 1; i >= 0; i--) {
        const b = letters[i];
        const p = b.position;
        if (p.y > height + 400 || p.x < -300 || p.x > width + 300 || p.y < -6 * height) {
            detachLetter(b);
            stats.removedOffscreen++;
        }
    }
    for (const b of letters) {
        const pl = b.plugin;
        if (pl.dying) continue;
        if (excess > 0) { pl.dying = now; excess--; stats.removedByCap++; continue; }
        if (lifeMs && now - pl.born > lifeMs) pl.dying = now;
    }
    for (let i = letters.length - 1; i >= 0; i--) {
        const b = letters[i];
        if (b.plugin.dying && now - b.plugin.dying > DYING_MS) removeLetter(b, false);
    }
}

function frame(now) {
    const t0 = performance.now();
    const dt = Math.min(now - lastTime, STEP_MS * MAX_STEPS_PER_FRAME);
    lastTime = now;
    accumulator += dt;
    let steps = 0;
    while (accumulator >= STEP_MS && steps < MAX_STEPS_PER_FRAME) {
        step();
        accumulator -= STEP_MS;
        steps++;
    }
    if (steps === MAX_STEPS_PER_FRAME) accumulator = 0;
    stats.stepsLastFrame = steps;
    housekeeping(now);
    recite(now);
    draw(now, dt);
    const spent = performance.now() - t0;
    stats.frameMs = stats.frameMs * 0.9 + spent * 0.1;
    requestAnimationFrame(frame);
}

// Landing thuds.
Events.on(engine, 'collisionStart', (ev) => {
    for (const pair of ev.pairs) {
        const a = pair.bodyA, b = pair.bodyB;
        const letter = a.label === 'letter' ? a : (b.label === 'letter' ? b : null);
        if (!letter) continue;
        const other = letter === a ? b : a;
        // A letter has landed once it touches anything other than its own neighbours in the word.
        if (!letter.plugin.joints.some(j => j.bodyA === other || j.bodyB === other)) {
            letter.plugin.landed = true;
            if (other.label === 'letter') other.plugin.landed = true;
        }
        const rel = Vector.magnitude(Vector.sub(Body.getVelocity(letter), Body.getVelocity(other)));
        if (rel > 3) sound.thud(Math.min(1, rel / 14), (letter.position.x / width) * 2 - 1);
    }
});

// ---------------------------------------------------------------- rendering
function draw(now, dt) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, width, height);

    // Ground line.
    ctx.strokeStyle = COLORS.ground;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(groundY) + 0.5);
    ctx.lineTo(width, Math.round(groundY) + 0.5);
    ctx.stroke();

    // Ledges.
    ctx.strokeStyle = COLORS.ledge;
    ctx.lineCap = 'butt';
    for (const l of ledges) {
        const v = l.vertices;
        ctx.lineWidth = LEDGE_PX;
        ctx.beginPath();
        ctx.moveTo((v[0].x + v[3].x) / 2, (v[0].y + v[3].y) / 2);
        ctx.lineTo((v[1].x + v[2].x) / 2, (v[1].y + v[2].y) / 2);
        ctx.stroke();
    }

    // Letters.
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    let font = '';
    for (const b of letters) {
        const pl = b.plugin;
        const f = fontFor(pl.size);
        if (f !== font) { ctx.font = f; font = f; }
        let alpha = 1;
        if (pl.dying) alpha = Math.max(0, 1 - (now - pl.dying) / DYING_MS);
        ctx.globalAlpha = alpha;
        ctx.fillStyle = pl.confused ? COLORS.confused : pl.color;
        const c = Math.cos(b.angle), s = Math.sin(b.angle);
        ctx.setTransform(dpr * c, dpr * s, -dpr * s, dpr * c, dpr * b.position.x, dpr * b.position.y);
        ctx.fillText(pl.char, 0, pl.size * 0.2);
    }
    ctx.globalAlpha = 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Dust.
    if (particles.length) {
        ctx.fillStyle = COLORS.dust;
        for (let i = particles.length - 1; i >= 0; i--) {
            const p = particles[i];
            p.x += p.vx * dt; p.y += p.vy * dt; p.vy += 0.0004 * dt;
            p.life -= dt / 700;
            if (p.life <= 0) { particles.splice(i, 1); continue; }
            ctx.globalAlpha = p.life * 0.8;
            ctx.fillRect(p.x, p.y, 1.5, 1.5);
        }
        ctx.globalAlpha = 1;
    }

    // Typing caret: shows where the next letter will drop.
    if (caret.started) {
        const on = reduceMotion.matches || Math.floor(now / 530) % 2 === 0;
        if (on) {
            const h = settings.size * 0.8;
            const y = spawnY(caret.x, caret.x + settings.size * 0.4, h) - h / 2;
            ctx.fillStyle = COLORS.caret;
            ctx.globalAlpha = 0.75;
            ctx.fillRect(Math.round(caret.x), y, 1.5, h);
            ctx.globalAlpha = 1;
        }
    }

    // Ledge preview while drawing.
    if (pointer.drawing) {
        const end = snapped(pointer.drawStart, pointer.pos, pointer.shift);
        ctx.strokeStyle = COLORS.ledge;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 6]);
        ctx.beginPath();
        ctx.moveTo(pointer.drawStart.x, pointer.drawStart.y);
        ctx.lineTo(end.x, end.y);
        ctx.stroke();
        ctx.setLineDash([]);
    }
}

// ---------------------------------------------------------------- pointer: throw, scatter, draw
const pointer = { id: null, down: false, start: null, pos: null, t: 0, moved: false, grab: null, drawing: false, drawStart: null, shift: false };

function localPoint(e) {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
}

function letterAt(pt) {
    const hits = Query.point(letters, pt);
    if (hits.length) return hits[hits.length - 1];
    // Touch is imprecise: accept the nearest letter within a finger's reach.
    const reach = coarsePointer.matches ? 22 : 10;
    let best = null, bestD = reach;
    for (const b of letters) {
        const d = Vector.magnitude(Vector.sub(b.position, pt));
        if (d < bestD) { best = b; bestD = d; }
    }
    return best;
}

function ledgeAt(pt) {
    for (const l of ledges) {
        const v = l.vertices;
        const a = { x: (v[0].x + v[3].x) / 2, y: (v[0].y + v[3].y) / 2 };
        const b = { x: (v[1].x + v[2].x) / 2, y: (v[1].y + v[2].y) / 2 };
        const ab = Vector.sub(b, a);
        const t = Math.max(0, Math.min(1, Vector.dot(Vector.sub(pt, a), ab) / Vector.magnitudeSquared(ab)));
        const d = Vector.magnitude(Vector.sub(pt, Vector.add(a, Vector.mult(ab, t))));
        if (d < (coarsePointer.matches ? 18 : 10)) return l;
    }
    return null;
}

function snapped(a, b, shift) {
    if (!shift) return b;
    return Math.abs(b.x - a.x) > Math.abs(b.y - a.y) ? { x: b.x, y: a.y } : { x: a.x, y: b.y };
}

canvas.addEventListener('pointerdown', (e) => {
    if (pointer.down) return;
    sound.unlock();
    const pt = localPoint(e);
    Object.assign(pointer, { id: e.pointerId, down: true, start: pt, pos: pt, t: performance.now(), moved: false, shift: e.shiftKey,
        hadKeys: document.activeElement === keys });
    canvas.setPointerCapture(e.pointerId);
    if (settings.tool === 'draw') {
        pointer.drawing = true;
        pointer.drawStart = pt;
        return;
    }
    const body = letterAt(pt);
    if (body) {
        Sleeping.set(body, false);
        pointer.grab = Constraint.create({
            pointA: { ...pt },
            bodyB: body,
            // World-oriented offset of the grab point; Matter rotates it as the body turns.
            pointB: Vector.sub(pt, body.position),
            length: 0,
            stiffness: 0.12,
            damping: 0.08
        });
        Composite.add(world, pointer.grab);
        canvas.classList.add('grabbing');
    }
});

canvas.addEventListener('pointermove', (e) => {
    if (!pointer.down || e.pointerId !== pointer.id) {
        if (settings.tool === 'throw') canvas.classList.toggle('over-letter', !!letterAt(localPoint(e)));
        return;
    }
    const pt = localPoint(e);
    pointer.pos = pt;
    pointer.shift = e.shiftKey;
    if (Vector.magnitude(Vector.sub(pt, pointer.start)) > TAP_MOVE_PX) pointer.moved = true;
    if (pointer.grab) {
        pointer.grab.pointA.x = pt.x;
        pointer.grab.pointA.y = pt.y;
        Sleeping.set(pointer.grab.bodyB, false);
    }
});

function endPointer(e, cancelled) {
    if (!pointer.down || e.pointerId !== pointer.id) return;
    const pt = localPoint(e);
    const isTap = !pointer.moved && performance.now() - pointer.t < TAP_MS;
    if (pointer.grab) {
        Composite.remove(world, pointer.grab);
        pointer.grab = null;
        canvas.classList.remove('grabbing');
    }
    if (!cancelled) {
        if (settings.tool === 'draw') {
            if (isTap) {
                const l = ledgeAt(pt);
                if (l) removeLedge(l); else focusKeys();
            } else {
                addLedge(pointer.drawStart, snapped(pointer.drawStart, pt, e.shiftKey));
            }
        } else if (isTap) {
            if (!scatterAt(pt)) focusKeys();
        }
    }
    // Touching the stage must not close the on-screen keyboard while the visitor is typing;
    // with a mouse, return focus to the text field so typing continues after using the panel.
    if ((pointer.hadKeys || !coarsePointer.matches) && document.activeElement !== keys) focusKeys();
    pointer.down = false;
    pointer.drawing = false;
    pointer.id = null;
}
// Keep focus in the text field when the mouse presses the canvas.
canvas.addEventListener('mousedown', (e) => e.preventDefault());
canvas.addEventListener('pointerup', (e) => endPointer(e, false));
canvas.addEventListener('pointercancel', (e) => endPointer(e, true));

// ---------------------------------------------------------------- keyboard and text input
// Physical keys arrive as keydown. Virtual keyboards (and IME composition) often report
// key "Unidentified" or "Process", so the hidden textarea's input events are the second path.
const keys = document.getElementById('keys');
const SENTINEL = '\u200b\u200b';
let lastKey = { key: '', t: 0 };

function resetKeys() {
    keys.value = SENTINEL;
    keys.setSelectionRange(SENTINEL.length, SENTINEL.length);
}

function focusKeys() {
    if (document.activeElement !== keys) keys.focus({ preventScroll: true });
    resetKeys();
}

function handleText(text, fromUser = true) {
    if (fromUser) {
        stopRecite();
        sound.unlock();
    }
    for (const ch of Array.from(text)) {
        if (ch === '\n' || ch === '\r') newTower();
        else if (ch === ' ' || ch === '\t') nextWord();
        else if (ch.trim() && ch !== '\u200b') dropLetter(ch);
        else continue;
        firstInput();
    }
}

function handleBackspace() {
    stopRecite();
    backspace();
    if (!letters.length && !history.length) showPrompt(true);
}

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closePanel(); return; }
    const t = e.target;
    if (t !== keys && t instanceof Element) {
        // Sliders and other fields keep their keys; a focused button keeps Space and Enter.
        if (t.closest('input, select, textarea')) return;
        if (t.closest('button, a') && (e.key === ' ' || e.key === 'Enter')) return;
    }
    if (e.ctrlKey || e.metaKey) {
        if (e.key.toLowerCase() === 'z' && ledges.length) {
            removeLedge(ledges[ledges.length - 1]);
            e.preventDefault();
        }
        return;
    }
    if (e.altKey || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Backspace') handleBackspace();
    else if (e.key === 'Enter') handleText('\n');
    else if (e.key === ' ' || e.key === 'Spacebar') handleText(' ');
    else if (Array.from(e.key).length === 1) handleText(e.key);
    else return;
    e.preventDefault();
    lastKey = { key: e.key === 'Enter' ? '\n' : e.key, t: performance.now() };
});

function flushKeys() {
    const v = keys.value;
    const inserted = v.split('\u200b').join('');
    const zw = v.length - inserted.length;
    // Some browsers insert text even after keydown was cancelled: skip that duplicate.
    if (inserted && inserted === lastKey.key && performance.now() - lastKey.t < 50) { resetKeys(); return; }
    if (zw < SENTINEL.length && !inserted) {
        for (let i = 0; i < SENTINEL.length - zw; i++) handleBackspace();
    } else if (inserted) {
        handleText(inserted);
    }
    resetKeys();
}
keys.addEventListener('input', (e) => { if (!e.isComposing) flushKeys(); });
keys.addEventListener('compositionend', flushKeys);
keys.addEventListener('blur', () => document.body.classList.remove('typing'));
keys.addEventListener('focus', () => document.body.classList.add('typing'));
resetKeys();

// ---------------------------------------------------------------- recitation
const recitation = { active: false, queue: [], next: 0 };

function startRecite() {
    const text = GENESIS_11.join('\n') + '\n';
    if (caret.started) handleText('\n', false);
    recitation.queue = Array.from(text);
    recitation.active = true;
    recitation.next = performance.now();
    document.getElementById('btn-recite-stop').hidden = false;
    sound.unlock();
}

function stopRecite() {
    if (!recitation.active) return;
    recitation.active = false;
    recitation.queue = [];
    document.getElementById('btn-recite-stop').hidden = true;
}

function recite(now) {
    if (!recitation.active) return;
    let guard = 0;
    while (recitation.active && now >= recitation.next && guard++ < 4) {
        const ch = recitation.queue.shift();
        if (ch === undefined) { stopRecite(); return; }
        handleText(ch, false);
        recitation.next += ch === '\n' ? 900 : (ch === ' ' ? 140 : 75);
    }
    if (now - recitation.next > 1000) recitation.next = now;     // tab was hidden; do not burst
}

// ---------------------------------------------------------------- prompt and panel
const promptEl = document.getElementById('prompt');

function showPrompt(show) {
    promptEl.classList.toggle('hidden', !show);
    if (show) caret.started = false;
}

function firstInput() {
    if (!caret.started) {
        caret.started = true;
        showPrompt(false);
        caret.started = true;
    }
}

const panel = document.getElementById('panel');
const openBtn = document.getElementById('settings-open');

function openPanel() {
    panel.hidden = false;
    requestAnimationFrame(() => panel.classList.add('open'));
    openBtn.setAttribute('aria-expanded', 'true');
    document.getElementById('settings-close').focus();
}

function closePanel() {
    if (panel.hidden) return;
    panel.classList.remove('open');
    openBtn.setAttribute('aria-expanded', 'false');
    const done = () => { if (!panel.classList.contains('open')) panel.hidden = true; };
    if (reduceMotion.matches) done(); else setTimeout(done, 220);
    openBtn.focus({ preventScroll: true });
}

openBtn.addEventListener('click', () => (panel.hidden ? openPanel() : closePanel()));
document.getElementById('settings-close').addEventListener('click', closePanel);

function bindRange(id, outId, key, fmt, onChange) {
    const input = document.getElementById(id);
    const out = document.getElementById(outId);
    const sync = () => {
        const v = parseFloat(input.value);
        if (key) settings[key] = v;
        out.textContent = fmt(v);
        onChange?.(v);
    };
    input.addEventListener('input', sync);
    sync();
    return sync;
}

bindRange('inp-gravity', 'out-gravity', 'gravity', v => v.toFixed(1) + '×', () => wakeAll());
bindRange('inp-scatter', 'out-scatter', 'scatter', v => v.toFixed(1) + '×');
bindRange('inp-size', 'out-size', 'size', v => v + ' px');
const syncLife = bindRange('inp-life', 'out-life', 'lifetime', v => (v ? v + ' s' : STRINGS[settings.lang].never));
bindRange('inp-volume', 'out-volume', null, v => Math.round(v * 100) + '%', v => sound.setVolume(v));

document.getElementById('inp-sound').addEventListener('change', (e) => {
    sound.setEnabled(e.target.checked);
    if (e.target.checked) sound.unlock();
});
document.getElementById('btn-clear').addEventListener('click', clearLetters);
document.getElementById('btn-clear-ledges').addEventListener('click', clearLedges);

function setRadio(groupAttr, value) {
    document.querySelectorAll(`[${groupAttr}]`).forEach(b => b.setAttribute('aria-checked', String(b.getAttribute(groupAttr) === value)));
}

document.querySelectorAll('[data-tool]').forEach(b => b.addEventListener('click', () => {
    settings.tool = b.dataset.tool;
    setRadio('data-tool', settings.tool);
    document.body.classList.toggle('tool-draw', settings.tool === 'draw');
}));

function setLanguage(lang) {
    settings.lang = lang;
    const t = STRINGS[lang];
    document.documentElement.lang = lang === 'zh' ? 'zh-Hans' : 'en';
    document.querySelectorAll('[data-i18n]').forEach(el => {
        const k = el.dataset.i18n;
        if (t[k]) el.textContent = t[k];
    });
    document.querySelector('.pointer-hint').textContent = coarsePointer.matches ? t.promptPointerTouch : t.promptPointer;
    setRadio('data-lang', lang);
    syncLife();
}
document.querySelectorAll('[data-lang]').forEach(b => b.addEventListener('click', () => setLanguage(b.dataset.lang)));

document.getElementById('btn-recite').addEventListener('click', () => { startRecite(); });
document.getElementById('btn-recite-stop').addEventListener('click', stopRecite);
document.getElementById('btn-type').addEventListener('click', focusKeys);
document.getElementById('btn-keyboard').addEventListener('click', focusKeys);

// ---------------------------------------------------------------- start
window.addEventListener('resize', resize);
resize();
setLanguage('en');
if (!coarsePointer.matches) keys.focus({ preventScroll: true });
document.addEventListener('visibilitychange', () => { lastTime = performance.now(); accumulator = 0; });
requestAnimationFrame((t) => { lastTime = t; frame(t); });

// Hooks for automated browser checks: read-only state, plus throwFirst() to test the speed limit.
window.babel = {
    stats: () => ({ ...stats, letters: letters.length, ledges: ledges.length, bodies: Composite.allBodies(world).length, constraints: Composite.allConstraints(world).length, history: history.length, width, height, groundY }),
    letters: () => letters.map(b => ({ ch: b.plugin.char, x: b.position.x, y: b.position.y, top: b.bounds.min.y, bottom: b.bounds.max.y, size: b.plugin.size, sleeping: b.isSleeping, confused: b.plugin.confused, dying: !!b.plugin.dying, vx: Body.getVelocity(b).x, vy: Body.getVelocity(b).y })),
    caret: () => ({ ...caret }),
    settings: () => ({ ...settings, sound: sound.enabled, volume: sound.volume }),
    engine: () => ({ gravity: engine.gravity.y, timestamp: engine.timing.timestamp }),
    throwFirst: (vx, vy) => { const b = letters[0]; if (b) { Sleeping.set(b, false); Body.setVelocity(b, { x: vx, y: vy }); } }
};
