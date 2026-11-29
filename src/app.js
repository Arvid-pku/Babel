// Babel: every typed letter becomes a rigid body that falls, stacks, collides and topples,
// on a course of lines, fans, wells and portals that the visitor builds.
// Matter.js 0.19 is loaded as a global by index.html.
import { Sound } from './audio.js';
import { STRINGS, GENESIS_11 } from './i18n.js';
import { Architect, PALETTE, GRAVITY_FORCE, BOUNCE_RESTITUTION } from './constructs.js';

const { Engine, Bodies, Body, Composite, Constraint, Query, Sleeping, Events, Vector } = Matter;

// ---------------------------------------------------------------- constants
// Fixed physics step at Matter's native 60 Hz, decoupled from the display refresh rate.
// (Smaller steps made Matter 0.19 eject letters from piles.)
const STEP_MS = 1000 / 60;
const BASE_MS = 1000 / 60;          // Matter's velocity unit (displacement per 16.7 ms)
const MAX_STEPS_PER_FRAME = 8;      // after a long frame, drop the backlog instead of spiralling
const MAX_LETTERS = 320;            // older letters fade out once this many exist
const MAX_HISTORY = 400;            // typing actions kept for Backspace
const DYING_MS = 450;               // length of the fade before a letter is removed
const DROP_PX = 320;                // longest free fall onto the pile below
const PORTAL_COOLDOWN_MS = 300;
const TAP_MOVE_PX = 8;
const TAP_MS = 350;
const LAYOUT_KEY = 'babel_layout_v2';
const LEGACY_LAYOUT_KEY = 'babel_architect_v1';
const FONT_STACK = '"EB Garamond", Garamond, Georgia, "Times New Roman", serif';
// Letters a scattered word turns into: other scripts, for the confusion of tongues.
const CONFUSION = 'ΑΒΓΔΘΛΞΠΣΦΨΩБГДЖЗИЛПФЦЧШЩЮЯאבגדהוזחטכלמנסעפצקרשתابتثجحخدذرزسشصضطظعغفقكلمنهوي';
const COLORS = {
    letter: '#e9e3d6',
    hebrew: '#d9b98c',
    confused: '#8f8676',
    ground: '#3a362f',
    preview: '#9a9284',
    caret: '#c9a27a',
    dust: '#8f8676'
};
const BUILD_TOOLS = ['line', 'free', 'fan', 'well', 'erase'];
const TOOL_ORDER = ['throw', 'scatter', 'line', 'free', 'fan', 'well', 'erase'];

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const coarsePointer = window.matchMedia('(pointer: coarse)');

// ---------------------------------------------------------------- state
const settings = {
    gravity: 1,
    scatter: 1,
    size: 32,
    lifetime: 0,            // seconds; 0 = letters never fade
    tool: 'throw',
    lang: 'en',
    line: { type: 'standard', thickness: 6, friction: 0.1, color: PALETTE[0], portalSide: -1 },
    fan: { dir: { x: 0, y: -1 }, strength: 0.6 },     // strength in multiples of gravity
    well: { sign: 1, strength: 0.9, radius: 220 },
    stream: { cps: 12, loop: true }
};

const canvas = document.getElementById('stage');
const ctx = canvas.getContext('2d');
const measureCtx = document.createElement('canvas').getContext('2d');
const sound = new Sound();

const engine = Engine.create({ enableSleeping: true, positionIterations: 8, velocityIterations: 6 });
const world = engine.world;
const architect = new Architect(world);

let width = 0, height = 0, groundY = 0, dpr = 1;
let walls = [];
const letters = [];             // every live letter body, oldest first
const particles = [];
let history = [];
const pendingKills = new Set(); // collisions are handled after the physics step, not inside it
const pendingPortals = [];
const pendingBounces = [];

// Typing position. siteX is the centre of the current tower; x is where the next letter drops.
const caret = { x: 0, siteX: 0, wordWidth: 0, lastWordWidth: 0, started: false, prev: null };

const stats = { frameMs: 0, stepsLastFrame: 0, removedOffscreen: 0, removedByCap: 0, created: 0, killed: 0, teleported: 0 };

const t = (key) => STRINGS[settings.lang][key] ?? STRINGS.en[key] ?? key;

// ---------------------------------------------------------------- layout and walls
function groundInset() {
    // The toolbar sits in the band under the ground line.
    const bar = document.getElementById('toolbar');
    return Math.round(bar ? bar.getBoundingClientRect().height : 48);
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
        // Keep the pile and the constructs standing on the new ground, centred in the new width.
        const dx = (width - oldW) / 2;
        const dy = groundY - oldGround;
        for (const b of letters) {
            const half = Math.max(b.plugin.w, b.plugin.h) / 2 + 1;
            const x = Math.min(width - half, Math.max(half, b.position.x + dx));
            Body.setPosition(b, { x, y: b.position.y + dy });
            Body.setVelocity(b, { x: 0, y: 0 });
            Sleeping.set(b, false);
        }
        if (dx || dy) architect.translate(dx, dy);
        caret.siteX = clampX(caret.siteX + dx);
        caret.x = clampX(caret.x + dx);
    } else {
        caret.siteX = width / 2;
        caret.x = width / 2;
    }
}

function margin() {
    return Math.max(16, Math.min(48, width * 0.05));
}

function clampX(x) {
    const m = margin();
    return Math.min(width - m, Math.max(m, x));
}

// ---------------------------------------------------------------- letters
function fontFor(size) {
    return `${size}px ${FONT_STACK}`;
}

function measure(ch, size) {
    measureCtx.font = fontFor(size);
    return measureCtx.measureText(ch).width;
}

const isHebrew = (ch) => /[֐-׿]/.test(ch);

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
            portalAt: 0,
            vPrev: { x: 0, y: 0 },     // velocity at the end of the previous step
            color: isHebrew(ch) ? COLORS.hebrew : COLORS.letter,
            // Largest displacement per physics step that cannot skip through another body.
            maxStep: 0.9 * Math.min(w, h)
        }
    });
    Composite.add(world, body);
    letters.push(body);
    stats.created++;
    return body;
}

// Centre height at which a new letter appears above column [x0, x1]: DROP_PX above the highest
// letter or solid construct below, but not under the top bar unless the pile reaches that high.
function spawnY(x0, x1, h) {
    let top = groundY;
    for (const b of letters) {
        if (b.bounds.max.x < x0 || b.bounds.min.x > x1) continue;
        top = Math.min(top, b.bounds.min.y);
    }
    for (const c of architect.items) {
        for (const b of c.bodies) {
            if (b.isSensor || b.bounds.max.x < x0 || b.bounds.min.x > x1) continue;
            top = Math.min(top, b.bounds.min.y);
        }
    }
    const drop = Math.max(120, Math.min(DROP_PX, height * 0.45));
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

function dropJoint(j) {
    Composite.remove(world, j);
    j.bodyA.plugin.joints = j.bodyA.plugin.joints.filter(x => x !== j);
    j.bodyB.plugin.joints = j.bodyB.plugin.joints.filter(x => x !== j);
}

function cutJoints(body) {
    for (const j of [...body.plugin.joints]) dropJoint(j);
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

function removeLetter(body, puff) {
    if (!detachLetter(body)) return;
    if (puff) emitDust(body.position.x, body.position.y, 6);
    wakeNear(body.bounds);       // letters resting on it must notice that it is gone
}

// Letters joined to `body` through joints, including itself.
function jointGroup(body) {
    const seen = new Set([body]);
    const queue = [body];
    while (queue.length) {
        const b = queue.pop();
        for (const j of b.plugin.joints) {
            const o = j.bodyA === b ? j.bodyB : j.bodyA;
            if (!seen.has(o)) { seen.add(o); queue.push(o); }
        }
    }
    return [...seen];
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
    stopStream();
    showPrompt(true);
}

function sweepScattered() {
    for (const b of letters.filter(l => l.plugin.confused)) removeLetter(b, true);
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
    architect.applyFields(letters);
    Engine.update(engine, STEP_MS);
    resolveContacts();
    // Speed limit: Matter.js has no continuous collision detection, so a body that moves further
    // than its own thickness in one step could pass through another. Clamp the displacement.
    const toBase = BASE_MS / STEP_MS;
    const tear = [];
    for (const b of letters) {
        const disp = Vector.magnitude(b.velocity);           // displacement in this step
        if (disp > b.plugin.maxStep) Body.setVelocity(b, Vector.mult(Body.getVelocity(b), b.plugin.maxStep / disp));
        // A joint stretched far beyond its rest length tears, so a toppling word can break apart.
        for (const j of b.plugin.joints) {
            if (j.bodyA !== b) continue;
            const pa = Vector.add(j.bodyA.position, j.pointA);
            const pb = Vector.add(j.bodyB.position, j.pointB);
            if (Vector.magnitude(Vector.sub(pa, pb)) > b.plugin.size * 0.5) tear.push(j);
        }
        if (b.angularSpeed > 0.25) Body.setAngularVelocity(b, Math.sign(b.angularVelocity) * 0.25 * toBase);
        b.plugin.vPrev = Body.getVelocity(b);
    }
    for (const j of tear) dropJoint(j);
}

// Kill zones and portals found during the step are applied here, outside Matter's update.
function resolveContacts() {
    for (const b of pendingKills) {
        if (!letters.includes(b)) continue;
        removeLetter(b, true);
        stats.killed++;
        sound.burst((b.position.x / width) * 2 - 1, 0.5);
    }
    pendingKills.clear();
    // Bounce pads: reflect the velocity the letter had before the contact about the pad normal.
    while (pendingBounces.length) {
        const { letter, body } = pendingBounces.shift();
        if (!letters.includes(letter)) continue;
        let n = { x: -Math.sin(body.angle), y: Math.cos(body.angle) };
        if (Vector.dot(Vector.sub(letter.position, body.position), n) < 0) n = Vector.neg(n);
        const v = letter.plugin.vPrev;
        const vn = Vector.dot(v, n);
        if (vn > -1) continue;                                   // grazing or resting: no bounce
        Body.setVelocity(letter, Vector.sub(v, Vector.mult(n, (1 + BOUNCE_RESTITUTION) * vn)));
        Sleeping.set(letter, false);
        stats.bounced = (stats.bounced || 0) + 1;
    }
    const now = performance.now();
    while (pendingPortals.length) {
        const { letter, entry, hit } = pendingPortals.shift();
        if (!letters.includes(letter) || now - letter.plugin.portalAt < PORTAL_COOLDOWN_MS) continue;
        const v = Body.getVelocity(letter);
        const clearance = Math.hypot(letter.plugin.w, letter.plugin.h) / 2 + 2;
        const target = architect.portalTransfer(entry, hit, v, clearance);
        if (!target) continue;
        // The whole jointed word goes through together and keeps its speed.
        const group = jointGroup(letter);
        const speed = Vector.magnitude(v);
        const shift = Vector.sub(target.point, letter.position);
        for (const b of group) {
            Body.setPosition(b, Vector.add(b.position, shift));
            Body.setVelocity(b, Vector.mult(target.normal, speed));
            Sleeping.set(b, false);
            b.plugin.portalAt = now;
            b.plugin.landed = false;
        }
        stats.teleported++;
    }
}

Events.on(engine, 'collisionStart', (ev) => {
    for (const pair of ev.pairs) {
        const a = pair.bodyA, b = pair.bodyB;
        const letter = a.label === 'letter' ? a : (b.label === 'letter' ? b : null);
        if (!letter) continue;
        const other = letter === a ? b : a;
        const c = other.plugin && other.plugin.construct;
        if (c && c.lineType === 'kill') { pendingKills.add(letter); continue; }
        if (c && c.lineType === 'portal') {
            if (c.portalRole === 'entry') pendingPortals.push({ letter, entry: c, hit: { ...letter.position } });
            continue;
        }
        if (c && c.lineType === 'bounce') {
            pendingBounces.push({ letter, body: other });
            sound.bounce((letter.position.x / width) * 2 - 1);
        }
        // A letter has landed once it touches anything other than its own neighbours in the word.
        if (!letter.plugin.joints.some(j => j.bodyA === other || j.bodyB === other)) {
            letter.plugin.landed = true;
            if (other.label === 'letter') other.plugin.landed = true;
        }
        const rel = Vector.magnitude(Vector.sub(Body.getVelocity(letter), Body.getVelocity(other)));
        if (rel > 3) sound.thud(Math.min(1, rel / 14), (letter.position.x / width) * 2 - 1);
    }
});

function housekeeping(now) {
    // Remove bodies that left the stage, letters past their lifetime, and the oldest beyond the cap.
    const lifeMs = settings.lifetime * 1000;
    for (let i = letters.length - 1; i >= 0; i--) {
        const b = letters[i];
        const p = b.position;
        if (p.y > height + 400 || p.x < -300 || p.x > width + 300 || p.y < -6 * height) {
            detachLetter(b);
            stats.removedOffscreen++;
        }
    }
    let excess = letters.filter(b => !b.plugin.dying).length - MAX_LETTERS;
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
    streamTick(now);
    draw(now, dt);
    stats.frameMs = stats.frameMs * 0.9 + (performance.now() - t0) * 0.1;
    requestAnimationFrame(frame);
}

// ---------------------------------------------------------------- rendering
function draw(now, dt) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);     // transparent, so a reference image can show beneath

    ctx.strokeStyle = COLORS.ground;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(groundY) + 0.5);
    ctx.lineTo(width, Math.round(groundY) + 0.5);
    ctx.stroke();

    architect.draw(ctx, settings.tool === 'erase' ? pointer.hover : null, reduceMotion.matches ? 0 : now);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    let font = '';
    for (const b of letters) {
        const pl = b.plugin;
        const f = fontFor(pl.size);
        if (f !== font) { ctx.font = f; font = f; }
        ctx.globalAlpha = pl.dying ? Math.max(0, 1 - (now - pl.dying) / DYING_MS) : 1;
        ctx.fillStyle = pl.confused ? COLORS.confused : pl.color;
        const c = Math.cos(b.angle), s = Math.sin(b.angle);
        ctx.setTransform(dpr * c, dpr * s, -dpr * s, dpr * c, dpr * b.position.x, dpr * b.position.y);
        ctx.fillText(pl.char, 0, pl.size * 0.2);
    }
    ctx.globalAlpha = 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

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
    if (caret.started && (reduceMotion.matches || Math.floor(now / 530) % 2 === 0)) {
        const h = settings.size * 0.8;
        const y = spawnY(caret.x, caret.x + settings.size * 0.4, h) - h / 2;
        ctx.fillStyle = COLORS.caret;
        ctx.globalAlpha = 0.75;
        ctx.fillRect(Math.round(caret.x), y, 1.5, h);
        ctx.globalAlpha = 1;
    }

    // Preview of the line being drawn.
    if (pointer.drawing && pointer.path.length) {
        const pts = settings.tool === 'line'
            ? [pointer.path[0], snapped(pointer.path[0], pointer.pos, pointer.shift)]
            : pointer.path.concat([pointer.pos]);
        ctx.strokeStyle = COLORS.preview;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 6]);
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();
        ctx.setLineDash([]);
    }
}

// ---------------------------------------------------------------- pointer
const pointer = { id: null, down: false, start: null, pos: null, t: 0, moved: false, grab: null, drawing: false, path: [], shift: false, hover: null, hadKeys: false, lastSweep: 0 };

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

function snapped(a, b, shift) {
    if (!shift) return b;
    return Math.abs(b.x - a.x) > Math.abs(b.y - a.y) ? { x: b.x, y: a.y } : { x: a.x, y: b.y };
}

function lineOptions() {
    const l = settings.line;
    return { lineType: l.type, thickness: l.thickness, friction: l.friction, color: l.color, portalSide: l.portalSide };
}

canvas.addEventListener('pointerdown', (e) => {
    if (pointer.down) return;
    sound.unlock();
    const pt = localPoint(e);
    Object.assign(pointer, { id: e.pointerId, down: true, start: pt, pos: pt, t: performance.now(), moved: false, shift: e.shiftKey,
        hadKeys: document.activeElement === keys, path: [] });
    canvas.setPointerCapture(e.pointerId);
    const tool = settings.tool;
    if (tool === 'line' || tool === 'free') {
        pointer.drawing = true;
        pointer.path = [pt];
    } else if (tool === 'scatter') {
        scatterAt(pt);
        pointer.lastSweep = pointer.t;
    } else if (tool === 'throw') {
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
    }
});

canvas.addEventListener('pointermove', (e) => {
    const pt = localPoint(e);
    if (!pointer.down || e.pointerId !== pointer.id) {
        if (settings.tool === 'throw') canvas.classList.toggle('over-letter', !!letterAt(pt));
        if (settings.tool === 'erase') pointer.hover = architect.pick(pt, 14);
        return;
    }
    pointer.pos = pt;
    pointer.shift = e.shiftKey;
    if (Vector.magnitude(Vector.sub(pt, pointer.start)) > TAP_MOVE_PX) pointer.moved = true;
    if (pointer.grab) {
        pointer.grab.pointA.x = pt.x;
        pointer.grab.pointA.y = pt.y;
        Sleeping.set(pointer.grab.bodyB, false);
    } else if (settings.tool === 'free' && pointer.drawing) {
        const last = pointer.path[pointer.path.length - 1];
        if (Math.hypot(pt.x - last.x, pt.y - last.y) > 12) pointer.path.push(pt);
    } else if (settings.tool === 'scatter') {
        // Sweeping across words scatters everything along the way.
        const now = performance.now();
        if (now - pointer.lastSweep > 60) { scatterAt(pt); pointer.lastSweep = now; }
    }
});

function endPointer(e, cancelled) {
    if (!pointer.down || e.pointerId !== pointer.id) return;
    const pt = localPoint(e);
    const isTap = !pointer.moved && performance.now() - pointer.t < TAP_MS;
    const tool = settings.tool;
    if (pointer.grab) {
        Composite.remove(world, pointer.grab);
        pointer.grab = null;
        canvas.classList.remove('grabbing');
    }
    let tapEmpty = false;
    if (!cancelled) {
        if (tool === 'line' && !isTap) {
            architect.addLine([pointer.path[0], snapped(pointer.path[0], pt, e.shiftKey)], lineOptions());
        } else if (tool === 'free' && !isTap) {
            architect.addLine(pointer.path.concat([pt]), lineOptions());
        } else if (tool === 'fan' && isTap) {
            architect.addFan(pt.x, pt.y, { dir: settings.fan.dir, strength: settings.fan.strength * GRAVITY_FORCE });
        } else if (tool === 'well' && isTap) {
            architect.addWell(pt.x, pt.y, { strength: settings.well.sign * settings.well.strength * GRAVITY_FORCE, radius: settings.well.radius });
        } else if (tool === 'erase') {
            const c = architect.pick(pt, coarsePointer.matches ? 22 : 14);
            if (c) { architect.remove(c); pointer.hover = null; }
        } else if (isTap && (tool === 'throw' || tool === 'scatter')) {
            tapEmpty = !letterAt(pt);
        }
    }
    // Touching the stage must not close the on-screen keyboard while the visitor is typing;
    // with a mouse, focus returns to the text field so typing continues after using a tool.
    if ((pointer.hadKeys || !coarsePointer.matches || tapEmpty) && document.activeElement !== keys) focusKeys();
    pointer.down = false;
    pointer.drawing = false;
    pointer.path = [];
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
const SENTINEL = '​​';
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
        stopStream();
        sound.unlock();
    }
    for (const ch of Array.from(text)) {
        if (ch === '\n' || ch === '\r') newTower();
        else if (ch === ' ' || ch === '\t') nextWord();
        else if (ch.trim() && ch !== '​') dropLetter(ch);
        else continue;
        firstInput();
    }
}

function handleBackspace() {
    stopStream();
    backspace();
    if (!letters.length && !history.length) showPrompt(true);
}

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        if (!panel.hidden) closePanel(); else hideToolOptions();
        return;
    }
    // Alt+1 .. Alt+7 choose a tool (e.code, because Alt changes e.key on macOS).
    if (e.altKey && !e.ctrlKey && !e.metaKey && /^Digit[1-7]$/.test(e.code)) {
        setTool(TOOL_ORDER[+e.code.slice(5) - 1]);
        e.preventDefault();
        return;
    }
    const tgt = e.target;
    if (tgt !== keys && tgt instanceof Element) {
        // Sliders and text fields keep their keys; a focused button keeps Space and Enter.
        if (tgt.closest('input, select, textarea')) return;
        if (tgt.closest('button, a') && (e.key === ' ' || e.key === 'Enter')) return;
    }
    if (e.ctrlKey || e.metaKey) {
        if (e.key.toLowerCase() === 'z' && !e.shiftKey && architect.undo()) e.preventDefault();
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
    const inserted = v.split('​').join('');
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

// ---------------------------------------------------------------- text stream (automatic typing)
const stream = { active: false, queue: [], next: 0, text: '' };
const streamBox = document.getElementById('inp-stream');
const sourceBox = document.getElementById('inp-source');
const loopBox = document.getElementById('inp-loop');

function startStream(text) {
    const src = (text ?? sourceBox.value).trim();
    if (!src) return;
    if (caret.started) handleText('\n', false);
    stream.text = src;
    stream.queue = Array.from(src + '\n');
    stream.active = true;
    stream.next = performance.now();
    streamBox.checked = true;
    document.getElementById('btn-stream-stop').hidden = false;
    sound.unlock();
}

function stopStream() {
    if (!stream.active) return;
    stream.active = false;
    stream.queue = [];
    streamBox.checked = false;
    document.getElementById('btn-stream-stop').hidden = true;
}

function streamTick(now) {
    if (!stream.active) return;
    const gap = 1000 / settings.stream.cps;
    let guard = 0;
    while (stream.active && now >= stream.next && guard++ < 4) {
        let ch = stream.queue.shift();
        if (ch === undefined) {
            if (!loopBox.checked) { stopStream(); return; }
            stream.queue = Array.from(stream.text + '\n');
            ch = stream.queue.shift();
        }
        handleText(ch, false);
        stream.next += ch === '\n' ? gap * 8 : gap;
    }
    if (now - stream.next > 1000) stream.next = now;     // tab was hidden; do not burst
}

// ---------------------------------------------------------------- prompt and panel
const promptEl = document.getElementById('prompt');

function showPrompt(show) {
    promptEl.classList.toggle('hidden', !show);
    if (show) caret.started = false;
}

function firstInput() {
    if (!caret.started) {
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

// ---------------------------------------------------------------- toolbar and tool options
const toolOptions = document.getElementById('tool-options');

function setRadio(attr, value, root = document) {
    root.querySelectorAll(`[${attr}]`).forEach(b => b.setAttribute('aria-checked', String(b.getAttribute(attr) === String(value))));
}

function setTool(tool, showOptions = true) {
    settings.tool = tool;
    setRadio('data-tool', tool);
    document.body.dataset.tool = tool;
    pointer.hover = null;
    if (BUILD_TOOLS.includes(tool) && showOptions) showToolOptions(); else if (!BUILD_TOOLS.includes(tool)) hideToolOptions();
}

function showToolOptions() {
    const tool = settings.tool;
    toolOptions.querySelectorAll('.opt-group').forEach(g => { g.hidden = !g.dataset.for.split(' ').includes(tool); });
    const titles = { line: 'optLine', free: 'optLine', fan: 'optFan', well: 'optWell', erase: 'optErase' };
    document.getElementById('opt-title').textContent = t(titles[tool]);
    toolOptions.hidden = false;
    document.body.classList.add('options-open');
}

function hideToolOptions() {
    toolOptions.hidden = true;
    document.body.classList.remove('options-open');
}

document.querySelectorAll('[data-tool]').forEach(b => b.addEventListener('click', () => {
    // Choosing the active build tool again toggles its options.
    if (b.dataset.tool === settings.tool && BUILD_TOOLS.includes(settings.tool) && !toolOptions.hidden) hideToolOptions();
    else setTool(b.dataset.tool);
}));
// Choosing a tool must not take focus away from the text field (it would close a phone keyboard).
document.getElementById('toolbar').addEventListener('mousedown', (e) => e.preventDefault());
document.getElementById('opt-hide').addEventListener('click', hideToolOptions);
document.getElementById('btn-undo').addEventListener('click', () => architect.undo());
const clearConstructs = () => { architect.clear(); wakeAll(); };
document.getElementById('btn-clear-constructs').addEventListener('click', clearConstructs);
document.getElementById('btn-clear-constructs-2').addEventListener('click', clearConstructs);

function syncLineOptions() {
    const type = settings.line.type;
    setRadio('data-line', type);
    document.getElementById('line-desc').textContent = t({ standard: 'descStandard', kill: 'descKill', bounce: 'descBounce', portal: 'descPortal' }[type]);
    document.getElementById('portal-opts').hidden = type !== 'portal';
    document.getElementById('solid-opts').hidden = type === 'portal';
    document.getElementById('friction-opts').hidden = type !== 'standard';
    document.getElementById('colour-opts').hidden = type !== 'standard';
    setRadio('data-side', settings.line.portalSide);
}
document.querySelectorAll('[data-line]').forEach(b => b.addEventListener('click', () => { settings.line.type = b.dataset.line; syncLineOptions(); }));
document.querySelectorAll('[data-side]').forEach(b => b.addEventListener('click', () => { settings.line.portalSide = +b.dataset.side; syncLineOptions(); }));

const swatches = document.querySelector('.swatches');
for (const col of PALETTE) {
    const b = document.createElement('button');
    b.setAttribute('role', 'radio');
    b.dataset.color = col;
    b.style.setProperty('--swatch', col);
    b.setAttribute('aria-label', col);
    b.addEventListener('click', () => { settings.line.color = col; setRadio('data-color', col); });
    swatches.appendChild(b);
}
setRadio('data-color', settings.line.color);

document.querySelectorAll('[data-dir]').forEach(b => b.addEventListener('click', () => {
    const [x, y] = b.dataset.dir.split(',').map(Number);
    settings.fan.dir = { x, y };
    setRadio('data-dir', b.dataset.dir);
}));
setRadio('data-dir', '0,-1');
document.querySelectorAll('[data-well]').forEach(b => b.addEventListener('click', () => {
    settings.well.sign = +b.dataset.well;
    setRadio('data-well', b.dataset.well);
}));
setRadio('data-well', 1);

// ---------------------------------------------------------------- panel controls
function bindRange(id, outId, apply, fmt) {
    const input = document.getElementById(id);
    const out = document.getElementById(outId);
    const sync = () => {
        const v = parseFloat(input.value);
        apply(v);
        out.textContent = fmt(v);
    };
    input.addEventListener('input', sync);
    sync();
    return sync;
}

const xg = v => `${v.toFixed(1)} ${t('timesGravity')}`;
const syncers = [
    bindRange('inp-gravity', 'out-gravity', v => { settings.gravity = v; wakeAll(); }, v => v.toFixed(1) + '×'),
    bindRange('inp-scatter', 'out-scatter', v => { settings.scatter = v; }, v => v.toFixed(1) + '×'),
    bindRange('inp-size', 'out-size', v => { settings.size = v; }, v => v + ' px'),
    bindRange('inp-life', 'out-life', v => { settings.lifetime = v; }, v => (v ? v + ' s' : t('never'))),
    bindRange('inp-speed', 'out-speed', v => { settings.stream.cps = v; }, v => `${v} ${t('perSecond')}`),
    bindRange('inp-thickness', 'out-thickness', v => { settings.line.thickness = v; }, v => v + ' px'),
    bindRange('inp-friction', 'out-friction', v => { settings.line.friction = v; }, v => v.toFixed(2)),
    bindRange('inp-fan', 'out-fan', v => { settings.fan.strength = v; }, xg),
    bindRange('inp-well', 'out-well', v => { settings.well.strength = v; }, xg),
    bindRange('inp-well-radius', 'out-well-radius', v => { settings.well.radius = v; }, v => v + ' px'),
    bindRange('inp-volume', 'out-volume', v => sound.setVolume(v), v => Math.round(v * 100) + '%'),
    ...['key', 'thud', 'burst', 'bounce'].map(k => bindRange(`inp-vol-${k}`, `out-vol-${k}`, v => { sound.mix[k] = v; }, v => Math.round(v * 100) + '%'))
];

document.getElementById('inp-sound').addEventListener('change', (e) => {
    sound.setEnabled(e.target.checked);
    if (e.target.checked) sound.unlock();
});
document.getElementById('btn-clear').addEventListener('click', clearLetters);
document.getElementById('btn-sweep').addEventListener('click', sweepScattered);
document.getElementById('inp-show').addEventListener('change', (e) => { architect.visible = e.target.checked; });

sourceBox.value = GENESIS_11;
streamBox.addEventListener('change', () => (streamBox.checked ? startStream() : stopStream()));
document.getElementById('btn-stream-start').addEventListener('click', () => startStream());
document.getElementById('btn-stream-stop').addEventListener('click', stopStream);
document.getElementById('btn-recite').addEventListener('click', () => { sourceBox.value = GENESIS_11; startStream(GENESIS_11); });
document.getElementById('btn-type').addEventListener('click', focusKeys);
document.getElementById('btn-keyboard').addEventListener('click', focusKeys);

// ---------------------------------------------------------------- blueprint: autosave, file save and load
function stageInfo() {
    return { width: Math.round(width), groundY: Math.round(groundY) };
}

architect.onChange = () => {
    wakeAll();
    try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(architect.serialize(stageInfo()))); } catch { /* storage unavailable */ }
};

function restoreLayout() {
    let raw = null;
    try { raw = localStorage.getItem(LAYOUT_KEY) || localStorage.getItem(LEGACY_LAYOUT_KEY); } catch { /* storage unavailable */ }
    if (!raw) return;
    try { architect.load(JSON.parse(raw), stageInfo()); } catch { /* ignore a damaged autosave */ }
}

document.getElementById('btn-save').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(architect.serialize(stageInfo()), null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'babel-layout.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

const layoutInput = document.getElementById('inp-layout');
const loadStatus = document.getElementById('load-status');
document.getElementById('btn-load').addEventListener('click', () => layoutInput.click());
layoutInput.addEventListener('change', async () => {
    const file = layoutInput.files[0];
    layoutInput.value = '';
    if (!file) return;
    try {
        const n = architect.load(JSON.parse(await file.text()), stageInfo());
        loadStatus.textContent = `${t('loaded')}: ${n}`;
    } catch {
        loadStatus.textContent = t('loadFailed');
    }
});

// ---------------------------------------------------------------- reference image (local file only)
const refEl = document.getElementById('reference');
const imageInput = document.getElementById('inp-image');
let refUrl = null;
document.getElementById('btn-image').addEventListener('click', () => imageInput.click());
imageInput.addEventListener('change', () => {
    const file = imageInput.files[0];
    imageInput.value = '';
    if (!file || !file.type.startsWith('image/')) return;
    if (refUrl) URL.revokeObjectURL(refUrl);
    refUrl = URL.createObjectURL(file);
    refEl.style.backgroundImage = `url("${refUrl}")`;
});
document.getElementById('btn-image-clear').addEventListener('click', () => {
    if (refUrl) URL.revokeObjectURL(refUrl);
    refUrl = null;
    refEl.style.backgroundImage = '';
});

// ---------------------------------------------------------------- language
function setLanguage(lang) {
    settings.lang = lang;
    document.documentElement.lang = lang === 'zh' ? 'zh-Hans' : 'en';
    document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
    document.querySelectorAll('[data-i18n-label]').forEach(el => el.setAttribute('aria-label', t(el.dataset.i18nLabel)));
    document.querySelectorAll('[data-tip]').forEach(el => {
        const n = TOOL_ORDER.indexOf(el.dataset.tool) + 1;
        el.title = `${t(el.dataset.tip)} (Alt+${n})`;
    });
    setRadio('data-lang', lang);
    syncers.forEach(s => s());
    syncLineOptions();
    if (!toolOptions.hidden) showToolOptions();
}
document.querySelectorAll('[data-lang]').forEach(b => b.addEventListener('click', () => setLanguage(b.dataset.lang)));

// ---------------------------------------------------------------- start
window.addEventListener('resize', resize);
resize();
restoreLayout();
setLanguage('en');
setTool('throw');
if (!coarsePointer.matches) keys.focus({ preventScroll: true });
document.addEventListener('visibilitychange', () => { lastTime = performance.now(); accumulator = 0; });
requestAnimationFrame((now) => { lastTime = now; frame(now); });

// Hooks for automated browser checks: read-only state, plus drop() and throwFirst() to set up
// physics scenarios (speed limit, bounce pad, portal) without timing-sensitive pointer input.
window.babel = {
    stats: () => ({ ...stats, letters: letters.length, constructs: architect.items.length, bodies: Composite.allBodies(world).length, constraints: Composite.allConstraints(world).length, history: history.length, width, height, groundY }),
    letters: () => letters.map(b => ({ ch: b.plugin.char, x: b.position.x, y: b.position.y, top: b.bounds.min.y, bottom: b.bounds.max.y, size: b.plugin.size, sleeping: b.isSleeping, confused: b.plugin.confused, dying: !!b.plugin.dying, vx: Body.getVelocity(b).x, vy: Body.getVelocity(b).y })),
    constructs: () => architect.items.map(c => ({ id: c.id, kind: c.kind, lineType: c.lineType, points: c.points, x: c.x, y: c.y, strength: c.strength, radius: c.radius, dir: c.dir, portalId: c.portalId, portalRole: c.portalRole, thickness: c.thickness, friction: c.friction, color: c.color })),
    layout: () => architect.serialize(stageInfo()),
    caret: () => ({ ...caret }),
    settings: () => ({ ...settings, sound: sound.enabled, volume: sound.volume, mix: { ...sound.mix }, showConstructs: architect.visible, streaming: stream.active }),
    engine: () => ({ gravity: engine.gravity.y, timestamp: engine.timing.timestamp }),
    throwFirst: (vx, vy) => { const b = letters[0]; if (b) { Sleeping.set(b, false); Body.setVelocity(b, { x: vx, y: vy }); } },
    drop: (ch, x, y, vx = 0, vy = 0) => { const b = makeLetter(ch, x, y, settings.size); Body.setVelocity(b, { x: vx, y: vy }); firstInput(); return letters.length; }
};
