// @ts-nocheck
/**
 * The Limiter (v2.79.3, decision 13): the last stage before the speakers.
 *
 * - One gain for both channels, so the stereo image holds.
 * - It looks ahead: the audio is held back by the Lookahead while the gain is set, so the gain has
 *   already fallen (over the Attack time) when a peak reaches the output.
 * - The gain stays at exactly 1 until a peak would pass the Ceiling, less half the Knee.
 * - After a peak the gain recovers over the Release time.
 * - A Lookahead change crossfades between two delay taps over 20 ms, so it doesn't click.
 * - At Lookahead 0 there is nothing to look ahead with: the gain falls over the Attack time after
 *   the fact, so a fast peak can pass the Ceiling for up to the Attack.
 *
 * Settings arrive as messages: { on, ceilingDb, attackMs, releaseMs, lookaheadMs, kneeDb }.
 * It reports { reduction (dB, 0 or more), peak (linear, before the limiter) } about every 1024
 * samples. The buffers are allocated once, for the 10 ms maximum.
 */
const MAX_LOOKAHEAD_MS = 10;
const FADE_MS = 20;
const REPORT_EVERY = 1024;

class LimiterProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    const fs = sampleRate;
    this.fs = fs;
    let size = 8;
    while (size < Math.ceil((fs * MAX_LOOKAHEAD_MS) / 1000) + 4) size <<= 1;
    this.mask = size - 1;
    this.audio = [new Float32Array(size), new Float32Array(size)];
    this.gain = new Float32Array(size).fill(1);
    /** The running sample index; buffers are read at n minus a delay, wrapped by the mask. */
    this.n = 0;
    this.fadeStep = 1 / Math.max(1, Math.round((fs * FADE_MS) / 1000));

    this.on = true;
    this.ceilingDb = -1;
    this.kneeDb = 0;
    this.thrLin = Math.pow(10, (this.ceilingDb - this.kneeDb / 2) / 20);
    this.attackSamples = Math.max(1, Math.round(fs * 0.001));
    this.releaseCoef = 1 - Math.exp(-1 / (fs * 0.12));
    this.lookaheadMs = 1.5;

    // Two delay taps; w is the weight of tap 1. A change of Lookahead fades to the other tap.
    this.d = [Math.round((fs * 1.5) / 1000), 0];
    this.w = 0;
    this.fading = false;
    this.dir = 1;

    this.reportCount = 0;
    this.minGain = 1;
    this.maxPeak = 0;

    this.port.onmessage = (e) => this.configure(e.data);
  }

  configure(s) {
    if (!s || typeof s !== 'object') return;
    if (typeof s.on === 'boolean') this.on = s.on;
    if (typeof s.ceilingDb === 'number') this.ceilingDb = s.ceilingDb;
    if (typeof s.kneeDb === 'number') this.kneeDb = s.kneeDb;
    this.thrLin = Math.pow(10, (this.ceilingDb - this.kneeDb / 2) / 20);
    if (typeof s.attackMs === 'number') this.attackSamples = Math.max(1, Math.round((this.fs * s.attackMs) / 1000));
    if (typeof s.releaseMs === 'number') this.releaseCoef = 1 - Math.exp(-1 / (this.fs * Math.max(0.001, s.releaseMs / 1000)));
    if (typeof s.lookaheadMs === 'number') this.lookaheadMs = s.lookaheadMs;
    // Off means no delay either: the output is the input.
    const ms = this.on ? Math.min(MAX_LOOKAHEAD_MS, Math.max(0, this.lookaheadMs)) : 0;
    this.setDelay(Math.round((this.fs * ms) / 1000));
  }

  setDelay(target) {
    if (!this.fading) {
      const cur = this.w >= 0.5 ? 1 : 0;
      if (this.d[cur] === target) return;
      const other = 1 - cur;
      this.d[other] = target;
      this.dir = other === 1 ? 1 : -1;
      this.fading = true;
    } else {
      const heading = this.dir > 0 ? 1 : 0;
      if (this.d[heading] === target) return;
      // The tap with less weight takes the new delay and the fade heads to it.
      const low = this.w < 0.5 ? 1 : 0;
      this.d[low] = target;
      this.dir = low === 1 ? 1 : -1;
    }
  }

  /** The gain that brings a peak of this size (linear, above the threshold) to the Ceiling. */
  targetFor(peak) {
    const x = 20 * Math.log10(peak);
    const over = x - this.ceilingDb + this.kneeDb / 2;
    if (over <= 0) return 1;
    const red = this.kneeDb > 0 && over < this.kneeDb ? (over * over) / (2 * this.kneeDb) : x - this.ceilingDb;
    return Math.pow(10, -red / 20);
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    if (!input || input.length === 0) return true;
    const inL = input[0];
    const inR = input.length > 1 ? input[1] : input[0];
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const mask = this.mask;
    const gain = this.gain;
    const aL = this.audio[0];
    const aR = this.audio[1];
    const len = inL.length;

    for (let i = 0; i < len; i++) {
      const n = this.n;
      const l = inL[i];
      const r = inR[i];
      aL[n & mask] = l;
      aR[n & mask] = r;
      const al = l < 0 ? -l : l;
      const ar = r < 0 ? -r : r;
      const peak = al > ar ? al : ar;
      if (peak > this.maxPeak) this.maxPeak = peak;

      const target = this.on && peak > this.thrLin ? this.targetFor(peak) : 1;
      const prev = gain[(n - 1) & mask];
      let a = prev + (1 - prev) * this.releaseCoef;
      if (1 - a < 1e-6) a = 1;

      // The ramp can't be longer than the shortest delay in use.
      const w = this.w;
      let minDelay = this.d[0];
      if (w <= 0) minDelay = this.d[0];
      else if (w >= 1) minDelay = this.d[1];
      else minDelay = Math.min(this.d[0], this.d[1]);
      const rampLen = Math.min(this.attackSamples, minDelay);

      if (target < 1) {
        if (rampLen >= 1) {
          gain[n & mask] = a;
          const span = 1 - target;
          for (let k = 0; k <= rampLen; k++) {
            const idx = (n - k) & mask;
            const c = target + span * (k / rampLen);
            if (gain[idx] > c) gain[idx] = c;
          }
          a = gain[n & mask];
        } else {
          const falling = prev - 1 / this.attackSamples;
          a = Math.min(a, falling > target ? falling : target);
          gain[n & mask] = a;
        }
      } else {
        gain[n & mask] = a;
      }

      let ol;
      let or;
      if (w <= 0 || w >= 1) {
        const idx = (n - this.d[w >= 1 ? 1 : 0]) & mask;
        const g = gain[idx];
        ol = aL[idx] * g;
        or = aR[idx] * g;
      } else {
        const i0 = (n - this.d[0]) & mask;
        const i1 = (n - this.d[1]) & mask;
        const g0 = gain[i0] * (1 - w);
        const g1 = gain[i1] * w;
        ol = aL[i0] * g0 + aL[i1] * g1;
        or = aR[i0] * g0 + aR[i1] * g1;
      }
      outL[i] = ol;
      if (outR) outR[i] = or;

      const applied = gain[(n - (w >= 0.5 ? this.d[1] : this.d[0])) & mask];
      if (applied < this.minGain) this.minGain = applied;

      if (this.fading) {
        let nw = this.w + this.dir * this.fadeStep;
        if (nw >= 1) {
          nw = 1;
          if (this.dir > 0) this.fading = false;
        } else if (nw <= 0) {
          nw = 0;
          if (this.dir < 0) this.fading = false;
        }
        this.w = nw;
      }
      this.n = n + 1;
    }

    this.reportCount += len;
    if (this.reportCount >= REPORT_EVERY) {
      this.reportCount = 0;
      const reduction = this.minGain >= 1 ? 0 : -20 * Math.log10(this.minGain);
      this.port.postMessage({ reduction, peak: this.maxPeak });
      this.minGain = 1;
      this.maxPeak = 0;
    }
    return true;
  }
}

registerProcessor('limiter-processor', LimiterProcessor);
