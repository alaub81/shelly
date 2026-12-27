# Shelly Scripts

This repository covers Shelly scripts for automating power management and lighting based on device events, ambient light levels, motion detection, and time-of-day conditions. Each script is compatible with Shelly devices that support scripting. Check them out.

## Scripts Overview

1. `shelly-idle-timer.js`

    Automates switch-off based on low power consumption, saving energy.

2. `shelly-blu-motion.js`

    Activates motion detection using a Shelly Blu Motion sensor.

3. `shelly-blu-motion-illuminance.js`

    Activates motion detection only in low light, using a Shelly Blu Motion sensor.

4. `shelly-blu-motion-darknight.js`

    Controls lighting based on motion, light levels, and night-time detection.

5. `shelly-status-check.py`

    Shelly Status Checker Script, to have a status overview of the shellies.

6. `shelly-check.sh`

    Shelly Device Online Status check (HTTP Check Script)

7. `shelly-mqtt-config.py`

    Mass MQTT Configuration Script for Shelly Devices

8. `sbu-ws90-homie.js`

    Shelly WS90 Weatherstation BLU Data to Homie MQTT

9. `sbu-ws90-mqtt.js`

    Shelly WS90 Weatherstation BLU Data to MQTT

10. `shelly-restart.py`

    Reboots Shelly Devices via API requests

11. `create_shelly_monitor.py`

    Creates Uptime Kuma Monitors for shelly devices from a list

## Motion sensors and the local wall switch

The BLE reception and BTHome decoding originated from the official
[Shelly BLU Motion example](https://github.com/ALLTERCO/shelly-script-examples/blob/main/ble/ble-shelly-motion.shelly.js).
The former `shelly-blumotion-original.js` copy was removed; the three variants
below retain that foundation and add the local light-control behaviour.

The three scripts `shelly-blu-motion.js`, `shelly-blu-motion-illuminance.js`,
and `shelly-blu-motion-darknight.js` support
multiple motion sensors and manual control of the local relay:

- Motion from any permitted sensor can turn the light on, subject to the
  script's brightness/night conditions. It stays on until all tracked sensors
  report no motion.
- Manually turning the light off during motion blocks automatic ON commands
  until all tracked sensors report no motion. The next motion cycle can turn
  it on again. A second sensor cannot bypass this block.
- Manually turning the light on starts a configurable idle timeout, default
  `manualOnTimeoutSec: 180`. If no motion occurs, the light switches off when
  the timeout expires. Set this option to `0` to disable idle expiry.
- Any motion cancels the manual-ON timer and takes over the light until all
  sensors report no motion. If motion is already active when the light is
  manually enabled, it takes over immediately. This handover also applies in
  bright conditions or daytime, regardless of automatic-ON restrictions.
- A light already on at script startup follows the same idle-timeout and
  first-motion behaviour as manual ON. Manual OFF cancels the idle timer.
- Changes from the app, MQTT, or another external controller receive the same
  treatment as the wall switch.

All three variants use the same motion and wall-switch controller. `motion`
allows automatic ON without a brightness condition. `illuminance` additionally
requires a fresh lux reading from the sensor triggering motion, at or below
`darknessThreshold`. `darknight` requires the same lux condition **and** night
according to the sunrise/sunset times. Neither brightness increasing nor sunrise
forces an already active light off; the motion cycle determines when it ends.
Solar times are calculated locally. Without a valid device clock or valid
coordinates, `darknight` blocks automatic ON; manual control still works.

Set `allowedMacAddresses` and `switchId` for the device. Run only one of these
motion scripts for a given relay. The wall switch must already operate that
relay through the Shelly input configuration; these scripts do not implement
button handling for a detached input or change the device's input settings.

The lock uses the motion states actually received over BLE, not a fixed timer.
A BLU Motion sensor can remain active while movement continues; the next
motion cycle requires its no-motion report first. Lost no-motion packets or an
unreachable sensor can leave a tracked sensor active. Script restarts clear
the sensor states and the manual-OFF lock; these states are not persisted.
If the light is on after a restart, a new full manual-ON idle timeout starts.

`shelly-mqtt-basic.js` controls a remote MQTT topic and does not receive relay
state feedback. It does not implement this local wall-switch behaviour.

The MQTT script requests its own BLE scan, including when another scanner is
running, and supports current BLE configuration without the former global
`enable` field. Identical advertisements are filtered per sensor for five
seconds; changed payloads and reused packet IDs after that window are accepted.

With `useDarknessThreshold: true`, automatic ON requires a lux reading from the
reporting sensor no older than `illuminanceMaxAgeMs` (default 60000). Lux is
processed before motion from the same advertisement. A dark second sensor can
enable ON even if the first sensor was too bright. Subsequent active reports
can also permit ON when fresh lux becomes dark enough. Once ON was requested,
the target stays on until all tracked sensors clear. A cycle that never
requested ON does not send an unsolicited OFF. The lux filter remains disabled
by default.

The latest MQTT command is kept in memory and requeued on reconnection. An
offline ON followed by motion ending is replaced with OFF; obsolete commands
are not replayed. A publish that could not be queued is retried while connected,
using `mqtt.retryIntervalMs` (default 5000). A successful publish confirms only
queueing, not the actual state of the remote target. Every script startup resets
the desired state to OFF and sends it immediately if MQTT is connected, or on
the next connection. This also applies if BLE is disabled or fails to start.
Motion detected before MQTT connects updates the pending state to ON; no obsolete
startup OFF is sent after that. If motion ends again before connection, OFF is sent.

Run the controller, BLE and MQTT simulation tests with
`node --test tests/*.test.cjs`. These tests mock Shelly APIs; verify the
chosen script on a device with its actual input mode and firmware as well.

The tests apply a conservative interpreter profile from
`tests/helpers/shelly-compat.cjs`: array `shift`/`unshift`/`splice`, selected
string/object convenience methods, numeric parsing/checking helpers, and
inverse-trigonometric Math functions are intentionally unavailable. The solar
calculation uses basic sin/cos/sqrt operations instead. This catches accidental
dependencies that ordinary Node.js tests would otherwise allow.

Coverage includes the WS90 debug/schema paths, repeated wind fields, the full
Homie announcement, a full persisted 128-entry rain buffer, delayed KVS writes,
idle-timer expiry and, when the local thermostat script is present, its virtual
component callbacks. The idle timeout
uses named callbacks to avoid deep anonymous callback nesting. The thermostat
still requires the Virtual API and its preconfigured components on the device.

This profile is not a full firmware emulator or a promise of compatibility with
every firmware version. Shelly implements a subset of JavaScript and device
APIs vary by model/firmware. References:
[Shelly language reference](https://shelly-api-docs.shelly.cloud/gen2/Scripts/LanguageReference/),
[documented basic Math API](https://shelly-api-docs.shelly.cloud/gen2/0.14/Scripts/ShellyScriptLanguageFeatures/#math-api),
[Virtual Components API](https://shelly-api-docs.shelly.cloud/gen2/Scripts/APIs/Virtual/).

## `shelly-idle-timer.js`

This Shelly script, `shelly-idle-timer.js`, is designed to monitor the power consumption of a specified switchID on a Shelly device. It turns off the switch automatically after a specified idle time if the power remains below a set threshold, helping save energy by turning off devices that are not actively in use.

### Functionality

- Starts a timer when the switch is ON and `apower < POWER_THRESHOLD`.
- If the condition persists for more than `IDLE_TIMEOUT` minutes,
  the switch will be turned OFF.
- Reacts to `power_update`, `toggle`, and `input` events.

### Polling Fallback

Some Shelly devices (e.g. Plug S Gen2) only emit `power_update` events
when power changes significantly. Small or slowly changing values
may not trigger any event.

To ensure reliable behavior in such cases, the script includes
an optional polling mechanism that regularly fetches the current
device state and applies the same idle logic.

### Configuration Parameters

To customize the behavior of this script, adjust the following parameters in the `CONFIG` object at the beginning of the script:

| Parameter         | Description                                                                 | Type    | Default Value |
|-------------------|-----------------------------------------------------------------------------|---------|---------------|
| `POWER_THRESHOLD` | The minimum active power (in watts) required to keep the device on.        | Integer | `3`           |
| `IDLE_TIMEOUT`    | Duration (in minutes) that power must remain below the threshold before turning off the switch. | Integer | `5`           |
| `SWITCH_ID`       | The ID of the switch on the Shelly device to monitor.                      | Integer | `0`           |
| `DEBUG_LOG`       | Enables or disables debug logging to the console. Set to `true` for debugging. | Boolean | `false`       |
| `ENABLE_POLLING`  | Enable `ENABLE_POLLING` if your device does not emit frequent`power_update` events, or if you want to catch subtle idle conditions. true / false | Boolean | `false`       |
| `POLL_INTERVAL`   | Polling Intervall in Seconds | Integer | `30`       |

### Script Functionality

1. **Power Monitoring**:
   - The script continually checks the power usage of the specified switch.
   - When the power falls below `POWER_THRESHOLD` for the `IDLE_TIMEOUT` duration, the script automatically turns off the switch.

2. **Event Handling**:
   - The script listens for `toggle` events on the specified switch. If the switch is toggled on, it starts a timer. If toggled off, it clears any active timer.
   - The script also responds to `power_update` events:
     - If the active power is below `POWER_THRESHOLD`, the timer starts.
     - If the active power is above or equal to `POWER_THRESHOLD`, the timer is cleared.

3. **Debug Logging**:
   - When `DEBUG_LOG` is enabled, the script logs detailed messages for easier troubleshooting.

### Example Usage

To use the script with a power threshold of 5 watts, an idle timeout of 10 minutes, and debug logging enabled, set up `CONFIG` as follows:

```javascript
const CONFIG = {
    POWER_THRESHOLD: 5,
    IDLE_TIMEOUT: 10,
    SWITCH_ID: 0,
    DEBUG_LOG: true,
};
```

## `shelly-blu-motion.js`

This script configures and operates a Shelly Blu Motion sensor to detect motion. If motion is correctly detected, the configured switch will turned on, otherwise the switch will turned off.

Note: Bluetooth (BLE) must be enabled in the device settings for this script to function correctly.

### Configuration Parameters

#### Essential Parameters

- **allowedMacAddresses**: *Array of Strings* — Lists the MAC addresses of approved devices for which motion and light data will be processed. Example:

  ```javascript
  allowedMacAddresses: [
    "0b:ae:5f:33:9b:3c",
    "1a:22:33:62:5a:bc",
  ]
  ```

- **switchId**: *Number* — Specifies the ID of the Shelly switch that should be activated upon motion detection in darkness. This ID is used to identify the target switch when calling `Shelly.call("Switch.Set", { id: switchId, on: motion })`. *Default*: `0`

#### Debug and Scanning Settings

- **debug**: `true` or `false` — Enables debug mode to log additional information to the console. *Default*: `false`
- **active**: `true` or `false` — Enables or disables active Bluetooth scanning. *Default*: `false`

## `shelly-blu-motion-illuminance.js`

This script configures and operates a Shelly Blu Motion sensor to detect motion and adjust behavior based on ambient light levels. The sensor activates motion detection only when it's dark, based on configurable parameters in the `CONFIG` object. If motion is correctly detected, the configured switch will turned on, otherwise the switch will turned off, only when there is no more detected motion from any sensor. Additionally, the light status is checked to avoid redundant on/off commands.

Note: Bluetooth (BLE) must be enabled in the device settings for this script to function correctly.

### Configuration Parameters

#### Essential Parameters

- **`allowedMacAddresses`**: *Array of Strings* — Lists the MAC addresses of approved devices for which motion and light data will be processed. Example:

  ```javascript
  allowedMacAddresses: [
    "0b:ae:5f:33:9b:3c",
    "1a:22:33:62:5a:bc",
  ]
  ```

- **`switchId`**: *Number* — Specifies the ID of the Shelly switch that should be activated upon motion detection in darkness. This ID is used to identify the target switch when calling `Shelly.call("Switch.Set", { id: switchId, on: motion })`. *Default*: `0`
- **`darknessThreshold`**: *Number* — Sets the light threshold in lux; any value below this threshold is considered "dark," triggering motion detection. *Default*: `1`

#### Debug and Scanning Settings

- **debug**: `true` or `false` — Enables debug mode to log additional information to the console. *Default*: `false`
- **active**: `true` or `false` — Enables or disables active Bluetooth scanning. *Default*: `false`

## `shelly-blu-motion-darknight.js`

This script provides a robust way to control lighting based on motion detection, ambient light levels, and night-time detection using Shelly devices and BLU Motion sensors. With the flexibility of configurable parameters and real-time sensor readings, it helps automate lighting efficiently and with reduced redundancy.

This script is designed to control a light based on motion detection from Bluetooth Low Energy (BLE) sensors and ambient light conditions. It ensures that the light only turns on when it’s dark and motion is detected, and turns off only when there is no more detected motion from any sensor.

The script calculates sunrise and sunset locally from the device's Unix time
and its location using NOAA/Meeus solar equations. Optional `CONFIG.latitude`
and `CONFIG.longitude` overrides take priority over the device's saved location.
Each value defaults to `null` (or can be omitted), which reads the corresponding
`Shelly.getComponentConfig("sys").location.lat/lon` value instead. Zero is a valid
override. Invalid explicit overrides block automatic ON rather than silently
falling back to the device location. Set the default location in the Shelly's
device settings. Changes are picked up on the next solar/night check without a
script restart. Missing or invalid location data blocks automatic ON and clears
the cached solar times; manual control remains available. There are no HTTP
requests, external solar APIs, downloaded tables, or extra libraries. The
calculated events use the standard apparent sunrise/sunset horizon of -0.833°.
Reference: [NOAA solar calculation details](https://gml.noaa.gov/grad/solcalc/calcdetails.html).

Rise/set times are cached per mean solar day and location, then recalculated on
demand when either changes. For the actual night gate the current solar altitude
is evaluated, which also handles events on neighbouring UTC dates and polar
day/night without depending on a civil timezone or daylight saving time.
`sunriseTime`/`sunsetTime` contain UTC Date objects, or `null` when an event does
not occur; `sunCondition` reports `normal`, `polarDay`, `polarNight`, or
`transition`. `unavailable` means that the clock or coordinates are invalid.

A correct device clock is still required. Configure the Shelly's SNTP server
to a local time server (for example, on the router/NAS) to operate without public
Internet access. Until a usable time is available after a reboot, automatic ON
is blocked. Manual ON and its 180-second timeout/motion handover still work.
The calculation accepts years 2000 through 2100 and geographic coordinates in
the ranges latitude -90…90 and longitude -180…180 (east positive).

Note: Bluetooth (BLE) must be enabled in the device settings for this script to function correctly.

### How It Works

1. **Motion Detection**: The script monitors motion data from multiple sensors.
2. **Light Control**: The light turns on only if:
   - It’s dark enough (determined by a lux threshold),
   - The current time is night (based on sunset/sunrise times), and
   - Motion is detected from any sensor.
3. **Avoids Redundant Switching**: Before changing the light state, the script checks if it’s already on or off.
4. **Light Turns Off**: The light turns off only when no sensors report motion.

### Key Functions

- **`motionHandler`**: Handles motion events for each sensor. It increments the active motion count when motion is detected and reduces it when motion ends.
- **`illuminanceHandler`**: Updates the current ambient light value in lux to decide if it's dark enough.
- **`updateSunTimes`**: Calculates and caches local sunrise/sunset times; no network access.

### Script Configuration Parameters

#### Essential Parameters

- **`allowedMacAddresses`** *(array)*: List of MAC addresses for allowed motion sensors to monitor for motion. Example:

  ```javascript
  allowedMacAddresses: [
    "0b:ae:5f:33:9b:3c",
    "1a:22:33:62:5a:bc",
  ]
  ```

- **`switchId`**: *Number* — Specifies the ID of the Shelly switch that should be activated upon motion detection in darkness. This ID is used to identify the target switch when calling `Shelly.call("Switch.Set", { id: switchId, on: motion })`. *Default*: `0`
- **Device location**: Configure latitude and longitude in the Shelly's own
  location settings (`sys.location.lat` / `sys.location.lon`).
- **`latitude`**, **`longitude`** *(number or null)*: Optional coordinate overrides.
  Default `null` uses the corresponding value from the device settings. For
  example, set `latitude: 49.7, longitude: 8.8` to override both coordinates.
- No separate `timezone` setting is required for the solar calculation.
- **`darknessThreshold`** *(integer)*: Sets the lux threshold below which it’s considered "dark." If current illuminance falls below this, the system considers it dark enough to turn on the light when motion is detected.

#### Debug and Scanning Settings

- **`debug`** *(boolean)*: Enables or disables debug logging. Set to `true` for more verbose output.
- **`active`** *(boolean)*: Sets whether the BLE scanner should run in active mode.

## `shelly-status-check.py`

Shelly Status Checker

This script collects status information from multiple Shelly Gen2 devices in your network and displays it in a neatly formatted table. It supports various metrics such as uptime, WiFi signal strength, MQTT status, debug UDP logging configuration, and installed scripts.

### Features

- Queries a list of Shelly devices via their IP or hostname
- Displays:
  - Device type and generation
  - Uptime (formatted as `Xd Xh Xm`)
  - WiFi signal strength (RSSI)
  - Eco Mode status (enable / diable)
  - Bluetooth status (enable / diable)
  - MQTT status (enable / diable)
  - Debug UDP target
  - Installed scripts
- Sortable output (by IP, uptime, or WiFi signal)
- Clean tabular display via `tabulate`

### Installation

1. **Install required Python packages**:

    ```bash
    pip install requests tabulate
    ```

    or on debian based systems

    ```bash
    apt update && apt install python3-requests python3-tabulate
    ```

2. **Make the script executable (optional)**:

    ```bash
    chmod +x shelly-status-check.py
    ```

3. **Ensure your Shelly devices are reachable via DNS or static IP**.
4. **Create a list of device IPs or hostnames in a file named**:

    'shellies.txt'
    Each line should contain one hostname or IP:

    ```bash
    shelly-kitchen.local
    shelly-garage.local
    192.168.1.42
    ```

    you can also generate your list with nmap, here is an example, all shelly devices must have shelly in their hostname:

    ```bash
    nmap -sP 192.168.1.0/24 | grep "shelly" | awk '/Nmap scan report/ {print $5}' > shellies.txt
    ```

### Usage

Run the script directly:

```bash
./shelly-status-check.py
./shelly-status-check.py --file
```

By default, it sorts the table by IP address.

#### Optional: Sort by other metrics

```bash
./shelly-status-check.py --sort uptime
./shelly-status-check.py --sort wifi
```

| Option          | Description                        |
|-----------------|------------------------------------|
| `--file </path/to/shellies.txt>` | Path to file containing IPs of Shelly devices default is `./shellies.txt` |
| `--sort ip`     | Sorts alphabetically by IP/host (default) |
| `--sort uptime` | Sorts by device uptime (descending) |
| `--sort wifi`   | Sorts by WiFi signal strength (best first) |

---

### Requirements

- Python 3.6+
- Shelly Gen2 devices with RPC enabled
- Devices must be reachable over HTTP in the local network

---

### Optional Authentication

If your Shelly devices require HTTP authentication, set:

```python
auth = ('admin', 'yourpassword')
```

inside the script.

---

### Example Output

```txt
+---------------------------------------+---------------------+-------------+------------+------------+--------------+-------------+--------+-------------------+--------------------------------------------------------------+
| IP                                    | Device Typ          | Reachable   | Uptime     | Eco Mode   |   WiFi (dBm) | Bluetooth   | MQTT   | Debug UDP         | Scripts                                                      |
+=======================================+=====================+=============+============+============+==============+=============+========+===================+==============================================================+
| shelly-dl-ak.laubiot.loc              | Mini1PMG3 (Gen 3)   | ✅           | 15d 3h 52m | True       |          -67 | ❌           | ❌      | 192.168.50.20:514 | –                                                            |
+---------------------------------------+---------------------+-------------+------------+------------+--------------+-------------+--------+-------------------+--------------------------------------------------------------+
| shelly-dl-bu.laubiot.loc              | Mini1PMG3 (Gen 3)   | ✅           | 15d 3h 52m | False      |          -52 | ✅           | ❌      | 192.168.50.20:514 | oh-blu-scanner.js                                            |
+---------------------------------------+---------------------+-------------+------------+------------+--------------+-------------+--------+-------------------+--------------------------------------------------------------+
| shelly-dl-bz.laubiot.loc              | Plus1PMMini (Gen 2) | ✅           | 15d 3h 53m | True       |          -53 | ❌           | ❌      | 192.168.50.20:514 | –                                                            |
+---------------------------------------+---------------------+-------------+------------+------------+--------------+-------------+--------+-------------------+--------------------------------------------------------------+
| shelly-dl-carport.laubiot.loc         | Plus2PM (Gen 2)     | ✅           | 5d 9h 16m  | False      |          -80 | ✅           | ❌      | 192.168.50.20:514 | ble-shelly-motion.js, shelly-blumotion-darknight.js          |
+---------------------------------------+---------------------+-------------+------------+------------+--------------+-------------+--------+-------------------+--------------------------------------------------------------+
```

## `shelly-debug-setter.py`

Shelly Gen2 UDP Debug Configurator.

This Python script configures the **UDP debug logging target** for a list of **Shelly Gen2 devices** by sending the appropriate RPC command to each device.

### 🔧 Features

- Automatically applies UDP debug configuration via HTTP.
- Supports batch configuration of multiple Shelly devices.
- Flexible input via command-line arguments.
- Designed for Shelly Gen2 firmware with `rpc/Sys.SetConfig`.

### 📦 Requirements

- Python 3.x
- `requests` library (`pip install requests`)
- Gen2 Shelly devices reachable over HTTP in the local network.

### 📁 Device List

Create a text file (default: `shelly.txt`) listing one IP or hostname per line:

```txt
192.168.1.101
192.168.1.102
shelly-pro-kitchen.local
```

### ▶ Usage

```bash
python3 shelly_debug_setter.py --host <TARGET_IP> --port <PORT> --file <DEVICE_FILE>
```

#### Parameters

| Argument     | Required | Description                                  |
|--------------|----------|----------------------------------------------|
| `--host`     | ✅ Yes   | The destination IP/hostname for UDP logging  |
| `--port`     | ✅ Yes   | The UDP port number to send debug logs to    |
| `--file`     | ❌ No    | Path to file with device IPs (default: `shellies.txt`) |

#### Example

```bash
python3 shelly_debug_setter.py --host 192.168.1.100 --port 514 --file shellies.txt
```

This sets all devices listed in `shellies.txt` to send debug logs to `192.168.1.100:514`.

### ❗ Notes

- Only compatible with **Shelly Gen2 devices** using the `/rpc/Sys.SetConfig` endpoint.
- Devices must be reachable over HTTP and on the same network (or VPN).
- Authentication is not currently supported — add manually if needed.

## `shelly-check.sh`

This script performs a basic health check for a list of [Shelly](https://www.shelly.com/) smart devices by sending HTTP requests to their status endpoints. It helps verify whether each device is reachable and responsive.

### 🧰 Features

- Pings all IPs listed in a file and checks status via Shelly HTTP API.
- Logs which devices are reachable or offline.
- Default file lookup in the script's directory (`shellies.txt`).
- Supports optional `--file` parameter for custom input.

### 🚀 Usage

#### Run the script

```bash
./shelly-check.sh
```

This will check all devices listed in `shellies.txt` located in the same directory as the script.

#### With a custom input file

```bash
./shelly-check.sh --file /path/to/my/shellies.txt
```

### 🧪 Generate Device List Automatically

To find Shelly devices on your local network, you can use `nmap`:

```bash
nmap -sP 192.168.10.0/24 | grep "shelly" | awk '/Nmap scan report/ {print $5}' > shellies.txt
```

### ⏱️ Automate with Cron

To monitor Shelly devices continuously, you can schedule the script to run every 5 minutes using `cron`. If your system is configured to send cron job output via email, you'll receive notifications whenever a device is offline.

#### Example crontab entry

```cron
*/5 * * * * /path/to/shelly-check.sh --file /path/to/shellies.txt
```

Ensure the script is executable:

```bash
chmod +x /path/to/shelly-check.sh
```

> ℹ️ Tip: Configure your system’s `mail` or `postfix` service to forward cron output to your email inbox.

## `shelly-mqtt-config.py`

This script automates the MQTT configuration for multiple Shelly Gen2 devices using their RPC HTTP API.

### Features

- Sends MQTT configuration to each Shelly device listed in a file.
- Configures:
  - MQTT server, username, password
  - client ID and topic prefix per host
  - TLS, control, and status options
- Easy bulk setup for large installations

### Requirements

- Python 3
- `requests` module

Install with:

```bash
pip install requests
```

### Usage

```bash
python3 shelly-mqtt-config.py
python3 shelly-mqtt-config.py --file ./my-devices.txt
```

Make sure your device list is valid before running the script.

### Options

| Option   | Description                                                        | Default              |
|----------|--------------------------------------------------------------------|----------------------|
| `--file` | Path to a file with Shelly IPs or hostnames (one per line)         | `./shellies.txt` |

### Device List Example (`shellies.txt`)

```txt
192.168.1.101
192.168.1.102
shelly-kitchen.local
```

To generate this list from your local network:

```bash
nmap -sP 192.168.1.0/24 | grep "shelly" | awk '/Nmap scan report/ {print $5}' > shellies.txt
```

### Note

Make sure to edit the script to include your actual MQTT broker credentials and hostname in the `base_config` section.

## `create_shelly_monitors.py` Shelly Monitors for Uptime Kuma

Create HTTP monitors in Uptime Kuma for a list of Shelly devices.

This script:

- Reads Shelly device IP addresses from a text file (one IP per line).
- Optionally creates (or reuses) a monitor group in Uptime Kuma.
- Creates an HTTP monitor for each device at:  
  `http://<IP>/rpc/Shelly.GetStatus`
- Skips creation if a monitor with the same URL already exists.
- Allows configuring check interval, retry interval and max retries.

---

### Requirements

- Python 3.8+ (recommended)
- A running Uptime Kuma instance (e.g. `http://127.0.0.1:3001`)
- Valid Uptime Kuma username and password
- The Python library **`uptime-kuma-api`**

Install the required library with:

```bash
pip install uptime-kuma-api
```

---

### Input File Format

- Default file name: `shellies.txt` (can be overridden with `--file`)
- One IP address (or hostname) per line
- Empty lines and lines starting with `#` are ignored, e.g.:

```text
# Shelly devices
192.168.1.10
192.168.1.11
# 192.168.1.12 (disabled)
```

---

### Usage Example

```bash
python3 create_shelly_monitors.py \
    --kuma-url http://127.0.0.1:3001 \
    --username admin \
    --password 'Your$Secure!Password' \
    --file /path/to/shellies.txt \
    --interval 600 \
    --retry-interval 60 \
    --maxretries 0 \
    --group-name "Shelly Devices"
```

---

### Arguments

- `--kuma-url`  
  Base URL of the Uptime Kuma instance.

- `--username`  
  Uptime Kuma username.

- `--password`  
  Uptime Kuma password.

- `--file`  
  Path to the Shelly list file (default: `shellies.txt`).

- `--interval`  
  Check interval in seconds (default: `60`).

- `--retry-interval`  
  Retry interval in seconds (default: `60`).

- `--maxretries`  
  Number of retries before marking the monitor as DOWN (default: `0`).

- `--group-name`  
  Name of the monitor group to put all Shelly monitors into.  
  If the group does not exist, it will be created.
