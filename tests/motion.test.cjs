const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
const path = require('node:path');
const { applyShellyCompatibility } = require('./helpers/shelly-compat.cjs');

const files = [
  'shelly-blu-motion.js',
  'shelly-blu-motion-illuminance.js',
  'shelly-blu-motion-darknight.js',
];

function device(file, options = {}) {
  const status = { output: !!options.initialOn, source: 'init' };
  const systemConfig = options.systemConfig === undefined ? { location: {
    lat: options.latitude === undefined ? 49.7087665 : options.latitude,
    lon: options.longitude === undefined ? 8.8062444 : options.longitude,
  } } : options.systemConfig;
  const commands = [];
  const pending = [];
  const handlers = [];
  const timers = new Map();
  let nextTimer = 0;
  let now = options.now === undefined ? 100000 : Date.parse(options.now);
  let scanner;
  let scans = 0;
  const context = vm.createContext({
    console: { log() {} },
    Date: class extends Date { static now() { return now; } },
    MQTT: { publish() {} },
    Timer: {
      set(period, repeat, callback) {
        const id = nextTimer++;
        timers.set(id, { at: now + period, period, repeat, callback });
        return id;
      },
      clear(id) { return timers.delete(id); },
    },
    Shelly: {
      getCurrentScriptId: () => 7,
      getComponentConfig(component) {
        if (component === 'sys') return systemConfig;
        return options.legacyBle ? { enable: true } : {};
      },
      getComponentStatus(component) {
        if (component === 'sys') return { unixtime: options.noClock ? null : now / 1000 };
        return options.missingSwitch ? null : { ...status };
      },
      addStatusHandler: handler => handlers.push(handler),
      call(method, args, callback) {
        assert.equal(method, 'Switch.Set');
        commands.push(args.on);
        pending.push({ args, callback });
      },
    },
    BLE: { Scanner: {
      SCAN_RESULT: 2,
      INFINITE_SCAN: -1,
      isRunning: () => true,
      subscribe: callback => { scanner = callback; },
      start: () => { scans++; return {}; },
    } },
  });
  applyShellyCompatibility(context);
  let source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  if (options.timeout !== undefined) {
    source = source.replace('manualOnTimeoutSec: 180,', `manualOnTimeoutSec: ${options.timeout},`);
  }
  vm.runInContext(source +
    '\nglobalThis.config = CONFIG; globalThis.control = motionControl;', context);
  const config = context.config;
  config.allowedMacAddresses = ['aa', 'bb'];
  config._processedMacAddresses = ['aa', 'bb'];
  if (config.isNightTime && !options.realNightTime) config.isNightTime = () => options.night !== false;

  function notify(delta) {
    for (const handler of handlers) handler({ component: 'switch:0', delta });
  }
  function manual(on, sourceOnly = false) {
    status.output = on;
    status.source = 'input';
    notify(sourceOnly ? { source: 'input' } : { ...status });
  }
  function motion(sensor, on, lux = 0, pid) {
    // Include lux before motion, as transmitted in BTHome packets.
    const bytes = [0x40];
    if (pid !== undefined) bytes.push(0x00, pid);
    const value = Math.round(lux * 100);
    bytes.push(0x05, value & 255, (value >> 8) & 255, (value >> 16) & 255, 0x21, on ? 1 : 0);
    scanner(2, { addr: sensor, service_data: { fcd2: String.fromCharCode(...bytes) } });
  }
  function finish({ error = 0, callbackFirst = false, source = 'script:7', notifyChange = true } = {}) {
    assert.ok(pending.length, 'expected pending relay command');
    const command = pending.shift();
    if (error) { command.callback(null, error, 'simulated failure'); return; }
    const wasOn = status.output;
    status.output = command.args.on;
    status.source = source;
    const delta = { ...status };
    if (callbackFirst) command.callback({ was_on: wasOn }, 0);
    if (notifyChange) notify(delta);
    if (!callbackFirst) command.callback({ was_on: wasOn }, 0);
  }
  function flush() {
    let remaining = 20;
    while (pending.length && remaining--) finish();
    assert.ok(remaining > 0, 'relay command loop');
  }
  function advance(ms) {
    const target = now + ms;
    let remaining = 1000;
    while (remaining--) {
      const next = [...timers.entries()].filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next;
      now = timer.at;
      if (timer.repeat) timer.at += timer.period;
      else timers.delete(id);
      timer.callback();
    }
    assert.ok(remaining > 0, 'timer loop');
    now = target;
  }
  return { status, commands, pending, config, systemConfig, control: context.control, motion,
    finish, flush, manual, notify, advance, timers,
    setTime(value) { now = Date.parse(value); }, get scans() { return scans; } };
}

for (const file of files) {
  test(`${file}: long-running switching without status notifications keeps the queue bounded`, () => {
    const d = device(file);
    for (let cycle = 0; cycle < 40; cycle++) {
      d.motion('aa', true); d.finish({ notifyChange: false });
      assert.equal(d.status.output, true);
      d.motion('aa', false); d.finish({ notifyChange: false });
      assert.equal(d.status.output, false);
      assert.ok(d.control.expectedChanges.length <= 8);
    }
    assert.equal(d.commands.length, 80);
    assert.equal(d.control.expectedChanges.length, 8);
    const before = Array.from(d.control.expectedChanges);
    // A delayed OFF notification removes its first matching entry, preserving order.
    d.notify({ output: false, source: 'script:7' });
    const expected = before.filter((_, index) => index !== 1);
    assert.deepEqual(Array.from(d.control.expectedChanges), expected);
  });

  test(`${file}: manual OFF blocks a second sensor; manual ON resumes until both sensors clear`, () => {
    for (const endOrder of [['aa', 'bb'], ['bb', 'aa']]) {
      // Exercise darknight's actual solar gate instead of the usual stub.
      const d = device(file, { realNightTime: true, now: '2026-06-21T23:00:00Z' });
      d.motion('aa', true, 0, 1); d.flush();
      assert.equal(d.status.output, true);

      d.manual(false);
      assert.equal(d.control.blocked, true);
      // Bright/daytime conditions must not interfere with later manual takeover.
      d.setTime('2026-06-22T12:00:00Z');
      d.motion('bb', true, 1000, 1); d.motion('aa', true, 1000, 2); d.flush();
      assert.equal(d.config.activeMotionCount, 2);
      assert.equal(d.status.output, false);
      assert.equal(d.control.blocked, true);

      d.manual(true);
      assert.equal(d.control.blocked, false);
      assert.equal(d.control.manualTimer, null);
      d.advance(181000); d.flush();
      assert.equal(d.status.output, true, 'active motion must not use the 180-second idle timeout');

      d.motion(endOrder[0], false, 1000, 3); d.flush();
      assert.equal(d.config.activeMotionCount, 1);
      assert.equal(d.status.output, true);
      d.motion(endOrder[1], false, 1000, 3); d.flush();
      assert.equal(d.config.activeMotionCount, 0);
      assert.equal(d.status.output, false);
      assert.equal(d.control.blocked, false);
      assert.deepEqual(d.commands, [true, false]);

      // Only a new eligible motion cycle can turn the light on again.
      d.setTime('2026-06-22T23:00:00Z');
      d.motion('aa', true, 0, 4); d.flush();
      assert.equal(d.status.output, true);
    }
  });

  test(`${file}: manual ON without motion switches off after 180 seconds`, () => {
    const d = device(file);
    d.manual(true);
    d.advance(179999); d.flush();
    assert.equal(d.status.output, true);
    d.advance(1); d.flush();
    assert.equal(d.status.output, false);
    assert.equal(d.control.manualTimer, null);
    assert.deepEqual(d.commands, [false]);
  });

  test(`${file}: motion cancels manual timeout even in daylight/brightness`, () => {
    const d = device(file, { night: false });
    d.manual(true); d.advance(1000);
    d.motion('aa', true, 1000);
    assert.equal(d.control.manualTimer, null);
    assert.equal(d.control.manualOn, false);
    d.advance(180000); d.flush();
    assert.equal(d.status.output, true);
    d.motion('aa', false, 1000); d.flush();
    assert.equal(d.status.output, false);
  });

  test(`${file}: manual ON during existing motion needs no new motion trigger`, () => {
    const d = device(file);
    d.motion('aa', true); d.flush(); d.manual(false);
    assert.equal(d.control.blocked, true);
    d.manual(true);
    assert.equal(d.control.blocked, false);
    assert.equal(d.control.manualTimer, null);
    d.advance(180000); d.flush();
    assert.equal(d.status.output, true);
    d.motion('aa', false); d.flush();
    assert.equal(d.status.output, false);
  });

  test(`${file}: both sensors must clear after taking over manual ON`, () => {
    const d = device(file);
    d.manual(true); d.motion('aa', true); d.motion('bb', true);
    d.motion('aa', false); d.flush();
    assert.equal(d.status.output, true);
    d.motion('bb', false); d.flush();
    assert.equal(d.status.output, false);
  });

  test(`${file}: manual timeout is configurable and zero disables idle expiry`, () => {
    const custom = device(file, { timeout: 25 });
    custom.manual(true); custom.advance(24999); custom.flush();
    assert.equal(custom.status.output, true);
    custom.advance(1); custom.flush();
    assert.equal(custom.status.output, false);
    const disabled = device(file, { timeout: 0 });
    disabled.manual(true); disabled.advance(300000); disabled.flush();
    assert.equal(disabled.status.output, true);
    assert.equal(disabled.control.manualTimer, null);
    disabled.motion('aa', true); disabled.motion('aa', false); disabled.flush();
    assert.equal(disabled.status.output, false);
  });

  test(`${file}: manual OFF cancels the idle timer`, () => {
    const d = device(file);
    d.manual(true); d.advance(1000); d.manual(false);
    assert.equal(d.control.manualTimer, null);
    d.advance(180000); d.flush();
    assert.equal(d.status.output, false);
    assert.deepEqual(d.commands, []);
  });

  test(`${file}: repeated manual ON restarts its idle timer`, () => {
    const d = device(file);
    d.manual(true); d.advance(100000); d.manual(true, true);
    d.advance(80000); d.flush();
    assert.equal(d.status.output, true);
    d.advance(100000); d.flush();
    assert.equal(d.status.output, false);
  });

  test(`${file}: an already queued cancelled timeout cannot affect a new session`, () => {
    const d = device(file);
    d.manual(true);
    const old = d.timers.get(d.control.manualTimer).callback;
    d.motion('aa', true); old(); d.flush();
    assert.equal(d.status.output, true);
    d.manual(false); d.manual(true);
    old(); d.flush();
    assert.equal(d.status.output, true);
  });

  test(`${file}: startup ON also has an idle timeout`, () => {
    const d = device(file, { initialOn: true, timeout: 25 });
    d.advance(25000); d.flush();
    assert.equal(d.status.output, false);
  });

  test(`${file}: invalid timeout configuration does not start the controller`, () => {
    for (const timeout of [-1, NaN, Infinity]) {
      assert.equal(device(file, { timeout }).scans, 0);
    }
  });

  test(`${file}: manual OFF blocks both sensors until all motion ends`, () => {
    const d = device(file);
    d.motion('aa', true); d.flush();
    d.manual(false);
    d.motion('aa', true); d.motion('bb', true); d.flush();
    assert.equal(d.status.output, false);
    d.motion('aa', false);
    assert.equal(d.control.blocked, true);
    d.motion('bb', false);
    assert.equal(d.control.blocked, false);
    assert.equal(d.status.output, false);
    d.motion('aa', true); d.flush();
    assert.equal(d.status.output, true);
    assert.deepEqual(d.commands, [true, true]);
  });

  test(`${file}: second sensor keeps automatically enabled light on`, () => {
    const d = device(file);
    d.motion('aa', true); d.flush(); d.motion('bb', true);
    d.motion('aa', false); d.flush();
    assert.equal(d.status.output, true);
    d.motion('bb', false); d.flush();
    assert.equal(d.status.output, false);
    assert.equal(d.control.blocked, false);
    assert.deepEqual(d.commands, [true, false]);
  });

  test(`${file}: manual ON and startup ON hand over to motion, then switch off`, () => {
    for (const initialOn of [false, true]) {
      const d = device(file, { initialOn });
      if (!initialOn) d.manual(true);
      d.motion('aa', true); d.motion('aa', false); d.flush();
      assert.equal(d.status.output, false);
      assert.equal(d.control.manualTimer, null);
      assert.deepEqual(d.commands, [false]);
    }
  });

  test(`${file}: manual takeover while light is already ON`, () => {
    const d = device(file);
    d.motion('aa', true); d.flush();
    d.manual(true, true);
    d.motion('aa', false); d.flush();
    assert.equal(d.status.output, false);
  });

  test(`${file}: pending ON is cancelled after motion ends`, () => {
    const d = device(file);
    d.motion('aa', true); d.motion('aa', false); d.flush();
    assert.equal(d.status.output, false);
    assert.deepEqual(d.commands, [true, false]);
  });

  test(`${file}: manual OFF wins over an in-flight ON`, () => {
    const d = device(file);
    d.motion('aa', true); d.manual(false); d.flush();
    assert.equal(d.status.output, false);
    assert.equal(d.control.blocked, true);
  });

  test(`${file}: new motion wins over an in-flight OFF`, () => {
    const d = device(file);
    d.motion('aa', true); d.flush();
    d.motion('aa', false); d.motion('bb', true); d.flush();
    assert.equal(d.status.output, true);
    assert.equal(d.config.activeMotionCount, 1);
  });

  test(`${file}: manual ON during in-flight OFF still allows the next motion cycle`, () => {
    const d = device(file);
    d.motion('aa', true); d.flush(); d.motion('aa', false);
    // OFF has executed, but its RPC callback has not arrived yet.
    const off = d.pending.shift();
    d.status.output = false;
    d.notify({ output: false, source: 'script:7' });
    d.manual(true);
    off.callback({}, 0);
    assert.equal(d.status.output, true);
    d.motion('bb', true); d.motion('bb', false); d.flush();
    assert.equal(d.status.output, false);
  });

  test(`${file}: queued OFF cannot override a newer manual ON`, () => {
    const d = device(file);
    d.motion('aa', true); d.flush();
    d.motion('aa', false); d.manual(true); d.flush();
    assert.equal(d.status.output, true);
    d.motion('bb', true); d.motion('bb', false); d.flush();
    assert.equal(d.status.output, false);
    assert.equal(d.control.automaticOn, false);
  });

  test(`${file}: callback before notification and legacy script source`, () => {
    const d = device(file);
    d.motion('aa', true); d.finish({ callbackFirst: true, source: 'script' });
    d.motion('aa', false); d.finish({ callbackFirst: true, source: 'script' });
    assert.equal(d.control.blocked, false);
    d.motion('bb', true); d.flush();
    assert.equal(d.status.output, true);
  });

  test(`${file}: late legacy notifications do not turn queued commands into manual changes`, () => {
    for (const source of ['script', '']) {
      const d = device(file);
      d.motion('aa', true); d.motion('aa', false);
      d.finish({ callbackFirst: true, source });
      d.finish({ callbackFirst: true, source });
      assert.equal(d.status.output, false);
      assert.equal(d.control.manualOn, false);
      assert.equal(d.control.expectedChanges.length, 0);
      assert.deepEqual(d.commands, [true, false]);
    }
  });

  test(`${file}: failed OFF retains ownership after another sensor activates`, () => {
    const d = device(file);
    d.motion('aa', true); d.flush();
    d.motion('aa', false); d.motion('bb', true); d.finish({ error: -1 });
    d.motion('bb', false); d.flush();
    assert.equal(d.status.output, false);
  });

  test(`${file}: failed ON does not retry in a loop; next sensor can retry`, () => {
    const d = device(file);
    d.motion('aa', true); d.finish({ error: -1 });
    assert.equal(d.pending.length, 0);
    assert.equal(d.control.automaticOn, false);
    d.motion('bb', true); d.flush();
    assert.equal(d.status.output, true);
  });

  test(`${file}: packet IDs are per sensor and expire after reboot/reuse`, () => {
    const d = device(file);
    d.motion('AA', true, 0, 5); d.flush();
    d.motion('bb', true, 0, 5);
    assert.equal(d.config.activeMotionCount, 2);
    d.motion('aa', false, 0, 5);
    assert.equal(d.config.activeMotionCount, 2);
    d.advance(6000); d.motion('aa', false, 0, 5);
    assert.equal(d.config.activeMotionCount, 1);
    d.motion('bb', false, 0, 6); d.flush();
    assert.equal(d.status.output, false);
  });

  test(`${file}: unwanted devices do not affect duplicate filtering`, () => {
    const d = device(file);
    d.motion('cc', true, 0, 5); d.motion('aa', true, 0, 5); d.flush();
    assert.equal(d.config.activeMotionCount, 1);
    assert.equal(d.status.output, true);
  });

  test(`${file}: ignores unrelated status deltas and missing relay`, () => {
    const d = device(file);
    d.notify({ apower: 5 });
    assert.equal(d.control.manualOn, false);
    const missing = device(file, { missingSwitch: true });
    assert.equal(missing.scans, 0);
  });

  test(`${file}: always requests scan, with legacy or current BLE configuration`, () => {
    assert.equal(device(file).scans, 1);
    assert.equal(device(file, { legacyBle: true }).scans, 1);
  });
}

for (const file of files.filter(file => /illuminance|darknight/.test(file))) {
  test(`${file}: uses fresh lux from the sensor triggering motion`, () => {
    const d = device(file);
    d.config.illuminanceHandler(0, { address: 'aa' });
    d.config.illuminanceHandler(1000, { address: 'bb' });
    d.config.motionHandler(true, { address: 'aa' }); d.flush();
    assert.equal(d.status.output, true);
    d.config.motionHandler(false, { address: 'aa' }); d.flush();
    d.advance(60001);
    d.config.motionHandler(true, { address: 'aa' }); d.flush();
    assert.equal(d.status.output, false);
  });

  test(`${file}: brightness prevents ON but still clears motion state`, () => {
    const d = device(file);
    d.motion('aa', true, 1000); d.flush();
    assert.equal(d.status.output, false);
    d.motion('aa', false, 1000); d.motion('aa', true, 0); d.flush();
    assert.equal(d.status.output, true);
  });
}

test('darknight requires both darkness and night; manual ON bypasses both', () => {
  const file = 'shelly-blu-motion-darknight.js';
  for (const night of [true, false]) {
    for (const lux of [0, 1000]) {
      const d = device(file, { night });
      d.motion('aa', true, lux); d.flush();
      assert.equal(d.status.output, night && lux === 0);
      d.manual(true); d.motion('aa', false, lux); d.flush();
      assert.equal(d.status.output, false);
    }
  }
});

test('darknight without a valid clock blocks automatic ON, preserves manual motion handover', () => {
  const d = device('shelly-blu-motion-darknight.js', { realNightTime: true });
  d.motion('aa', true); d.flush();
  assert.equal(d.status.output, false);
  d.manual(true); d.motion('aa', false); d.flush();
  assert.equal(d.status.output, false);
});

test('brightening and sunrise do not switch off an active motion cycle', () => {
  const d = device('shelly-blu-motion-darknight.js');
  d.motion('aa', true); d.flush();
  d.config.isNightTime = () => false;
  d.motion('bb', true, 1000); d.motion('aa', false, 1000); d.flush();
  assert.equal(d.status.output, true);
  d.motion('bb', false, 1000); d.flush();
  assert.equal(d.status.output, false);
});

function solarDevice(options = {}) {
  return device('shelly-blu-motion-darknight.js', {
    now: '2026-06-21T12:00:00Z', realNightTime: true, ...options,
  });
}

test('local solar times match the independent Kyiv reference within 90 seconds', () => {
  // Rounded EEST reference times (UTC+3) from SunCalc's documentation:
  // https://github.com/mourner/suncalc#sunlight-times
  // Kyiv 2026-08-24: sunrise 05:59, sunset 19:59.
  const d = solarDevice({ now: '2026-08-24T12:00:00Z', latitude: 50.45, longitude: 30.52 });
  d.config.updateSunTimes();
  for (const [field, expected] of [
    ['sunriseTime', '2026-08-24T02:59:00Z'],
    ['sunsetTime', '2026-08-24T16:59:00Z'],
  ]) {
    assert.ok(Math.abs(+d.config[field] - Date.parse(expected)) < 90000,
      `${field}: ${d.config[field].toISOString()}`);
  }
});

test('local solar gate distinguishes day and night in both hemispheres', () => {
  for (const options of [
    { latitude: 49.7087665, longitude: 8.8062444, day: '2026-06-21T12:00:00Z', night: '2026-06-21T23:00:00Z' },
    { latitude: 49.7087665, longitude: 8.8062444, day: '2026-12-21T12:00:00Z', night: '2026-12-21T23:00:00Z' },
    { latitude: -33.8688, longitude: 151.2093, day: '2026-12-21T02:00:00Z', night: '2026-12-21T14:00:00Z' },
    { latitude: -33.8688, longitude: 151.2093, day: '2026-06-21T02:00:00Z', night: '2026-06-21T14:00:00Z' },
    { latitude: 40.7128, longitude: -74.006, day: '2026-03-20T17:00:00Z', night: '2026-03-20T05:00:00Z' },
  ]) {
    const d = solarDevice({ ...options, now: options.day });
    assert.equal(d.config.isNightTime(), false);
    d.setTime(options.night);
    assert.equal(d.config.isNightTime(), true);
  }
});

test('night gate agrees with locally calculated rise/set boundaries', () => {
  for (const now of ['2026-03-20T12:00:00Z', '2026-06-21T12:00:00Z', '2026-12-21T12:00:00Z']) {
    const d = solarDevice({ now });
    d.config.updateSunTimes();
    const rise = +d.config.sunriseTime;
    const set = +d.config.sunsetTime;
    for (const [time, night] of [[rise - 60000, true], [rise + 60000, false],
      [set - 60000, false], [set + 60000, true]]) {
      d.setTime(new Date(time).toISOString());
      assert.equal(d.config.isNightTime(), night);
    }
  }
});

test('cached times refresh on solar-day rollover, backward clock corrections and location changes', () => {
  const d = solarDevice({ now: '2026-06-21T22:30:00Z' });
  d.config.updateSunTimes();
  const firstRise = d.config.sunriseTime;
  d.config.updateSunTimes();
  assert.equal(d.config.sunriseTime, firstRise, 'same date uses cache');
  d.setTime('2026-06-22T00:30:00Z');
  d.config.updateSunTimes();
  assert.notEqual(+d.config.sunriseTime, +firstRise);
  d.setTime('2026-06-21T22:30:00Z');
  d.config.updateSunTimes();
  assert.equal(+d.config.sunriseTime, +firstRise);
  d.systemConfig.location.lon = -74;
  d.config.updateSunTimes();
  assert.notEqual(+d.config.sunriseTime, +firstRise);
});

test('date-line locations keep correct day/night across neighbouring UTC dates', () => {
  for (const longitude of [-179, 179]) {
    const d = solarDevice({ now: '2026-03-20T00:00:00Z', latitude: 0, longitude });
    assert.equal(d.config.isNightTime(), false);
    assert.ok(+d.config.sunriseTime < Date.parse('2026-03-20T00:00:00Z'));
    assert.ok(+d.config.sunsetTime > Date.parse('2026-03-20T00:00:00Z'));
    d.setTime('2026-03-20T12:00:00Z');
    assert.equal(d.config.isNightTime(), true);
    d.setTime('2026-03-21T00:00:00Z');
    assert.equal(d.config.isNightTime(), false);
  }
});

test('local calculation handles polar day/night and exact geographic poles', () => {
  for (const latitude of [69.6492, 90, -90]) {
    const d = solarDevice({ latitude, longitude: 18.9553 });
    assert.equal(d.config.isNightTime(), latitude < 0);
    assert.equal(d.config.sunriseTime, null);
    assert.equal(d.config.sunsetTime, null);
    assert.equal(d.config.sunCondition, latitude < 0 ? 'polarNight' : 'polarDay');
    d.setTime('2026-12-21T12:00:00Z');
    assert.equal(d.config.isNightTime(), latitude > 0);
    assert.equal(d.config.sunriseTime, null);
    assert.equal(d.config.sunsetTime, null);
    d.setTime('2026-12-21T00:00:00Z');
    assert.equal(d.config.isNightTime(), latitude > 0);
  }
});

test('leap day and year rollover produce valid new solar dates', () => {
  const d = solarDevice({ now: '2028-02-28T12:00:00Z' });
  let previous;
  for (const date of ['2028-02-28', '2028-02-29', '2028-03-01', '2028-12-31', '2029-01-01']) {
    d.setTime(`${date}T12:00:00Z`);
    d.config.updateSunTimes();
    const rise = +d.config.sunriseTime;
    assert.ok(Number.isFinite(rise));
    assert.equal(d.config.sunriseTime.toISOString().slice(0, 10), date);
    if (previous !== undefined) assert.ok(rise > previous);
    previous = rise;
  }
});

test('invalid clock/location blocks auto ON and clears cached times until recovery', () => {
  const d = solarDevice();
  d.config.updateSunTimes();
  assert.ok(d.config.sunriseTime);
  d.setTime('1970-01-01T00:00:00Z');
  assert.equal(d.config.isNightTime(), false);
  assert.equal(d.config.sunriseTime, null);
  assert.equal(d.config.sunsetTime, null);
  d.setTime('2026-06-21T23:00:00Z');
  assert.equal(d.config.isNightTime(), true);
  for (const [field, invalid] of [['lat', NaN], ['lat', 91], ['lon', -181], ['lon', '8']]) {
    const other = solarDevice();
    other.systemConfig.location[field] = invalid;
    assert.equal(other.config.isNightTime(), false);
    assert.equal(other.config.sunCondition, 'unavailable');
  }
  assert.equal(solarDevice({ noClock: true }).config.isNightTime(), false);
});

test('missing device location blocks auto ON while manual motion handover still works', () => {
  for (const systemConfig of [null, {}, { location: null }, { location: {} },
    { location: { lat: null, lon: 8 } }, { location: { lat: 49, lon: null } }]) {
    const d = solarDevice({ now: '2026-06-21T23:00:00Z', systemConfig });
    d.motion('aa', true); d.flush();
    assert.equal(d.status.output, false);
    assert.equal(d.config.sunCondition, 'unavailable');
    d.manual(true); d.motion('aa', false); d.flush();
    assert.equal(d.status.output, false);
  }
});

test('zero latitude and longitude in device settings are valid coordinates', () => {
  const d = solarDevice({ latitude: 0, longitude: 0 });
  assert.equal(d.config.isNightTime(), false);
  assert.equal(d.config.sunCondition, 'normal');
  d.setTime('2026-06-21T00:00:00Z');
  assert.equal(d.config.isNightTime(), true);
});

test('device location changes apply live and invalid settings cannot reuse cached coordinates', () => {
  const d = solarDevice({ now: '2026-06-21T23:00:00Z' });
  assert.equal(d.config.isNightTime(), true);
  const firstRise = +d.config.sunriseTime;
  d.systemConfig.location = { lat: 0, lon: -170 };
  assert.equal(d.config.isNightTime(), false);
  assert.notEqual(+d.config.sunriseTime, firstRise);
  d.systemConfig.location = null;
  assert.equal(d.config.isNightTime(), false);
  assert.equal(d.config.sunriseTime, null);
  d.systemConfig.location = { lat: 49.7087665, lon: 8.8062444 };
  assert.equal(d.config.isNightTime(), true);
  assert.equal(+d.config.sunriseTime, firstRise);
});

test('script coordinates override device settings and work without a device location', () => {
  const expected = solarDevice({ latitude: 0, longitude: -170 });
  expected.config.updateSunTimes();
  for (const systemConfig of [undefined, null, { location: { lat: null, lon: null } }]) {
    const d = solarDevice({ systemConfig });
    d.config.latitude = 0;
    d.config.longitude = -170;
    d.config.updateSunTimes();
    assert.equal(+d.config.sunriseTime, +expected.config.sunriseTime);
    assert.equal(+d.config.sunsetTime, +expected.config.sunsetTime);
  }
});

test('each unset coordinate independently falls back to the device location', () => {
  for (const [field, other, value] of [['latitude', 'longitude', 0], ['longitude', 'latitude', -170]]) {
    const d = solarDevice();
    d.config[field] = value;
    for (const unset of [null, undefined]) {
      d.config[other] = unset;
      const expected = solarDevice({ [field]: value });
      expected.config.updateSunTimes();
      d.config.updateSunTimes();
      assert.equal(+d.config.sunriseTime, +expected.config.sunriseTime);
      assert.equal(+d.config.sunsetTime, +expected.config.sunsetTime);
    }
  }
});

test('invalid explicit overrides never silently use valid device coordinates', () => {
  for (const [field, value] of [['latitude', 91], ['latitude', NaN],
    ['longitude', -181], ['longitude', '8.8']]) {
    const d = solarDevice();
    d.config[field] = value;
    assert.equal(d.config.isNightTime(), false);
    assert.equal(d.config.sunCondition, 'unavailable');
    assert.equal(d.config.sunriseTime, null);
  }
});

test('clearing script overrides switches back to the current device location', () => {
  const d = solarDevice({ now: '2026-06-21T23:00:00Z' });
  assert.equal(d.config.isNightTime(), true);
  d.config.latitude = 0;
  d.config.longitude = -170;
  assert.equal(d.config.isNightTime(), false);
  d.systemConfig.location = { lat: -33.8688, lon: 151.2093 };
  const expected = solarDevice({ now: '2026-06-21T23:00:00Z', latitude: -33.8688, longitude: 151.2093 });
  expected.config.updateSunTimes();
  d.config.latitude = null;
  d.config.longitude = null;
  d.config.updateSunTimes();
  assert.equal(+d.config.sunriseTime, +expected.config.sunriseTime);
  assert.equal(+d.config.sunsetTime, +expected.config.sunsetTime);
});

test('night calculation runs offline without HTTP requests or a solar refresh timer', () => {
  const d = solarDevice({ now: '2026-06-21T23:00:00Z' });
  assert.equal(d.timers.size, 0);
  d.motion('aa', true); d.flush();
  assert.equal(d.status.output, true);
  assert.equal(d.timers.size, 0);
  d.motion('aa', false); d.flush();
  assert.equal(d.status.output, false);
  // The Shelly.call mock rejects every RPC except Switch.Set.
  const source = fs.readFileSync(path.join(__dirname, '..', 'shelly-blu-motion-darknight.js'), 'utf8');
  assert.doesNotMatch(source, /HTTP\.GET|api\.sunrise-sunset\.org/);
});

test('standalone relay scripts use identical controller and scanner code', () => {
  const texts = files.map(file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8'));
  const controller = text => text.split('// Keep this controller identical')[1].split('// End shared motion controller.')[0];
  const scanner = text => text.split('// Duplicate advertisements are tracked independently')[1];
  for (const text of texts.slice(1)) {
    assert.equal(controller(text), controller(texts[0]));
    assert.equal(scanner(text), scanner(texts[0]));
  }
});
