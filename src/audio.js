// Small Web Audio synth: a key click, a thud when letters land, a burst when a word scatters
// or a letter hits a kill zone, and a rising ping for bounce pads.
// The context is created lazily on the first user gesture, as browsers require.
export class Sound {
    constructor() {
        this.ctx = null;
        this.master = null;
        this.enabled = true;
        this.volume = 0.4;
        this.lastThud = 0;
        this.noise = null;
        // Per-sound volume multipliers, 0..2.
        this.mix = { key: 1, thud: 1, burst: 1, bounce: 1 };
    }

    // Call from a user gesture (keydown, pointerdown).
    unlock() {
        if (!this.enabled) return;
        if (!this.ctx) {
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return;
            this.ctx = new AC();
            const comp = this.ctx.createDynamicsCompressor();
            comp.threshold.value = -20;
            comp.ratio.value = 8;
            this.master = this.ctx.createGain();
            this.master.gain.value = this.volume;
            this.master.connect(comp);
            comp.connect(this.ctx.destination);
            // One shared second of decaying noise, reused by every burst.
            const len = this.ctx.sampleRate;
            this.noise = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
            const d = this.noise.getChannelData(0);
            for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
        }
        if (this.ctx.state === 'suspended') this.ctx.resume();
    }

    setEnabled(on) {
        this.enabled = on;
        if (!this.ctx) return;
        if (on) this.ctx.resume(); else this.ctx.suspend();
    }

    setVolume(v) {
        this.volume = v;
        if (this.master) this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
    }

    ready() {
        return this.enabled && this.ctx && this.ctx.state === 'running';
    }

    pan(p) {
        const node = this.ctx.createStereoPanner ? this.ctx.createStereoPanner() : null;
        if (node) node.pan.value = Math.max(-1, Math.min(1, p));
        return node;
    }

    chain(nodes) {
        const live = nodes.filter(Boolean);
        for (let i = 0; i < live.length - 1; i++) live[i].connect(live[i + 1]);
        live[live.length - 1].connect(this.master);
    }

    key(panX = 0) {
        if (!this.ready()) return;
        const t = this.ctx.currentTime;
        const osc = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(1400, t);
        osc.frequency.exponentialRampToValueAtTime(700, t + 0.04);
        g.gain.setValueAtTime(0.05 * this.mix.key, t);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.06);
        this.chain([osc, g, this.pan(panX)]);
        osc.start(t);
        osc.stop(t + 0.07);
    }

    // strength in 0..1; rate-limited so a collapsing tower does not overload the graph.
    thud(strength, panX = 0) {
        if (!this.ready()) return;
        const now = performance.now();
        if (now - this.lastThud < 35) return;
        this.lastThud = now;
        const t = this.ctx.currentTime;
        const src = this.ctx.createBufferSource();
        src.buffer = this.noise;
        const lp = this.ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = 180 + 500 * strength;
        const g = this.ctx.createGain();
        g.gain.setValueAtTime(0.25 * strength * this.mix.thud, t);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
        this.chain([src, lp, g, this.pan(panX)]);
        src.start(t);
        src.stop(t + 0.13);
    }

    burst(panX = 0, level = 1) {
        if (!this.ready()) return;
        const t = this.ctx.currentTime;
        const src = this.ctx.createBufferSource();
        src.buffer = this.noise;
        const bp = this.ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.setValueAtTime(900, t);
        bp.frequency.exponentialRampToValueAtTime(200, t + 0.35);
        const g = this.ctx.createGain();
        g.gain.setValueAtTime(0.35 * level * this.mix.burst, t);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.4);
        this.chain([src, bp, g, this.pan(panX)]);
        src.start(t);
        src.stop(t + 0.42);
    }

    bounce(panX = 0) {
        if (!this.ready()) return;
        const now = performance.now();
        if (now - (this.lastBounce || 0) < 60) return;
        this.lastBounce = now;
        const t = this.ctx.currentTime;
        const osc = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(360, t);
        osc.frequency.exponentialRampToValueAtTime(760, t + 0.16);
        g.gain.setValueAtTime(0.06 * this.mix.bounce, t);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
        this.chain([osc, g, this.pan(panX)]);
        osc.start(t);
        osc.stop(t + 0.21);
    }
}
