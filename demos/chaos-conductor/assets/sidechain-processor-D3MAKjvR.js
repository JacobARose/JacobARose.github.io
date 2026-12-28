// @ts-nocheck
/**
 * The Compressor's and the Filter's sidechain (v2.81, S1; decision 24). It measures a level, the
 * second input's when `external` is on and the first's otherwise, and either turns the first input
 * down (mode 'compress') or puts out how far the Filter's Frequency moves, in cents (mode 'follow').
 *
 * The design is Giannoulis, Massberg and Reiss, "Digital Dynamic Range Compressor Design: A
 * Tutorial and Analysis", JAES 60(6), 2012: level in dB, then the curve, then the turning down
 * smoothed by a decoupled peak detector (an exponential release, then an exponential attack), then
 * makeup gain. The paper's detector releases in about Release plus Attack, so the release stage is
 * set to their difference. Attack and Release are time constants: after one, 63 % of the way is done. The
 * curve's knee is the browser's, not the paper's (see ../compressorCurve.ts, which has the same
 * code and which a test compares).
 */

/** How often the reading is sent, in seconds. */
const REPORT_SEC = 0.05;
const FLOOR = 1e-6;

const toLinear = (db) => Math.pow(10, db / 20);
const toDb = (linear) => 20 * Math.log10(linear);

const kneeCurve = (x, threshold, k) => (x < threshold ? x : threshold + (1 - Math.exp(-k * (x - threshold))) / k);

function kneeShape(threshold, kneeEnd, slope) {
  let lo = 0.1;
  let hi = 10000;
  let k = 5;
  const x2 = kneeEnd * 1.001;
  for (let i = 0; i < 15; i++) {
    const m = (toDb(kneeCurve(x2, threshold, k)) - toDb(kneeCurve(kneeEnd, threshold, k))) / (toDb(x2) - toDb(kneeEnd));
    if (m < slope) hi = k;
    else lo = k;
    k = Math.sqrt(lo * hi);
  }
  return k;
}

function compressorCurve(thresholdDb, ratio, kneeDb) {
  const slope = 1 / Math.max(1, ratio);
  const threshold = toLinear(thresholdDb);
  const endDb = thresholdDb + Math.max(0, kneeDb);
  const k = kneeDb > 0 ? kneeShape(threshold, toLinear(endDb), slope) : 0;
  const endOutDb = kneeDb > 0 ? toDb(kneeCurve(toLinear(endDb), threshold, k)) : thresholdDb;
  return (inputDb) => {
    if (inputDb <= thresholdDb) return inputDb;
    if (inputDb < endDb) return toDb(kneeCurve(toLinear(inputDb), threshold, k));
    return endOutDb + slope * (inputDb - endDb);
  };
}

const coefficient = (seconds) => Math.exp(-1 / (Math.max(0.0005, seconds) * sampleRate));
const value = (p) => p[0];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const PARAMS = [
  ['external', 0, 0, 1],
  ['attack', 0.003, 0.001, 1],
  ['release', 0.25, 0.01, 3],
  // compress
  ['threshold', -24, -100, 0],
  ['ratio', 4, 1, 20],
  ['knee', 6, 0, 30],
  ['makeup', 0, 0, 48],
  // follow
  ['amount', 0, -4, 4],
  ['base', 20000, 1, 24000],
  ['low', 20, 1, 24000],
  ['high', 20000, 1, 24000]
];

class SidechainProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return PARAMS.map(([name, defaultValue, minValue, maxValue]) => ({ name, defaultValue, minValue, maxValue, automationRate: 'k-rate' }));
  }

  constructor(options) {
    super();
    this.follow = options?.processorOptions?.mode === 'follow';
    /** The released peak, and that smoothed by the attack: dB of turning down, or linear level. */
    this.peak = 0;
    this.smooth = 0;
    this.curve = null;
    this.curveKey = '';
    this.reported = 0;
    this.sent = 0;
    this.stopped = false;
    this.port.onmessage = (e) => { if (e.data === 'stop') this.stopped = true; };
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0] || [];
    const source = value(parameters.external) >= 0.5 ? inputs[1] || [] : input;
    const attack = coefficient(value(parameters.attack));
    // The two follow one another, so the release takes Attack's time too: that is taken off here.
    const release = coefficient(value(parameters.release) - value(parameters.attack));
    const out = outputs[0];
    const frames = out[0].length;
    if (this.follow) this.track(source, out, frames, attack, release, parameters);
    else this.compress(input, source, out, frames, attack, release, parameters);
    return !this.stopped;
  }

  step(target, attack, release) {
    this.peak = Math.max(target, release * this.peak + (1 - release) * target);
    this.smooth = attack * this.smooth + (1 - attack) * this.peak;
    return this.smooth;
  }

  compress(input, source, out, frames, attack, release, parameters) {
    const threshold = value(parameters.threshold);
    const ratio = value(parameters.ratio);
    const knee = value(parameters.knee);
    const key = `${threshold} ${ratio} ${knee}`;
    if (key !== this.curveKey) {
      this.curveKey = key;
      this.curve = compressorCurve(threshold, ratio, knee);
    }
    const makeup = value(parameters.makeup);
    let reduction = 0;
    for (let i = 0; i < frames; i++) {
      let level = 0;
      for (let c = 0; c < source.length; c++) level = Math.max(level, Math.abs(source[c][i]));
      const db = toDb(Math.max(level, FLOOR));
      reduction = this.step(db - this.curve(db), attack, release);
      const gain = toLinear(makeup - reduction);
      for (let c = 0; c < out.length; c++) {
        const from = input[c] || input[0];
        out[c][i] = from ? from[i] * gain : 0;
      }
    }
    this.report(reduction, frames);
  }

  track(source, out, frames, attack, release, parameters) {
    const amount = value(parameters.amount);
    const base = value(parameters.base);
    const low = value(parameters.low);
    const high = value(parameters.high);
    for (let i = 0; i < frames; i++) {
      let level = 0;
      for (let c = 0; c < source.length; c++) level = Math.max(level, Math.abs(source[c][i]));
      const followed = this.step(Math.min(1, level), attack, release);
      // Frequency moves by `amount` octaves at full level and stops at Min and Max; a base that
      // already lies outside them is not pulled in.
      const to = clamp(base * Math.pow(2, amount * followed), Math.min(low, base), Math.max(high, base));
      out[0][i] = 1200 * Math.log2(to / base);
    }
  }

  /** The Compressor's card shows how far the sound is turned down. */
  report(reduction, frames) {
    this.sent += frames;
    if (this.sent < REPORT_SEC * sampleRate) return;
    this.sent = 0;
    const shown = Math.round(reduction * 10) / 10;
    if (shown === this.reported) return;
    this.reported = shown;
    this.port.postMessage({ reduction: shown });
  }
}

registerProcessor('sidechain-processor', SidechainProcessor);
