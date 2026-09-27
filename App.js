// ======================================================================
//  UI & APP LOGIC: React Application
// ======================================================================

const { useState, useEffect, useRef, useMemo, useCallback } = React;

/**
 * Creates a self-contained Web Worker that reads and parses the log file and
 * serves line chunks for the log explorer.
 */
function createWorkerBlobURL() {
    const workerLogicString = `
        // The raw log stays in the worker; parsed columns are transferred out
        let logLines = [];

        // Bring in parsing logic
        const LOGIC_CONSTANTS = ${JSON.stringify(LOGIC_CONSTANTS)};
        ${PARSER_FUNCTIONS.map(fn => fn.toString()).join('\n')}

        // Handle messages from the main thread
        self.onmessage = async (event) => {
            const { type, data } = event.data;

            switch (type) {
                case 'parse':
                    try {
                        const logContent = await data.file.text();
                        const result = parseKlipperLog(logContent);
                        logLines = result.logLines;
                        delete result.logLines;
                        self.postMessage({ status: 'success', type: 'parseResult', data: result }, getTransferables(result));
                    } catch (error) {
                        self.postMessage({ status: 'error', message: error.message });
                    }
                    break;

                case 'fetch_lines':
                    try {
                        const { line, context, end: rangeEnd } = data;
                        const start = rangeEnd !== undefined ? line : Math.max(0, line - context);
                        const end = Math.min(logLines.length, rangeEnd !== undefined ? Math.min(rangeEnd + 1, line + 5000) : line + context + 1);
                        const slice = logLines.slice(start, end);

                        self.postMessage({
                            status: 'success',
                            type: 'logChunk',
                            data: {
                                lines: slice,
                                highlight: line,
                                offset: start
                            }
                        });
                    } catch (error) {
                        self.postMessage({ status: 'error', message: 'Failed to fetch log lines.' });
                    }
                    break;
            }
        };
    `;
    const blob = new Blob([workerLogicString], { type: 'application/javascript' });
    return URL.createObjectURL(blob);
}

/**
 * Helper function to merge chart definitions
 */
function deepMerge(target, source) {
    const output = {...target};
    for (const key in source) {
        if (source.hasOwnProperty(key)) {
            if (isObject(target[key]) && isObject(source[key])) {
                output[key] = deepMerge(target[key], source[key]);
            } else {
                output[key] = source[key];
            }
        }
    }
    return output;
};
function isObject(item) { return item && typeof item === 'object' && !Array.isArray(item); };
function normalizeAxis(axis) {
    if (!axis) return null;
    if (typeof axis.title === 'string') return { ...axis, title: { text: axis.title } };
    return axis;
};

/**
 * Plotly can't resolve CSS variables, so the theme colors from style.css are mirrored here.
 */
const PLOT_COLORS = {
    light: { text: '#212121', grid: 'rgba(0, 0, 0, 0.1)', zeroline: 'rgba(0, 0, 0, 0.25)', primary: '#0288d1' },
    dark: { text: '#f5f5f5', grid: 'rgba(255, 255, 255, 0.3)', zeroline: 'rgba(255, 255, 255, 0.45)', primary: '#4fc3f7' }
};

const PLOT_CONFIG = { responsive: true, displayModeBar: true, displaylogo: false, doubleClick: false, modeBarButtonsToRemove: ['lasso2d', 'select2d'] };

/**
 * Plotly chart basic settings.
 */
function getBaseLayout(theme) {
    const colors = PLOT_COLORS[theme] || PLOT_COLORS.light;
    return {
        title: { text: '', font: { color: colors.text, size: 16 }, x: 0.05, xanchor: 'left' },
        paper_bgcolor: 'rgba(0,0,0,0)',
        plot_bgcolor: 'rgba(0,0,0,0)',
        font: { color: colors.text, size: 12 },
        legend: { orientation: 'h', x: 0.01, y: -0.2, xanchor: 'left', yanchor: 'top', font: { size: 12 } },
        xaxis: { title: { text: 'Time', font: { size: 14 }, standoff: 15 }, gridcolor: colors.grid, type: 'date', zerolinecolor: colors.zeroline, gridwidth: 0.5, griddash: 'dot', tickfont: { size: 12 }, titlefont: { size: 14 } },
        yaxis: { title: { text: '', font: { size: 14 }, standoff: 10 }, gridcolor: colors.grid, zerolinecolor: colors.zeroline, gridwidth: 0.5, griddash: 'dot', tickfont: { size: 12 }, titlefont: { size: 14 }, tickformat: ',.2r', automargin: true },
        yaxis2: { title: { text: '', font: { size: 14 }, standoff: 10 }, overlaying: 'y', side: 'right', tickfont: { size: 12 }, titlefont: { size: 14 }, showgrid: false, tickmode: 'sync', tickformat: ',.2r', automargin: true },
        margin: { t: 50, b: 80, l: 70, r: 70 },
        hovermode: 'x unified',
        hoverlabel: { bgcolor: theme === 'dark' ? 'rgba(40, 40, 40, 0.95)' : 'rgba(255, 255, 255, 0.95)', bordercolor: colors.primary, font: { color: theme === 'dark' ? '#ffffff' : '#212121', size: 12 } }
    };
}

// ======================================================================
//  Time axis helpers
// ======================================================================

/**
 * Samples are unix ms, which Plotly displays in the browser's timezone. It
 * reports date axis ranges as "YYYY-MM-DD HH:MM:SS.ffff" local time strings.
 */
function parsePlotlyDate(value) {
    if (typeof value === 'number') return value;
    let s = String(value).trim().replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
    // Date-only strings would otherwise parse as UTC
    if (s.length === 10) s += 'T00:00';
    return Date.parse(s);
}

function lowerBound(arr, value, lo = 0, hi = arr.length) {
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid] < value) lo = mid + 1; else hi = mid;
    }
    return lo;
}

function upperBound(arr, value, lo = 0, hi = arr.length) {
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid] <= value) lo = mid + 1; else hi = mid;
    }
    return lo;
}

/**
 * Reduce samples [i0, i1) to at most a min and a max per time bucket, which
 * keeps spikes visible. NaN samples are skipped and a NaN point is inserted
 * wherever consecutive samples are at least maxGapMs apart, so lines break
 * across idle periods.
 */
function downsample(time, y, lines, i0, i1, bucketMs, maxGapMs) {
    const xs = [], ys = [], ls = [];
    let bucket = NaN, minI = -1, maxI = -1, lastTime = NaN;
    const push = (i) => { xs.push(time[i]); ys.push(y[i]); ls.push(lines[i]); };
    const pushGap = (t) => {
        if (ys.length && ys[ys.length - 1] === ys[ys.length - 1]) { xs.push(t); ys.push(NaN); ls.push(-1); }
    };
    const flush = () => {
        if (minI < 0) return;
        const first = Math.min(minI, maxI), second = Math.max(minI, maxI);
        push(first);
        if (second !== first) push(second);
        minI = maxI = -1;
    };
    for (let i = i0; i < i1; i++) {
        const v = y[i];
        if (v !== v) continue;
        const t = time[i];
        if (t - lastTime >= maxGapMs) {
            flush();
            pushGap((lastTime + t) / 2);
        }
        const b = Math.floor(t / bucketMs);
        if (b !== bucket) {
            flush();
            bucket = b;
        }
        if (minI < 0) {
            minI = maxI = i;
        } else {
            if (v < y[minI]) minI = i;
            if (v > y[maxI]) maxI = i;
        }
        lastTime = t;
    }
    flush();
    return { x: xs, y: ys, lines: ls };
}

/**
 * Sample a step series (value holds until the next point) once per time
 * bucket over [from, to]: the value in effect at the bucket start, plus the
 * min/max of any changes inside the bucket. Hover then always finds a nearby
 * point showing the value actually in effect, not the next change.
 */
function sampleSteps(time, y, lines, from, to, bucketMs) {
    const xs = [], ys = [], ls = [];
    const push = (t, i) => { xs.push(t); ys.push(y[i]); ls.push(lines[i]); };
    let i = lowerBound(time, from) - 1;
    if (i < 0) {
        // Nothing is known before the first value
        i = 0;
        from = Math.max(from, time[0]);
    }
    if (!time.length || from > to) return { x: xs, y: ys, lines: ls };
    for (let bucketStart = Math.floor(from / bucketMs) * bucketMs; bucketStart <= to; bucketStart += bucketMs) {
        push(Math.max(bucketStart, from), i);
        const bucketEnd = Math.min(bucketStart + bucketMs, to);
        let minI = -1, maxI = -1;
        while (i + 1 < time.length && time[i + 1] < bucketEnd) {
            i++;
            if (y[i] !== y[i]) continue;
            if (minI < 0 || y[i] < y[minI]) minI = i;
            if (maxI < 0 || y[i] > y[maxI]) maxI = i;
        }
        for (const k of [...new Set([minI, maxI, i])].filter(k => k >= 0 && time[k] >= bucketStart).sort((a, b) => a - b)) {
            push(time[k], k);
        }
    }
    push(to, i);
    return { x: xs, y: ys, lines: ls };
}

/**
 * Hover text for one trace. Plotly's default unified-hover label shows
 * "(time, value)" whenever a trace's nearest point isn't exactly at the
 * header time, which downsampled traces almost never are.
 */
function hoverTemplate(format, hasText) {
    return `%{y:${format}}${hasText ? ' (%{text})' : ''}`;
}

/**
 * Build Plotly traces for the visible window (plus half a window either side
 * so panning doesn't expose empty edges). Series without their own `time` are
 * Stats columns aligned to data.time; step and point series carry their own.
 */
function buildTraces(series, data, view, range, widthPx) {
    const [lo, hi] = range;
    const margin = (hi - lo) / 2;
    const [start, end] = view.timeRange;
    const bucketMs = Math.max(1, (hi - lo) / Math.max(200, widthPx));
    const idleGapMs = LOGIC_CONSTANTS.IDLE_GAP * 1000;
    const { bounds } = view;
    const s0 = Math.max(bounds[0], lowerBound(data.time, lo - margin, bounds[0], bounds[1]) - 1);
    const s1 = Math.min(bounds[1], lowerBound(data.time, hi + margin, bounds[0], bounds[1]) + 1);

    // `lines` are log line numbers; `trace.line` is Plotly's line style
    return series.map(({ y, time, lines, kind, text, hoverFormat = ',.6~r', ...trace }) => {
        if (!time) {
            const d = downsample(data.time, y, data.line, s0, s1, bucketMs, idleGapMs);
            return { type: 'scatter', mode: 'lines', hovertemplate: hoverTemplate(hoverFormat), ...trace, x: d.x, y: d.y, customdata: d.lines };
        }
        if (kind === 'point') {
            const i0 = lowerBound(time, Math.max(start, lo - margin));
            const i1 = upperBound(time, Math.min(end, hi + margin));
            const pick = (arr) => arr && Array.from(arr.slice(i0, i1));
            return { type: 'scatter', mode: 'markers', hovertemplate: hoverTemplate(hoverFormat, !!text), ...trace,
                x: pick(time), y: pick(y), text: pick(text), customdata: pick(lines) };
        }
        const d = sampleSteps(time, y, lines, Math.max(start, lo - margin), Math.min(end, hi + margin), bucketMs);
        return { type: 'scatter', mode: 'lines', hovertemplate: hoverTemplate(hoverFormat), ...trace,
            line: { shape: 'hv', ...trace.line }, x: d.x, y: d.y, customdata: d.lines };
    });
}

/**
 * Plotly chart component. Only draws while near the viewport, and draws the
 * visible time window downsampled to the chart's pixel width.
 */
const PlotlyChart = React.memo(({ chart, theme, markers, data, view, range, syncZoom, onRangeChange, onPointClick }) => {
    const chartRef = useRef(null);
    const [visible, setVisible] = useState(false);
    const [localRange, setLocalRange] = useState(null);
    const [uiRevision, setUiRevision] = useState(0);
    const drawCount = useRef(0);
    const handlers = useRef({});
    handlers.current = { syncZoom, onRangeChange, onPointClick };

    useEffect(() => {
        const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin: '300px 0px' });
        observer.observe(chartRef.current);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        const plotDiv = chartRef.current;
        return () => Plotly.purge(plotDiv);
    }, []);

    useEffect(() => setLocalRange(null), [view, syncZoom]);

    const layout = useMemo(() => {
        const templateLayout = { ...chart.layout };
        if (templateLayout.yaxis) templateLayout.yaxis = normalizeAxis(templateLayout.yaxis);
        if (templateLayout.yaxis2) templateLayout.yaxis2 = normalizeAxis(templateLayout.yaxis2);
        const fullLayout = deepMerge(getBaseLayout(theme), templateLayout);
        fullLayout.title = { ...fullLayout.title, text: `<b>${chart.title}</b>` };
        fullLayout.shapes = markers.shapes;
        fullLayout.annotations = markers.annotations;
        return fullLayout;
    }, [chart, theme, markers]);

    useEffect(() => {
        if (!visible || !range) return;
        const plotDiv = chartRef.current;
        const viewRange = localRange || range;
        const traces = buildTraces(chart.series, data, view, viewRange, plotDiv.clientWidth);
        // Plotly writes GUI changes (zoom, pan) back into the layout it's given, so it gets its own copy
        const plotLayout = structuredClone(layout);
        // Keep legend toggles and y zoom across redraws, but always apply our x range
        plotLayout.uirevision = `${chart.key}:${uiRevision}`;
        Object.assign(plotLayout.xaxis, { range: [...viewRange], autorange: false, uirevision: drawCount.current++ });
        Plotly.react(plotDiv, traces, plotLayout, PLOT_CONFIG);

        if (plotDiv._klvListeners) return;
        plotDiv._klvListeners = true;
        const setRange = (next) => {
            if (handlers.current.syncZoom) handlers.current.onRangeChange(next);
            else setLocalRange(next);
        };
        plotDiv.on('plotly_relayout', (eventData) => {
            if (eventData['xaxis.range[0]'] !== undefined) {
                setRange([parsePlotlyDate(eventData['xaxis.range[0]']), parsePlotlyDate(eventData['xaxis.range[1]'])]);
            } else if (Array.isArray(eventData['xaxis.range'])) {
                setRange(eventData['xaxis.range'].map(parsePlotlyDate));
            } else if (eventData['xaxis.autorange']) {
                setRange(null);
            }
        });
        plotDiv.on('plotly_doubleclick', () => {
            setUiRevision(revision => revision + 1);
            setRange(null);
        });
        plotDiv.on('plotly_click', (eventData) => {
            if (eventData.event.button !== 1 || eventData.points.length === 0) return;
            const lineNum = eventData.points[0].customdata;
            if (lineNum !== undefined && lineNum >= 0) {
                eventData.event.preventDefault();
                handlers.current.onPointClick(lineNum);
            }
        });
    }, [visible, chart, layout, data, view, range, localRange, uiRevision]);

    return <div ref={chartRef} className="plotly-chart-container"></div>;
});

const PRINT_OUTCOMES = {
    finished: { icon: '✓', label: 'finished' },
    cancelled: { icon: '✗', label: 'cancelled' },
    shutdown: { icon: '⚠', label: 'ended by shutdown' },
    estop: { icon: '⛔', label: 'stopped by emergency stop' },
    interrupted: { icon: '⚠', label: 'interrupted by restart' },
    'in progress': { icon: '…', label: 'still running at end of log' }
};

function formatDuration(ms) {
    const minutes = Math.round(ms / 60000);
    if (minutes < 60) return `${minutes} min`;
    return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
}

function formatTime(ms) {
    return ms === null || ms === undefined || ms !== ms ? '—' : new Date(ms).toLocaleString();
}

/**
 * Background shading (idle gaps, prints) and event lines for every chart.
 */
function createEventMarkers(view, theme, { showIdle, showPrints }) {
    const shapes = [], annotations = [];
    const dark = theme === 'dark';

    if (showIdle) {
        const idleColor = dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.06)';
        for (const [start, end] of view.idlePeriods) {
            shapes.push({ type: 'rect', layer: 'below', x0: start, x1: end, y0: 0, y1: 1, yref: 'paper', fillcolor: idleColor, line: { width: 0 } });
        }
    }

    if (showPrints) {
        const printColor = dark ? 'rgba(102, 187, 106, 0.13)' : 'rgba(76, 175, 80, 0.10)';
        const labelColor = dark ? '#81c784' : '#2e7d32';
        for (const print of view.prints) {
            // Paused stretches are left unshaded
            let segmentStart = print.start;
            for (const [pauseStart, pauseEnd] of [...print.pauses, [print.end, print.end]]) {
                if (pauseStart > segmentStart) {
                    shapes.push({ type: 'rect', layer: 'below', x0: segmentStart, x1: pauseStart, y0: 0, y1: 1, yref: 'paper', fillcolor: printColor, line: { width: 0 } });
                }
                segmentStart = pauseEnd;
            }
            const outcome = PRINT_OUTCOMES[print.outcome] || { icon: '', label: print.outcome };
            annotations.push({
                x: print.start, y: 0, yref: 'paper', xanchor: 'left', yanchor: 'bottom', showarrow: false,
                text: `Print ${print.id} ${outcome.icon}`, font: { color: labelColor, size: 10 },
                hovertext: `Print ${print.id}: ${formatDuration(print.end - print.start)}, ${outcome.label}` +
                    (print.pauses.length ? `, paused ${print.pauses.length}×` : ''),
                bgcolor: 'rgba(0,0,0,0)'
            });
        }
    }

    const colors = {
        start: '#4caf50',
        shutdown: dark ? '#ef5350' : '#c62828',
        estop: dark ? '#ff5252' : '#d50000',
        implicit: '#ff9800',
        mcu: dark ? '#ce93d8' : '#8e24aa'
    };
    const sorted = [...view.events].sort((a, b) => a.time - b.time);
    // MCU failures come in bursts (EOF, timeout, disconnect); draw one line per burst
    const grouped = [];
    for (const event of sorted) {
        const previous = grouped[grouped.length - 1];
        if (event.type === 'mcu' && previous && previous.type === 'mcu' && event.time - previous.time < 10000) {
            previous.texts.push(event.text);
            continue;
        }
        // The implicit session starts where the shutdown line already is
        if (event.type === 'implicit' && previous && (previous.type === 'shutdown' || previous.type === 'estop') && previous.time === event.time) continue;
        grouped.push({ ...event, texts: [event.text] });
    }

    for (const event of grouped) {
        let label, hoverText;
        if (event.type === 'shutdown') {
            label = 'Shutdown';
            hoverText = event.text.replace(/Shutdown:<br>/i, '');
        } else if (event.type === 'estop') {
            label = '⛔ E-STOP';
            hoverText = event.text.replace(/<br>/g, ': ');
        } else if (event.type === 'implicit') {
            label = 'Implicit Start';
            hoverText = 'Session started after a shutdown.';
        } else if (event.type === 'mcu') {
            label = 'MCU';
            hoverText = event.texts.join('<br>');
        } else {
            // A log that begins at a rollover has no printer start, just the rollover banner
            label = event.text.startsWith('Log Rollover') ? 'Log rollover' : 'Start/Restart';
            hoverText = event.text;
        }
        const color = colors[event.type] || colors.start;
        // Emergency stops get a solid, heavier line so they stand out from ordinary shutdowns
        const line = event.type === 'estop' ? { color, width: 2.5 } : { color, width: 1.5, dash: 'dot' };
        shapes.push({ type: 'line', x0: event.time, x1: event.time, y0: 0, y1: 1, yref: 'paper', line });
        annotations.push({
            x: event.time, y: 1, yref: 'paper', yanchor: 'top', xanchor: 'center', showarrow: false,
            // MCU failures sit next to the shutdown they cause; keep their label on a second row
            yshift: event.type === 'mcu' ? -14 : 0,
            text: label, font: { color, size: 10 }, hovertext: hoverText, bgcolor: 'rgba(0,0,0,0)'
        });
    }
    return { shapes, annotations };
};

/**
 * Chart specs are plain JSON, so dashboard layouts and custom charts can be
 * saved:
 *   { id, title, layout: { yaxis, yaxis2 },
 *     series: [{ source, name, yaxis, line, marker, mode, visible, hoverFormat, scale }] }
 * `source` names a Stats column (logData.metrics) or a step/point series
 * (logData.series); the other series fields are Plotly trace properties.
 */
function builtinChartSpecs(logData) {
    const { metrics, labels, series, devices } = logData;
    const specs = [];

    specs.push({
        id: 'sysload',
        title: 'System load utilization',
        layout: {
            yaxis: { title: 'Load (% of a core)', tickformat: ',.2r', automargin: true },
            yaxis2: { title: 'Available memory (KB)', overlaying: 'y', side: 'right', showgrid: false, tickformat: ',.3s', automargin: true }
        },
        series: [
            { source: 'sysload', name: 'System Load', yaxis: 'y1', line: { color: 'cyan' } },
            { source: 'host:process_time', name: 'Process Time', yaxis: 'y1', line: { color: 'red' } },
            { source: 'memavail', name: 'System Memory', yaxis: 'y2', line: { color: 'yellow' } }
        ]
    });

    for (const mcu of devices.mcu) {
        specs.push({
            id: `mcu-${mcu}`,
            title: `MCU '${mcu}' performance`,
            layout: { yaxis: { title: 'Usage (%)', rangemode: 'tozero', tickformat: ',.2r', automargin: true } },
            series: [
                { source: `${mcu}:bandwidth`, name: 'Bandwidth', yaxis: 'y1', line: { color: 'green' } },
                { source: `${mcu}:load`, name: 'MCU Load', yaxis: 'y1', line: { color: 'red' } },
                { source: 'host:buffer', name: 'Host Buffer', yaxis: 'y1', line: { color: 'cyan' } },
                { source: `${mcu}:mcu_awake`, scale: 100 / LOGIC_CONSTANTS.STATS_INTERVAL, name: 'Awake Time', yaxis: 'y1', line: { color: 'yellow' } }
            ]
        });
    }

    for (const heater of devices.heaters) {
        specs.push({
            id: `heater-${heater}`,
            title: `Temperature of ${heater}`,
            layout: {
                yaxis: { title: 'Temperature', tickformat: ',.2r', automargin: true },
                yaxis2: { title: 'PWM', overlaying: 'y', side: 'right', range: [0, 1], autorange: false, showgrid: false, tickformat: ',.0%', automargin: true }
            },
            series: [
                { source: `${heater}:temp`, name: `${heater} Temp`, yaxis: 'y1', line: { color: 'orange' } },
                { source: `${heater}:target`, name: `${heater} Target`, yaxis: 'y1', line: { color: 'blue' } },
                { source: `${heater}:pwm`, name: `${heater} PWM`, yaxis: 'y2', hoverFormat: '.1%', line: { color: 'darkgray', width: 0.8, dash: 'dash' } },
                { source: `${heater}:target_set`, name: 'New target', yaxis: 'y1', marker: { symbol: 'triangle-up', size: 9, color: 'blue' } },
                { source: `${heater}:in_range`, name: 'Target reached', yaxis: 'y1', marker: { symbol: 'circle-open', size: 9, color: 'green', line: { width: 2 } } }
            ]
        });
    }

    specs.push({
        id: 'toolhead-limits',
        title: 'Toolhead limits',
        layout: {
            yaxis: { title: 'Acceleration (mm/s²)', rangemode: 'tozero', automargin: true },
            yaxis2: { title: 'Velocity (mm/s)', overlaying: 'y', side: 'right', rangemode: 'tozero', showgrid: false, automargin: true }
        },
        series: Object.keys(series)
            .filter(key => key.startsWith('toolhead:') && (key.includes('accel') || key.includes('velocity')))
            .map(key => {
                const name = key.slice(9);
                return {
                    source: key,
                    name,
                    yaxis: name.includes('accel') ? 'y1' : 'y2',
                    // Show the main limits; the rest are a legend click away
                    visible: name === 'max_accel' || name === 'max_velocity' ? true : 'legendonly'
                };
            })
    });

    const extruders = Object.keys(series).filter(k => k.endsWith(':pressure_advance')).map(k => k.split(':')[0]);
    for (const extruder of extruders) {
        specs.push({
            id: `pa-${extruder}`,
            title: `Pressure advance: ${extruder}`,
            layout: {
                yaxis: { title: 'Pressure advance (s)', rangemode: 'tozero', automargin: true },
                yaxis2: { title: 'Smooth time (s)', overlaying: 'y', side: 'right', rangemode: 'tozero', showgrid: false, automargin: true }
            },
            series: [
                { source: `${extruder}:pressure_advance`, name: 'Pressure advance', yaxis: 'y1', line: { color: 'orange' } },
                { source: `${extruder}:pressure_advance_smooth_time`, name: 'Smooth time', yaxis: 'y2', line: { color: 'gray', dash: 'dash' } }
            ]
        });
    }

    for (const sensor of devices.temp_sensors) {
        specs.push({
            id: `sensor-${sensor}`,
            title: `Temperature of Sensor: ${sensor}`,
            layout: { yaxis: { title: 'Temperature (°C)', tickformat: ',.2r', automargin: true } },
            series: [{ source: `${sensor}:temp`, name: `${sensor} Temp`, line: { color: 'purple' } }]
        });
    }

    specs.push({
        id: 'freq',
        title: 'MCU frequencies',
        layout: {
            yaxis: { title: 'Microsecond deviation', tickformat: ',.2r', automargin: true },
            yaxis2: { title: 'Clock resync offset (µs)', overlaying: 'y', side: 'right', showgrid: false, automargin: true }
        },
        series: [
            ...Object.keys(metrics)
                .filter(k => k.endsWith('_deviation'))
                .map(key => ({ source: key, name: labels[key] || key, mode: 'markers' })),
            ...Object.keys(series)
                .filter(k => k.endsWith(':clock_reset'))
                .map(key => ({ source: key, name: `${key.split(':')[0]} clock resync`, yaxis: 'y2', marker: { symbol: 'x', size: 9 } }))
        ]
    });

    for (const can of devices.can) {
        specs.push({
            id: `can-${can}`,
            title: `CAN Bus State: ${can}`,
            layout: {
                yaxis: { title: 'Error Count', rangemode: 'tozero', tickformat: ',.2r', automargin: true },
                yaxis2: { title: 'Bus state', overlaying: 'y', side: 'right', showgrid: false, range: [-0.2, 3.2], autorange: false,
                    tickmode: 'array', tickvals: [0, 1, 2, 3], ticktext: ['active', 'warn', 'passive', 'off'], automargin: true }
            },
            series: [
                { source: `${can}:rx_error`, name: 'RX Errors', line: { shape: 'hv' } },
                { source: `${can}:tx_error`, name: 'TX Errors', line: { shape: 'hv' } },
                { source: `${can}:tx_retries`, name: 'TX Retries', line: { shape: 'hv' } },
                { source: `${can}:bus_state`, name: 'Bus state', yaxis: 'y2', line: { shape: 'hv', color: 'gray', dash: 'dot' } }
            ]
        });
    }

    for (const mcu of devices.mcu) {
        for (const metric of ['srtt', 'rttvar', 'rto', 'ready_bytes', 'bytes_retransmit', 'bytes_invalid']) {
            specs.push({
                id: `adv-${mcu}-${metric}`,
                title: `MCU ${metric} - ${mcu}`,
                layout: { yaxis: { title: metric, tickformat: ',.2r', automargin: true } },
                series: [{ source: `${mcu}:${metric}`, name: `${metric} - ${mcu}`, line: { color: 'blue' } }]
            });
        }
    }
    return specs;
}

/**
 * A spec's series as trace specs carrying their data: Stats columns as `y`
 * aligned to logData.time, step/point series with their own time axis.
 */
function resolveSeries(spec, logData) {
    return spec.series.map(({ source, scale, ...trace }) => {
        const scaled = (values) => scale ? values.map(v => v * scale) : values;
        const column = logData.metrics[source];
        if (column) return { ...trace, y: scaled(column) };
        const s = logData.series[source];
        if (s) return { ...trace, y: scaled(s.y), time: s.time, lines: s.line, kind: s.kind, text: s.text };
        return { ...trace, y: null };
    });
}

/**
 * Whether a trace spec has anything to draw in the view.
 */
function specHasData(spec, view) {
    if (!spec.y) return false;
    if (!spec.time) {
        for (let i = view.bounds[0]; i < view.bounds[1]; i++) {
            if (spec.y[i] === spec.y[i]) return true;
        }
        return false;
    }
    const [start, end] = view.timeRange;
    const i0 = lowerBound(spec.time, start), i1 = upperBound(spec.time, end);
    for (let i = i0; i < i1; i++) {
        if (spec.y[i] === spec.y[i]) return true;
    }
    // A step value set before the view still applies inside it
    return spec.kind === 'step' && i0 > 0 && spec.y[i0 - 1] === spec.y[i0 - 1];
}

/**
 * Charts with data in the view, from specs whose series are already resolved.
 */
function chartsForView(resolved, view) {
    const charts = [];
    for (const { spec, series } of resolved) {
        const withData = series.filter(trace => specHasData(trace, view));
        // Marker-only charts (e.g. just heater events) aren't worth a chart
        if (!withData.some(trace => trace.kind !== 'point')) continue;
        charts.push({ key: spec.id, title: spec.title, layout: spec.layout, series: withData });
    }
    return charts;
}

/**
 * What the dashboard shows for a selection: 'all', a session id, or
 * 'print:<id>'. Stats samples are the index range `bounds` of the
 * time-sorted columns, everything else is filtered by `timeRange`.
 */
function getView(logData, selection) {
    const { time } = logData;
    const n = time.length;
    let bounds = [0, n], devices = logData.devices;
    if (typeof selection === 'string' && selection.startsWith('print:')) {
        const print = logData.prints.find(p => String(p.id) === selection.slice(6));
        if (print) bounds = [lowerBound(time, print.start), upperBound(time, print.end)];
    } else if (selection !== 'all') {
        const session = logData.sessions.find(s => String(s.id) === String(selection));
        if (session && session.dataPointCount > 0) {
            bounds = [session.sampleStart, session.sampleEnd];
            devices = session.devices;
        }
    }
    if (bounds[1] <= bounds[0]) return { bounds, timeRange: null, devices, events: [], idlePeriods: [], prints: [] };

    const timeRange = [time[bounds[0]], time[bounds[1] - 1]];
    const [start, end] = timeRange;
    const slack = 5 * 60 * 1000;
    const clip = ([a, b]) => [Math.max(a, start), Math.min(b, end)];
    return {
        bounds,
        timeRange,
        devices,
        events: logData.events.filter(e => e.time >= start - slack && e.time <= end + slack),
        idlePeriods: logData.idlePeriods.filter(([a, b]) => a < end && b > start).map(clip),
        prints: logData.prints.filter(p => p.start < end && p.end > start)
    };
}

/**
 * Session Dropdown
 */
const ControlsBar = ({ filename, logData, selectedSession, onSessionChange, syncZoom, onSyncZoomToggle, showIdle, onShowIdleToggle, showPrints, onShowPrintsToggle }) => {
    if (!filename) return null;
    const { sessions, prints, meta, info } = logData;
    const software = [meta.app, meta.version].filter(Boolean).join(' ');
    const mismatched = info.mcus.filter(mcu => mcu.versionMismatch);
    const estops = logData.events.filter(event => event.type === 'estop');
    return (
        <div className="file-session-container">
            <div className="session-selector">
                <label htmlFor="session-select">View:</label>
                {sessions.length > 1 || prints.length > 0 ? (
                    <select id="session-select" value={selectedSession} onChange={e => onSessionChange(e.target.value)}>
                        <option value="all">All Sessions</option>
                        <optgroup label="Sessions">
                            {sessions.map(session => (
                                <option key={session.id} value={session.id} disabled={session.dataPointCount === 0}>
                                    {session.name}
                                </option>
                            ))}
                        </optgroup>
                        {prints.length > 0 && (
                            <optgroup label="Prints">
                                {prints.map(print => (
                                    <option key={print.id} value={`print:${print.id}`}>
                                        {`Print ${print.id}: ${formatTime(print.start)} (${formatDuration(print.end - print.start)}, ${print.outcome})`}
                                    </option>
                                ))}
                            </optgroup>
                        )}
                    </select>
                ) : (
                    <span className="single-session-text">(Single session found)</span>
                )}
            </div>
            <div className="sync-zoom-toggle">
                <label htmlFor="sync-zoom-checkbox">Sync Zoom</label>
                <input type="checkbox" id="sync-zoom-checkbox" checked={syncZoom} onChange={onSyncZoomToggle} />
            </div>
            <div className="sync-zoom-toggle" title="Shade gaps of a minute or more with no Stats output (klippy only logs Stats while a heater or motion is active)">
                <label htmlFor="idle-checkbox">Shade Idle</label>
                <input type="checkbox" id="idle-checkbox" checked={showIdle} onChange={onShowIdleToggle} />
            </div>
            <div className="sync-zoom-toggle" title="Shade virtual_sdcard print jobs (pauses are left unshaded)">
                <label htmlFor="prints-checkbox">Shade Prints</label>
                <input type="checkbox" id="prints-checkbox" checked={showPrints} onChange={onShowPrintsToggle} />
            </div>
            <div className="log-meta">
                {software && <span>{software}</span>}
                {meta.hasStats && (
                    <span title={meta.maxBufferSource === 'inferred' ? 'Inferred from buffer_time while printing' : `Based on: ${meta.maxBufferSource}`}>
                        Host buffer max: {meta.maxBuffer}s
                    </span>
                )}
                {meta.tzOffset !== null && (
                    <span title="Charts show times in your browser's timezone">
                        Printer timezone: UTC{formatUtcOffset(meta.tzOffset)}
                    </span>
                )}
                {meta.timeApproximate && (
                    <span className="log-meta-warning" title="The log has no 'Start printer' line, so the log rollover time was read in your browser's timezone">
                        ⚠ Times may be offset by your timezone difference to the printer
                    </span>
                )}
                {estops.length > 0 && (
                    <span className="log-meta-warning" title={estops.map(event => `${formatTime(event.time)}: ${event.text.replace(/<br>/g, ' ')}`).join('\n')}>
                        ⛔ {estops.length} emergency stop{estops.length > 1 ? 's' : ''}
                    </span>
                )}
                {mismatched.length > 0 && (
                    <span className="log-meta-warning" title={mismatched.map(mcu => `${mcu.name}: ${mcu.versionToken}`).join('\n') + `\nhost: ${meta.version}`}>
                        ⚠ MCU firmware differs from host: {mismatched.map(mcu => mcu.name).join(', ')}
                    </span>
                )}
            </div>
        </div>
    );
};

function formatUtcOffset(tzOffset) {
    const sign = tzOffset < 0 ? '−' : '+';
    const minutes = Math.abs(tzOffset) / 60;
    const hh = Math.floor(minutes / 60), mm = minutes % 60;
    return `${sign}${hh}${mm ? ':' + String(mm).padStart(2, '0') : ''}`;
}

/**
 * Actual Chart Data Handling
 */
const Dashboard = ({ logData, theme, filename, selectedSession, onSessionChange, syncZoom, onSyncZoomToggle, showIdle, onShowIdleToggle, showPrints, onShowPrintsToggle, onPointClick }) => {
  const [xAxisRange, setXAxisRange] = useState(null);

  useEffect(() => {
      setXAxisRange(null);
  }, [logData, selectedSession]);

  const view = useMemo(() => getView(logData, selectedSession), [logData, selectedSession]);
  const data = useMemo(() => ({ time: logData.time, line: logData.line }), [logData]);
  const markers = useMemo(() => createEventMarkers(view, theme, { showIdle, showPrints }), [view, theme, showIdle, showPrints]);
  const resolved = useMemo(() => builtinChartSpecs(logData).map(spec => ({ spec, series: resolveSeries(spec, logData) })), [logData]);
  const charts = useMemo(() => view.timeRange ? chartsForView(resolved, view) : [], [resolved, view]);

  // Start bounded to the data (plus nearby event markers) rather than letting
  // Plotly autorange over every shape and annotation.
  const defaultRange = useMemo(() => {
      if (!view.timeRange) return null;
      const [min, max] = view.timeRange;
      let lo = min, hi = max;
      for (const event of view.events) {
          if (event.time < lo) lo = event.time;
          if (event.time > hi) hi = event.time;
      }
      const pad = Math.max((hi - lo) * 0.01, 1000);
      return [lo - pad, hi + pad];
  }, [view]);

  const handleRangeChange = useCallback((range) => setXAxisRange(range), []);

  const range = (syncZoom && xAxisRange) || defaultRange;

  return (
    <div className="dashboard">
      <ControlsBar
        filename={filename}
        logData={logData}
        selectedSession={selectedSession}
        onSessionChange={onSessionChange}
        syncZoom={syncZoom}
        onSyncZoomToggle={onSyncZoomToggle}
        showIdle={showIdle}
        onShowIdleToggle={onShowIdleToggle}
        showPrints={showPrints}
        onShowPrintsToggle={onShowPrintsToggle}
      />
      {!logData.meta.hasStats && (
          <div className="status-message">
              This log contains no <code>Stats</code> lines. They are only logged while the printer is active, and Kalico can disable them with <code>log_statistics: False</code> or <code>minimal_logging: True</code> in <code>[danger_options]</code>.
          </div>
      )}
      {charts.map((chart) => (
          <div key={chart.key} className="plotly-wrapper" data-chart={chart.key}>
              <PlotlyChart
                  chart={chart}
                  theme={theme}
                  markers={markers}
                  data={data}
                  view={view}
                  range={range}
                  syncZoom={syncZoom}
                  onRangeChange={handleRangeChange}
                  onPointClick={onPointClick}
              />
          </div>
      ))}
    </div>
  );
};

/**
 * Log Info tab: versions, MCUs, sessions, prints, events and config dumps.
 */
const LogInfo = ({ logData, onShowLines, onSelectView }) => {
    const { info, meta, sessions, prints, events } = logData;
    const software = info.software;
    const LineLink = ({ line, end }) => line >= 0
        ? <button className="link-button" onClick={() => onShowLines(line, end)}>line {line + 1}</button>
        : '—';
    const eventLabel = { start: 'Start', shutdown: 'Shutdown', estop: 'Emergency stop', implicit: 'Post-shutdown', mcu: 'MCU' };

    return (
        <div className="log-info">
            <section>
                <h3>Software</h3>
                <table><tbody>
                    {[['Application', software.app || 'Klipper'], ['Version', software.version], ['Branch', software.branch],
                      ['Remote', [software.remote, software.url].filter(Boolean).join(' ')], ['Python', software.python], ['CPU', software.cpu],
                      ['Printer timezone', meta.tzOffset !== null ? `UTC${formatUtcOffset(meta.tzOffset)}` : 'unknown'],
                      ['Host buffer max', meta.hasStats ? `${meta.maxBuffer}s (${meta.maxBufferSource})` : null]]
                        .filter(([, value]) => value)
                        .map(([label, value]) => <tr key={label}><th>{label}</th><td>{value}</td></tr>)}
                </tbody></table>
            </section>

            <section>
                <h3>MCUs</h3>
                <table>
                    <thead><tr><th>Name</th><th>Chip</th><th>Clock</th><th>Firmware</th><th>Commands</th><th></th></tr></thead>
                    <tbody>
                        {info.mcus.map(mcu => (
                            <tr key={mcu.name} className={mcu.versionMismatch ? 'warn' : ''}>
                                <td>{mcu.name}</td>
                                <td>{mcu.chip || '—'}</td>
                                <td>{mcu.clockFreq ? `${mcu.clockFreq / 1e6} MHz` : '—'}</td>
                                <td title={mcu.build}>{mcu.version || '—'}</td>
                                <td>{mcu.commands ?? '—'}</td>
                                <td>{mcu.versionMismatch ? `⚠ differs from host ${software.version}` : ''}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </section>

            <section>
                <h3>Sessions</h3>
                <table>
                    <thead><tr><th>#</th><th>Start</th><th>End</th><th>Duration</th><th>Stats samples</th><th>Ended by</th><th>Log</th></tr></thead>
                    <tbody>
                        {sessions.map(session => (
                            <tr key={session.id} className={session.shutdownReason ? 'warn' : ''}>
                                <td>{session.id}{session.type === 'implicit' ? ' (post-shutdown)' : ''}</td>
                                <td>{formatTime(session.startTime)}</td>
                                <td>{formatTime(session.endTime)}</td>
                                <td>{session.endTime ? formatDuration(session.endTime - session.startTime) : '—'}</td>
                                <td>{session.dataPointCount}</td>
                                <td>{session.estop ? `⛔ Emergency stop (${session.estop})` : session.shutdownReason ? `Shutdown: ${session.shutdownReason}` : ''}</td>
                                <td><LineLink line={session.startLine} /></td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </section>

            <section>
                <h3>Prints</h3>
                {prints.length === 0 ? <p>No virtual_sdcard prints in this log.</p> : (
                    <table>
                        <thead><tr><th>#</th><th>Start</th><th>Duration</th><th>Outcome</th><th>Pauses</th><th>File position</th><th>Log</th><th></th></tr></thead>
                        <tbody>
                            {prints.map(print => (
                                <tr key={print.id} className={['shutdown', 'estop', 'interrupted'].includes(print.outcome) ? 'warn' : ''}>
                                    <td>{print.id}</td>
                                    <td>{formatTime(print.start)}</td>
                                    <td>{formatDuration(print.end - print.start)}</td>
                                    <td>{`${(PRINT_OUTCOMES[print.outcome] || {}).icon || ''} ${(PRINT_OUTCOMES[print.outcome] || {}).label || print.outcome}`}</td>
                                    <td>{print.pauses.length || ''}</td>
                                    <td>{print.position !== undefined ? print.position.toLocaleString() : '—'}</td>
                                    <td><LineLink line={print.startLine} /></td>
                                    <td><button className="link-button" onClick={() => onSelectView(`print:${print.id}`)}>show in dashboard</button></td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </section>

            <section>
                <h3>Events</h3>
                <table>
                    <thead><tr><th>Time</th><th>Type</th><th>Message</th><th>Log</th></tr></thead>
                    <tbody>
                        {events.map((event, k) => (
                            <tr key={k} className={['shutdown', 'estop', 'mcu'].includes(event.type) ? 'warn' : ''}>
                                <td>{formatTime(event.time)}</td>
                                <td>{eventLabel[event.type] || event.type}</td>
                                <td>{event.text.replace(/<br>/g, ' ')}</td>
                                <td><LineLink line={event.line} /></td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </section>

            <section>
                <h3>Config dumps</h3>
                {info.configs.length === 0 ? <p>No config dump in this log.</p> : (
                    <ul>
                        {info.configs.map(config => (
                            <li key={config.line}>
                                <LineLink line={config.line} end={config.endLine} />
                                {` (${config.endLine - config.line} lines${config.session !== null ? `, session ${config.session}` : ', rollover header'})`}
                            </li>
                        ))}
                    </ul>
                )}
            </section>
        </div>
    );
};

/**
 * File Upload
 */
const FileUpload = ({ onFileLoaded }) => {
    const fileInputRef = useRef(null);
    const [isDragging, setIsDragging] = useState(false);

    const handleFileChange = (event) => {
        const file = event.target.files[0];
        if (file) onFileLoaded(file);
    };
    const handleDragOver = (e) => { e.preventDefault(); e.stopPropagation(); };
    const handleDragEnter = (e) => { e.preventDefault(); e.stopPropagation(); setIsDragging(true); };
    const handleDragLeave = (e) => { e.preventDefault(); e.stopPropagation(); setIsDragging(false); };
    const handleDrop = (e) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragging(false);
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
            onFileLoaded(e.dataTransfer.files[0]);
        }
    };

    return (
        <div
            className={`file-uploader ${isDragging ? 'drag-over' : ''}`}
            onClick={() => fileInputRef.current.click()}
            onDrop={handleDrop} onDragOver={handleDragOver}
            onDragEnter={handleDragEnter} onDragLeave={handleDragLeave}
        >
            <input type="file" accept=".log,.txt" onChange={handleFileChange} ref={fileInputRef} />
            <p>Click or drag & drop to upload <code>klippy.log</code></p>
        </div>
    );
};

/**
 * Theme Switching
 */
const ThemeSwitcher = ({ theme, toggleTheme }) => (
    <div className="theme-switcher">
        <span>☀️</span>
        <label className="switch">
            <input type="checkbox" onChange={toggleTheme} checked={theme === 'dark'} />
            <span className="slider"></span>
        </label>
        <span>🌙</span>
    </div>
);

/**
 * Log Viewer Component
 */
const LogViewer = ({ logViewerData }) => {
    const { lines, highlight, offset } = logViewerData;
    const highlightRef = useRef(null);

    useEffect(() => {
        if (highlightRef.current) {
            highlightRef.current.scrollIntoView({ behavior: 'auto', block: 'center' });
        }
    }, [lines, highlight, offset]);

    if (!lines || lines.length === 0) {
        return (
            <div className="log-viewer-placeholder">
                Middle-click a point on a chart in the Dashboard to inspect the log.
            </div>
        );
    }

    return (
        <div className="log-viewer-container">
            <pre>
                {lines.map((line, index) => {
                    const lineNumber = offset + index;
                    const isHighlighted = lineNumber === highlight;
                    return (
                        <div
                            key={lineNumber}
                            ref={isHighlighted ? highlightRef : null}
                            className={`log-line ${isHighlighted ? 'highlighted' : ''}`}
                        >
                            <span className="line-number">{lineNumber + 1}</span>
                            <span className="line-content">{line}</span>
                        </div>
                    );
                })}
            </pre>
        </div>
    );
};


/**
 * Final App
 */
const App = () => {
    const systemPrefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    
    const getTabFromHash = () => {
        const hash = window.location.hash.replace('#', '');
        if (hash === 'logExplorer' || hash === 'logInfo') return hash;
        return 'dashboard';
    };

    const [logData, setLogData] = useState(null);
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState(null);
    const [filename, setFilename] = useState('');
    const [theme, setTheme] = useState(systemPrefersDark ? 'dark' : 'light');
    const [selectedSession, setSelectedSession] = useState('all');
    const [syncZoom, setSyncZoom] = useState(true);
    const [showIdle, setShowIdle] = useState(true);
    const [showPrints, setShowPrints] = useState(true);
    const [activeTab, setActiveTab] = useState(getTabFromHash);
    const [logViewerData, setLogViewerData] = useState({ lines: [], highlight: -1, offset: 0 });
    const workerRef = useRef(null);

    useEffect(() => {
        document.body.className = theme === 'dark' ? 'dark-mode' : '';
    }, [theme]);

    useEffect(() => {
        const handleHashChange = () => {
            setActiveTab(getTabFromHash());
        };
        window.addEventListener('hashchange', handleHashChange);
        return () => window.removeEventListener('hashchange', handleHashChange);
    }, []);

    useEffect(() => {
        const workerUrl = createWorkerBlobURL();
        workerRef.current = new Worker(workerUrl);

        workerRef.current.onmessage = (event) => {
            const { status, type, data, message } = event.data;
            if (status === 'error') {
                setIsLoading(false);
                setError(message);
                return;
            }

            switch (type) {
                case 'parseResult':
                    setIsLoading(false);
                    setLogData(data);
                    setError(null);
                    setSelectedSession('all');
                    window.location.hash = 'dashboard';
                    setLogViewerData({ lines: [], highlight: -1, offset: 0 });
                    break;
                case 'logChunk':
                    setLogViewerData(data);
                    break;
            }
        };

        return () => {
            workerRef.current.terminate();
            URL.revokeObjectURL(workerUrl);
        };
    }, []);

    const handleFileLoaded = (file) => {
        setIsLoading(true);
        setLogData(null);
        setError(null);
        setFilename(file.name);
        workerRef.current.postMessage({ type: 'parse', data: { file } });
    };
    
    const handleSessionChange = (sessionId) => setSelectedSession(sessionId);

    const handlePointClick = useCallback((lineNum) => {
        if (lineNum !== undefined) {
            window.location.hash = 'logExplorer';
            workerRef.current.postMessage({
                type: 'fetch_lines',
                data: { line: lineNum, context: 100 } // Fetch 100 lines before and after
            });
        }
    }, []); // Empty dependency array as it has no external dependencies

    // Show a line range (e.g. a config dump) in the log explorer
    const handleShowLines = useCallback((line, end) => {
        window.location.hash = 'logExplorer';
        workerRef.current.postMessage({
            type: 'fetch_lines',
            data: end !== undefined ? { line, end } : { line, context: 100 }
        });
    }, []);

    const handleSelectView = (selection) => {
        setSelectedSession(selection);
        window.location.hash = 'dashboard';
    };

    const toggleTheme = () => setTheme(prev => prev === 'dark' ? 'light' : 'dark');
    const handleSyncZoomToggle = () => setSyncZoom(prev => !prev);
    const handleShowIdleToggle = () => setShowIdle(prev => !prev);
    const handleShowPrintsToggle = () => setShowPrints(prev => !prev);

    return (
        <div className="app-container">
            <header className="app-header">
                <div className="header-content">
                    <h1>Klipper Log Visualizer 📈</h1>
                    <p>Upload your <code>klippy.log</code> file to analyze printer performance.</p>
                </div>
                <div className="header-controls">
                    <ThemeSwitcher theme={theme} toggleTheme={toggleTheme} />
                    <a
                        href="https://github.com/Sineos/sineos.github.io/tree/main"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="github-link"
                        title="View on GitHub"
                    >
                        <svg height="24" viewBox="0 0 16 16" version="1.1" width="24" aria-hidden="true">
                            <path fillRule="evenodd" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"></path>
                        </svg>
                    </a>
                </div>
            </header>

            <main>
                <FileUpload onFileLoaded={handleFileLoaded} />
                {isLoading && <div className="status-message">Processing log file... ⚙️</div>}
                {error && <div className="error-message"><strong>Error:</strong> {error}</div>}
                
                {logData && (
                    <div className="tab-container">
                        <div className="tab-navigation">
                            <button onClick={() => window.location.hash = 'dashboard'} className={activeTab === 'dashboard' ? 'active' : ''}>Dashboard</button>
                            <button onClick={() => window.location.hash = 'logExplorer'} className={activeTab === 'logExplorer' ? 'active' : ''}>Log Explorer</button>
                            <button onClick={() => window.location.hash = 'logInfo'} className={activeTab === 'logInfo' ? 'active' : ''}>Log Info</button>
                        </div>
                        <div className="tab-content">
                            {activeTab === 'dashboard' && (
                                <Dashboard
                                    logData={logData}
                                    theme={theme}
                                    filename={filename}
                                    selectedSession={selectedSession}
                                    onSessionChange={handleSessionChange}
                                    syncZoom={syncZoom}
                                    onSyncZoomToggle={handleSyncZoomToggle}
                                    showIdle={showIdle}
                                    onShowIdleToggle={handleShowIdleToggle}
                                    showPrints={showPrints}
                                    onShowPrintsToggle={handleShowPrintsToggle}
                                    onPointClick={handlePointClick}
                                />
                            )}
                            {activeTab === 'logInfo' && (
                                <LogInfo logData={logData} onShowLines={handleShowLines} onSelectView={handleSelectView} />
                            )}
                            {activeTab === 'logExplorer' && (
                                <LogViewer logViewerData={logViewerData} />
                            )}
                        </div>
                    </div>
                )}
            </main>
        </div>
    );
};

// Render the main App component to the DOM
const container = document.getElementById('root');
const root = ReactDOM.createRoot(container);
root.render(<App />);