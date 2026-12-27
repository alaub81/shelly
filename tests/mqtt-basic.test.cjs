const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { applyShellyCompatibility } = require('./helpers/shelly-compat.cjs');

function device(options = {}) {
  let now = 100000;
  let connected = options.connected !== false;
  let reject = options.startupReject || 0;
  let onConnect, onDisconnect, subscriber;
  let nextTimer = 0;
  const attempts = [], queued = [], order = [], timers = new Map(), logs = [];
  let config;
  const context = vm.createContext({
    console: { log(...args) { logs.push(args); } },
    Date: class extends Date { static now() { return now; } },
    Timer: {
      set(period, repeat, callback) {
        assert.equal(repeat, false);
        const handle = nextTimer++;
        timers.set(handle, { at: now + period, callback });
        return handle;
      },
      clear(handle) { return timers.delete(handle); },
    },
    configure(value) {
      config = value;
      value.allowedMacAddresses = ['AA', 'bb', 'aa'];
      if (options.darkness) value.useDarknessThreshold = true;
      if (options.configure) options.configure(value);
    },
    Shelly: { getComponentConfig() { return options.bleConfig === undefined ? {} : options.bleConfig; } },
    BLE: { Scanner: {
      SCAN_RESULT: 2,
      INFINITE_SCAN: -1,
      isRunning: () => options.scannerRunning !== false,
      subscribe(callback) { order.push('subscribe'); subscriber = callback; },
      start(args) {
        order.push('start');
        assert.equal(args.duration_ms, -1);
        return options.scanFails ? null : {};
      },
    } },
    MQTT: {
      isConnected: () => connected,
      setConnectHandler(callback) { onConnect = callback; },
      setDisconnectHandler(callback) { onDisconnect = callback; },
      publish(topic, payload, qos, retain) {
        const message = { topic, payload, qos, retain };
        attempts.push(message);
        if (!connected) return false;
        if (reject > 0) { reject--; return false; }
        queued.push(message);
        return true;
      },
    },
  });
  applyShellyCompatibility(context);
  let source = fs.readFileSync(path.join(__dirname, '..', 'shelly-mqtt-basic.js'), 'utf8');
  source = source.replace('\ninit();', '\nconfigure(CONFIG);\ninit();');
  vm.runInContext(source + '\nglobalThis.state = mqttLight;', context);
  // Most tests exercise subsequent motion transitions after the startup OFF.
  // Startup-focused tests retain the complete history and can reject that publish.
  if (!options.captureStartup) {
    attempts.length = 0;
    queued.length = 0;
  }
  if (options.reject !== undefined) reject = options.reject;

  function packet(addr, { motion, lux, pid, flags = 0x40 } = {}) {
    const bytes = [flags];
    if (pid !== undefined) bytes.push(0x00, pid);
    if (lux !== undefined) {
      const value = Math.round(lux * 100);
      bytes.push(0x05, value & 255, (value >> 8) & 255, (value >> 16) & 255);
    }
    if (motion !== undefined) bytes.push(0x21, motion ? 1 : 0);
    subscriber(2, { addr, service_data: { fcd2: String.fromCharCode(...bytes) } });
  }
  function advance(ms) {
    const target = now + ms;
    let remaining = 100;
    while (remaining--) {
      const next = [...timers.entries()].filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [handle, timer] = next;
      now = timer.at;
      timers.delete(handle);
      timer.callback();
    }
    assert.ok(remaining > 0, 'unbounded retry loop');
    now = target;
  }
  return {
    config, state: context.state, attempts, queued, order, timers, logs, packet, advance,
    payloads: () => queued.map(message => message.payload),
    connect() { connected = true; if (onConnect) onConnect(); },
    disconnect() { connected = false; if (onDisconnect) onDisconnect(); },
    emit(event, result) { subscriber(event, result); },
    rewind(ms) { now -= ms; },
    rejectNext(count) { reject = count; },
  };
}

test('BLE starts its own scan with current or legacy config, subscribing first', () => {
  for (const bleConfig of [{}, { enable: true }, null]) {
    for (const scannerRunning of [true, false]) {
      const d = device({ bleConfig, scannerRunning });
      assert.deepEqual(d.order, ['subscribe', 'start']);
      assert.deepEqual(Array.from(d.config._processedMacAddresses), ['aa', 'bb']);
    }
  }
});

test('explicit BLE disable stops initialization, scan failures are reported', () => {
  assert.deepEqual(device({ bleConfig: { enable: false } }).order, []);
  const d = device({ scanFails: true });
  assert.ok(d.logs.some(args => args.join(' ').includes('Cannot start BLE scanner')));
});

test('two sensors queue ON once and OFF only when both clear, in either order', () => {
  for (const endOrder of [['aa', 'bb'], ['bb', 'aa']]) {
    const d = device();
    d.packet('aa', { motion: true }); d.packet('bb', { motion: true });
    d.packet('aa', { motion: true });
    assert.equal(d.config.activeMotionCount, 2);
    assert.deepEqual(d.payloads(), ['true']);
    d.packet(endOrder[0], { motion: false });
    assert.deepEqual(d.payloads(), ['true']);
    d.packet(endOrder[1], { motion: false });
    d.packet(endOrder[1], { motion: false });
    assert.deepEqual(d.payloads(), ['true', 'false']);
    assert.equal(d.config.activeMotionCount, 0);
  }
});

test('startup while disconnected requests OFF as soon as MQTT connects', () => {
  const d = device({ connected: false, captureStartup: true });
  assert.deepEqual(d.attempts, []);
  d.packet('aa', { motion: false }); d.packet('bb', { motion: false }); d.connect();
  assert.deepEqual(d.payloads(), ['false']);
});

test('each script startup immediately requests OFF if MQTT is already connected', () => {
  for (let restart = 0; restart < 2; restart++) {
    const d = device({ captureStartup: true });
    assert.deepEqual(d.payloads(), ['false']);
    assert.equal(d.state.dirty, false);
  }
});

test('startup OFF does not depend on BLE being enabled or the scanner starting', () => {
  for (const options of [{ bleConfig: { enable: false } }, { scanFails: true }]) {
    const d = device({ ...options, captureStartup: true });
    assert.deepEqual(d.payloads(), ['false']);
  }
});

test('rejected startup OFF is retried and cancelled once successfully queued', () => {
  const d = device({ startupReject: 1, captureStartup: true });
  assert.equal(d.attempts.length, 1);
  assert.deepEqual(d.payloads(), []);
  assert.equal(d.timers.size, 1);
  d.advance(5000);
  assert.deepEqual(d.payloads(), ['false']);
  assert.equal(d.timers.size, 0);
});

test('motion before connection replaces startup OFF with the latest ON', () => {
  const d = device({ connected: false, captureStartup: true });
  d.packet('aa', { motion: true }); d.connect();
  assert.deepEqual(d.payloads(), ['true']);
});

test('motion ending before connection restores startup OFF', () => {
  const d = device({ connected: false, captureStartup: true });
  d.packet('aa', { motion: true }); d.packet('aa', { motion: false }); d.connect();
  assert.deepEqual(d.payloads(), ['false']);
});

test('a later ON supersedes a rejected startup OFF retry', () => {
  const d = device({ startupReject: 1, captureStartup: true });
  d.packet('aa', { motion: true }); d.advance(5000);
  assert.deepEqual(d.payloads(), ['true']);
  assert.equal(d.timers.size, 0);
});

test('topic, payloads, QoS and retain are preserved', () => {
  const d = device();
  d.packet('aa', { motion: true });
  assert.deepEqual(d.queued[0], {
    topic: 'homie/laub-raspi3-dp/display/powerswitch/set', payload: 'true', qos: 1, retain: false,
  });
  const custom = device({ configure(c) { c.mqtt.payloadOn = 'ON'; c.mqtt.payloadOff = 'OFF'; } });
  custom.packet('aa', { motion: true }); custom.packet('aa', { motion: false });
  assert.deepEqual(custom.payloads(), ['ON', 'OFF']);
});

test('a pending ON is sent on connection without needing another sensor event', () => {
  const d = device({ connected: false });
  d.packet('aa', { motion: true });
  assert.equal(d.attempts.length, 0);
  assert.equal(d.state.dirty, true);
  d.connect();
  assert.deepEqual(d.payloads(), ['true']);
  assert.equal(d.state.dirty, false);
});

test('a pending OFF is sent on reconnection', () => {
  const d = device();
  d.packet('aa', { motion: true }); d.disconnect(); d.packet('aa', { motion: false });
  assert.deepEqual(d.payloads(), ['true']);
  d.connect();
  assert.deepEqual(d.payloads(), ['true', 'false']);
});

test('motion ending offline replaces pending ON with OFF, rather than replaying both', () => {
  const d = device({ connected: false });
  d.packet('aa', { motion: true }); d.packet('bb', { motion: true });
  d.packet('aa', { motion: false }); d.packet('bb', { motion: false }); d.connect();
  assert.deepEqual(d.payloads(), ['false']);
});

test('multiple offline cycles retain only the latest desired state', () => {
  const d = device({ connected: false });
  d.packet('aa', { motion: true }); d.packet('aa', { motion: false });
  d.packet('bb', { motion: true }); d.connect();
  assert.deepEqual(d.payloads(), ['true']);
});

test('reconnection requeues the desired state even if the previous publish was accepted', () => {
  const d = device();
  d.packet('aa', { motion: true }); d.disconnect(); d.connect();
  assert.deepEqual(d.payloads(), ['true', 'true']);
});

test('rejected publish is retried once the configurable delay expires', () => {
  const d = device({ reject: 1, configure(c) { c.mqtt.retryIntervalMs = 1000; } });
  d.packet('aa', { motion: true });
  assert.equal(d.attempts.length, 1);
  assert.equal(d.timers.size, 1);
  d.advance(999); assert.equal(d.attempts.length, 1);
  d.advance(1);
  assert.deepEqual(d.payloads(), ['true']);
  assert.equal(d.timers.size, 0);
});

test('rejected OFF is retried without another motion event', () => {
  const d = device();
  d.packet('aa', { motion: true }); d.rejectNext(1); d.packet('aa', { motion: false });
  assert.deepEqual(d.payloads(), ['true']);
  assert.equal(d.timers.size, 1);
  d.advance(5000);
  assert.deepEqual(d.payloads(), ['true', 'false']);
  assert.equal(d.timers.size, 0);
});

test('a retry sends the latest OFF rather than an earlier rejected ON', () => {
  const d = device({ reject: 2 });
  d.packet('aa', { motion: true }); d.packet('aa', { motion: false });
  assert.deepEqual(d.payloads(), []);
  d.advance(5000);
  assert.deepEqual(d.payloads(), ['false']);
});

test('disconnect cancels a retry timer and connection sends the current state', () => {
  const d = device({ reject: 1 });
  d.packet('aa', { motion: true }); d.disconnect();
  assert.equal(d.timers.size, 0);
  d.packet('aa', { motion: false }); d.advance(10000); d.connect();
  assert.deepEqual(d.payloads(), ['false']);
});

test('a cancelled retry callback cannot interfere with a newer retry', () => {
  const d = device({ reject: 2 });
  d.packet('aa', { motion: true });
  const old = d.timers.get(d.state.retryTimer).callback;
  d.disconnect(); d.connect();
  const current = d.state.retryTimer;
  old();
  assert.equal(d.state.retryTimer, current);
  assert.equal(d.timers.size, 1);
  assert.equal(d.attempts.length, 2);
  d.advance(5000);
  assert.deepEqual(d.payloads(), ['true']);
});

test('repeated publish rejection uses at most one retry timer', () => {
  const d = device({ reject: 10 });
  d.packet('aa', { motion: true }); d.packet('bb', { motion: true });
  assert.equal(d.timers.size, 1);
  d.advance(5000);
  assert.equal(d.timers.size, 1);
  assert.equal(d.payloads().length, 0);
});

test('disabled MQTT publishes nothing and creates no retry timers', () => {
  const d = device({ configure(c) { c.mqtt.enabled = false; } });
  d.packet('aa', { motion: true }); d.packet('aa', { motion: false }); d.connect();
  assert.deepEqual(d.attempts, []);
  assert.equal(d.timers.size, 0);
});

test('invalid retry intervals are rejected before BLE subscription', () => {
  for (const value of [0, -1, NaN, Infinity, '5000']) {
    const d = device({ configure(c) { c.mqtt.retryIntervalMs = value; } });
    assert.deepEqual(d.order, []);
  }
});

test('default disabled lux filter allows ON without lux', () => {
  const d = device();
  d.packet('aa', { motion: true });
  assert.deepEqual(d.payloads(), ['true']);
});

test('fresh lux from the same advertisement controls the initial ON decision', () => {
  const bright = device({ darkness: true });
  bright.packet('aa', { motion: true, lux: 1000 });
  assert.deepEqual(bright.payloads(), []);
  const dark = device({ darkness: true });
  dark.packet('aa', { lux: 1000 }); dark.packet('aa', { motion: true, lux: 0 });
  assert.deepEqual(dark.payloads(), ['true']);
});

test('a dark second sensor can enable ON after the bright first sensor was rejected', () => {
  const d = device({ darkness: true });
  d.packet('aa', { motion: true, lux: 1000 });
  d.packet('bb', { motion: true, lux: 10 });
  assert.deepEqual(d.payloads(), ['true']);
  d.packet('bb', { motion: false, lux: 10 });
  assert.deepEqual(d.payloads(), ['true']);
  d.packet('aa', { motion: false, lux: 1000 });
  assert.deepEqual(d.payloads(), ['true', 'false']);
});

test('a blocked bright cycle does not later send an unsolicited OFF', () => {
  const d = device({ darkness: true });
  d.packet('aa', { motion: true, lux: 1000 }); d.packet('aa', { motion: false, lux: 0 });
  assert.deepEqual(d.payloads(), []);
});

test('darkness needs a fresh lux value from the reporting sensor', () => {
  for (const setup of [
    () => {},
    d => d.packet('bb', { lux: 0 }),
    d => { d.packet('aa', { lux: 0 }); d.advance(60001); },
    d => { d.packet('aa', { lux: 0 }); d.rewind(1000); },
  ]) {
    const d = device({ darkness: true }); setup(d);
    d.packet('aa', { motion: true });
    assert.deepEqual(d.payloads(), []);
  }
});

test('a fresh active report can enable ON when a previously rejected sensor becomes dark', () => {
  const d = device({ darkness: true });
  d.packet('aa', { motion: true, lux: 1000, pid: 1 });
  d.packet('aa', { motion: true, lux: 0, pid: 2 });
  d.packet('aa', { motion: true, lux: 0, pid: 3 });
  assert.equal(d.config.activeMotionCount, 1);
  assert.deepEqual(d.payloads(), ['true']);
});

test('duplicate packets do not refresh expired lux data', () => {
  const d = device({ darkness: true });
  d.packet('aa', { lux: 0, pid: 1 });
  const first = d.config.illuminanceBySensor.aa.ts;
  d.advance(1000); d.packet('aa', { lux: 0, pid: 1 });
  assert.equal(d.config.illuminanceBySensor.aa.ts, first);
  d.advance(4001); d.packet('aa', { lux: 0, pid: 1 });
  assert.ok(d.config.illuminanceBySensor.aa.ts > first);
});

test('packet IDs are independent per sensor and changed data is not treated as a duplicate', () => {
  const d = device();
  d.packet('AA', { motion: true, pid: 5 }); d.packet('bb', { motion: true, pid: 5 });
  assert.equal(d.config.activeMotionCount, 2);
  d.packet('aa', { motion: false, pid: 5 }); d.packet('bb', { motion: false, pid: 5 });
  assert.deepEqual(d.payloads(), ['true', 'false']);
});

test('a backward clock correction does not suppress valid reused packet IDs', () => {
  const d = device();
  d.packet('aa', { lux: 0, pid: 5 });
  d.rewind(1000); d.packet('aa', { lux: 0, pid: 5 });
  assert.equal(d.config.illuminanceBySensor.aa.ts, 99000);
});

test('MAC filter rejects other sensors before their data can affect state', () => {
  const d = device();
  d.packet('cc', { motion: true, lux: 0, pid: 5 });
  assert.deepEqual(Object.keys(d.config.motionStates), []);
  d.packet('aa', { motion: true, pid: 5 });
  assert.deepEqual(d.payloads(), ['true']);
});

test('null MAC allowlist intentionally permits all sensors', () => {
  const d = device({ configure(c) { c.allowedMacAddresses = null; } });
  d.packet('cc', { motion: true });
  assert.deepEqual(d.payloads(), ['true']);
});

test('malformed, encrypted or wrong-version BLE packets are ignored', () => {
  const d = device();
  for (const result of [null, {}, { addr: 'aa' }, { addr: 'aa', service_data: null },
    { addr: 'aa', service_data: { fcd2: 42 } }, { addr: 'aa', service_data: { fcd2: '' } }]) {
    d.emit(2, result);
  }
  d.emit(1, null);
  d.packet('aa', { motion: true, flags: 0x41 });
  d.packet('aa', { motion: true, flags: 0x20 });
  assert.deepEqual(d.payloads(), []);
});
