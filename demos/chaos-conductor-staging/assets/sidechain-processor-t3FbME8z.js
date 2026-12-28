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
 *
 * v2.82: Mix is made here, so that both parts are on time to the sample. Auto adds back the average
 * turning down (../autoMakeup.ts has the same code). While the card's display is on screen ('watch'),
 * the highest levels of every 5 ms go out in small groups; without it nothing is kept.
 */

/** How often the reading is sent, in seconds. */
const REPORT_SEC = 0.05;
const FLOOR = 1e-6;
/** The display's columns, and how many go out together. */
const COLUMN_SEC = 0.005;
const COLUMNS_SENT = 6;

const AUTO_SEC = 3;
const AUTO_FIRST_SEC = 0.5;
const AUTO_SILENCE_DB = -60;

function stepAutoMakeup(state, reductionDb, levelDb, seconds) {
  if (levelDb < AUTO_SILENCE_DB) return;
  state.heard = Math.min(AUTO_SEC, state.heard + seconds);
  state.db += (reductionDb - state.db) * (1 - Math.exp(-seconds / Math.max(AUTO_FIRST_SEC, state.heard)));
}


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
  ['mix', 1, 0, 1],
  ['auto', 0, 0, 1],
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
    this.auto = { db: 0, heard: 0 };
    /** What Auto adds at the end of the last block, 0 while it is off. */
    this.added = 0;
    this.watched = false;
    this.resetColumn();
    this.columns = [];
    this.port.onmessage = (e) => {
      if (e.data === 'stop') this.stopped = true;
      else if (e.data === 'watch' || e.data === 'unwatch') {
        this.watched = e.data === 'watch';
        this.resetColumn();
        this.columns = [];
      }
    };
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

  resetColumn() {
    this.column = { frames: 0, input: 0, source: 0, reduction: 0 };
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
    const mix = value(parameters.mix);
    // Auto goes on and off, and from block to block, along a line.
    const from = this.added;
    const goal = value(parameters.auto) * this.auto.db;
    const to = from + (goal - from) * (1 - Math.exp(-frames / (0.05 * sampleRate)));
    this.added = to;
    let reduction = 0;
    let loudest = 0;
    for (let i = 0; i < frames; i++) {
      let level = 0;
      for (let c = 0; c < source.length; c++) level = Math.max(level, Math.abs(source[c][i]));
      const db = toDb(Math.max(level, FLOOR));
      reduction = this.step(db - this.curve(db), attack, release);
      loudest = Math.max(loudest, level);
      const gain = toLinear(makeup + from + ((to - from) * (i + 1)) / frames - reduction);
      let heard = 0;
      for (let c = 0; c < out.length; c++) {
        const x = (input[c] || input[0])?.[i] ?? 0;
        heard = Math.max(heard, Math.abs(x));
        out[c][i] = mix === 1 ? x * gain : mix === 0 ? x : x * (1 - mix) + x * gain * mix;
      }
      if (this.watched) this.draw(heard, level, reduction);
    }
    stepAutoMakeup(this.auto, reduction, toDb(Math.max(loudest, FLOOR)), frames / sampleRate);
    this.report(reduction, frames);
  }

  /** One sample of the display: three highest values for each 5 ms, in dB. */
  draw(input, source, reduction) {
    const c = this.column;
    c.input = Math.max(c.input, input);
    c.source = Math.max(c.source, source);
    c.reduction = Math.max(c.reduction, reduction);
    if (++c.frames < COLUMN_SEC * sampleRate) return;
    this.columns.push(toDb(Math.max(c.input, FLOOR)), toDb(Math.max(c.source, FLOOR)), c.reduction);
    this.resetColumn();
    if (this.columns.length < COLUMNS_SENT * 3) return;
    const levels = new Float32Array(this.columns);
    this.columns = [];
    this.port.postMessage({ levels }, [levels.buffer]);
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
    // The Filter's display moves its curve with it.
    if (this.watched) this.report(out[0][frames - 1], frames);
  }

  /** The card shows how far the sound is turned down (in 'follow' mode, how far Frequency has moved). */
  report(reduction, frames) {
    this.sent += frames;
    if (this.sent < REPORT_SEC * sampleRate) return;
    this.sent = 0;
    const shown = Math.round(reduction * 10) / 10;
    const auto = Math.round(this.added * 10) / 10;
    if (shown === this.reported && auto === this.reportedAuto) return;
    this.reported = shown;
    this.reportedAuto = auto;
    this.port.postMessage({ reduction: shown, auto });
  }
}

registerProcessor('sidechain-processor', SidechainProcessor);
