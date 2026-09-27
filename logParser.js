// ======================================================================
//  LOGIC: Klipper Log Parsing
// ======================================================================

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
    // Stats are only logged while the printer is active; traces are broken across longer gaps
    MAX_SAMPLE_GAP: 10.0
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
 * Parse one "Stats <uptime>: ..." line into a flat sample keyed by metric name.
 */
function parseStatsLine(line, lineIndex, session, globalKeys) {
    const colon = line.indexOf(':', 6);
    const uptime = parseFloat(line.slice(6, colon));
    if (colon < 0 || isNaN(uptime)) return null;

    const sample = { '#sampletime': new Date((session.baseTimestamp + uptime) * 1000), '#line': lineIndex, session_id: session.id };
    const devices = session.devices;
    let prefix = '';
    for (const p of line.slice(colon + 1).split(' ')) {
        if (!p) continue;
        const eq = p.indexOf('=');
        if (eq < 0) {
            prefix = p.endsWith(':') ? p.slice(0, -1) : p;
            continue;
        }
        const key = p.slice(0, eq);
        const valueStr = p.slice(eq + 1);
        const value = key === 'bus_state' ? (LOGIC_CONSTANTS.BUS_STATES[valueStr] ?? NaN) : parseFloat(valueStr);
        if (!prefix || globalKeys.has(key)) {
            sample[key] = value;
            continue;
        }
        if (key === 'temp' || key === 'target' || key === 'pwm') {
            if (valueStr.includes('/')) continue;
            // Heaters report target/pwm, plain sensors only temp
            if (key === 'temp') devices.temp_sensors.add(prefix);
            else devices.heaters.add(prefix);
        }
        if (key === 'mcu_awake') devices.mcu.add(prefix);
        if (prefix.startsWith('canstat')) devices.can.add(prefix);
        sample[`${prefix}:${key}`] = value;
    }
    return sample.sysload !== undefined ? sample : null;
}

function parseSessionStats(lines, session, globalKeys) {
    let lastTime = null;
    for (let j = session.startLine; j < session.endLine; j++) {
        const line = lines[j];
        if (!line.startsWith('Stats ')) continue;
        const sample = parseStatsLine(line, j, session, globalKeys);
        if (!sample) continue;
        session.rawMetrics.push(sample);
        lastTime = sample['#sampletime'];
    }
    for (const heater of session.devices.heaters) session.devices.temp_sensors.delete(heater);
    return lastTime;
}

/**
 * Host buffer percentage depends on the toolhead's BUFFER_TIME_HIGH, which
 * differs between Kalico and current Klipper.
 */
function detectMaxBuffer(samples, app) {
    if (app && /kalico/i.test(app)) return { value: LOGIC_CONSTANTS.MAXBUFFER_KALICO, source: 'Kalico' };
    const buffered = [];
    for (const d of samples) if (d.buffer_time > 0) buffered.push(d.buffer_time);
    if (buffered.length < 30) return { value: LOGIC_CONSTANTS.MAXBUFFER_KLIPPER, source: 'default' };
    buffered.sort((a, b) => a - b);
    const median = buffered[buffered.length >> 1];
    const value = median > 1.6 ? LOGIC_CONSTANTS.MAXBUFFER_KALICO : LOGIC_CONSTANTS.MAXBUFFER_KLIPPER;
    return { value, source: 'inferred' };
}

/**
 * Insert a NaN point wherever consecutive samples are further apart than
 * maxGapMs so Plotly doesn't draw lines across idle periods.
 */
function insertGaps(metric, maxGapMs) {
    const { x, y, lines } = metric;
    const nx = [], ny = [], nl = [];
    for (let i = 0; i < x.length; i++) {
        if (i > 0 && x[i] - x[i - 1] > maxGapMs) {
            nx.push(new Date((x[i - 1].getTime() + x[i].getTime()) / 2));
            ny.push(NaN);
            nl.push(lines[i - 1]);
        }
        nx.push(x[i]);
        ny.push(y[i]);
        nl.push(lines[i]);
    }
    if (nx.length !== x.length) {
        metric.x = nx;
        metric.y = ny;
        metric.lines = nl;
    }
}

function findPrintResets(data) {
    let runoff_samples = {};
    let last_runoff_start = 0, last_buffer_time = 0, last_sampletime = 0;
    let last_print_stall = 0;

    for (let i = data.length - 1; i >= 0; i--) {
        const d = data[i];
        const sampletime = d['#sampletime'].getTime() / 1000;
        const buffer_time = d.buffer_time || 0;

        if (last_runoff_start && (last_sampletime - sampletime < 5) && buffer_time > last_buffer_time) {
            runoff_samples[last_runoff_start][1].push(sampletime);
        } else if (buffer_time < 1.0) {
            last_runoff_start = sampletime;
            runoff_samples[last_runoff_start] = [false, [sampletime]];
        } else {
            last_runoff_start = 0;
        }
        last_buffer_time = buffer_time;
        last_sampletime = sampletime;

        const print_stall = d.print_stall || 0;
        if (print_stall < last_print_stall) {
            if (last_runoff_start && runoff_samples[last_runoff_start]) {
                runoff_samples[last_runoff_start][0] = true;
            }
        }
        last_print_stall = print_stall;
    }

    const sample_resets = new Set();
    for (const value of Object.values(runoff_samples)) {
        const stall = value[0];
        const samples = value[1];
        if (!stall) {
            for (const sampletime of samples) {
                sample_resets.add(sampletime * 1000);
            }
        }
    }
    return sample_resets;
}

function parseKlipperLog(logContent) {
    const lines = logContent.split('\n');
    const globalKeys = new Set(LOGIC_CONSTANTS.GLOBAL_KEYS);
    const result = {
        sessions: [],
        metrics: {},
        events: [],
        devices: newDeviceSets(),
        meta: { app: null, version: null, tzOffset: null, timeApproximate: false, maxBuffer: null, maxBufferSource: null, hasStats: false },
    };
    const meta = result.meta;

    // Pass 1: session markers, shutdowns and version info
    const markers = [];
    const shutdownEvents = [];
    let awaitingStats = [];
    for (let index = 0, len = lines.length; index < len; index++) {
        const line = lines[index];
        if (line.startsWith('Stats ')) {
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
                eventTime: new Date(marker.unix * 1000),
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
            eventTime: new Date(rolloverTs * 1000),
            eventText: `Log Rollover<br>${marker.asctime}`
        });
    }

    if (sessionStarts.length === 0) throw new Error("No valid session start ('Start printer' or 'Log rollover') found in the log file.");

    for (let i = 0, len = sessionStarts.length; i < len; i++) {
        const startEvent = sessionStarts[i];
        const nextStartEvent = (i + 1 < len) ? sessionStarts[i + 1] : null;
        const firstShutdown = shutdownEvents.find(se => se.lineIndex > startEvent.lineIndex && (!nextStartEvent || se.lineIndex < nextStartEvent.lineIndex));
        const sessionEndLine = Math.min(nextStartEvent ? nextStartEvent.lineIndex : lines.length, firstShutdown ? firstShutdown.lineIndex : lines.length);

        const session = {
            id: i,
            type: 'explicit',
            startLine: startEvent.lineIndex,
            endLine: sessionEndLine,
            baseTimestamp: startEvent.baseTimestamp,
            startTime: startEvent.eventTime,
            rawMetrics: [],
            events: [{ time: startEvent.eventTime, text: startEvent.eventText }],
            devices: newDeviceSets()
        };

        const lastAbsoluteTime = parseSessionStats(lines, session, globalKeys);

        if (firstShutdown) {
            session.shutdownReason = firstShutdown.reason;
            session.endTime = lastAbsoluteTime || session.startTime;
            session.events.push({ time: session.endTime, text: `Shutdown:<br>${firstShutdown.reason}` });
        } else {
            session.endTime = lastAbsoluteTime || (nextStartEvent ? nextStartEvent.eventTime : null);
        }

        result.sessions.push(session);

        // Stats keep coming from the same process after a shutdown
        if (firstShutdown) {
            const implicitSession = {
                id: i + 0.5, type: 'implicit',
                startLine: firstShutdown.lineIndex, endLine: nextStartEvent ? nextStartEvent.lineIndex : lines.length,
                baseTimestamp: session.baseTimestamp, startTime: session.endTime, endTime: null, rawMetrics: [],
                events: [{ time: session.endTime, text: `Implicit Session Start<br>(Post-Shutdown)` }],
                devices: newDeviceSets()
            };
            const lastImplicitTime = parseSessionStats(lines, implicitSession, globalKeys);
            if (implicitSession.rawMetrics.length > 0) {
                implicitSession.endTime = lastImplicitTime;
                result.sessions.push(implicitSession);
            }
        }
    }

    for (const session of result.sessions) {
        for (const deviceType in session.devices) {
            for (const deviceName of session.devices[deviceType]) {
                result.devices[deviceType].add(deviceName);
            }
        }
    }
    for (const heater of result.devices.heaters) result.devices.temp_sensors.delete(heater);

    const allRawMetrics = result.sessions.flatMap(s => s.rawMetrics);
    allRawMetrics.sort((a, b) => a['#sampletime'] - b['#sampletime']);
    meta.hasStats = allRawMetrics.length > 0;

    const maxBuffer = detectMaxBuffer(allRawMetrics, meta.app);
    meta.maxBuffer = maxBuffer.value;
    meta.maxBufferSource = maxBuffer.source;

    const sampleResets = findPrintResets(allRawMetrics);
    let lastValues = {};

    for (const d of allRawMetrics) {
        const time = d['#sampletime'];
        const lineNum = d['#line'];
        for (const key in d) {
            if (key === '#sampletime' || key === '#line' || key === 'session_id') continue;
            if (!result.metrics[key]) result.metrics[key] = { x: [], y: [], lines: [] };
            result.metrics[key].x.push(time);
            result.metrics[key].y.push(d[key]);
            result.metrics[key].lines.push(lineNum);
        }
        const cputime = d.cputime;
        const lastCpu = lastValues['host_cpu'] || {time: 0, val: 0};
        const timedelta = (time.getTime() - lastCpu.time) / 1000;
        if (cputime !== undefined && timedelta > 0) {
            const cpudelta = Math.max(0, Math.min(1.5, (cputime - lastCpu.val) / timedelta));
            const key = 'host:process_time';
            if (!result.metrics[key]) result.metrics[key] = { x: [], y: [], lines: [] };
            result.metrics[key].x.push(time);
            result.metrics[key].y.push(cpudelta * 100);
            result.metrics[key].lines.push(lineNum);
        }
        if (cputime !== undefined) lastValues['host_cpu'] = {time: time.getTime(), val: cputime};

        const bufferTime = d.buffer_time;
        let hostBufferValue = 0;
        if (bufferTime !== undefined) {
            hostBufferValue = (bufferTime >= meta.maxBuffer || sampleResets.has(time.getTime()))
                ? 0
                : 100 * (meta.maxBuffer - bufferTime) / meta.maxBuffer;
        }
        const hbKey = 'host:buffer';
        if (!result.metrics[hbKey]) result.metrics[hbKey] = { x: [], y: [], lines: [] };
        result.metrics[hbKey].x.push(time);
        result.metrics[hbKey].y.push(hostBufferValue);
        result.metrics[hbKey].lines.push(lineNum);

        for (const mcu of result.devices.mcu) {
            const prefix = `${mcu}:`;
            const lastMcu = lastValues[mcu] || {time: 0, bw: 0};
            const mcuTimedelta = (time.getTime() - lastMcu.time) / 1000;
            if (mcuTimedelta > 0) {
                const bw = (d[prefix + 'bytes_write'] || 0) + (d[prefix + 'bytes_retransmit'] || 0);
                if (bw >= lastMcu.bw) {
                    const bwKey = prefix + 'bandwidth';
                    const bwDelta = 100 * (bw - lastMcu.bw) / (LOGIC_CONSTANTS.MAXBANDWIDTH * mcuTimedelta);
                    if (!result.metrics[bwKey]) result.metrics[bwKey] = { x: [], y: [], lines: [] };
                    result.metrics[bwKey].x.push(time);
                    result.metrics[bwKey].y.push(bwDelta);
                    result.metrics[bwKey].lines.push(lineNum);
                }
                lastValues[mcu] = { ...lastMcu, bw: bw };

                const load = (d[prefix + 'mcu_task_avg'] || 0) + 3 * (d[prefix + 'mcu_task_stddev'] || 0);
                const loadKey = prefix + 'load';
                const loadPerc = 100 * load / LOGIC_CONSTANTS.TASK_MAX;
                if (!result.metrics[loadKey]) result.metrics[loadKey] = { x: [], y: [], lines: [] };
                result.metrics[loadKey].x.push(time);
                result.metrics[loadKey].y.push(loadPerc);
                result.metrics[loadKey].lines.push(lineNum);
            }
            if (mcuTimedelta > 0) lastValues[mcu] = { ...lastValues[mcu], time: time.getTime() };
        }
    }

    const freqKeys = Object.keys(result.metrics).filter(k => (k.endsWith(':freq') || k.endsWith(':adj')) && !k.startsWith('host:'));
    for (const key of freqKeys) {
        // Like graphstats.py, ignore the 0/1 placeholders reported before clock sync
        const source = result.metrics[key];
        const x = [], values = [], lines = [];
        for (let i = 0; i < source.y.length; i++) {
            const v = source.y[i];
            if (v === 0 || v === 1 || isNaN(v)) continue;
            x.push(source.x[i]);
            values.push(v);
            lines.push(source.lines[i]);
        }
        if (values.length === 0) continue;
        const avg = values.reduce((a, b) => a + b, 0) / values.length;
        const mhz = Math.round(avg / 1000000);
        if (mhz === 0) continue;
        const hz = mhz * 1000000;
        result.metrics[`${key}_deviation`] = {
            x,
            y: values.map(v => (v - hz) / mhz),
            lines,
            label: `${key} (${mhz}Mhz)`
        };
    }

    for (const key in result.metrics) insertGaps(result.metrics[key], LOGIC_CONSTANTS.MAX_SAMPLE_GAP * 1000);

    for (const session of result.sessions) {
        session.dataPointCount = session.rawMetrics.length;
        // Samples now live in result.metrics; don't ship them to the UI twice
        delete session.rawMetrics;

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

// Functions the web worker needs; App.js injects their source into the worker
const PARSER_FUNCTIONS = [parseAsctime, newDeviceSets, parseStatsLine, parseSessionStats, detectMaxBuffer, insertGaps, findPrintResets, parseKlipperLog];
