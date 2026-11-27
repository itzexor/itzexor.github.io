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
        // Line numbers of everything but Stats, for the explorer's "Hide Stats lines" view
        let nonStatsLines = new Int32Array(0);

        // Bring in parsing logic
        const LOGIC_CONSTANTS = ${JSON.stringify(LOGIC_CONSTANTS)};
        ${PARSER_FUNCTIONS.map(fn => fn.toString()).join('\n')}

        const SEARCH_MATCH_LIMIT = 10000;

        // Log explorer requests; replies carry the request id back
        const requests = {
            // Rows [start, end) of the full log, or of its non-Stats lines
            lines({ start, end, hideStats }) {
                const rows = [];
                for (let row = start; row < end; row++) {
                    const line = hideStats ? nonStatsLines[row] : row;
                    if (line === undefined || line >= logLines.length) break;
                    rows.push([line, logLines[line]]);
                }
                return rows;
            },
            // Case-insensitive substring search over the whole log
            search({ query, hideStats }) {
                const needle = query.toLowerCase();
                const matches = [];
                let total = 0;
                for (let line = 0; line < logLines.length; line++) {
                    const text = logLines[line];
                    if (hideStats && text.startsWith('Stats ')) continue;
                    if (text.toLowerCase().includes(needle)) {
                        total++;
                        if (matches.length < SEARCH_MATCH_LIMIT) matches.push(line);
                    }
                }
                return { matches: Int32Array.from(matches), total };
            }
        };

        // Handle messages from the main thread
        self.onmessage = async (event) => {
            const { type, data, requestId } = event.data;

            if (type === 'parse') {
                try {
                    const logContent = await data.file.text();
                    const result = parseKlipperLog(logContent);
                    logLines = result.logLines;
                    delete result.logLines;
                    const nonStats = [];
                    for (let line = 0; line < logLines.length; line++) {
                        if (!logLines[line].startsWith('Stats ')) nonStats.push(line);
                    }
                    nonStatsLines = Int32Array.from(nonStats);
                    result.lineCount = logLines.length;
                    // The page gets its own copy for row <-> line lookups
                    result.nonStatsLines = nonStatsLines.slice();
                    self.postMessage({ status: 'success', type: 'parseResult', data: result },
                        [...getTransferables(result), result.nonStatsLines.buffer]);
                } catch (error) {
                    self.postMessage({ status: 'error', message: error.message });
                }
                return;
            }

            if (requests[type]) {
                try {
                    self.postMessage({ requestId, status: 'success', data: requests[type](data) });
                } catch (error) {
                    self.postMessage({ requestId, status: 'error', message: error.message });
                }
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
/*
 * Idle (gray) vs print (blue) bands were picked by composited OKLab
 * distance under simulated protan/deutan/tritan vision: blue is the hue
 * that stays apart from gray for all three. Print bands also get edge lines
 * and labels, so color isn't the only cue.
 */
const PLOT_COLORS = {
    light: {
        text: '#212121', mutedText: '#52514e', grid: 'rgba(0, 0, 0, 0.1)', zeroline: 'rgba(0, 0, 0, 0.25)', primary: '#0288d1',
        idleBand: 'rgba(0, 0, 0, 0.06)', printBand: 'rgba(42, 120, 214, 0.22)', printEdge: 'rgba(42, 120, 214, 0.6)',
        events: { start: '#4caf50', shutdown: '#c62828', estop: '#d50000', implicit: '#ff9800', mcu: '#8e24aa' }
    },
    dark: {
        text: '#f5f5f5', mutedText: '#c3c2b7', grid: 'rgba(255, 255, 255, 0.3)', zeroline: 'rgba(255, 255, 255, 0.45)', primary: '#4fc3f7',
        idleBand: 'rgba(255, 255, 255, 0.06)', printBand: 'rgba(57, 135, 229, 0.24)', printEdge: 'rgba(57, 135, 229, 0.7)',
        events: { start: '#4caf50', shutdown: '#ef5350', estop: '#ff5252', implicit: '#ff9800', mcu: '#ce93d8' }
    }
};

// Event line style per type; the shading key draws the same lines
const EVENT_LINES = {
    start: { label: 'Start or log rollover', dash: 'dot', width: 1.5 },
    shutdown: { label: 'Shutdown', dash: 'dot', width: 1.5 },
    estop: { label: 'E-STOP', dash: 'solid', width: 2.5 },
    implicit: { label: 'Post-shutdown start', dash: 'dot', width: 1.5 },
    mcu: { label: 'MCU failure', dash: 'dot', width: 1.5 }
};

const PLOT_CONFIG = { responsive: false, displayModeBar: true, displaylogo: false, doubleClick: false, modeBarButtonsToRemove: ['lasso2d', 'select2d'] };

/**
 * Plotly chart basic settings.
 */
function getBaseLayout(theme) {
    const colors = PLOT_COLORS[theme] || PLOT_COLORS.light;
    return {
        // Start the title clear of the card's toolbar (drag handle, width, hide)
        title: { text: '', font: { color: colors.text, size: 16 }, xref: 'container', x: 0, xanchor: 'left', yref: 'container', y: 1, yanchor: 'top', pad: { l: 70, t: 12 } },
        paper_bgcolor: 'rgba(0,0,0,0)',
        plot_bgcolor: 'rgba(0,0,0,0)',
        font: { color: colors.text, size: 12 },
        legend: { orientation: 'h', x: 0.01, y: -0.2, xanchor: 'left', yanchor: 'top', font: { size: 12 } },
        xaxis: { title: { text: 'Time', font: { size: 14 }, standoff: 15 }, gridcolor: colors.grid, type: 'date', zerolinecolor: colors.zeroline, gridwidth: 0.5, griddash: 'dot', tickfont: { size: 12 }, titlefont: { size: 14 },
            showspikes: true, spikemode: 'across', spikesnap: 'hovered data', spikethickness: 1, spikedash: 'solid', spikecolor: colors.zeroline },
        yaxis: { title: { text: '', font: { size: 14 }, standoff: 10 }, gridcolor: colors.grid, zerolinecolor: colors.zeroline, gridwidth: 0.5, griddash: 'dot', tickfont: { size: 12 }, titlefont: { size: 14 }, tickformat: ',.2r', automargin: true },
        yaxis2: { title: { text: '', font: { size: 14 }, standoff: 10 }, overlaying: 'y', side: 'right', tickfont: { size: 12 }, titlefont: { size: 14 }, showgrid: false, tickmode: 'sync', tickformat: ',.2r', automargin: true },
        // The top margin holds the title, then two rows of marker labels
        margin: { t: 68, b: 80, l: 70, r: 70 },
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
 * Tooltip value text for a hover format: '.1%' style percentages, otherwise
 * up to N significant digits (',.6~r' style).
 */
function formatHoverValue(value, format = ',.6~r') {
    if (typeof value !== 'number' || value !== value) return '—';
    const digits = /\.(\d+)/.exec(format);
    if (format.endsWith('%')) return `${(value * 100).toFixed(digits ? +digits[1] : 0)}%`;
    return value.toLocaleString(undefined, { maximumSignificantDigits: digits ? +digits[1] : 6 });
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

    // Plotly still reports hover points but draws no label; the chart shows its own tooltip at the pointer
    const hoverOnly = { hoverinfo: 'none' };
    // `lines` are log line numbers; `trace.line` is Plotly's line style
    return series.map(({ y, time, lines, kind, text, hoverFormat = ',.6~r', ...trace }) => {
        if (!time) {
            const d = downsample(data.time, y, data.line, s0, s1, bucketMs, idleGapMs);
            return { type: 'scatter', mode: 'lines', ...hoverOnly, ...trace, meta: { hoverFormat }, x: d.x, y: d.y, customdata: d.lines };
        }
        if (kind === 'point') {
            const i0 = lowerBound(time, Math.max(start, lo - margin));
            const i1 = upperBound(time, Math.min(end, hi + margin));
            const pick = (arr) => arr && Array.from(arr.slice(i0, i1));
            return { type: 'scatter', mode: 'markers', ...hoverOnly, ...trace, meta: { hoverFormat },
                x: pick(time), y: pick(y), text: pick(text), customdata: pick(lines) };
        }
        const d = sampleSteps(time, y, lines, Math.max(start, lo - margin), Math.min(end, hi + margin), bucketMs);
        return { type: 'scatter', mode: 'lines', ...hoverOnly, ...trace, meta: { hoverFormat },
            line: { shape: 'hv', ...trace.line }, x: d.x, y: d.y, customdata: d.lines };
    });
}

/**
 * Plotly chart component. Only draws while near the viewport, and draws the
 * visible time window downsampled to the chart's pixel width.
 */
const PlotlyChart = React.memo(({ chart, theme, markers, data, view, range, syncZoom, onRangeChange, onPointClick }) => {
    const chartRef = useRef(null);
    const tooltipRef = useRef(null);
    const [visible, setVisible] = useState(false);
    const [localRange, setLocalRange] = useState(null);
    const [uiRevision, setUiRevision] = useState(0);
    const [size, setSize] = useState(null);
    const drawCount = useRef(0);
    const handlers = useRef({});
    handlers.current = { syncZoom, onRangeChange, onPointClick };

    useEffect(() => {
        // The chart grid scrolls, not the page, so the pre-draw margin has to grow that box
        const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting),
            { root: chartRef.current.closest('.chart-grid'), rootMargin: '300px 0px' });
        observer.observe(chartRef.current);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        const plotDiv = chartRef.current;
        return () => Plotly.purge(plotDiv);
    }, []);

    // Redraw (and re-downsample) when the card changes size, e.g. half/full width or window resize
    useEffect(() => {
        const observer = new ResizeObserver(([entry]) => {
            const width = Math.round(entry.contentRect.width), height = Math.round(entry.contentRect.height);
            setSize(prev => prev && prev.width === width && prev.height === height ? prev : { width, height });
            // Hidden with its tab: no mouseleave fires, so the tooltip would still be up on return
            if (!width) tooltipRef.current.style.display = 'none';
        });
        observer.observe(chartRef.current);
        return () => observer.disconnect();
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
        if (!visible || !range || !size || !size.width) return;
        const plotDiv = chartRef.current;
        const viewRange = localRange || range;
        const traces = buildTraces(chart.series, data, view, viewRange, size.width);
        // Plotly writes GUI changes (zoom, pan) back into the layout it's given, so it gets its own copy
        const plotLayout = structuredClone(layout);
        // Keep legend toggles and y zoom across redraws, but always apply our x range
        plotLayout.uirevision = `${chart.key}:${uiRevision}`;
        plotLayout.width = size.width;
        plotLayout.height = size.height;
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
        // Own tooltip that follows the pointer (Plotly's unified box jumps between traces)
        const tooltip = tooltipRef.current;
        const place = (clientX, clientY) => {
            const margin = 14, rect = tooltip.getBoundingClientRect();
            const left = clientX + margin + rect.width > window.innerWidth ? clientX - margin - rect.width : clientX + margin;
            const top = clientY + margin + rect.height > window.innerHeight ? clientY - margin - rect.height : clientY + margin;
            tooltip.style.transform = `translate(${Math.max(0, left)}px, ${Math.max(0, top)}px)`;
        };
        plotDiv.on('plotly_hover', (eventData) => {
            const points = eventData.points.filter(point => point.y === point.y && point.y !== null);
            if (!points.length) return;
            tooltip.replaceChildren();
            const header = document.createElement('div');
            header.className = 'hover-tooltip-time';
            header.textContent = new Date(parsePlotlyDate(points[0].x)).toLocaleString();
            tooltip.appendChild(header);
            for (const point of points.sort((a, b) => a.curveNumber - b.curveNumber)) {
                const row = document.createElement('div');
                row.className = 'hover-tooltip-row';
                const key = document.createElement('span');
                key.className = 'hover-tooltip-key';
                const style = point.fullData;
                key.style.borderColor = (style.mode === 'markers' ? style.marker.color : style.line.color) || 'currentColor';
                const value = document.createElement('strong');
                value.textContent = formatHoverValue(point.y, (point.data.meta || {}).hoverFormat) + (point.text ? ` (${point.text})` : '');
                const name = document.createElement('span');
                name.className = 'hover-tooltip-name';
                name.textContent = point.data.name || '';
                row.append(key, value, name);
                tooltip.appendChild(row);
            }
            tooltip.style.display = 'block';
            if (eventData.event) place(eventData.event.clientX, eventData.event.clientY);
        });
        plotDiv.on('plotly_unhover', () => { tooltip.style.display = 'none'; });
        plotDiv.addEventListener('mousemove', (event) => {
            if (tooltip.style.display === 'block') place(event.clientX, event.clientY);
        });
        plotDiv.addEventListener('mouseleave', () => { tooltip.style.display = 'none'; });
        plotDiv.on('plotly_click', (eventData) => {
            if (eventData.event.button !== 1 || eventData.points.length === 0) return;
            const lineNum = eventData.points[0].customdata;
            if (lineNum !== undefined && lineNum >= 0) {
                eventData.event.preventDefault();
                handlers.current.onPointClick(lineNum);
            }
        });
    }, [visible, chart, layout, data, view, range, localRange, uiRevision, size]);

    return (
        <>
            <div ref={chartRef} className="plotly-chart-container"></div>
            <div ref={tooltipRef} className="hover-tooltip" role="tooltip"></div>
        </>
    );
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
// How far marker lines rise above the plot area, and the height of one row of labels there (px)
const MARKER_STUB = 6;
const MARKER_LABEL_ROW = 13;

function createEventMarkers(view, theme, { showIdle, showPrints }) {
    const shapes = [], annotations = [];
    const palette = PLOT_COLORS[theme] || PLOT_COLORS.light;
    // Marker lines poke out above the plot area and carry their label there, clear of the data
    const stub = (x, height, line) => shapes.push({ type: 'line', x0: x, x1: x, yref: 'paper', ysizemode: 'pixel', yanchor: 1, y0: 0, y1: height, line });

    if (showIdle) {
        for (const [start, end] of view.idlePeriods) {
            shapes.push({ type: 'rect', layer: 'below', x0: start, x1: end, y0: 0, y1: 1, yref: 'paper', fillcolor: palette.idleBand, line: { width: 0 } });
        }
    }

    if (showPrints) {
        const edge = (x) => shapes.push({ type: 'line', layer: 'below', x0: x, x1: x, y0: 0, y1: 1, yref: 'paper', line: { color: palette.printEdge, width: 1 } });
        for (const print of view.prints) {
            // Paused stretches are left unshaded
            let segmentStart = print.start;
            for (const [pauseStart, pauseEnd] of [...print.pauses, [print.end, print.end]]) {
                if (pauseStart > segmentStart) {
                    shapes.push({ type: 'rect', layer: 'below', x0: segmentStart, x1: pauseStart, y0: 0, y1: 1, yref: 'paper', fillcolor: palette.printBand, line: { width: 0 } });
                    edge(segmentStart);
                    edge(pauseStart);
                }
                segmentStart = pauseEnd;
            }
            const outcome = PRINT_OUTCOMES[print.outcome] || { icon: '', label: print.outcome };
            stub(print.start, MARKER_STUB + MARKER_LABEL_ROW, { color: palette.printEdge, width: 1 });
            annotations.push({
                x: print.start, y: 1, yref: 'paper', xanchor: 'left', yanchor: 'bottom', yshift: MARKER_STUB, xshift: 2, showarrow: false,
                text: `Print ${print.id} ${outcome.icon}`, font: { color: palette.mutedText, size: 10 },
                hovertext: `Print ${print.id}: ${formatDuration(print.end - print.start)}, ${outcome.label}` +
                    (print.pauses.length ? `, paused ${print.pauses.length}×` : ''),
                bgcolor: 'rgba(0,0,0,0)'
            });
        }
    }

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

    // Line types actually drawn, for the shading key
    const eventTypes = new Set();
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
        const color = palette.events[event.type] || palette.events.start;
        // Emergency stops get a solid, heavier line so they stand out from ordinary shutdowns
        const style = EVENT_LINES[event.type] || EVENT_LINES.start;
        shapes.push({ type: 'line', x0: event.time, x1: event.time, y0: 0, y1: 1, yref: 'paper', line: { color, width: style.width, dash: style.dash } });
        eventTypes.add(event.type);
        // MCU failures sit next to the shutdown they cause; keep their label on a second row
        const rise = MARKER_STUB + (event.type === 'mcu' ? MARKER_LABEL_ROW : 0);
        stub(event.time, rise, { color, width: style.width, dash: style.dash });
        annotations.push({
            x: event.time, y: 1, yref: 'paper', yanchor: 'bottom', xanchor: 'center', showarrow: false, yshift: rise,
            // Opaque (the card colour), so a taller neighbouring line doesn't strike through the text
            text: label, font: { color, size: 10 }, hovertext: hoverText, bgcolor: theme === 'dark' ? '#2a2a2a' : '#ffffff', borderpad: 0
        });
    }
    return { shapes, annotations, eventTypes: [...eventTypes] };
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
 * Key for the chart backgrounds and event lines. The two shading entries
 * double as their on/off toggles.
 */
const ShadingKey = ({ markers, theme, showIdle, onShowIdleToggle, showPrints, onShowPrintsToggle }) => {
    const palette = PLOT_COLORS[theme] || PLOT_COLORS.light;
    const eventTypes = Object.keys(EVENT_LINES).filter(type => markers.eventTypes.includes(type));
    return (
        <div className="shading-key">
            <label className="key-item" title="Gaps of a minute or more with no Stats output (klippy only logs Stats while a heater or motion is active)">
                <input type="checkbox" checked={showIdle} onChange={onShowIdleToggle} />
                <span className="key-swatch" style={{ backgroundColor: palette.idleBand }}></span>
                Idle (no Stats ≥ {LOGIC_CONSTANTS.IDLE_GAP} s)
            </label>
            <label className="key-item" title="virtual_sdcard print jobs; pauses are left unshaded">
                <input type="checkbox" checked={showPrints} onChange={onShowPrintsToggle} />
                <span className="key-swatch" style={{ backgroundColor: palette.printBand, borderLeft: `1px solid ${palette.printEdge}`, borderRight: `1px solid ${palette.printEdge}` }}></span>
                Print
            </label>
            {eventTypes.length > 0 && <span className="key-divider"></span>}
            {eventTypes.map(type => (
                <span key={type} className="key-item">
                    <span className="key-line" style={{ borderLeft: `${EVENT_LINES[type].width >= 2 ? 3 : 2}px ${EVENT_LINES[type].dash === 'solid' ? 'solid' : 'dotted'} ${palette.events[type]}` }}></span>
                    {EVENT_LINES[type].label}
                </span>
            ))}
        </div>
    );
};

/**
 * Session Dropdown
 */
const ControlsBar = ({ filename, logData, selectedSession, onSessionChange, syncZoom, onSyncZoomToggle, children }) => {
    if (!filename) return null;
    const { sessions, prints, meta } = logData;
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
            <div className="log-meta">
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
            </div>
            <div className="sync-zoom-toggle">
                <label htmlFor="sync-zoom-checkbox">Sync Zoom</label>
                <input type="checkbox" id="sync-zoom-checkbox" checked={syncZoom} onChange={onSyncZoomToggle} />
            </div>
            {children}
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
 * Dashboard layout: rows of one or two chart ids (two sit side by side at
 * half width) plus hidden ids, kept in localStorage so it carries over to
 * other logs from the same printer.
 */
const LAYOUT_STORAGE_KEY = 'klippy-log-visualizer.dashboard-layout';
const EMPTY_LAYOUT = { rows: [], hidden: [] };

function loadDashboardLayout() {
    try {
        const saved = JSON.parse(localStorage.getItem(LAYOUT_STORAGE_KEY));
        if (saved && Array.isArray(saved.rows)) return { rows: saved.rows, hidden: saved.hidden || [] };
    } catch (e) {
        // Storage unavailable or corrupt: start from the default layout
    }
    return EMPTY_LAYOUT;
}

function saveDashboardLayout(layout) {
    try {
        localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(layout));
    } catch (e) {
        // Not persisted (private mode, blocked storage); the layout still applies this session
    }
}

/**
 * Rows of chart ids for the charts in view. Saved rows keep their order and
 * pairing; a chart the saved layout doesn't know gets its own row right
 * after the chart it follows by default, so new sensors land next to the
 * other sensors.
 */
function arrangeRows(charts, savedRows) {
    const known = new Set(charts.map(chart => chart.key));
    const rows = savedRows.map(row => row.filter(id => known.has(id))).filter(row => row.length);
    const placed = new Set(rows.flat());
    charts.forEach((chart, k) => {
        if (placed.has(chart.key)) return;
        let at = 0;
        for (let j = k - 1; j >= 0; j--) {
            const row = rows.findIndex(ids => ids.includes(charts[j].key));
            if (row >= 0) {
                at = row + 1;
                break;
            }
        }
        rows.splice(at, 0, [chart.key]);
        placed.add(chart.key);
    });
    return rows;
}

// Saved single-chart rows in the built-in order produce the default layout.
function hasDefaultRows(rows, chartOrder) {
    let nextIndex = 0;
    for (const row of rows) {
        if (row.length !== 1) return false;
        const index = chartOrder.indexOf(row[0], nextIndex);
        if (index < 0) return false;
        nextIndex = index + 1;
    }
    return true;
}

/**
 * Move chart `id` next to `targetId`: above/below as its own full-width row,
 * or left/right to share the target's row. A partner the target already had
 * keeps its side but moves to a row of its own.
 */
function moveInRows(rows, id, targetId, zone) {
    const next = rows.map(row => row.filter(x => x !== id)).filter(row => row.length);
    const at = next.findIndex(row => row.includes(targetId));
    if (at < 0) return rows;
    if (zone === 'above' || zone === 'below') {
        next.splice(zone === 'above' ? at : at + 1, 0, [id]);
        return next;
    }
    const row = next[at];
    const replacement = [zone === 'left' ? [id, targetId] : [targetId, id]];
    const partner = row.find(x => x !== targetId);
    if (partner !== undefined) {
        if (row.indexOf(partner) < row.indexOf(targetId)) replacement.unshift([partner]);
        else replacement.push([partner]);
    }
    next.splice(at, 1, ...replacement);
    return next;
}

/**
 * Where a drop on a card lands, from the pointer position: the outer quarters
 * pair the charts side by side, otherwise the top or bottom half places a
 * full-width row above or below.
 */
function dropZoneAt(rect, clientX, clientY) {
    const x = (clientX - rect.left) / rect.width;
    if (x < 0.25) return 'left';
    if (x > 0.75) return 'right';
    return clientY < rect.top + rect.height / 2 ? 'above' : 'below';
}

/**
 * Actual Chart Data Handling
 */
const Dashboard = ({ logData, theme, filename, selectedSession, onSessionChange, syncZoom, onSyncZoomToggle, showIdle, onShowIdleToggle, showPrints, onShowPrintsToggle, onPointClick }) => {
  const [xAxisRange, setXAxisRange] = useState(null);
  const [layout, setLayout] = useState(loadDashboardLayout);
  const [dragging, setDragging] = useState(null);
  const [dropTarget, setDropTarget] = useState(null);

  useEffect(() => {
      setXAxisRange(null);
  }, [logData, selectedSession]);

  useEffect(() => saveDashboardLayout(layout), [layout]);

  const view = useMemo(() => getView(logData, selectedSession), [logData, selectedSession]);
  const data = useMemo(() => ({ time: logData.time, line: logData.line }), [logData]);
  const markers = useMemo(() => createEventMarkers(view, theme, { showIdle, showPrints }), [view, theme, showIdle, showPrints]);
  const resolved = useMemo(() => builtinChartSpecs(logData).map(spec => ({ spec, series: resolveSeries(spec, logData) })), [logData]);
  const defaultChartOrder = useMemo(() => resolved.map(({ spec }) => spec.id), [resolved]);
  const charts = useMemo(() => view.timeRange ? chartsForView(resolved, view) : [], [resolved, view]);
  const rows = useMemo(() => arrangeRows(charts, layout.rows), [charts, layout.rows]);
  const visibleRows = rows.map(row => row.filter(id => !layout.hidden.includes(id))).filter(row => row.length);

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

  const toggleHidden = (id) => setLayout(prev => ({
      ...prev,
      hidden: prev.hidden.includes(id) ? prev.hidden.filter(x => x !== id) : [...prev.hidden, id]
  }));
  const resetLayout = () => setLayout(EMPTY_LAYOUT);

  const updateLayoutRows = (nextRows) => {
      const updatedIds = new Set(nextRows.flat());
      // Keep saved rows for charts outside the update, including charts from other logs.
      setLayout(prev => {
          const remainingRows = prev.rows.map(row => row.filter(id => !updatedIds.has(id))).filter(row => row.length);
          const savedRows = [...nextRows, ...remainingRows];
          return { ...prev, rows: hasDefaultRows(savedRows, defaultChartOrder) ? EMPTY_LAYOUT.rows : savedRows };
      });
  };

  const setChartsPerRow = (count) => {
      const ids = visibleRows.flat();
      const nextRows = [];
      for (let i = 0; i < ids.length; i += count) nextRows.push(ids.slice(i, i + count));
      if (nextRows.length === visibleRows.length && nextRows.every((row, i) => row.length === visibleRows[i].length)) return;
      updateLayoutRows(nextRows);
  };

  const moveChart = (id, targetId, zone) => {
      if (id !== targetId) updateLayoutRows(moveInRows(rows, id, targetId, zone));
  };

  const handleDragStart = (e, id) => {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', id);
      const card = e.currentTarget.closest('.plotly-wrapper');
      if (card) e.dataTransfer.setDragImage(card, 20, 20);
      // Changing the DOM inside dragstart cancels the drag in Chrome; show the drop zones right after
      setTimeout(() => setDragging(id), 0);
  };
  const handleDragOver = (e, id) => {
      if (!dragging || dragging === id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const zone = dropZoneAt(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
      if (!dropTarget || dropTarget.id !== id || dropTarget.zone !== zone) setDropTarget({ id, zone });
  };
  const handleDrop = (e, id) => {
      e.preventDefault();
      if (dragging && dropTarget && dropTarget.id === id) moveChart(dragging, id, dropTarget.zone);
      setDragging(null);
      setDropTarget(null);
  };
  const handleDragEnd = () => {
      setDragging(null);
      setDropTarget(null);
  };

  const chartByKey = new Map(charts.map(chart => [chart.key, chart]));
  const hiddenCharts = charts.filter(chart => layout.hidden.includes(chart.key));
  const customized = layout.hidden.length > 0 || !hasDefaultRows(layout.rows, defaultChartOrder);
  // Above/below lands as a full-width row, so the whole target row gets the edge highlight
  const targetRow = dropTarget && rows.find(row => row.includes(dropTarget.id));
  const dropEdge = (id) => {
      if (!dropTarget) return '';
      if (dropTarget.zone === 'above' || dropTarget.zone === 'below') return targetRow && targetRow.includes(id) ? `drop-${dropTarget.zone}` : '';
      return dropTarget.id === id ? `drop-${dropTarget.zone}` : '';
  };
  const cards = visibleRows.flatMap(row => row.map(id => ({ chart: chartByKey.get(id), half: row.length === 2 })));

  return (
    <div className="dashboard">
      <ControlsBar
        filename={filename}
        logData={logData}
        selectedSession={selectedSession}
        onSessionChange={onSessionChange}
        syncZoom={syncZoom}
        onSyncZoomToggle={onSyncZoomToggle}
      >
          <div className="dashboard-overlay-bar">
              {view.timeRange && (
                  <ShadingKey markers={markers} theme={theme} showIdle={showIdle} onShowIdleToggle={onShowIdleToggle}
                      showPrints={showPrints} onShowPrintsToggle={onShowPrintsToggle} />
              )}
              <div className="dashboard-layout-actions" role="group" aria-label="Chart layout">
                  <button type="button" aria-label="Two charts per row" title="Two charts per row"
                      onClick={() => setChartsPerRow(2)} disabled={cards.length < 2}>
                      <span className="chart-layout-icon two-columns" aria-hidden="true">
                          <span /><span /><span /><span />
                      </span>
                  </button>
                  <button type="button" aria-label="One chart per row" title="One chart per row"
                      onClick={() => setChartsPerRow(1)} disabled={cards.length < 2}>
                      <span className="chart-layout-icon" aria-hidden="true">
                          <span /><span /><span /><span />
                      </span>
                  </button>
                  <button type="button" className="reset-layout-button" onClick={resetLayout} disabled={!customized}>
                      Reset layout
                  </button>
              </div>
          </div>
      </ControlsBar>
      {!logData.meta.hasStats && (
          <div className="notice">
              This log contains no <code>Stats</code> lines. They are only logged while the printer is active, and Kalico can disable them with <code>log_statistics: False</code> or <code>minimal_logging: True</code> in <code>[danger_options]</code>.
          </div>
      )}
      {hiddenCharts.length > 0 && (
          <div className="layout-bar">
              <span>Hidden charts:</span>
              {hiddenCharts.map(chart => (
                  <button key={chart.key} className="chip" title="Show this chart again" onClick={() => toggleHidden(chart.key)}>
                      {chart.title} ↺
                  </button>
              ))}
          </div>
      )}
      <div className="chart-grid">
          {cards.map(({ chart, half }) => (
              <div key={chart.key} className={`plotly-wrapper ${half ? 'half' : ''} ${dragging === chart.key ? 'dragging' : ''} ${dropEdge(chart.key)}`}
                  data-chart={chart.key} onDragOver={e => handleDragOver(e, chart.key)} onDrop={e => handleDrop(e, chart.key)}>
                  <div className="chart-toolbar">
                      <span className="drag-handle" draggable="true" title="Drag onto another chart to move it"
                          onDragStart={e => handleDragStart(e, chart.key)} onDragEnd={handleDragEnd}>⠿</span>
                      <button title="Hide chart" onClick={() => toggleHidden(chart.key)}>✕</button>
                  </div>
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
 * Config dump lines split into [sections]. Lines before the first header (rare)
 * form a "(top)" section.
 */
function splitConfigSections(lines) {
    const sections = [];
    let current = null;
    lines.forEach((text, offset) => {
        const header = text.match(/^\[([^\]]+)\]\s*$/);
        if (header) {
            current = { name: header[1], offset, lines: [] };
            sections.push(current);
            return;
        }
        if (!current) {
            if (!text.trim()) return;
            current = { name: '(top)', offset, lines: [] };
            sections.push(current);
        }
        current.lines.push(text);
    });
    for (const section of sections) {
        while (section.lines.length && !section.lines[section.lines.length - 1].trim()) section.lines.pop();
        section.keys = section.lines.filter(line => /^[A-Za-z0-9_.-]+\s*[:=]/.test(line)).length;
    }
    return sections;
}

/**
 * Section kind used for grouping: the first word of its name, with numbered
 * or lettered variants folded together (stepper_x/_y/_z, extruder/extruder1).
 */
function configSectionType(name) {
    const first = name.split(' ')[0];
    if (/^stepper_/.test(first)) return 'stepper';
    if (/^extruder\d*$/.test(first)) return 'extruder';
    return first;
}

/**
 * Sections grouped by type in order of first appearance. Types with a single
 * section stay ungrouped.
 */
function groupConfigSections(sections) {
    const groups = [];
    const byType = new Map();
    for (const section of sections) {
        const type = configSectionType(section.name);
        let group = byType.get(type);
        if (!group) {
            group = { type, sections: [] };
            byType.set(type, group);
            groups.push(group);
        }
        group.sections.push(section);
    }
    return groups;
}

/**
 * Text with case-insensitive matches of `query` wrapped in <mark>.
 */
function highlightText(text, query) {
    if (!query) return text;
    const parts = [];
    const lower = text.toLowerCase();
    let from = 0, at;
    while ((at = lower.indexOf(query, from)) >= 0) {
        if (at > from) parts.push(text.slice(from, at));
        parts.push(<mark key={at}>{text.slice(at, at + query.length)}</mark>);
        from = at + query.length;
    }
    parts.push(text.slice(from));
    return parts;
}

const ConfigLine = ({ text, query }) => {
    if (/^\s*[#;]/.test(text)) return <div className="cfg-line cfg-comment">{highlightText(text, query)}</div>;
    const kv = text.match(/^([A-Za-z0-9_.-]+)(\s*[:=]\s*)(.*)$/);
    if (!kv) return <div className="cfg-line">{highlightText(text, query) || ' '}</div>;
    return (
        <div className="cfg-line">
            <span className="cfg-key">{highlightText(kv[1], query)}</span>
            <span className="cfg-sep">{kv[2]}</span>
            {highlightText(kv[3], query)}
        </div>
    );
};

const ConfigSection = ({ section, dumpLine, open, onToggle, query, onShowLines }) => (
    <div className={`cfg-section ${open ? 'open' : ''}`}>
        <div className="cfg-section-header" onClick={onToggle}>
            <span className="cfg-caret">{open ? '▾' : '▸'}</span>
            <span className="cfg-section-name">[{highlightText(section.name, query)}]</span>
            <span className="cfg-count">{section.keys} {section.keys === 1 ? 'key' : 'keys'}</span>
            <button className="link-button cfg-log-link" onClick={e => { e.stopPropagation(); onShowLines(dumpLine + 1 + section.offset); }}>
                log line {dumpLine + 2 + section.offset}
            </button>
        </div>
        {open && (
            <div className="cfg-body">
                {section.lines.map((line, k) => <ConfigLine key={k} text={line} query={query} />)}
            </div>
        )}
    </div>
);

/**
 * Config tab: the config dump(s) klippy logs at startup, as collapsible
 * sections grouped by type, with search.
 */
const ConfigViewer = ({ logData, onShowLines }) => {
    const configs = logData.info.configs;
    const [dumpIndex, setDumpIndex] = useState(configs.length - 1);
    const [query, setQuery] = useState('');
    const [openSections, setOpenSections] = useState(() => new Set());
    const [openGroups, setOpenGroups] = useState(() => new Set());

    const dump = configs[Math.min(dumpIndex, configs.length - 1)];
    const sections = useMemo(() => splitConfigSections(dump.text), [dump]);
    const groups = useMemo(() => groupConfigSections(sections), [sections]);
    const needle = query.trim().toLowerCase();
    const matches = useMemo(() => {
        if (!needle) return null;
        return new Set(sections.filter(section =>
            section.name.toLowerCase().includes(needle) || section.lines.some(line => line.toLowerCase().includes(needle))));
    }, [sections, needle]);

    const toggle = (setter, key) => setter(prev => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key); else next.add(key);
        return next;
    });
    const expandAll = () => {
        setOpenSections(new Set(sections.map(section => section.offset)));
        setOpenGroups(new Set(groups.map(group => group.type)));
    };
    const collapseAll = () => {
        setOpenSections(new Set());
        setOpenGroups(new Set());
    };
    const download = () => {
        const blob = new Blob([dump.text.join('\n') + '\n'], { type: 'text/plain' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `printer-config${dump.session !== null ? `-session-${dump.session}` : ''}.cfg`;
        link.click();
        URL.revokeObjectURL(link.href);
    };
    const describeDump = (config) => {
        const session = config.session !== null ? logData.sessions.find(s => s.id === config.session) : null;
        return session ? `Session ${session.id} (${formatTime(session.startTime)})` : 'Log rollover header (previous run)';
    };

    // While searching, only matching sections show, and they're open
    const isOpen = (section) => matches ? true : openSections.has(section.offset);
    const renderSection = (section) => (
        <ConfigSection key={section.offset} section={section} dumpLine={dump.line} query={needle}
            open={isOpen(section)} onToggle={() => toggle(setOpenSections, section.offset)} onShowLines={onShowLines} />
    );

    return (
        <div className="config-viewer">
            <div className="config-toolbar">
                {configs.length > 1 && (
                    <select value={dumpIndex} onChange={e => setDumpIndex(+e.target.value)} title="klippy logs the config at every start">
                        {configs.map((config, k) => <option key={config.line} value={k}>{describeDump(config)}</option>)}
                    </select>
                )}
                <input type="search" placeholder="Search sections, keys and values…" value={query} onChange={e => setQuery(e.target.value)} />
                <button onClick={expandAll}>Expand all</button>
                <button onClick={collapseAll}>Collapse all</button>
                <button onClick={download} title="The merged config klippy was running with (includes resolved)">Download .cfg</button>
                <span className="config-summary">
                    {matches ? `${matches.size} of ${sections.length} sections match` : `${sections.length} sections, ${dump.text.length} lines`}
                </span>
            </div>
            <div className="config-sections">
                {groups.map(group => {
                    const shown = matches ? group.sections.filter(section => matches.has(section)) : group.sections;
                    if (shown.length === 0) return null;
                    if (group.sections.length === 1) return renderSection(shown[0]);
                    const open = matches ? true : openGroups.has(group.type);
                    return (
                        <div key={group.type} className="cfg-group">
                            <div className="cfg-group-header" onClick={() => toggle(setOpenGroups, group.type)}>
                                <span className="cfg-caret">{open ? '▾' : '▸'}</span>
                                <span className="cfg-section-name">{group.type}</span>
                                <span className="cfg-count">{matches ? `${shown.length} of ${group.sections.length}` : group.sections.length} sections</span>
                            </div>
                            {open && <div className="cfg-group-body">{shown.map(renderSection)}</div>}
                        </div>
                    );
                })}
            </div>
        </div>
    );
};

/**
 * Toolbar-style "Open log" button (hidden file input).
 */
const OpenLogButton = ({ onFileLoaded, filename }) => {
    const inputRef = useRef(null);
    return (
        <div className="open-log">
            {filename && <span className="open-log-name" title={filename}>{filename}</span>}
            <button className="open-log-button" onClick={() => inputRef.current.click()} title="Open a klippy.log (or drop one anywhere on the page)">
                📂 Open log
            </button>
            {/* No accept filter: rolled-over logs end in a timestamp (klippy.log.2026-09-22_05-54-29), which no extension list can match */}
            <input type="file" ref={inputRef} hidden
                onChange={e => {
                    const file = e.target.files[0];
                    if (file) onFileLoaded(file);
                    // Allow opening the same file again
                    e.target.value = '';
                }} />
        </div>
    );
};

/**
 * Full-window drop target, shown while a file is dragged over the page. Only
 * file drags count, so dragging dashboard charts around doesn't trigger it.
 */
const DropOverlay = ({ onFileLoaded }) => {
    const [active, setActive] = useState(false);
    useEffect(() => {
        // dragenter/dragleave also fire for every child element crossed, so count depth
        let depth = 0;
        const isFileDrag = (e) => e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
        const onEnter = (e) => {
            if (!isFileDrag(e)) return;
            depth++;
            setActive(true);
        };
        const onLeave = (e) => {
            if (!isFileDrag(e)) return;
            depth = Math.max(0, depth - 1);
            if (depth === 0) setActive(false);
        };
        const onOver = (e) => {
            if (isFileDrag(e)) e.preventDefault();
        };
        const onDrop = (e) => {
            if (!isFileDrag(e)) return;
            e.preventDefault();
            depth = 0;
            setActive(false);
            const file = e.dataTransfer.files[0];
            if (file) onFileLoaded(file);
        };
        window.addEventListener('dragenter', onEnter);
        window.addEventListener('dragleave', onLeave);
        window.addEventListener('dragover', onOver);
        window.addEventListener('drop', onDrop);
        return () => {
            window.removeEventListener('dragenter', onEnter);
            window.removeEventListener('dragleave', onLeave);
            window.removeEventListener('dragover', onOver);
            window.removeEventListener('drop', onDrop);
        };
    }, [onFileLoaded]);
    if (!active) return null;
    return (
        <div className="drop-overlay">
            <div className="drop-overlay-message">Drop <code>klippy.log</code> to open it</div>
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
 * Log Explorer: the whole log as a virtualized list. Only the rows on screen
 * are rendered; their text is fetched from the worker in chunks.
 */
const LOG_ROW_HEIGHT = 20;
// Line number + time columns, pinned while the log scrolls sideways (matches .log-row-gutter)
const LOG_GUTTER_WIDTH = 136;
const LOG_CHUNK_ROWS = 200;
const LOG_CHUNK_CACHE = 60;
// Browsers cap element heights (~17M px in Firefox); taller logs scroll a scaled spacer
const LOG_MAX_SCROLL_HEIGHT = 8000000;

function formatClock(ms) {
    return ms === ms ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '';
}

/**
 * Stats line broken out by device: [{ device, pairs: [[key, value]] }].
 */
function parseStatsForDisplay(text) {
    const m = text.match(/^Stats ([\d.]+):(.*)$/);
    if (!m) return null;
    const groups = [{ device: 'host', pairs: [] }];
    for (const token of m[2].split(' ')) {
        if (!token) continue;
        const eq = token.indexOf('=');
        if (eq < 0) groups.push({ device: token.replace(/:$/, ''), pairs: [] });
        else groups[groups.length - 1].pairs.push([token.slice(0, eq), token.slice(eq + 1)]);
    }
    return { uptime: m[1], groups: groups.filter(group => group.pairs.length) };
}

function highlightMatches(text, needle) {
    if (!needle) return text;
    return highlightText(text, needle);
}

const LogExplorer = ({ logData, request, target }) => {
    const [hideStats, setHideStats] = useState(false);
    const [scrollTop, setScrollTop] = useState(0);
    const [viewport, setViewport] = useState(0);
    const [maxChars, setMaxChars] = useState(0);
    const [cacheVersion, setCacheVersion] = useState(0);
    const [selected, setSelected] = useState(null);
    const [highlightLine, setHighlightLine] = useState(null);
    const [selectedText, setSelectedText] = useState(null);
    const [search, setSearch] = useState({ query: '', ran: '', matches: null, total: 0, index: -1, busy: false });
    const [jumpLine, setJumpLine] = useState('');
    const [jumpTime, setJumpTime] = useState('');
    const containerRef = useRef(null);
    const cache = useRef(new Map());
    const pending = useRef(new Set());
    const pendingJump = useRef(null);

    const nonStats = logData.nonStatsLines;
    const rowCount = hideStats ? nonStats.length : logData.lineCount;
    const rowToLine = (row) => hideStats ? nonStats[row] : row;
    const lineToRow = (line) => hideStats ? Math.min(lowerBound(nonStats, line), nonStats.length - 1) : line;

    // Time of the nearest Stats line (or printer start) at or before each line
    const anchors = useMemo(() => {
        const pairs = [];
        for (let i = 0; i < logData.line.length; i++) pairs.push([logData.line[i], logData.time[i]]);
        for (const session of logData.sessions) pairs.push([session.startLine, session.startTime]);
        pairs.sort((a, b) => a[0] - b[0]);
        return { lines: Float64Array.from(pairs, p => p[0]), times: Float64Array.from(pairs, p => p[1]) };
    }, [logData]);
    const timeForLine = (line) => {
        const i = upperBound(anchors.lines, line) - 1;
        return i >= 0 ? anchors.times[i] : NaN;
    };
    const isStatsLine = (line) => {
        // Stats lines are exactly the lines missing from the non-Stats index
        const i = lowerBound(nonStats, line);
        return nonStats[i] !== line;
    };

    const landmarks = useMemo(() => {
        const eventLabel = { shutdown: 'Shutdown', estop: 'E-STOP', mcu: 'MCU' };
        return [
            ...logData.sessions.map(s => ({ line: s.startLine, label: s.type === 'implicit' ? `Session ${s.id} (post-shutdown)` : `Session ${s.id} start` })),
            ...logData.prints.flatMap(p => [
                { line: p.startLine, label: `Print ${p.id} start` },
                p.endLine >= 0 ? { line: p.endLine, label: `Print ${p.id} end (${p.outcome})` } : null
            ]),
            ...logData.events.filter(e => eventLabel[e.type]).map(e => ({ line: e.line, label: `${eventLabel[e.type]}: ${e.text.replace(/<br>/g, ' ').replace(/^(Shutdown|Emergency stop):\s*/, '')}` })),
            ...logData.info.configs.map(c => ({ line: c.line, label: 'Config dump' }))
        ].filter(Boolean).sort((a, b) => a.line - b.line);
    }, [logData]);

    // Scroll geometry (scaled when the log is taller than a browser allows)
    const contentHeight = rowCount * LOG_ROW_HEIGHT;
    const spacerHeight = Math.min(contentHeight, LOG_MAX_SCROLL_HEIGHT);
    const scale = spacerHeight > viewport && contentHeight > spacerHeight ? (contentHeight - viewport) / (spacerHeight - viewport) : 1;
    const offset = scrollTop * scale;
    const firstRow = Math.max(0, Math.floor(offset / LOG_ROW_HEIGHT));
    const lastRow = Math.min(rowCount, firstRow + Math.ceil(viewport / LOG_ROW_HEIGHT) + 1);

    useEffect(() => {
        cache.current.clear();
        pending.current.clear();
        setCacheVersion(v => v + 1);
    }, [logData, hideStats]);

    useEffect(() => setMaxChars(0), [logData]);

    useEffect(() => {
        const el = containerRef.current;
        const observer = new ResizeObserver(([entry]) => setViewport(entry.contentRect.height));
        observer.observe(el);
        return () => observer.disconnect();
    }, []);

    // Fetch the chunks around the visible rows
    useEffect(() => {
        const first = Math.floor(Math.max(0, firstRow - 50) / LOG_CHUNK_ROWS);
        const last = Math.floor(Math.min(rowCount - 1, lastRow + 50) / LOG_CHUNK_ROWS);
        const filter = hideStats;
        for (let chunk = first; chunk <= last; chunk++) {
            const key = `${filter}:${chunk}`;
            if (cache.current.has(key) || pending.current.has(key)) continue;
            pending.current.add(key);
            request('lines', { start: chunk * LOG_CHUNK_ROWS, end: (chunk + 1) * LOG_CHUNK_ROWS, hideStats: filter }).then(rows => {
                pending.current.delete(key);
                cache.current.set(key, rows);
                // The horizontal scroll width only ever grows, so it doesn't jump around while scrolling
                const longest = rows.reduce((max, row) => Math.max(max, row[1].length), 0);
                setMaxChars(prev => Math.max(prev, longest));
                // Keep memory bounded: drop the oldest chunks
                while (cache.current.size > LOG_CHUNK_CACHE) cache.current.delete(cache.current.keys().next().value);
                setCacheVersion(v => v + 1);
            }).catch(() => pending.current.delete(key));
        }
    }, [firstRow, lastRow, rowCount, hideStats, cacheVersion, request]);

    const rowData = (row) => {
        const chunk = cache.current.get(`${hideStats}:${Math.floor(row / LOG_CHUNK_ROWS)}`);
        return chunk ? chunk[row % LOG_CHUNK_ROWS] : null;
    };

    const scrollToLine = (line, align = 'center') => {
        const el = containerRef.current;
        if (!el) return;
        const row = lineToRow(line);
        const y = align === 'top' ? row * LOG_ROW_HEIGHT : row * LOG_ROW_HEIGHT - viewport / 2 + LOG_ROW_HEIGHT / 2;
        el.scrollTop = Math.max(0, y / scale);
    };

    // Jumps may need Stats lines shown first; they run once the view has settled
    const jumpTo = (line, { select = true } = {}) => {
        // Also rejects NaN, from an empty "Line #" box
        if (!Number.isInteger(line) || line < 0 || line >= logData.lineCount) return;
        if (hideStats && isStatsLine(line)) setHideStats(false);
        pendingJump.current = { line, select, highlight: true, align: 'center', needsLine: true };
        setCacheVersion(v => v + 1);
    };
    // Showing or hiding Stats keeps the same part of the log on screen
    const toggleHideStats = (hide) => {
        pendingJump.current = { line: rowToLine(firstRow) ?? 0, select: false, highlight: false, align: 'top', needsLine: false };
        setHideStats(hide);
    };
    useEffect(() => {
        const jump = pendingJump.current;
        if (!jump || !viewport) return;
        if (jump.needsLine && hideStats && isStatsLine(jump.line)) return;
        pendingJump.current = null;
        scrollToLine(jump.line, jump.align);
        if (jump.highlight) setHighlightLine(jump.line);
        if (jump.select) setSelected(jump.line);
    });

    useEffect(() => {
        if (target) jumpTo(target.line);
    }, [target]);

    // Full text of the selected line for the detail pane
    useEffect(() => {
        if (selected === null) return setSelectedText(null);
        let cancelled = false;
        request('lines', { start: selected, end: selected + 1, hideStats: false }).then(rows => {
            if (!cancelled) setSelectedText(rows.length ? rows[0][1] : null);
        });
        return () => { cancelled = true; };
    }, [selected, request]);

    const runSearch = async (direction = 1) => {
        const query = search.query.trim();
        if (!query) return;
        let { matches, total, index } = search;
        if (search.ran !== `${query}\u0000${hideStats}`) {
            setSearch(prev => ({ ...prev, busy: true }));
            ({ matches, total } = await request('search', { query, hideStats }));
            index = -1;
            // Start from the first match at or after what's on screen
            const fromLine = rowToLine(firstRow) ?? 0;
            const next = lowerBound(matches, fromLine);
            index = direction > 0 ? next - 1 : next;
        }
        if (!matches.length) {
            setSearch(prev => ({ ...prev, ran: `${query}\u0000${hideStats}`, matches, total, index: -1, busy: false }));
            return;
        }
        index = (index + direction + matches.length) % matches.length;
        setSearch(prev => ({ ...prev, ran: `${query}\u0000${hideStats}`, matches, total, index, busy: false }));
        jumpTo(matches[index], { select: false });
    };

    const [minTime, maxTime] = logData.time.length ? [logData.time[0], logData.time[logData.time.length - 1]] : [NaN, NaN];
    // datetime-local wants local wall time without a zone
    const toLocalInput = (ms) => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 19);
    const jumpToTime = () => {
        const t = new Date(jumpTime || toLocalInput(minTime)).getTime();
        if (!(t === t) || !logData.time.length) return;
        const i = Math.min(lowerBound(logData.time, t), logData.time.length - 1);
        jumpTo(logData.line[i]);
    };

    const needle = search.ran ? search.query.trim().toLowerCase() : '';
    const currentMatch = search.matches && search.index >= 0 ? search.matches[search.index] : null;
    const rows = [];
    for (let row = firstRow; row < lastRow; row++) {
        const data = rowData(row);
        const line = data ? data[0] : rowToLine(row);
        const text = data ? data[1] : '';
        const classes = ['log-row'];
        if (text.startsWith('Stats ')) classes.push('stats');
        if (line === highlightLine) classes.push('target');
        if (line === selected) classes.push('selected');
        if (line === currentMatch) classes.push('current-match');
        rows.push(
            <div key={line} className={classes.join(' ')} style={{ top: scrollTop + row * LOG_ROW_HEIGHT - offset }}
                onClick={() => setSelected(line)}>
                <span className="log-row-gutter">
                    <span className="log-row-number">{line + 1}</span>
                    <span className="log-row-time" title={formatTime(timeForLine(line))}>{formatClock(timeForLine(line))}</span>
                </span>
                <span className="log-row-text">{data ? highlightMatches(text, needle) : '…'}</span>
            </div>
        );
    }

    const stats = selectedText ? parseStatsForDisplay(selectedText) : null;

    return (
        <div className="log-explorer">
            <div className="explorer-toolbar">
                <form onSubmit={e => { e.preventDefault(); jumpTo(parseInt(jumpLine, 10) - 1); }}>
                    <input type="number" min="1" max={logData.lineCount} placeholder="Line #" value={jumpLine} onChange={e => setJumpLine(e.target.value)} />
                    <button type="submit">Go</button>
                </form>
                {logData.time.length > 0 && (
                    <form onSubmit={e => { e.preventDefault(); jumpToTime(); }} title="Jump to the first Stats line at or after this time">
                        <input type="datetime-local" step="1" min={toLocalInput(minTime)} max={toLocalInput(maxTime)}
                            value={jumpTime || toLocalInput(minTime)} onChange={e => setJumpTime(e.target.value)} />
                        <button type="submit">Go to time</button>
                    </form>
                )}
                <select value="" onChange={e => { if (e.target.value !== '') jumpTo(+e.target.value); }}>
                    <option value="">Jump to…</option>
                    {landmarks.map((mark, k) => (
                        <option key={k} value={mark.line}>{`${formatClock(timeForLine(mark.line))}  ${mark.label}`}</option>
                    ))}
                </select>
                <label className="explorer-toggle" title="Stats lines are about half the log; hide them to read the events">
                    <input type="checkbox" checked={hideStats} onChange={e => toggleHideStats(e.target.checked)} /> Hide Stats lines
                </label>
                <form className="explorer-search" onSubmit={e => { e.preventDefault(); runSearch(1); }}>
                    <input type="search" placeholder="Search the log…" value={search.query}
                        onChange={e => setSearch(prev => ({ ...prev, query: e.target.value }))}
                        onKeyDown={e => { if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); runSearch(-1); } }} />
                    <button type="button" onClick={() => runSearch(-1)} title="Previous match (Shift+Enter)">↑</button>
                    <button type="submit" title="Next match (Enter)">↓</button>
                    <span className="explorer-count">
                        {search.busy ? 'Searching…' : search.matches ? (search.total === 0 ? 'No matches'
                            : `${search.index + 1} / ${search.total.toLocaleString()}${search.total > search.matches.length ? ` (first ${search.matches.length.toLocaleString()})` : ''}`) : ''}
                    </span>
                </form>
            </div>
            <div className="log-scroll" ref={containerRef} onScroll={e => setScrollTop(e.currentTarget.scrollTop)}>
                <div className="log-spacer" style={{ height: spacerHeight, width: `calc(${LOG_GUTTER_WIDTH}px + ${maxChars + 2}ch)` }}>{rows}</div>
            </div>
            {selected !== null && (
                <div className="log-detail">
                    <div className="log-detail-header">
                        <strong>Line {selected + 1}</strong>
                        <span>{formatTime(timeForLine(selected))}</span>
                        {stats && <span>uptime {stats.uptime}s</span>}
                        <button className="link-button" onClick={() => scrollToLine(selected)}>scroll to</button>
                        <button className="link-button" onClick={() => setSelected(null)}>close</button>
                    </div>
                    {stats ? (
                        <div className="log-detail-stats">
                            {stats.groups.map((group, k) => (
                                <div key={k} className="stats-group">
                                    <div className="stats-device">{group.device}</div>
                                    <div className="stats-pairs">
                                        {group.pairs.map(([key, value]) => (
                                            <span key={key} className="stats-pair"><span className="stats-key">{key}</span>={value}</span>
                                        ))}
                                    </div>
                                </div>
                            ))}
                        </div>
                    ) : (
                        <pre className="log-detail-text">{selectedText ?? '…'}</pre>
                    )}
                </div>
            )}
        </div>
    );
};



/**
 * One tab's panel. It mounts when first opened and is then only hidden, so
 * the tab keeps its state (zoom, scroll position, search) while another is shown.
 */
const TabPanel = ({ active, children }) => {
    const [opened, setOpened] = useState(active);
    if (active && !opened) setOpened(true);
    if (!active && !opened) return null;
    return <div className="tab-content" hidden={!active}>{children}</div>;
};

/**
 * Final App
 */
const App = () => {
    const systemPrefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    
    const getTabFromHash = () => {
        const hash = window.location.hash.replace('#', '');
        if (hash === 'logExplorer' || hash === 'logInfo' || hash === 'config') return hash;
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
    // Line the Log Explorer should jump to (from chart clicks and log links)
    const [explorerTarget, setExplorerTarget] = useState(null);
    const pendingRequests = useRef(new Map());
    const nextRequestId = useRef(1);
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
            const { status, type, data, message, requestId } = event.data;
            if (requestId) {
                const request = pendingRequests.current.get(requestId);
                pendingRequests.current.delete(requestId);
                if (request) status === 'error' ? request.reject(new Error(message)) : request.resolve(data);
                return;
            }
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
                    setExplorerTarget(null);
                    break;
            }
        };

        return () => {
            workerRef.current.terminate();
            URL.revokeObjectURL(workerUrl);
        };
    }, []);

    const handleFileLoaded = useCallback((file) => {
        setIsLoading(true);
        setLogData(null);
        setError(null);
        setFilename(file.name);
        workerRef.current.postMessage({ type: 'parse', data: { file } });
    }, []);
    
    const handleSessionChange = (sessionId) => setSelectedSession(sessionId);

    // Request/response calls into the worker (log lines, search)
    const workerRequest = useCallback((type, data) => new Promise((resolve, reject) => {
        const requestId = nextRequestId.current++;
        pendingRequests.current.set(requestId, { resolve, reject });
        workerRef.current.postMessage({ type, data, requestId });
    }), []);

    // Open the Log Explorer at a line (chart middle-clicks, Log Info and Config links)
    const handleShowLines = useCallback((line) => {
        if (line === undefined || line < 0) return;
        setExplorerTarget({ line, nonce: Date.now() });
        window.location.hash = 'logExplorer';
    }, []);
    const handlePointClick = handleShowLines;

    const handleSelectView = (selection) => {
        setSelectedSession(selection);
        window.location.hash = 'dashboard';
    };

    const toggleTheme = () => setTheme(prev => prev === 'dark' ? 'light' : 'dark');
    const handleSyncZoomToggle = () => setSyncZoom(prev => !prev);
    const handleShowIdleToggle = () => setShowIdle(prev => !prev);
    const handleShowPrintsToggle = () => setShowPrints(prev => !prev);

    // The Config tab only exists when the log has a config dump
    const hasConfig = !!(logData && logData.info.configs.length);
    const currentTab = activeTab === 'config' && !hasConfig ? 'dashboard' : activeTab;

    return (
        <div className="app-container">
            <header className="app-header">
                <h1 className="app-title">Klipper Log Visualizer 📈</h1>
                {logData && (
                    <nav className="tab-navigation">
                        <button onClick={() => window.location.hash = 'dashboard'} className={currentTab === 'dashboard' ? 'active' : ''}>Dashboard</button>
                        <button onClick={() => window.location.hash = 'logExplorer'} className={currentTab === 'logExplorer' ? 'active' : ''}>Log Explorer</button>
                        <button onClick={() => window.location.hash = 'logInfo'} className={currentTab === 'logInfo' ? 'active' : ''}>Log Info</button>
                        {hasConfig && (
                            <button onClick={() => window.location.hash = 'config'} className={currentTab === 'config' ? 'active' : ''}>Config</button>
                        )}
                    </nav>
                )}
                <div className="header-controls">
                    <OpenLogButton onFileLoaded={handleFileLoaded} filename={logData ? filename : null} />
                    <ThemeSwitcher theme={theme} toggleTheme={toggleTheme} />
                </div>
            </header>

            <DropOverlay onFileLoaded={handleFileLoaded} />
            <main>
                {!logData && !isLoading && (
                    <div className="empty-state">
                        <p>Drop a <code>klippy.log</code> anywhere on this page to analyze it</p>
                        <OpenLogButton onFileLoaded={handleFileLoaded} />
                    </div>
                )}
                {isLoading && <div className="status-message">Processing {filename}... ⚙️</div>}
                {error && <div className="error-message"><strong>Error:</strong> {error}</div>}
                
                {logData && (
                    <>
                        <TabPanel active={currentTab === 'dashboard'}>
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
                        </TabPanel>
                        {hasConfig && (
                            <TabPanel active={currentTab === 'config'}>
                                <ConfigViewer logData={logData} onShowLines={handleShowLines} />
                            </TabPanel>
                        )}
                        <TabPanel active={currentTab === 'logInfo'}>
                            <LogInfo logData={logData} onShowLines={handleShowLines} onSelectView={handleSelectView} />
                        </TabPanel>
                        <TabPanel active={currentTab === 'logExplorer'}>
                            <LogExplorer logData={logData} request={workerRequest} target={explorerTarget} />
                        </TabPanel>
                    </>
                )}
            </main>
        </div>
    );
};

// Render the main App component to the DOM
const container = document.getElementById('root');
const root = ReactDOM.createRoot(container);
root.render(<App />);