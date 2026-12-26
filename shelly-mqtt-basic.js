/** 
 * Shelly BLU Motion → MQTT Light Control Script
 *
 * This script runs on Shelly Gen2/Gen3/Pro devices that act as a BLE gateway.
 * It listens for BTHome v2 advertisements from Shelly BLU Motion (and other
 * BTHome motion) sensors and sends a single MQTT command to control a light:
 *
 *   - When at least one configured motion sensor reports motion ("ON"),
 *     the script publishes the configured MQTT "ON" payload.
 *   - After requesting ON, when all configured sensors report no motion,
 *     the script publishes the configured MQTT "OFF" payload.
 *   - At script startup, OFF is requested as soon as MQTT is connected.
 *
 * Optionally the script can turn the light on only when it is dark enough
 * based on the illuminance (lux) value reported by the BLU devices.
 *
 * Requirements:
 *   - Bluetooth (BLE) must be enabled on the Shelly device.
 *   - MQTT must be enabled and correctly configured on the Shelly device.
 *   - The BLU devices must send BTHome v2 packets (UUID 0xFCD2).
 */

/******************* START CHANGE HERE *******************/
let CONFIG = {
  // When set to true, debug messages will be logged to the console.
  // For production use, keep this false to reduce CPU/log load.
  debug: false,

  // When true, request active scanning; otherwise request passive scanning.
  active: false,

  // --- Darkness handling ----------------------------------------------------
  darknessThreshold: 10,

  // If true, the light will only be turned on when
  // the reporting sensor has a fresh lux value <= darknessThreshold.
  useDarknessThreshold: false,
  illuminanceMaxAgeMs: 60000,

  // When allowedMacAddresses is null, events from every Bluetooth device are accepted.
  // Otherwise, only these MAC addresses are processed.
  allowedMacAddresses: [
    "f4:b3:b1:83:bd:67",
    "0c:ae:5f:62:11:1d"
  ],

  // --- MQTT configuration for the light ------------------------------------
  mqtt: {
    enabled: true,
    topic: "homie/laub-raspi3-dp/display/powerswitch/set",
    payloadOn: "true",
    payloadOff: "false",
    qos: 1,
    retain: false,
    // Retry an unqueued command after this delay while MQTT is connected.
    retryIntervalMs: 5000
  },

  // --- Internal state (do not modify) --------------------------------------
  currentIlluminance: null,
  illuminanceBySensor: {},
  motionStates: {},
  activeMotionCount: 0,

  motionHandler: function (motion, eventData) {
    let sensorID = eventData.address || eventData.deviceID;
    if (typeof sensorID !== "string") return;
    sensorID = sensorID.toLowerCase();
    let previous = CONFIG.motionStates[sensorID] === true;
    CONFIG.motionStates[sensorID] = motion;
    if (previous !== motion) CONFIG.activeMotionCount += motion ? 1 : -1;

    if (motion) {
      let info = CONFIG.illuminanceBySensor[sensorID];
      let age = info ? Date.now() - info.ts : -1;
      let darkEnough = !CONFIG.useDarknessThreshold ||
        (!!info && age >= 0 && age <= CONFIG.illuminanceMaxAgeMs && info.lux <= CONFIG.darknessThreshold);
      // Every sensor can permit ON. Repeated active reports do not resend an already queued ON.
      if (darkEnough) setMqttLight(true);
    } else if (CONFIG.activeMotionCount === 0 && mqttLight.desiredOn === true) {
      // Do not turn off a target when this motion cycle never requested ON.
      setMqttLight(false);
    }
    logger(["Motion:", sensorID, motion, "Active:", CONFIG.activeMotionCount], "Info");
  },

  illuminanceHandler: function (illuminance, eventData) {
    let sensorID = eventData.address || eventData.deviceID;
    if (typeof sensorID !== "string" || typeof illuminance !== "number" || !(illuminance >= 0)) return;
    CONFIG.illuminanceBySensor[sensorID.toLowerCase()] = { lux: illuminance, ts: Date.now() };
    CONFIG.currentIlluminance = illuminance;
    logger(["Illuminance:", sensorID, illuminance, "lux"], "Info");
  },
};
/******************* STOP CHANGE HERE *******************/

// Keep only the latest desired command, rather than replaying obsolete transitions.
// A successful publish means queued, not confirmation of the remote light's state.
let mqttLight = { desiredOn: false, dirty: true, retryTimer: null, retryGeneration: 0 };

function cancelMqttRetry() {
  mqttLight.retryGeneration++;
  if (mqttLight.retryTimer !== null) {
    Timer.clear(mqttLight.retryTimer);
    mqttLight.retryTimer = null;
  }
}

function flushMqttLight() {
  if (!CONFIG.mqtt || !CONFIG.mqtt.enabled || !mqttLight.dirty ||
      mqttLight.desiredOn === null || !MQTT.isConnected()) return;
  let payload = String(mqttLight.desiredOn ? CONFIG.mqtt.payloadOn : CONFIG.mqtt.payloadOff);
  let queued = MQTT.publish(CONFIG.mqtt.topic, payload, CONFIG.mqtt.qos, CONFIG.mqtt.retain);
  if (queued) {
    mqttLight.dirty = false;
    cancelMqttRetry();
    logger(["MQTT command queued:", CONFIG.mqtt.topic, payload], "Info");
  } else {
    logger("MQTT command was not queued; will retry", "Error");
    if (mqttLight.retryTimer === null && MQTT.isConnected()) {
      let generation = mqttLight.retryGeneration;
      mqttLight.retryTimer = Timer.set(CONFIG.mqtt.retryIntervalMs, false, function () {
        if (generation !== mqttLight.retryGeneration) return;
        mqttLight.retryTimer = null;
        flushMqttLight();
      });
    }
  }
}

function setMqttLight(on) {
  if (mqttLight.desiredOn !== on) {
    mqttLight.desiredOn = on;
    mqttLight.dirty = true;
  }
  flushMqttLight();
}

function initMqttLight() {
  if (!CONFIG.mqtt || !CONFIG.mqtt.enabled) return true;
  if (typeof CONFIG.mqtt.retryIntervalMs !== "number" ||
      !(CONFIG.mqtt.retryIntervalMs >= 100 && CONFIG.mqtt.retryIntervalMs <= 2147483647)) {
    console.log("Error: mqtt.retryIntervalMs must be between 100 and 2147483647 milliseconds");
    return false;
  }
  MQTT.setConnectHandler(function () {
    if (mqttLight.desiredOn !== null) mqttLight.dirty = true;
    flushMqttLight();
  });
  MQTT.setDisconnectHandler(function () {
    cancelMqttRetry();
    if (mqttLight.desiredOn !== null) mqttLight.dirty = true;
  });
  // The broker may already be connected before the script registered its handler.
  flushMqttLight();
  return true;
}

let ALLTERCO_MFD_ID_STR = "0ba9";
let BTHOME_SVC_ID_STR = "fcd2";

let uint8 = 0;
let int8 = 1;
let uint16 = 2;
let int16 = 3;
let uint24 = 4;
let int24 = 5;

// Logs the provided message with an optional prefix to the console.
function logger(message, prefix) {
  if (!CONFIG.debug && prefix !== "Error") {
    return;
  }

  let finalText = "";

  if (Array.isArray(message)) {
    for (let i = 0; i < message.length; i++) {
      finalText = finalText + " " + JSON.stringify(message[i]);
    }
  } else {
    finalText = JSON.stringify(message);
  }

  if (typeof prefix !== "string") {
    prefix = "";
  } else {
    prefix = prefix + ":";
  }

  console.log(prefix, finalText);
}

// The BTH object defines the structure of the BTHome data
let BTH = {};
BTH[0x00] = { n: "pid", t: uint8 };
BTH[0x01] = { n: "battery", t: uint8, u: "%" };
BTH[0x02] = { n: "temperature", t: int16, f: 0.01, u: "tC" };
BTH[0x03] = { n: "humidity", t: uint16, f: 0.01, u: "%" };
BTH[0x05] = { n: "illuminance", t: uint24, f: 0.01 };
BTH[0x21] = { n: "motion", t: uint8 };
BTH[0x2d] = { n: "window", t: uint8 };
BTH[0x3a] = { n: "button", t: uint8 };
BTH[0x3f] = { n: "rotation", t: int16, f: 0.1 };

function getByteSize(type) {
  if (type === uint8 || type === int8) return 1;
  if (type === uint16 || type === int16) return 2;
  if (type === uint24 || type === int24) return 3;
  return 255;
}

// Functions for decoding and unpacking the service data from Shelly BLU devices
let BTHomeDecoder = {
  utoi: function (num, bitsz) {
    let mask = 1 << (bitsz - 1);
    return num & mask ? num - (1 << bitsz) : num;
  },

  getUInt8: function (buffer) {
    return buffer.at(0);
  },

  getInt8: function (buffer) {
    return this.utoi(this.getUInt8(buffer), 8);
  },

  getUInt16LE: function (buffer) {
    return 0xffff & ((buffer.at(1) << 8) | buffer.at(0));
  },

  getInt16LE: function (buffer) {
    return this.utoi(this.getUInt16LE(buffer), 16);
  },

  getUInt24LE: function (buffer) {
    return (
      0x00ffffff & ((buffer.at(2) << 16) | (buffer.at(1) << 8) | buffer.at(0))
    );
  },

  getInt24LE: function (buffer) {
    return this.utoi(this.getUInt24LE(buffer), 24);
  },

  getBufValue: function (type, buffer) {
    if (buffer.length < getByteSize(type)) return null;

    let res = null;

    if (type === uint8) res = this.getUInt8(buffer);
    if (type === int8) res = this.getInt8(buffer);
    if (type === uint16) res = this.getUInt16LE(buffer);
    if (type === int16) res = this.getInt16LE(buffer);
    if (type === uint24) res = this.getUInt24LE(buffer);
    if (type === int24) res = this.getInt24LE(buffer);

    return res;
  },

  unpack: function (buffer) {
    if (typeof buffer !== "string" || buffer.length === 0) return null;

    let result = {};
    let _dib = buffer.at(0);

    result["encryption"] = _dib & 0x1 ? true : false;
    result["BTHome_version"] = _dib >> 5;

    if (result["BTHome_version"] !== 2) return null;

    if (result["encryption"]) return result;

    buffer = buffer.slice(1);

    let _bth;
    let _value;

    while (buffer.length > 0) {
      _bth = BTH[buffer.at(0)];

      if (typeof _bth === "undefined") {
        logger("unknown type", "BTH");
        break;
      }

      buffer = buffer.slice(1);
      _value = this.getBufValue(_bth.t, buffer);

      if (_value === null) break;

      if (typeof _bth.f !== "undefined") {
        _value = _value * _bth.f;
      }

      result[_bth.n] = _value;
      buffer = buffer.slice(getByteSize(_bth.t));
    }

    return result;
  },
};

function onReceivedPacket(data) {
  // Safety net: normally the MAC filter already happened in BLEScanCallback.
  if (
    typeof CONFIG._processedMacAddresses !== "undefined" &&
    CONFIG._processedMacAddresses !== null
  ) {
    let addr = data.address ? data.address.toLowerCase() : "";

    if (CONFIG._processedMacAddresses.indexOf(addr) < 0) {
      return;
    }
  }

  if (
    typeof CONFIG.illuminanceHandler === "function" &&
    typeof data.illuminance !== "undefined"
  ) {
    CONFIG.illuminanceHandler(data.illuminance, data);
  }

  if (
    typeof CONFIG.motionHandler === "function" &&
    typeof data.motion !== "undefined"
  ) {
    CONFIG.motionHandler(data.motion === 1, data);
  }

  if (typeof CONFIG.onStatusUpdate === "function") {
    CONFIG.onStatusUpdate(data);
    logger("New status update", "Info");
  }
}

// Duplicate packet filter per MAC address.
// Important for multiple BLU sensors because different sensors may use the same pid.
let lastPacketIdByAddress = {};

// Callback for the BLE scanner object
function BLEScanCallback(event, result) {
  if (event !== BLE.Scanner.SCAN_RESULT) {
    return;
  }

  if (!result || typeof result.addr !== "string") {
    return;
  }

  let addr = result.addr.toLowerCase();

  // Important optimization:
  // Filter allowed MACs before decoding BTHome service_data.
  // This avoids CPU/log load from unrelated BLU/BTHome devices.
  if (
    typeof CONFIG._processedMacAddresses !== "undefined" &&
    CONFIG._processedMacAddresses !== null &&
    CONFIG._processedMacAddresses.indexOf(addr) < 0
  ) {
    return;
  }

  if (
    !result.service_data ||
    typeof result.service_data[BTHOME_SVC_ID_STR] !== "string"
  ) {
    return;
  }

  let unpackedData = BTHomeDecoder.unpack(
    result.service_data[BTHOME_SVC_ID_STR]
  );

  if (
    unpackedData === null ||
    typeof unpackedData === "undefined" ||
    unpackedData["encryption"]
  ) {
    return;
  }

  // Ignore only identical advertisements, within a short window per sensor.
  // Reused IDs after a reboot, changed payloads and clock corrections remain valid.
  if (typeof unpackedData.pid !== "undefined") {
    let last = lastPacketIdByAddress[addr];
    let now = Date.now();
    let payload = result.service_data[BTHOME_SVC_ID_STR];
    if (last && last.pid === unpackedData.pid && last.payload === payload &&
        now - last.ts >= 0 && now - last.ts < 5000) return;
    lastPacketIdByAddress[addr] = { pid: unpackedData.pid, payload: payload, ts: now };
  }

  unpackedData.rssi = result.rssi;
  unpackedData.address = addr;

  onReceivedPacket(unpackedData);
}

// Initializes the script and performs the necessary checks and configurations
function init() {
  if (typeof CONFIG === "undefined") {
    console.log("Error: Undefined config");
    return;
  }

  // Establish the display's startup state even if BLE cannot start.
  if (!initMqttLight()) return;
  let BLEConfig = Shelly.getComponentConfig("ble");

  if (BLEConfig && BLEConfig.enable === false) {
    console.log(
      "Error: The Bluetooth is not enabled, please enable it from settings"
    );
    return;
  }

  // Prepare allowed MAC addresses before subscribing to the BLE scanner.
  if (typeof CONFIG.allowedMacAddresses !== "undefined") {
    if (CONFIG.allowedMacAddresses !== null) {
      CONFIG._processedMacAddresses =
        CONFIG.allowedMacAddresses
          .map(function (mac) {
            return mac.toLowerCase();
          })
          .filter(function (value, index, array) {
            return array.indexOf(value) === index;
          });
    } else {
      CONFIG._processedMacAddresses = null;
    }
  } else {
    CONFIG._processedMacAddresses = null;
  }

  BLE.Scanner.subscribe(BLEScanCallback);
  // Each script must request its own scan, including when another scan is active.
  let scan = BLE.Scanner.start({
    duration_ms: BLE.Scanner.INFINITE_SCAN,
    active: CONFIG.active
  });
  if (!scan) console.log("Error: Cannot start BLE scanner");
}

init();
