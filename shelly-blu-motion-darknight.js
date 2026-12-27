/******************* START CHANGE HERE *******************/
let CONFIG = {
  // enable / disable debug mode
  debug: true,
  // enable / disable active bluetooth scanning
  active: false,

  // set the motion sensors allowed mac adresses
  allowedMacAddresses: [
    "0b:ae:5f:33:9b:3c",
    "1a:22:33:62:5a:bc", 
  ],

  // Which of the device output should be switched
  switchId: 0,

  // Manual ON without motion: switch off after this many seconds (0 disables it).
  // Any active motion cancels this timer and takes over until all sensors clear.
  manualOnTimeoutSec: 180,

  // Threshold value for darkness in lux
  darknessThreshold: 1, // Lighting value below this value is considered ‘dark’

  // Optional coordinate overrides. null/omitted uses the corresponding Shelly location value.
  latitude: null,
  longitude: null,

  // Space for the sunrise and sunset times, do not change!
  sunriseTime: null,
  sunsetTime: null,
  sunCondition: "unavailable",

  // Space for current lighting value, do not change
  currentIlluminance: null,
  illuminanceMaxAgeMs: 60000,
  illuminanceBySensor: {},

  // Space for the number of active motion detection, do not change
  activeMotionCount: 0,

  // Space for the object to save the movement status of each sensor
  motionStates: {},

  // Calculate locally on demand; cached until the next solar day or location change.
  updateSunTimes: function () {
    return refreshSolarTimes();
  },

  illuminanceHandler: function (illuminance, eventData) {
    let sensorID = eventData.address || eventData.deviceID;
    CONFIG.illuminanceBySensor[sensorID] = { lux: illuminance, ts: Date.now() };
    CONFIG.currentIlluminance = illuminance;
    logger(["Current illuminance:", sensorID, illuminance], "Info");
  },

  // Use the current solar altitude, including polar days and midnight crossings.
  isNightTime: function () {
    let now = CONFIG.updateSunTimes();
    if (now === null) return false;
    return solarAltitudeSin(now, solarCache.latitude, solarCache.longitude) < Math.sin(-0.833 * SOLAR_RAD);
  },

  motionHandler: function (motion, eventData) {
    let sensorID = eventData.address || eventData.deviceID;
    let info = CONFIG.illuminanceBySensor[sensorID];
    let allowed = !!info && Date.now() - info.ts <= CONFIG.illuminanceMaxAgeMs &&
      info.lux <= CONFIG.darknessThreshold && CONFIG.isNightTime();
    handleMotion(motion, eventData, allowed);
  },
};

/******************* STOP CHANGE HERE *******************/

// Keep this controller identical in the three standalone relay scripts.
// A physical switch must already control this relay through Shelly's input mode.
let motionControl = {
  blocked: false,
  manualOn: false,
  manualTimer: null,
  manualTimerGeneration: 0,
  automaticOn: false,
  wantOn: false,
  pending: false,
  expectedChanges: [],
  revision: 0,
  scriptSource: "script:" + Shelly.getCurrentScriptId()
};

function cancelManualOnTimer() {
  motionControl.manualTimerGeneration++;
  if (motionControl.manualTimer !== null) {
    Timer.clear(motionControl.manualTimer);
    motionControl.manualTimer = null;
  }
}

function startManualOnTimer() {
  cancelManualOnTimer();
  if (CONFIG.manualOnTimeoutSec === 0) return;
  let generation = motionControl.manualTimerGeneration;
  motionControl.manualTimer = Timer.set(CONFIG.manualOnTimeoutSec * 1000, false, function () {
    // Ignore a timeout already queued when the timer was cancelled/replaced.
    if (generation !== motionControl.manualTimerGeneration || !motionControl.manualOn) return;
    motionControl.manualTimer = null;
    motionControl.manualOn = false;
    motionControl.wantOn = CONFIG.activeMotionCount > 0;
    motionControl.automaticOn = true;
    logger("Manual ON timeout expired without motion", "Info");
    reconcileMotionLight();
  });
}

function takeOverManualLight() {
  cancelManualOnTimer();
  motionControl.manualOn = false;
  motionControl.automaticOn = true;
  motionControl.wantOn = true;
}

function isMotionCommand(source, output) {
  if (source === motionControl.scriptSource) return true;
  if (source !== "script" && typeof source === "string" && source !== "") return false;
  for (let i = 0; i < motionControl.expectedChanges.length; i++) {
    if (motionControl.expectedChanges[i].on === output) return true;
  }
  return false;
}

// Avoid optional array methods; use indexed access and pop for compatibility.
function removeMotionChangeAt(index) {
  for (let i = index; i < motionControl.expectedChanges.length - 1; i++) {
    motionControl.expectedChanges[i] = motionControl.expectedChanges[i + 1];
  }
  motionControl.expectedChanges.pop();
}

function forgetMotionChange(change) {
  let index = motionControl.expectedChanges.indexOf(change);
  if (index >= 0) removeMotionChangeAt(index);
}

function motionSwitchStatus(event) {
  if (event.component !== "switch:" + CONFIG.switchId || !event.delta) return;
  let delta = event.delta;
  if (typeof delta.output !== "boolean" && typeof delta.source !== "string") return;
  let status = Shelly.getComponentStatus("switch", CONFIG.switchId);
  let output = typeof delta.output === "boolean" ? delta.output : status && status.output;
  if (typeof output !== "boolean") return;
  let source = typeof delta.source === "string" ? delta.source : status && status.source;

  if (isMotionCommand(source, output)) {
    // Notifications may arrive after an RPC callback already queued the opposite state.
    for (let i = 0; i < motionControl.expectedChanges.length; i++) {
      if (motionControl.expectedChanges[i].on === output) {
        removeMotionChangeAt(i);
        break;
      }
    }
    // A queued ON can arrive after manual OFF. Reconcile it with the lock.
    motionControl.automaticOn = output;
    reconcileMotionLight();
    return;
  }

  // Also recognise source-only changes: manually taking over an already lit relay.
  motionControl.revision++;
  cancelManualOnTimer();
  motionControl.manualOn = output && CONFIG.activeMotionCount === 0;
  motionControl.automaticOn = output;
  motionControl.wantOn = output && CONFIG.activeMotionCount > 0;
  if (motionControl.manualOn) startManualOnTimer();
  motionControl.blocked = !output && CONFIG.activeMotionCount > 0;
  logger(["External light change:", output, "Motion blocked:", motionControl.blocked], "Info");
}

function reconcileMotionLight() {
  if (motionControl.pending) return;
  let status = Shelly.getComponentStatus("switch", CONFIG.switchId);
  if (!status || typeof status.output !== "boolean") {
    logger("Cannot read relay status", "Error");
    return;
  }
  let on = motionControl.manualOn ||
    (motionControl.wantOn && !motionControl.blocked && CONFIG.activeMotionCount > 0);
  if (on === status.output) return;
  // Only switch off light managed by this controller (manual or automatic ON).
  if (!on && !motionControl.automaticOn) return;

  let revision = motionControl.revision;
  let ownedBefore = motionControl.automaticOn;
  motionControl.pending = true;
  let change = { on: on };
  motionControl.expectedChanges.push(change);
  // Bound memory if a firmware suppresses notifications for unchanged outputs.
  if (motionControl.expectedChanges.length > 8) removeMotionChangeAt(0);
  motionControl.automaticOn = on;
  Shelly.call("Switch.Set", { id: CONFIG.switchId, on: on }, function (result, code, message) {
    motionControl.pending = false;
    if (code !== 0) {
      forgetMotionChange(change);
      if (revision === motionControl.revision) motionControl.automaticOn = ownedBefore;
      logger(["Switch.Set failed:", code, message], "Error");
      return;
    }
    // Sensor/manual state may have changed while the command was in flight.
    let current = Shelly.getComponentStatus("switch", CONFIG.switchId);
    if (current && isMotionCommand(current.source, current.output)) {
      motionControl.automaticOn = current.output;
    }
    reconcileMotionLight();
  });
}

function handleMotion(motion, eventData, canTurnOn) {
  let sensorID = eventData.address || eventData.deviceID;
  if (typeof sensorID !== "string") return;
  sensorID = sensorID.toLowerCase();
  let previous = CONFIG.motionStates[sensorID] === true;
  CONFIG.motionStates[sensorID] = motion;
  if (previous === motion) return;
  CONFIG.activeMotionCount += motion ? 1 : -1;
  // Manual ON bypasses brightness/night restrictions for this motion cycle.
  if (motion && motionControl.manualOn) takeOverManualLight();

  if (CONFIG.activeMotionCount === 0) {
    motionControl.blocked = false;
    motionControl.wantOn = false;
  } else if (motion && !motionControl.blocked && canTurnOn) {
    motionControl.wantOn = true;
  }
  logger(["Motion:", sensorID, motion, "Active:", CONFIG.activeMotionCount,
    "Blocked:", motionControl.blocked], "Info");
  reconcileMotionLight();
}

function initMotionControl() {
  let status = Shelly.getComponentStatus("switch", CONFIG.switchId);
  if (!status || typeof status.output !== "boolean") {
    console.log("Error: Configured switch does not exist");
    return false;
  }
  if (typeof CONFIG.manualOnTimeoutSec !== "number" ||
      !(CONFIG.manualOnTimeoutSec >= 0 && CONFIG.manualOnTimeoutSec * 1000 <= 2147483647)) {
    console.log("Error: manualOnTimeoutSec must be between 0 and 2147483 seconds");
    return false;
  }
  // Startup ON follows the same timeout/first-motion policy as manual ON.
  motionControl.manualOn = status.output;
  motionControl.automaticOn = status.output;
  Shelly.addStatusHandler(motionSwitchStatus);
  if (status.output) startManualOnTimer();
  return true;
}
// End shared motion controller.

// Local solar calculations: NOAA/Meeus, standard horizon at -0.833 degrees.
// https://gml.noaa.gov/grad/solcalc/calcdetails.html
// https://gml.noaa.gov/grad/solcalc/solareqns.PDF
// East longitudes are positive. All times are absolute UTC instants.
let SOLAR_RAD = 3.141592653589793 / 180;
let solarCache = { day: null, latitude: null, longitude: null };

function solarParameters(unixSeconds) {
  let t = (unixSeconds / 86400 + 2440587.5 - 2451545) / 36525;
  let meanLongitude = (280.46646 + t * (36000.76983 + 0.0003032 * t)) * SOLAR_RAD;
  let anomaly = (357.52911 + t * (35999.05029 - 0.0001537 * t)) * SOLAR_RAD;
  let eccentricity = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);
  let center = Math.sin(anomaly) * (1.914602 - t * (0.004817 + 0.000014 * t)) +
    Math.sin(2 * anomaly) * (0.019993 - 0.000101 * t) + Math.sin(3 * anomaly) * 0.000289;
  let omega = (125.04 - 1934.136 * t) * SOLAR_RAD;
  let apparentLongitude = meanLongitude + (center - 0.00569 - 0.00478 * Math.sin(omega)) * SOLAR_RAD;
  let obliquity = (23 + (26 + (21.448 - t * (46.815 + t * (0.00059 - 0.001813 * t))) / 60) / 60 +
    0.00256 * Math.cos(omega)) * SOLAR_RAD;
  let y = Math.sin(obliquity / 2) / Math.cos(obliquity / 2);
  y = y * y;
  let equationTime = 4 / SOLAR_RAD * (y * Math.sin(2 * meanLongitude) -
    2 * eccentricity * Math.sin(anomaly) +
    4 * eccentricity * y * Math.sin(anomaly) * Math.cos(2 * meanLongitude) -
    0.5 * y * y * Math.sin(4 * meanLongitude) -
    1.25 * eccentricity * eccentricity * Math.sin(2 * anomaly));
  let sinDeclination = Math.sin(obliquity) * Math.sin(apparentLongitude);
  return {
    sinDeclination: sinDeclination,
    cosDeclination: Math.sqrt(1 - sinDeclination * sinDeclination),
    equationTime: equationTime
  };
}

function solarAltitudeSin(unixSeconds, latitude, longitude) {
  let parameters = solarParameters(unixSeconds);
  let hourAngle = ((unixSeconds % 86400) / 240 + parameters.equationTime / 4 + longitude - 180) * SOLAR_RAD;
  let lat = latitude * SOLAR_RAD;
  return Math.sin(lat) * parameters.sinDeclination +
    Math.cos(lat) * parameters.cosDeclination * Math.cos(hourAngle);
}

// Inverse cosine via bounded bisection; avoids optional inverse-trigonometric APIs.
function solarHourAngle(cosine) {
  let low = 0;
  let high = 3.141592653589793;
  for (let i = 0; i < 32; i++) {
    let mid = (low + high) / 2;
    if (Math.cos(mid) > cosine) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

function calculateSolarEvent(noon, latitude, direction) {
  let time = noon;
  let lat = latitude * SOLAR_RAD;
  // Refine declination/equation of time at the event rather than just at noon.
  for (let i = 0; i < 3; i++) {
    let parameters = solarParameters(time);
    let cosHourAngle = (Math.sin(-0.833 * SOLAR_RAD) - Math.sin(lat) * parameters.sinDeclination) /
      (Math.cos(lat) * parameters.cosDeclination);
    if (cosHourAngle > 1) return { time: null, condition: "polarNight" };
    if (cosHourAngle < -1) return { time: null, condition: "polarDay" };
    time = noon - parameters.equationTime * 60 + direction * solarHourAngle(cosHourAngle) / SOLAR_RAD * 240;
  }
  return { time: time, condition: "normal" };
}

function refreshSolarTimes() {
  let sys = Shelly.getComponentStatus("sys");
  let now = sys && sys.unixtime;
  // Read each time so changes in the device settings invalidate the solar cache.
  let sysConfig = Shelly.getComponentConfig("sys");
  let location = sysConfig && sysConfig.location;
  let lat = CONFIG.latitude;
  let lon = CONFIG.longitude;
  if (lat === null || typeof lat === "undefined") lat = location && location.lat;
  if (lon === null || typeof lon === "undefined") lon = location && location.lon;
  // An unset device clock must not accidentally enable the night gate.
  if (typeof now !== "number" || !(now >= 946684800 && now < 4133980800) ||
      typeof lat !== "number" || !(lat >= -90 && lat <= 90) ||
      typeof lon !== "number" || !(lon >= -180 && lon <= 180)) {
    solarCache.day = null;
    CONFIG.sunriseTime = null;
    CONFIG.sunsetTime = null;
    CONFIG.sunCondition = "unavailable";
    return null;
  }
  // Choose the date at the observer's mean solar longitude, not the UTC date.
  // Rise/set events can legitimately fall on neighbouring UTC calendar dates.
  let day = Math.floor((now + lon * 240) / 86400);
  if (solarCache.day !== day || solarCache.latitude !== lat || solarCache.longitude !== lon) {
    let noon = day * 86400 + 43200 - lon * 240;
    let rise = calculateSolarEvent(noon, lat, -1);
    let set = calculateSolarEvent(noon, lat, 1);
    CONFIG.sunriseTime = rise.time === null ? null : new Date(rise.time * 1000);
    CONFIG.sunsetTime = set.time === null ? null : new Date(set.time * 1000);
    CONFIG.sunCondition = rise.condition === set.condition ? rise.condition : "transition";
    solarCache.day = day;
    solarCache.latitude = lat;
    solarCache.longitude = lon;
    logger(["Local solar times (UTC):", CONFIG.sunriseTime, CONFIG.sunsetTime,
      CONFIG.sunCondition], "Info");
  }
  return now;
}
// End local solar calculations.

let ALLTERCO_MFD_ID_STR = "0ba9";
let BTHOME_SVC_ID_STR = "fcd2";

let uint8 = 0;
let int8 = 1;
let uint16 = 2;
let int16 = 3;
let uint24 = 4;
let int24 = 5;

//Logs the provided message with an optional prefix to the console.
function logger(message, prefix) {
  //exit if the debug isn't enabled
  if (!CONFIG.debug && prefix !== "Error") {
    return;
  }

  let finalText = "";

  //if the message is list loop over it
  if (Array.isArray(message)) {
    for (let i = 0; i < message.length; i++) {
      finalText = finalText + " " + JSON.stringify(message[i]);
    }
  } else {
    finalText = JSON.stringify(message);
  }

  //the prefix must be string
  if (typeof prefix !== "string") {
    prefix = "";
  } else {
    prefix = prefix + ":";
  }

  //log the result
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
  //impossible as advertisements are much smaller;
  return 255;
}

// functions for decoding and unpacking the service data from Shelly BLU devices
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

  // Unpacks the service data buffer from a Shelly BLU device
  unpack: function (buffer) {
    //beacons might not provide BTH service data
    if (typeof buffer !== "string" || buffer.length === 0) return null;
    let result = {};
    let _dib = buffer.at(0);
    result["encryption"] = _dib & 0x1 ? true : false;
    result["BTHome_version"] = _dib >> 5;
    if (result["BTHome_version"] !== 2) return null;
    //can not handle encrypted data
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
      if (typeof _bth.f !== "undefined") _value = _value * _bth.f;
      result[_bth.n] = _value;
      buffer = buffer.slice(getByteSize(_bth.t));
    }
    return result;
  },
};

function onReceivedPacket (data) {
  if(CONFIG._processedMacAddresses !== null) { 
    if(CONFIG._processedMacAddresses.indexOf(data.address) < 0) {
      logger(["Received event from", data.address, "outside of the allowed addresses"], "Info");
      return;
    }
  }

  if (
    typeof CONFIG.illuminanceHandler === "function" &&
    typeof data.illuminance !== "undefined"
  ) {
    CONFIG.illuminanceHandler(data.illuminance, data);
    logger("Illuminance handler called", "Info");
  }

  if (
    typeof CONFIG.motionHandler === "function" &&
    typeof data.motion !== "undefined"
  ) {
    CONFIG.motionHandler(data.motion === 1, data);
    logger("Motion handler called", "Info");
  }

  if (typeof CONFIG.onStatusUpdate === "function") {
    CONFIG.onStatusUpdate(data);
    logger("New status update", "Info");
  }
}

// Duplicate advertisements are tracked independently for each permitted sensor.
let lastPacketIdByAddress = {};

function BLEScanCallback(event, result) {
  if (event !== BLE.Scanner.SCAN_RESULT || !result || typeof result.addr !== "string") return;
  let addr = result.addr.toLowerCase();
  if (CONFIG._processedMacAddresses !== null &&
      CONFIG._processedMacAddresses.indexOf(addr) < 0) return;
  if (!result.service_data || typeof result.service_data[BTHOME_SVC_ID_STR] !== "string") return;
  let data = BTHomeDecoder.unpack(result.service_data[BTHOME_SVC_ID_STR]);
  if (!data || data.encryption) return;
  if (typeof data.pid !== "undefined") {
    let last = lastPacketIdByAddress[addr];
    let now = Date.now();
    if (last && last.pid === data.pid && now - last.ts < 5000) return;
    lastPacketIdByAddress[addr] = { pid: data.pid, ts: now };
  }
  data.address = addr;
  data.rssi = result.rssi;
  onReceivedPacket(data);
}

function init() {
  CONFIG._processedMacAddresses = null;
  if (Array.isArray(CONFIG.allowedMacAddresses)) {
    CONFIG._processedMacAddresses = CONFIG.allowedMacAddresses.map(function (mac) {
      return mac.toLowerCase();
    });
  }
  // Older firmware exposes enable; newer firmware activates BLE on demand.
  let bleConfig = Shelly.getComponentConfig("ble");
  if (bleConfig && bleConfig.enable === false) {
    console.log("Error: Bluetooth is disabled in device settings");
    return;
  }
  if (!initMotionControl()) return;
  BLE.Scanner.subscribe(BLEScanCallback);
  // Each script needs its own scan request, even when another scanner is active.
  let scan = BLE.Scanner.start({
    duration_ms: BLE.Scanner.INFINITE_SCAN,
    active: CONFIG.active
  });
  if (!scan) console.log("Error: Cannot start BLE scanner");
}

init();
