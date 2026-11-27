// ======================================================================
//  LOGIC: Klipper Log Parsing
// ======================================================================
//
// Output is columnar: one shared, time-sorted `time` axis (unix ms) and one
// Float64Array per metric aligned to it, with NaN where a sample has no value.

const LOGIC_CONSTANTS = {
    // Stats keys that are never device scoped. They can appear after a device
    // section (e.g. "EBB_TMC: temp=40.1 sysload=0.3"), so everything else that
    // follows a "name:" token is prefixed with that device name.
    GLOBAL_KEYS: ['gcodein', 'sysload', 'cputime', 'memavail', 'print_time', 'buffer_time', 'print_stall', 'sd_pos'],
    // canbus_stats reports bus_state as a string
    BUS_STATES: { active: 0, warn: 1, passive: 2, off: 3 },
    MAXBANDWIDTH: 25000.0,
    // Toolhead BUFFER_TIME_HIGH: 2.0s in Kalico (and older Klipper), 1.0s in current Klipper
    MAXBUFFER_KALICO: 2.0,
    MAXBUFFER_KLIPPER: 1.0,
    STATS_INTERVAL: 5.0,
    TASK_MAX: 0.0025,
    // Stats are logged every second while anything is active (heater target or
    // above 50C, queued motion, SD print). A longer silence is an idle period:
    // it is shaded and traces are broken across it.
    IDLE_GAP: 60.0,
    // Version lines logged at startup and on every rollover: [prefix, info key]
    SOFTWARE_LINES: [['App Name: ', 'app'], ['Git version: ', 'version'], ['Branch: ', 'branch'], ['Remote: ', 'remote'],
        ['Tracked URL: ', 'url'], ['CPU: ', 'cpu'], ['Python: ', 'python']],
    // Deliberate shutdowns all log "Shutdown due to <cause>"; anything else a
    // macro passed to action_emergency_stop() is its own cause
    ESTOP_CAUSES: [['M112 command', 'M112'], ['webhooks request', 'emergency stop button'], ['kill button!', 'display kill button']]
};

/**
 * What triggered an emergency stop, or null for any other shutdown.
 */
function describeEstop(reason) {
    if (!reason.startsWith('Shutdown due to ')) return null;
    const cause = reason.slice(16).trim();
    const known = LOGIC_CONSTANTS.ESTOP_CAUSES.find(([message]) => message === cause);
    return known ? known[1] : `macro: ${cause}`;
}

/**
 * Parse a time.asctime() string ("Mon Sep 21 15:00:49 2026") to unix seconds.
 * asctime is printer local time: tzOffset (seconds east of UTC) converts it,
 * a null tzOffset falls back to the browser's timezone.
 */
function parseAsctime(str, tzOffset) {
    const m = str.trim().match(/^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})$/);
    if (!m) return NaN;
    const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(m[1]);
    if (month < 0) return NaN;
    const args = [+m[6], month, +m[2], +m[3], +m[4], +m[5]];
    if (tzOffset === null) return new Date(...args).getTime() / 1000;
    return Date.UTC(...args) / 1000 - tzOffset;
}

function newDeviceSets() {
    return { mcu: new Set(), heaters: new Set(), temp_sensors: new Set(), can: new Set() };
}

/**
 * Column store shared by all sessions. Capacity is the number of Stats lines
 * in the log, so columns never need to grow.
 */
function createStore(capacity) {
    return {
        n: 0,
        capacity,
        time: new Float64Array(capacity),
        line: new Int32Array(capacity),
        session: new Int32Array(capacity),
        metrics: new Map(),
        // prefix -> key -> { name, col }; avoids building "prefix:key" per token
        keyCache: new Map(),
        globalKeys: new Set(LOGIC_CONSTANTS.GLOBAL_KEYS)
    };
}

function getColumn(store, name) {
    let col = store.metrics.get(name);
    if (!col) {
        col = new Float64Array(store.capacity).fill(NaN);
        store.metrics.set(name, col);
    }
    return col;
}

function resolveKey(store, prefix, key) {
    let byKey = store.keyCache.get(prefix);
    if (!byKey) {
        byKey = new Map();
        store.keyCache.set(prefix, byKey);
    }
    let entry = byKey.get(key);
    if (!entry) {
        const device = prefix && !store.globalKeys.has(key) ? prefix : '';
        const name = device ? `${device}:${key}` : key;
        entry = { name, device, key, col: getColumn(store, name) };
        byKey.set(key, entry);
    }
    return entry;
}

function registerDevice(devices, entry) {
    const { device, key } = entry;
    if (!device) return;
    if (key === 'temp') devices.temp_sensors.add(device);
    // Heaters report target/pwm, plain sensors only temp
    else if (key === 'target' || key === 'pwm') devices.heaters.add(device);
    else if (key === 'mcu_awake') devices.mcu.add(device);
    if (device.startsWith('canstat')) devices.can.add(device);
}

/**
 * Parse one "Stats <uptime>: ..." line straight into the column store.
 */
function parseStatsLine(store, line, lineIndex, session, sessionIndex) {
    // graphstats.py only uses samples from the host statistics module
    if (line.indexOf(' sysload=') < 0) return;
    const colon = line.indexOf(':', 6);
    const uptime = parseFloat(line.slice(6, colon));
    if (colon < 0 || isNaN(uptime)) return;

    const i = store.n++;
    store.time[i] = (session.baseTimestamp + uptime) * 1000;
    store.line[i] = lineIndex;
    store.session[i] = sessionIndex;

    const seen = session.seenKeys;
    let prefix = '';
    const parts = line.slice(colon + 1).split(' ');
    for (let k = 0; k < parts.length; k++) {
        const p = parts[k];
        if (!p) continue;
        const eq = p.indexOf('=');
        if (eq < 0) {
            prefix = p.endsWith(':') ? p.slice(0, -1) : p;
            continue;
        }
        const valueStr = p.slice(eq + 1);
        if (!valueStr) continue;
        const entry = resolveKey(store, prefix, p.slice(0, eq));
        let value = +valueStr;
        if (value !== value) {
            if (entry.key === 'bus_state') value = LOGIC_CONSTANTS.BUS_STATES[valueStr] ?? NaN;
            else if (valueStr.includes('/')) continue;
        }
        if (!seen.has(entry)) {
            seen.add(entry);
            registerDevice(session.devices, entry);
        }
        entry.col[i] = value;
    }
}

function parseSessionStats(store, lines, session, sessionIndex) {
    const firstSample = store.n;
    for (let j = session.startLine; j < session.endLine; j++) {
        const line = lines[j];
        if (line.startsWith('Stats ')) parseStatsLine(store, line, j, session, sessionIndex);
    }
    for (const heater of session.devices.heaters) session.devices.temp_sensors.delete(heater);
    session.dataPointCount = store.n - firstSample;
    return session.dataPointCount ? store.time[store.n - 1] : null;
}

/**
 * Sessions are parsed in log order, which is normally chronological. If not,
 * reorder every column by time.
 */
function sortStore(store, n) {
    const { time } = store;
    let sorted = true;
    for (let i = 1; i < n; i++) {
        if (time[i] < time[i - 1]) { sorted = false; break; }
    }
    if (sorted) return;
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => time[a] - time[b]);
    const permute = (arr) => {
        const copy = arr.slice(0, n);
        for (let i = 0; i < n; i++) arr[i] = copy[order[i]];
    };
    permute(store.time);
    permute(store.line);
    permute(store.session);
    for (const col of store.metrics.values()) permute(col);
}

/**
 * Host buffer percentage depends on the toolhead's BUFFER_TIME_HIGH, which
 * differs between Kalico and current Klipper.
 */
function detectMaxBuffer(bufferTime, n, app) {
    if (app && /kalico/i.test(app)) return { value: LOGIC_CONSTANTS.MAXBUFFER_KALICO, source: 'Kalico' };
    const buffered = [];
    if (bufferTime) {
        for (let i = 0; i < n; i++) if (bufferTime[i] > 0) buffered.push(bufferTime[i]);
    }
    if (buffered.length < 30) return { value: LOGIC_CONSTANTS.MAXBUFFER_KLIPPER, source: 'default' };
    buffered.sort((a, b) => a - b);
    const median = buffered[buffered.length >> 1];
    const value = median > 1.6 ? LOGIC_CONSTANTS.MAXBUFFER_KALICO : LOGIC_CONSTANTS.MAXBUFFER_KLIPPER;
    return { value, source: 'inferred' };
}

/**
 * Port of graphstats.py find_print_restarts(): flags samples where the buffer
 * ran off at the end of a print (rather than a stall) so they don't count as
 * host buffer usage.
 */
function findPrintResets(time, bufferTime, printStall, n) {
    const groupOf = new Int32Array(n).fill(-1);
    const groupStalled = [];
    let group = -1;
    let last_buffer_time = 0, last_sampletime = 0, last_print_stall = 0;

    for (let i = n - 1; i >= 0; i--) {
        const sampletime = time[i] / 1000;
        const buffer_time = (bufferTime && bufferTime[i]) || 0;

        if (group >= 0 && (last_sampletime - sampletime < 5) && buffer_time > last_buffer_time) {
            groupOf[i] = group;
        } else if (buffer_time < 1.0) {
            group = groupStalled.length;
            groupStalled.push(false);
            groupOf[i] = group;
        } else {
            group = -1;
        }
        last_buffer_time = buffer_time;
        last_sampletime = sampletime;

        const print_stall = (printStall && printStall[i]) || 0;
        if (print_stall < last_print_stall && group >= 0) groupStalled[group] = true;
        last_print_stall = print_stall;
    }

    const resets = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
        if (groupOf[i] >= 0 && !groupStalled[groupOf[i]]) resets[i] = 1;
    }
    return resets;
}

/**
 * graphstats.py derived series: host process time, host buffer, MCU
 * bandwidth/load and clock frequency deviation.
 */
function computeDerivedMetrics(store, n, result) {
    const { time, metrics } = store;
    const newColumn = (name) => {
        const col = new Float64Array(n).fill(NaN);
        metrics.set(name, col);
        return col;
    };

    const cputime = metrics.get('cputime');
    if (cputime) {
        const out = newColumn('host:process_time');
        let lastTime = NaN, lastCpu = 0;
        for (let i = 0; i < n; i++) {
            const cpu = cputime[i];
            if (cpu !== cpu) continue;
            const timedelta = (time[i] - lastTime) / 1000;
            if (timedelta > 0) out[i] = Math.max(0, Math.min(1.5, (cpu - lastCpu) / timedelta)) * 100;
            lastTime = time[i];
            lastCpu = cpu;
        }
    }

    const bufferTime = metrics.get('buffer_time');
    const maxBuffer = result.meta.maxBuffer;
    const resets = findPrintResets(time, bufferTime, metrics.get('print_stall'), n);
    const hostBuffer = newColumn('host:buffer');
    for (let i = 0; i < n; i++) {
        const bt = bufferTime ? bufferTime[i] : NaN;
        hostBuffer[i] = (bt !== bt || bt >= maxBuffer || resets[i]) ? 0 : 100 * (maxBuffer - bt) / maxBuffer;
    }

    // graphstats.py ignores MCU load for the first 15s after startup
    const sessionFirstTime = result.sessions.map(s => s.dataPointCount ? time[s.sampleStart] : Infinity);
    for (const mcu of result.devices.mcu) {
        const bytesWrite = metrics.get(`${mcu}:bytes_write`);
        const bytesRetransmit = metrics.get(`${mcu}:bytes_retransmit`);
        const taskAvg = metrics.get(`${mcu}:mcu_task_avg`);
        const taskStddev = metrics.get(`${mcu}:mcu_task_stddev`);
        if (bytesWrite) {
            const out = newColumn(`${mcu}:bandwidth`);
            let lastTime = NaN, lastBw = 0;
            for (let i = 0; i < n; i++) {
                const written = bytesWrite[i];
                if (written !== written) continue;
                const bw = written + ((bytesRetransmit && bytesRetransmit[i]) || 0);
                const timedelta = (time[i] - lastTime) / 1000;
                if (timedelta > 0 && bw >= lastBw) out[i] = 100 * (bw - lastBw) / (LOGIC_CONSTANTS.MAXBANDWIDTH * timedelta);
                lastTime = time[i];
                lastBw = bw;
            }
        }
        if (taskAvg) {
            const out = newColumn(`${mcu}:load`);
            for (let i = 0; i < n; i++) {
                const avg = taskAvg[i];
                if (avg !== avg) continue;
                const load = avg + 3 * ((taskStddev && taskStddev[i]) || 0);
                out[i] = time[i] - sessionFirstTime[store.session[i]] < 15000 ? 0 : 100 * load / LOGIC_CONSTANTS.TASK_MAX;
            }
        }
    }

    const freqKeys = [...metrics.keys()].filter(k => (k.endsWith(':freq') || k.endsWith(':adj')) && !k.startsWith('host:'));
    for (const key of freqKeys) {
        // Like graphstats.py, ignore the 0/1 placeholders reported before clock sync
        const source = metrics.get(key);
        const valid = v => v === v && v !== 0 && v !== 1;
        let sum = 0, count = 0;
        for (let i = 0; i < n; i++) {
            if (valid(source[i])) { sum += source[i]; count++; }
        }
        const mhz = count ? Math.round(sum / count / 1000000) : 0;
        if (mhz === 0) continue;
        const hz = mhz * 1000000;
        const devKey = `${key}_deviation`;
        const out = newColumn(devKey);
        for (let i = 0; i < n; i++) {
            if (valid(source[i])) out[i] = (source[i] - hz) / mhz;
        }
        result.labels[devKey] = `${key} (${mhz}Mhz)`;
    }
}

/**
 * Gaps of at least IDLE_GAP between Stats lines, as [start, end] unix ms pairs.
 */
function findIdlePeriods(time, n) {
    const minGap = LOGIC_CONSTANTS.IDLE_GAP * 1000;
    const periods = [];
    for (let i = 1; i < n; i++) {
        if (time[i] - time[i - 1] >= minGap) periods.push([time[i - 1], time[i]]);
    }
    return periods;
}

function newLineEvents() {
    const number = '(-?\\d+(?:\\.\\d+)?)';
    return {
        limits: [], pressureAdvance: [], sdcard: [], heater: [], mcu: [], clockResets: [], configs: [], software: {}, mcus: {},
        patterns: {
            limitPair: new RegExp(`([a-z_]+): ${number}`, 'g'),
            continuation: new RegExp(`^([a-z_]+): ${number}$`),
            pressureAdvance: new RegExp(`^(\\S+): pressure_advance: ${number}(?: pressure_advance_smooth_time: ${number})?\\s*$`),
            smoothTime: new RegExp(`^pressure_advance_smooth_time: ${number}$`)
        }
    };
}

/**
 * "===== Config file =====" dump: the merged config (includes and SAVE_CONFIG
 * resolved) as section -> key -> value strings, plus the raw lines for the
 * config viewer. Returns the dump and the index of its closing line.
 */
function parseConfigDump(lines, index) {
    const sections = {};
    let current = null, end = index + 1;
    for (; end < lines.length; end++) {
        const line = lines[end];
        if (line === '=======================') break;
        const section = line.match(/^\[([^\]]+)\]\s*$/);
        if (section) {
            current = sections[section[1]] = sections[section[1]] || {};
            continue;
        }
        const kv = current && line.match(/^([A-Za-z0-9_]+)\s*[=:]\s*(.*)$/);
        if (kv) current[kv[1]] = kv[2].trim();
    }
    return { dump: { line: index, endLine: end, sections, text: lines.slice(index + 1, end) }, end };
}

/**
 * Pick out the non-Stats lines worth charting or listing. Returns the index of
 * the last line consumed (multi-line messages consume their continuations).
 */
function scanEventLine(lines, index, found) {
    const line = lines[index];
    const patterns = found.patterns;
    let m;

    if (line.startsWith('toolhead: ')) {
        const values = {};
        for (const pair of line.slice(10).matchAll(patterns.limitPair)) values[pair[1]] = +pair[2];
        // Klipper logs one "key: value" per line; Kalico puts them all on one line
        let next = index + 1;
        for (; next < lines.length && next <= index + 12; next++) {
            const kv = lines[next].match(patterns.continuation);
            if (!kv) break;
            values[kv[1]] = +kv[2];
        }
        found.limits.push({ line: index, values });
        return next - 1;
    }

    if (line.includes(': pressure_advance: ')) {
        m = line.match(patterns.pressureAdvance);
        if (m) {
            const values = { pressure_advance: +m[2] };
            let last = index;
            if (m[3] !== undefined) {
                values.pressure_advance_smooth_time = +m[3];
            } else {
                const kv = (lines[index + 1] || '').match(patterns.smoothTime);
                if (kv) {
                    values.pressure_advance_smooth_time = +kv[1];
                    last = index + 1;
                }
            }
            found.pressureAdvance.push({ line: index, name: m[1], values });
            return last;
        }
    }

    if (line.startsWith('Starting SD card print (position ')) {
        found.sdcard.push({ line: index, kind: 'start', position: parseInt(line.slice(33), 10) });
    } else if (line.startsWith('Finished SD card print')) {
        found.sdcard.push({ line: index, kind: 'finish' });
    } else if (line.startsWith('Exiting SD card print (position ')) {
        found.sdcard.push({ line: index, kind: 'exit', position: parseInt(line.slice(32), 10) });
    } else if (line.startsWith('Heater ') && (m = line.match(/^Heater (\S+) (approaching new target of|within range of) (-?[\d.]+)/))) {
        found.heater.push({ line: index, heater: m[1], kind: m[2] === 'within range of' ? 'in_range' : 'target_set', value: +m[3] });
    } else if (line.startsWith('Timeout with MCU ') && (m = line.match(/^Timeout with MCU '([^']+)' \(eventtime=([\d.]+)\)/))) {
        found.mcu.push({ line: index, mcu: m[1], eventtime: +m[2], text: `Timeout with MCU '${m[1]}'` });
    } else if (line.startsWith('MCU ') && (m = line.match(/^MCU '([^']+)' (disconnected|shutdown): (.*)$/))) {
        // Every MCU reports "Command request" when the host shuts it down; the host shutdown already covers that
        if (m[3] !== 'Command request') found.mcu.push({ line: index, mcu: m[1], text: line.trim() });
    } else if (line.startsWith('Unable to issue reset command on MCU ')) {
        found.mcu.push({ line: index, mcu: (line.match(/'([^']+)'/) || [])[1] || null, text: line.trim() });
    } else if (line === "b'Got EOF when reading from device'") {
        found.mcu.push({ line: index, mcu: null, text: 'Serial device closed (EOF)' });
    } else if (line.startsWith('Resetting prediction variance ') && (m = line.match(/^Resetting prediction variance ([\d.]+): freq=(\d+) diff=(-?\d+) stddev=([\d.]+)/))) {
        found.clockResets.push({ line: index, eventtime: +m[1], freq: +m[2], diff: +m[3], stddev: +m[4] });
    } else if (line.startsWith('Loaded MCU ') && (m = line.match(/^Loaded MCU '([^']+)' (\d+) commands \((.*?) \/ (.*)\)\s*$/))) {
        const mcu = found.mcus[m[1]] = found.mcus[m[1]] || { name: m[1] };
        Object.assign(mcu, { commands: +m[2], version: m[3].trim(), build: m[4].trim(), line: index });
    } else if (line.startsWith('MCU ') && (m = line.match(/^MCU '([^']+)' config: (.*)$/))) {
        const mcu = found.mcus[m[1]] = found.mcus[m[1]] || { name: m[1] };
        const config = {};
        for (const token of m[2].split(' ')) {
            const eq = token.indexOf('=');
            if (eq > 0) config[token.slice(0, eq)] = token.slice(eq + 1);
        }
        mcu.chip = config.MCU || null;
        mcu.clockFreq = config.CLOCK_FREQ ? +config.CLOCK_FREQ : null;
    } else if (line === '===== Config file =====') {
        const { dump, end } = parseConfigDump(lines, index);
        found.configs.push(dump);
        return end;
    } else {
        const software = LOGIC_CONSTANTS.SOFTWARE_LINES.find(([prefix]) => line.startsWith(prefix));
        if (software) found.software[software[1]] = line.slice(software[0].length).trim().replace(/^'(.*)'$/, '$1');
    }
    return index;
}

/**
 * Most log lines carry no timestamp. Place them by line number between the
 * nearest time anchors (Stats lines and printer starts). Inside an idle gap the
 * printer usually woke up because of the line itself (a print or heater
 * start), so it is placed at the end of the gap.
 */
function createLineClock(store, n, sessionStarts) {
    const count = n + sessionStarts.length;
    const order = new Int32Array(count);
    const lineOf = new Float64Array(count), timeOf = new Float64Array(count);
    for (let i = 0; i < n; i++) {
        lineOf[i] = store.line[i];
        timeOf[i] = store.time[i];
    }
    sessionStarts.forEach((start, k) => {
        lineOf[n + k] = start.lineIndex;
        timeOf[n + k] = start.eventTime;
    });
    for (let i = 0; i < count; i++) order[i] = i;
    order.sort((a, b) => lineOf[a] - lineOf[b]);
    const anchorLine = Float64Array.from(order, i => lineOf[i]);
    const anchorTime = Float64Array.from(order, i => timeOf[i]);
    const idleGap = LOGIC_CONSTANTS.IDLE_GAP * 1000;

    const timeAtLine = (line) => {
        let lo = 0, hi = count;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (anchorLine[mid] <= line) lo = mid + 1; else hi = mid;
        }
        const next = lo, prev = lo - 1;
        if (prev < 0) return next < count ? anchorTime[next] : NaN;
        if (next >= count) return anchorTime[prev];
        const t0 = anchorTime[prev], t1 = anchorTime[next];
        if (t1 - t0 >= idleGap || t1 < t0) return Math.max(t0, t1);
        const l0 = anchorLine[prev], l1 = anchorLine[next];
        return l1 > l0 ? t0 + (t1 - t0) * (line - l0) / (l1 - l0) : t0;
    };
    // Lines that carry a klippy eventtime (monotonic seconds) are exact
    const timeAtEventtime = (line, eventtime) => {
        let base = NaN;
        for (const start of sessionStarts) {
            if (start.lineIndex <= line) base = start.baseTimestamp;
        }
        return base === base ? (base + eventtime) * 1000 : timeAtLine(line);
    };
    return { timeAtLine, timeAtEventtime };
}

/**
 * Step series (values that hold until changed) from { time, line, value }
 * points; consecutive repeats are dropped.
 */
function buildStepSeries(pointsByKey) {
    const series = {};
    for (const [key, points] of Object.entries(pointsByKey)) {
        points.sort((a, b) => a.time - b.time || a.line - b.line);
        const kept = [];
        for (const point of points) {
            const last = kept[kept.length - 1];
            if (last && (last.value === point.value || (last.value !== last.value && point.value !== point.value))) continue;
            kept.push(point);
        }
        if (!kept.some(point => point.value === point.value)) continue;
        series[key] = {
            kind: 'step',
            time: Float64Array.from(kept, point => point.time),
            y: Float64Array.from(kept, point => point.value),
            line: Int32Array.from(kept, point => point.line)
        };
    }
    return series;
}

/**
 * Toolhead limits and pressure advance as step series. Every printer start
 * resets them to the config values (unknown ones become gaps), then logged
 * SET_VELOCITY_LIMIT / SET_PRESSURE_ADVANCE changes follow.
 */
function buildSettingSeries(found, clock, sessionStarts) {
    const limitKeys = new Set(['max_velocity', 'max_accel', 'square_corner_velocity', 'minimum_cruise_ratio']);
    for (const entry of found.limits) Object.keys(entry.values).forEach(key => limitKeys.add(key));
    const points = {};
    const add = (key, time, line, value) => (points[key] = points[key] || []).push({ time, line, value });

    // Extruders: any logged PA, plus config extruders with a non-default PA
    const paNames = new Set(found.pressureAdvance.map(entry => entry.name));
    const extruderSections = (sections) => Object.keys(sections)
        .filter(name => /^extruder\d*$/.test(name) || name.startsWith('extruder_stepper '))
        .map(name => [name.split(' ').pop(), sections[name]]);
    for (const dump of found.configs) {
        for (const [name, section] of extruderSections(dump.sections)) {
            if (parseFloat(section.pressure_advance) > 0) paNames.add(name);
        }
    }

    sessionStarts.forEach((start, k) => {
        const nextLine = k + 1 < sessionStarts.length ? sessionStarts[k + 1].lineIndex : Infinity;
        const dump = found.configs.find(c => c.line >= start.lineIndex && c.line < nextLine) ||
            [...found.configs].reverse().find(c => c.line < start.lineIndex);
        const sections = dump ? dump.sections : {};
        const line = dump ? dump.line : start.lineIndex;
        const printer = sections.printer || {};
        for (const key of limitKeys) add(`toolhead:${key}`, start.eventTime, line, parseFloat(printer[key]));
        const extruders = Object.fromEntries(extruderSections(sections));
        for (const name of paNames) {
            const section = extruders[name];
            add(`${name}:pressure_advance`, start.eventTime, line, section ? parseFloat(section.pressure_advance ?? '0') : NaN);
            add(`${name}:pressure_advance_smooth_time`, start.eventTime, line, section ? parseFloat(section.pressure_advance_smooth_time ?? '0.040') : NaN);
        }
    });

    for (const entry of found.limits) {
        const time = clock.timeAtLine(entry.line);
        for (const [key, value] of Object.entries(entry.values)) add(`toolhead:${key}`, time, entry.line, value);
    }
    for (const entry of found.pressureAdvance) {
        const time = clock.timeAtLine(entry.line);
        for (const [key, value] of Object.entries(entry.values)) add(`${entry.name}:${key}`, time, entry.line, value);
    }
    return buildStepSeries(points);
}

/**
 * Heater target/in-range messages and clock resyncs as point series.
 */
function buildPointSeries(found, clock, mcus) {
    const points = {};
    const add = (key, time, line, value, text) => (points[key] = points[key] || []).push({ time, line, value, text });

    for (const entry of found.heater) {
        add(`${entry.heater}:${entry.kind}`, clock.timeAtLine(entry.line), entry.line, entry.value);
    }
    // The resync message doesn't name the MCU; match it by clock frequency
    const clocks = mcus.filter(mcu => mcu.clockFreq);
    for (const entry of found.clockResets) {
        const mcu = clocks.reduce((best, candidate) =>
            !best || Math.abs(candidate.clockFreq - entry.freq) < Math.abs(best.clockFreq - entry.freq) ? candidate : best, null);
        const name = mcu ? mcu.name : 'mcu';
        add(`${name}:clock_reset`, clock.timeAtEventtime(entry.line, entry.eventtime), entry.line,
            entry.diff / entry.freq * 1e6, `stddev ${entry.stddev}`);
    }

    const series = {};
    for (const [key, list] of Object.entries(points)) {
        list.sort((a, b) => a.time - b.time);
        series[key] = {
            kind: 'point',
            time: Float64Array.from(list, point => point.time),
            y: Float64Array.from(list, point => point.value),
            line: Int32Array.from(list, point => point.line),
            text: list.some(point => point.text) ? list.map(point => point.text || '') : null
        };
    }
    return series;
}

/**
 * Group virtual_sdcard messages into print jobs. "Exiting SD card print" is
 * also logged on pause, and a resume logs "Starting" at a non-zero position.
 */
function buildPrints(found, clock, sessionStarts, shutdownEvents, lastTime) {
    const stream = [
        ...found.sdcard,
        ...sessionStarts.map(start => ({ line: start.lineIndex, kind: 'restart', time: start.eventTime })),
        ...shutdownEvents.map(shutdown => ({ line: shutdown.lineIndex, kind: 'shutdown', estop: !!shutdown.estop }))
    ].sort((a, b) => a.line - b.line);

    const prints = [];
    let current = null;
    const close = (outcome, end, endLine) => {
        Object.assign(current, { outcome, end, endLine });
        delete current.pendingExit;
        prints.push(current);
        current = null;
    };
    const closeOpen = (fallbackTime, fallbackLine) => {
        const exit = current.pendingExit;
        const shutdown = current.estop ? 'estop' : 'shutdown';
        if (exit) close(current.shutdown ? shutdown : 'cancelled', exit.time, exit.line);
        else close(current.shutdown ? shutdown : 'interrupted', fallbackTime, fallbackLine);
    };

    for (const event of stream) {
        const time = event.time ?? clock.timeAtLine(event.line);
        if (event.kind === 'restart') {
            if (current) closeOpen(time, event.line);
        } else if (event.kind === 'shutdown') {
            if (current) {
                current.shutdown = true;
                current.estop = current.estop || event.estop;
            }
        } else if (event.kind === 'start') {
            if (current && event.position > 0 && current.pendingExit) {
                current.pauses.push([current.pendingExit.time, time]);
                current.pendingExit = null;
                continue;
            }
            if (current) closeOpen(time, event.line);
            current = { start: time, startLine: event.line, pauses: [], finished: false, shutdown: false, resumed: event.position > 0 };
        } else if (event.kind === 'finish') {
            if (current) current.finished = true;
        } else if (event.kind === 'exit' && current) {
            current.pendingExit = { time, line: event.line, position: event.position };
            current.position = event.position;
            if (current.finished) close('finished', time, event.line);
        }
    }
    if (current) {
        if (current.pendingExit) closeOpen();
        else close('in progress', lastTime, -1);
    }
    prints.forEach((print, k) => {
        print.id = k + 1;
        delete print.finished;
        delete print.shutdown;
        delete print.estop;
    });
    return prints;
}

/**
 * Software/MCU versions and config dump locations for the Log Info tab.
 */
function buildLogInfo(found, sessionStarts) {
    const hostVersion = found.software.version || null;
    const versionPattern = /^v\d+\.\d+\.\d+(-\d+-g[0-9a-f]+)?(-dirty)?$/;
    const mcus = Object.values(found.mcus).map(mcu => {
        // Loaded MCU ... (Kalico v2026.08.00-14-g95698ac7 / gcc ...): take the version token
        const token = (mcu.version || '').split(' ').find(part => versionPattern.test(part)) || null;
        return {
            ...mcu,
            versionToken: token,
            versionMismatch: !!(token && hostVersion && versionPattern.test(hostVersion) && token !== hostVersion)
        };
    });
    const configs = found.configs.map(dump => {
        let session = null;
        sessionStarts.forEach((start, k) => { if (start.lineIndex <= dump.line) session = k; });
        return { line: dump.line, endLine: dump.endLine, session, text: dump.text };
    });
    return { software: found.software, mcus, configs };
}

function parseKlipperLog(logContent) {
    // Logs that passed through Windows tooling can have CRLF line endings; the plain split is faster for the rest
    const lines = logContent.includes('\r') ? logContent.split(/\r?\n/) : logContent.split('\n');
    const result = {
        time: null,
        line: null,
        metrics: {},
        labels: {},
        series: {},
        idlePeriods: [],
        prints: [],
        sessions: [],
        events: [],
        devices: newDeviceSets(),
        info: null,
        meta: { app: null, version: null, tzOffset: null, timeApproximate: false, maxBuffer: null, maxBufferSource: null, hasStats: false },
    };
    const meta = result.meta;

    // Pass 1: session markers, shutdowns and other interesting lines
    const markers = [];
    const shutdownEvents = [];
    const found = newLineEvents();
    let awaitingStats = [];
    let statsCount = 0;
    for (let index = 0, len = lines.length; index < len; index++) {
        const line = lines[index];
        if (line.startsWith('Stats ')) {
            statsCount++;
            if (awaitingStats.length) {
                for (const marker of awaitingStats) marker.firstStatsLine = index;
                awaitingStats = [];
            }
            continue;
        }

        if (line.startsWith('Start printer at ')) {
            const m = line.match(/^Start printer at (.*?) \((\d+\.?\d*)\s+(\d+\.?\d*)\)/);
            if (m) {
                const marker = { type: 'start', lineIndex: index, asctime: m[1], unix: parseFloat(m[2]), uptime: parseFloat(m[3]), firstStatsLine: -1 };
                markers.push(marker);
                awaitingStats.push(marker);
            }
            continue;
        }

        if (line.startsWith('=============== Log rollover at ')) {
            const m = line.match(/^=+ Log rollover at (.*?) =+/);
            if (m) {
                const marker = { type: 'rollover', lineIndex: index, asctime: m[1], firstStatsLine: -1 };
                markers.push(marker);
                awaitingStats.push(marker);
            }
            continue;
        }

        if (line.startsWith('Transition to shutdown state: ')) {
            const reason = line.slice(30).trim();
            shutdownEvents.push({ lineIndex: index, reason, estop: describeEstop(reason) });
            continue;
        }

        if (index > 0 && line.includes('Once the underlying issue is corrected, use the')) {
            const reason = lines[index - 1].trim();
            if (reason && !reason.includes("FIRMWARE_RESTART")) {
                shutdownEvents.push({ lineIndex: index, reason, estop: describeEstop(reason) });
            }
            continue;
        }

        index = scanEventLine(lines, index, found);
    }
    meta.app = found.software.app || null;
    meta.version = found.software.version || null;

    // asctime strings are printer local time. "Start printer at" carries both
    // the local time and the unix time, which gives the printer's UTC offset.
    const firstStart = markers.find(m => m.type === 'start');
    if (firstStart) {
        const localAsUtc = parseAsctime(firstStart.asctime, 0);
        if (!isNaN(localAsUtc)) meta.tzOffset = Math.round((localAsUtc - firstStart.unix) / 900) * 900;
    }

    // Stats uptime is system monotonic time, so "unix - uptime" is a constant
    // base for everything logged by one klippy process.
    const sessionStarts = [];
    for (let k = 0; k < markers.length; k++) {
        const marker = markers[k];
        if (marker.type === 'start') {
            sessionStarts.push({
                lineIndex: marker.lineIndex,
                baseTimestamp: marker.unix - marker.uptime,
                eventTime: marker.unix * 1000,
                eventText: `Printer Start<br>${marker.asctime}`
            });
            continue;
        }
        // A rollover right before "Start printer" (--rotate-log-at-restart) is
        // part of that start; one after a start continues the same process.
        const next = markers[k + 1];
        if (marker.firstStatsLine < 0 || (next && next.lineIndex < marker.firstStatsLine)) continue;
        if (sessionStarts.length) continue;
        const rolloverTs = parseAsctime(marker.asctime, meta.tzOffset);
        if (isNaN(rolloverTs)) continue;
        if (meta.tzOffset === null) meta.timeApproximate = true;
        const nextUptime = parseFloat(lines[marker.firstStatsLine].slice(6));
        sessionStarts.push({
            lineIndex: marker.lineIndex,
            baseTimestamp: rolloverTs - nextUptime,
            eventTime: rolloverTs * 1000,
            eventText: `Log Rollover<br>${marker.asctime}`
        });
    }

    if (sessionStarts.length === 0) throw new Error("No valid session start ('Start printer' or 'Log rollover') found in the log file.");

    const store = createStore(statsCount);
    const newSession = (props) => ({ ...props, devices: newDeviceSets(), seenKeys: new Set() });

    for (let i = 0, len = sessionStarts.length; i < len; i++) {
        const startEvent = sessionStarts[i];
        const nextStartEvent = (i + 1 < len) ? sessionStarts[i + 1] : null;
        const firstShutdown = shutdownEvents.find(se => se.lineIndex > startEvent.lineIndex && (!nextStartEvent || se.lineIndex < nextStartEvent.lineIndex));
        const sessionEndLine = Math.min(nextStartEvent ? nextStartEvent.lineIndex : lines.length, firstShutdown ? firstShutdown.lineIndex : lines.length);

        const session = newSession({
            id: i,
            type: 'explicit',
            startLine: startEvent.lineIndex,
            endLine: sessionEndLine,
            baseTimestamp: startEvent.baseTimestamp,
            startTime: startEvent.eventTime,
            events: [{ time: startEvent.eventTime, type: 'start', line: startEvent.lineIndex, text: startEvent.eventText }]
        });

        const lastTime = parseSessionStats(store, lines, session, result.sessions.length);

        if (firstShutdown) {
            session.shutdownReason = firstShutdown.reason;
            session.estop = firstShutdown.estop;
            session.endTime = lastTime ?? session.startTime;
            session.events.push(firstShutdown.estop
                ? { time: session.endTime, type: 'estop', line: firstShutdown.lineIndex, text: `Emergency stop:<br>${firstShutdown.estop}` }
                : { time: session.endTime, type: 'shutdown', line: firstShutdown.lineIndex, text: `Shutdown:<br>${firstShutdown.reason}` });
        } else {
            session.endTime = lastTime ?? (nextStartEvent ? nextStartEvent.eventTime : null);
        }

        result.sessions.push(session);

        // Stats keep coming from the same process after a shutdown
        if (firstShutdown) {
            const implicitSession = newSession({
                id: i + 0.5, type: 'implicit',
                startLine: firstShutdown.lineIndex, endLine: nextStartEvent ? nextStartEvent.lineIndex : lines.length,
                baseTimestamp: session.baseTimestamp, startTime: session.endTime, endTime: null,
                events: [{ time: session.endTime, type: 'implicit', line: firstShutdown.lineIndex, text: `Implicit Session Start<br>(Post-Shutdown)` }]
            });
            const firstSample = store.n;
            const lastImplicitTime = parseSessionStats(store, lines, implicitSession, result.sessions.length);
            if (implicitSession.dataPointCount > 0) {
                implicitSession.endTime = lastImplicitTime;
                result.sessions.push(implicitSession);
            } else {
                store.n = firstSample;
            }
        }
    }

    const n = store.n;
    sortStore(store, n);
    meta.hasStats = n > 0;

    // Sample index range of each session in the sorted columns
    for (const session of result.sessions) {
        session.sampleStart = n;
        session.sampleEnd = 0;
    }
    for (let i = 0; i < n; i++) {
        const session = result.sessions[store.session[i]];
        if (i < session.sampleStart) session.sampleStart = i;
        session.sampleEnd = i + 1;
    }

    for (const session of result.sessions) {
        for (const deviceType in session.devices) {
            for (const deviceName of session.devices[deviceType]) {
                result.devices[deviceType].add(deviceName);
            }
        }
    }
    for (const heater of result.devices.heaters) result.devices.temp_sensors.delete(heater);

    const maxBuffer = detectMaxBuffer(store.metrics.get('buffer_time'), n, meta.app);
    meta.maxBuffer = maxBuffer.value;
    meta.maxBufferSource = maxBuffer.source;

    computeDerivedMetrics(store, n, result);
    result.idlePeriods = findIdlePeriods(store.time, n);

    // Everything else logged between the Stats lines
    const clock = createLineClock(store, n, sessionStarts);
    result.info = buildLogInfo(found, sessionStarts);
    result.series = {
        ...buildSettingSeries(found, clock, sessionStarts),
        ...buildPointSeries(found, clock, result.info.mcus)
    };
    const lastTime = n ? store.time[n - 1] : sessionStarts[sessionStarts.length - 1].eventTime;
    result.prints = buildPrints(found, clock, sessionStarts, shutdownEvents, lastTime);
    const mcuEvents = found.mcu.map(entry => ({
        time: entry.eventtime !== undefined ? clock.timeAtEventtime(entry.line, entry.eventtime) : clock.timeAtLine(entry.line),
        type: 'mcu',
        line: entry.line,
        text: entry.text
    }));

    // Trim to the samples actually used (lines without sysload are skipped)
    const trim = (arr) => arr.length === n ? arr : arr.slice(0, n);
    result.time = trim(store.time);
    result.line = trim(store.line);
    for (const [name, col] of store.metrics) result.metrics[name] = trim(col);

    for (const session of result.sessions) {
        delete session.seenKeys;
        if (session.dataPointCount === 0) session.sampleStart = session.sampleEnd = 0;

        let name;
        if (session.type === 'implicit') {
            name = `Session ${session.id} (Implicit)`;
        } else {
            name = `Session ${session.id} (Explicit)`;
            if (session.estop) {
                name += ` - Emergency stop (${session.estop})`;
            } else if (session.shutdownReason) {
                name += ` - Shutdown: ${session.shutdownReason.substring(0, 20)}...`;
            }
        }
        name += ` (${session.dataPointCount} data points)`;
        session.name = name;

        for (const key in session.devices) {
            session.devices[key] = Array.from(session.devices[key]);
        }
    }

    result.events = [...result.sessions.flatMap(s => s.events), ...mcuEvents].sort((a, b) => a.time - b.time);

    for (const key in result.devices) {
        result.devices[key] = Array.from(result.devices[key]);
    }

    result.logLines = lines;
    return result;
}

/**
 * ArrayBuffers of a parse result, for a zero-copy postMessage transfer.
 */
function getTransferables(result) {
    const seriesBuffers = Object.values(result.series).flatMap(s => [s.time.buffer, s.y.buffer, s.line.buffer]);
    return [result.time.buffer, result.line.buffer, ...Object.values(result.metrics).map(col => col.buffer), ...seriesBuffers];
}

// Functions the web worker needs; App.js injects their source into the worker
const PARSER_FUNCTIONS = [
    parseAsctime, describeEstop, newDeviceSets, createStore, getColumn, resolveKey, registerDevice, parseStatsLine,
    parseSessionStats, sortStore, detectMaxBuffer, findPrintResets, computeDerivedMetrics, findIdlePeriods,
    newLineEvents, parseConfigDump, scanEventLine, createLineClock, buildStepSeries, buildSettingSeries,
    buildPointSeries, buildPrints, buildLogInfo, parseKlipperLog, getTransferables
];
