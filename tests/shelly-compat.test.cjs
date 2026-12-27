const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { applyShellyCompatibility } = require('./helpers/shelly-compat.cjs');

const scripts = ['shelly-blu-motion.js', 'shelly-blu-motion-illuminance.js',
  'shelly-blu-motion-darknight.js', 'shelly-mqtt-basic.js', 'shelly-idle-timer.js',
  'sbu-ws90-mqtt.js', 'sbu-ws90-homie.js'];
const root = path.join(__dirname, '..');
// Also audit the user's optional local thermostat, without requiring that draft
// to be present in a clean checkout of this repository.
const hasThermostat = fs.existsSync(path.join(root, 'shelly-blu-ht-thermostat.js'));
if (hasThermostat) scripts.push('shelly-blu-ht-thermostat.js');

test('all available device scripts avoid the removed optional functions', () => {
  for (const script of scripts) {
    const source = fs.readFileSync(path.join(root, script), 'utf8');
    assert.doesNotMatch(source, /\.(?:shift|unshift|splice|charAt|substr|hasOwnProperty)\s*\(/, script);
    assert.doesNotMatch(source, /\b(?:isFinite|isNaN|parseInt|parseFloat)\s*\(/, script);
    assert.doesNotMatch(source, /Math\.(?:acos|asin|tan|PI)\b/, script);
  }
});

function runtime(script, options = {}) {
  let now = Date.parse('2026-06-21T12:00:00Z');
  const status = { output: options.on !== false, apower: options.power || 0 };
  const publishes = [], timers = new Map(), calls = [], rpc = [], writes = [];
  const virtual = new Map();
  let nextTimer = 0, subscriber, eventHandler;
  const context = vm.createContext({
    console: { log() {} }, print() {},
    Date: class extends Date { static now() { return now; } },
    Timer: {
      set(period, repeat, callback) {
        assert.ok(timers.size < 5, 'Shelly timer limit exceeded');
        const handle = nextTimer++;
        timers.set(handle, { at: now + period, period, repeat, callback });
        return handle;
      },
      clear(handle) { return timers.delete(handle); },
    },
    MQTT: { publish(topic, payload) { publishes.push({ topic, payload }); return true; } },
    Shelly: {
      getComponentStatus(component) {
        return component === 'bthomesensor:202' ? { value: 18 } : { ...status };
      },
      addEventHandler(callback) { eventHandler = callback; },
      call(method, args, callback, userdata) {
        calls.push({ method, args, callback });
        rpc.push(() => {
          if (method === 'KVS.Get') callback(options.rain ? { value: JSON.stringify(options.rain) } : null, options.rain ? 0 : -1);
          else if (method === 'KVS.Set') { writes.push(JSON.parse(args.value)); if (callback) callback(null, 0); }
          else if (method.toLowerCase() === 'mqtt.getstatus') { if (callback) callback({ connected: true }, 0); }
          else if (method.toLowerCase() === 'switch.getstatus') {
            if (options.statusFails && callback.name === 'checkIdleBeforeSwitchOff') callback(null, -1);
            else callback({ ...status }, 0);
          } else if (method.toLowerCase() === 'switch.set') {
            status.output = args.on;
            if (callback) callback({}, 0, '', userdata);
          } else assert.fail(`unexpected RPC: ${method}`);
        });
      },
    },
    Virtual: {
      getHandle(key) {
        if (!virtual.has(key)) {
          const value = key === 'boolean:200' ? true : key === 'number:201' ? 0.2 : 20;
          virtual.set(key, { value, listeners: [], getValue() { return this.value; },
            on(name, callback) { assert.equal(name, 'change'); this.listeners.push(callback); } });
        }
        return virtual.get(key);
      },
    },
    BLE: { Scanner: { SCAN_RESULT: 2, INFINITE_SCAN: -1,
      subscribe(callback) { subscriber = callback; }, start() { return {}; } } },
  });
  applyShellyCompatibility(context);
  vm.runInContext(fs.readFileSync(path.join(root, script), 'utf8'), context);
  function drain() {
    let remaining = 100;
    while (rpc.length && remaining--) rpc.shift()();
    assert.ok(remaining > 0);
  }
  drain();
  function advance(ms) {
    const target = now + ms;
    let remaining = 1000;
    while (remaining--) {
      const next = [...timers.entries()].filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [handle, timer] = next;
      now = timer.at;
      if (timer.repeat) timer.at += timer.period;
      else timers.delete(handle);
      timer.callback(); drain();
    }
    assert.ok(remaining > 0, 'timer loop');
    now = target;
  }
  function packet(bytes) {
    subscriber(2, { addr: 'c0:2c:ed:aa:57:d5', rssi: -50,
      service_data: { fcd2: String.fromCharCode(...bytes) } });
    drain();
  }
  return { context, status, publishes, timers, calls, writes, virtual, advance, packet, drain,
    nowSeconds: () => now / 1000,
    event(value, data) { eventHandler(value, data); drain(); } };
}

for (const script of ['sbu-ws90-mqtt.js', 'sbu-ws90-homie.js']) {
  test(`${script}: binary, hex and base64 helper paths run in the reduced interpreter profile`, () => {
    const d = runtime(script);
    const expected = [0x40, 0, 9, 0x44, 100, 0, 0x44, 200, 0];
    assert.deepEqual(Array.from(d.context.bytesFromBinaryString(String.fromCharCode(...expected))), expected);
    assert.deepEqual(Array.from(d.context.bytesFromHexString('40 00 09 44 64 00 44 C8 00')), expected);
    assert.deepEqual(Array.from(d.context.bytesFromBase64(Buffer.from(expected).toString('base64'))), expected);
    assert.equal(d.context.bytesFromHexString('0g'), null);
    assert.equal(d.context.hexOf(expected), '40000944640044c800');
    const decoded = d.context.parseBTHome(expected);
    assert.deepEqual(Array.from(decoded.wind_speed_ms), [1, 2]);
  });
}

test('WS90 slim optional raw/schema publishing and repeated wind values run without optional methods', () => {
  const d = runtime('sbu-ws90-mqtt.js');
  d.context.PUBLISH_SCHEMA = true; d.context.DEBUG_HDR_RAW = true;
  d.packet([0x40, 0x00, 5, 0x44, 100, 0, 0x44, 200, 0]);
  const state = JSON.parse(d.publishes.find(message => message.topic.endsWith('/state')).payload);
  assert.equal(state.wind_speed_ms, 1);
  assert.equal(state.wind_gust_ms, 2);
  assert.ok(d.publishes.some(message => message.topic.endsWith('/schema')));
  assert.ok(d.publishes.some(message => message.topic.endsWith('/raw')));
});

test('WS90 Homie full announce, derived weather values, persistence and UTC date formatting', () => {
  const d = runtime('sbu-ws90-homie.js');
  d.advance(7000);
  d.packet([0x40, 0x45, 235, 0, 0x2e, 55, 0x04, 0xa0, 0x86, 1,
    0x44, 100, 0, 0x44, 200, 0, 0x5e, 0x28, 0x23, 0x5f, 100, 0]);
  d.packet([0x40, 0x5f, 110, 0]);
  d.advance(5000);
  assert.ok(d.publishes.some(message => message.topic.endsWith('/$state') && message.payload === 'ready'));
  assert.ok(d.publishes.some(message => message.topic.endsWith('/env/feelslike')));
  assert.ok(d.publishes.some(message => message.topic.endsWith('/env/pressuresealevel')));
  assert.ok(d.publishes.some(message => message.topic.endsWith('/wind/windgust')));
  assert.ok(d.publishes.some(message => message.topic.endsWith('/system/lastupdate') && /T.*Z$/.test(message.payload)));
  assert.ok(d.writes.some(rain => rain.last === 11));
});

test('WS90 rain buffer safely evicts the oldest entry when a persisted 128-entry buffer fills', () => {
  const now = Date.parse('2026-06-21T12:00:00Z') / 1000;
  const buckets = Array.from({ length: 128 }, (_, i) => ({ t: now - (128 - i) * 60, mm: 1 }));
  const d = runtime('sbu-ws90-homie.js', { rain: { last: 100, span: 60, bucketStart: now - 60, buckets } });
  d.advance(7000);
  d.packet([0x40, 0x5f, 0xf2, 0x03]); // 101 mm, delta 1 mm
  const device = d.context.devices['ws90-c02cedaa57d5'];
  assert.equal(device.rain.buckets.length, 128);
  assert.equal(device.rain.buckets[0].t, buckets[1].t);
  assert.equal(device.rain.buckets[127].mm, 1);
  d.advance(5000);
  assert.equal(d.writes.at(-1).buckets.length, 128);
});

test('WS90 corrupted non-finite persisted rainfall baseline is reinitialized', () => {
  const d = runtime('sbu-ws90-homie.js');
  const device = d.context.devices['ws90-c02cedaa57d5'];
  device.rain.last = Infinity;
  d.packet([0x40, 0x5f, 100, 0]);
  assert.equal(device.rain.last, 10);
});

test('idle timeout takes the named callback path and switches off only while power remains low', () => {
  const d = runtime('shelly-idle-timer.js');
  const timer = [...d.timers.values()][0];
  assert.equal(timer.callback.name, 'onIdleTimerExpired');
  d.advance(300000);
  assert.equal(d.status.output, false);
  assert.ok(d.calls.some(call => call.method === 'Switch.Set' && call.callback.name === 'onIdleSwitchOff'));
  const active = runtime('shelly-idle-timer.js');
  active.status.apower = 20; active.advance(300000);
  assert.equal(active.status.output, true);
});

test('idle timeout ignores a failed final status request', () => {
  const d = runtime('shelly-idle-timer.js', { statusFails: true });
  d.advance(300000);
  assert.equal(d.status.output, true);
});

test('thermostat uses available Virtual methods and handles virtual component changes', { skip: !hasThermostat }, () => {
  const d = runtime('shelly-blu-ht-thermostat.js', { on: false });
  assert.equal(d.status.output, true);
  const enabled = d.virtual.get('boolean:200');
  enabled.value = false; enabled.listeners[0](); d.drain();
  assert.equal(d.status.output, false);
});
