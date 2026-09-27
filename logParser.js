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
    IDLE_GAP: 60.0
};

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

function parseKlipperLog(logContent) {
    const lines = logContent.split('\n');
    const result = {
        time: null,
        line: null,
        metrics: {},
        labels: {},
        idlePeriods: [],
        sessions: [],
        events: [],
        devices: newDeviceSets(),
        meta: { app: null, version: null, tzOffset: null, timeApproximate: false, maxBuffer: null, maxBufferSource: null, hasStats: false },
    };
    const meta = result.meta;

    // Pass 1: session markers, shutdowns and version info
    const markers = [];
    const shutdownEvents = [];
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
            shutdownEvents.push({ lineIndex: index, reason: line.slice(30).trim() });
            continue;
        }

        if (line.startsWith('App Name: ')) {
            meta.app = line.slice(10).trim();
            continue;
        }

        if (line.startsWith('Git version: ')) {
            meta.version = line.slice(13).trim().replace(/^'|'$/g, '');
            continue;
        }

        if (index > 0 && line.includes('Once the underlying issue is corrected, use the')) {
            const reason = lines[index - 1].trim();
            if (reason && !reason.includes("FIRMWARE_RESTART")) {
                shutdownEvents.push({ lineIndex: index, reason });
            }
        }
    }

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
            events: [{ time: startEvent.eventTime, text: startEvent.eventText }]
        });

        const lastTime = parseSessionStats(store, lines, session, result.sessions.length);

        if (firstShutdown) {
            session.shutdownReason = firstShutdown.reason;
            session.endTime = lastTime ?? session.startTime;
            session.events.push({ time: session.endTime, text: `Shutdown:<br>${firstShutdown.reason}` });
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
                events: [{ time: session.endTime, text: `Implicit Session Start<br>(Post-Shutdown)` }]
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
            if (session.shutdownReason) {
                name += ` - Shutdown: ${session.shutdownReason.substring(0, 20)}...`;
            }
        }
        name += ` (${session.dataPointCount} data points)`;
        session.name = name;

        for (const key in session.devices) {
            session.devices[key] = Array.from(session.devices[key]);
        }
    }

    result.events = result.sessions.flatMap(s => s.events).sort((a, b) => a.time - b.time);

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
    return [result.time.buffer, result.line.buffer, ...Object.values(result.metrics).map(col => col.buffer)];
}

// Functions the web worker needs; App.js injects their source into the worker
const PARSER_FUNCTIONS = [
    parseAsctime, newDeviceSets, createStore, getColumn, resolveKey, registerDevice, parseStatsLine,
    parseSessionStats, sortStore, detectMaxBuffer, findPrintResets, computeDerivedMetrics, findIdlePeriods, parseKlipperLog, getTransferables
];
