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
                        const { line, context } = data;
                        const start = Math.max(0, line - context);
                        const end = Math.min(logLines.length, line + context + 1);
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

function lowerBound(arr, value, lo, hi) {
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid] < value) lo = mid + 1; else hi = mid;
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
            xs.push((lastTime + t) / 2); ys.push(NaN); ls.push(-1);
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
 * Build Plotly traces for the visible window (plus half a window either side
 * so panning doesn't expose empty edges).
 */
function buildTraces(series, data, bounds, range, widthPx) {
    const { time, line } = data;
    const [lo, hi] = range;
    const margin = (hi - lo) / 2;
    const i0 = Math.max(bounds[0], lowerBound(time, lo - margin, bounds[0], bounds[1]) - 1);
    const i1 = Math.min(bounds[1], lowerBound(time, hi + margin, bounds[0], bounds[1]) + 1);
    const bucketMs = Math.max(1, (hi - lo) / Math.max(200, widthPx));
    const maxGapMs = LOGIC_CONSTANTS.IDLE_GAP * 1000;
    return series.map(({ y, ...trace }) => {
        const d = downsample(time, y, line, i0, i1, bucketMs, maxGapMs);
        return { type: 'scatter', mode: 'lines', ...trace, x: d.x, y: d.y, customdata: d.lines };
    });
}

/**
 * Plotly chart component. Only draws while near the viewport, and draws the
 * visible time window downsampled to the chart's pixel width.
 */
const PlotlyChart = React.memo(({ chart, theme, markers, data, bounds, range, syncZoom, onRangeChange, onPointClick }) => {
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

    useEffect(() => setLocalRange(null), [bounds, syncZoom]);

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
        const view = localRange || range;
        const traces = buildTraces(chart.series, data, bounds, view, plotDiv.clientWidth);
        // Plotly writes GUI changes (zoom, pan) back into the layout it's given, so it gets its own copy
        const plotLayout = structuredClone(layout);
        // Keep legend toggles and y zoom across redraws, but always apply our x range
        plotLayout.uirevision = `${chart.key}:${uiRevision}`;
        Object.assign(plotLayout.xaxis, { range: [...view], autorange: false, uirevision: drawCount.current++ });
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
    }, [visible, chart, layout, data, bounds, range, localRange, uiRevision]);

    return <div ref={chartRef} className="plotly-chart-container"></div>;
});

/**
 * Annotations for shutdowns etc
 */
function createEventMarkers(events, theme, idlePeriods) {
    const shapes = [], annotations = [];
    const idleColor = theme === 'dark' ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.06)';
    for (const [start, end] of idlePeriods) {
        shapes.push({
            type: 'rect', layer: 'below', x0: start, x1: end,
            y0: 0, y1: 1, yref: 'paper',
            fillcolor: idleColor, line: { width: 0 }
        });
    }
    const shutdownColor = theme === 'dark' ? '#ef5350' : '#c62828';
    const startColor = '#4caf50';
    const implicitColor = '#ff9800';

    const sortedEvents = [...events].sort((a, b) => a.time - b.time);

    let index = 0;
    for (const event of sortedEvents) {
        const lowerCaseText = event.text.toLowerCase();
        if (lowerCaseText.startsWith('implicit')) {
            const prevEvent = index > 0 ? sortedEvents[index - 1] : null;
            if (prevEvent &&
                prevEvent.text.toLowerCase().startsWith('shutdown') &&
                prevEvent.time === event.time)
            {
                index++;
                continue;
            }
        }

        let color, text, hoverText;
        if (lowerCaseText.startsWith('shutdown')) {
            color = shutdownColor;
            text = 'Shutdown';
            hoverText = event.text.replace(/Shutdown:<br>/i, '');
        } else if (lowerCaseText.startsWith('implicit')) {
            color = implicitColor;
            text = 'Implicit Start';
            hoverText = 'Session started after a shutdown.';
        } else {
            color = startColor;
            text = 'Start/Restart';
            hoverText = event.text.replace(/<br>/g, '\n');
        }

        const x = event.time;
        shapes.push({
            type: 'line', x0: x, x1: x,
            y0: 0, y1: 1, yref: 'paper',
            line: { color, width: 1.5, dash: 'dot' }
        });

        annotations.push({
            x,
            y: 1,
            yref: 'paper',
            yanchor: 'top',
            xanchor: 'center',
            showarrow: false,
            text: text,
            font: { color, size: 10 },
            hovertext: hoverText,
            bgcolor: 'rgba(0,0,0,0)',
        });
        index++;
    }
    return { shapes, annotations };
};

/**
 * Individual Chart definitions. `series` returns trace specs whose `y` is a
 * full resolution column aligned to logData.time.
 */
const scaleColumn = (col, factor) => col && col.map(v => v * factor);

const CHART_TEMPLATES = {
    SYSTEM_LOAD: {
        title: 'System load utilization',
        layout: {
            yaxis: { title: 'Load (% of a core)', tickformat: ',.2r', automargin: true },
            yaxis2: { title: 'Available memory (KB)', overlaying: 'y', side: 'right', showgrid: false, tickformat: ',.3s', automargin: true }
        },
        series: (metrics) => [
            { y: metrics.sysload, name: 'System Load', yaxis: 'y1', line: { color: 'cyan' } },
            { y: metrics['host:process_time'], name: 'Process Time', yaxis: 'y1', line: { color: 'red' } },
            { y: metrics.memavail, name: 'System Memory', yaxis: 'y2', line: { color: 'yellow' } }
        ]
    },
    MCU_PERFORMANCE: (mcu) => ({
        title: `MCU '${mcu}' performance`,
        layout: {
            yaxis: { title: 'Usage (%)', rangemode: 'tozero', tickformat: ',.2r', automargin: true }
        },
        series: (metrics) => [
            { y: metrics[`${mcu}:bandwidth`], name: 'Bandwidth', yaxis: 'y1', line: { color: 'green' } },
            { y: metrics[`${mcu}:load`], name: 'MCU Load', yaxis: 'y1', line: { color: 'red' } },
            { y: metrics['host:buffer'], name: 'Host Buffer', yaxis: 'y1', line: { color: 'cyan' } },
            { y: scaleColumn(metrics[`${mcu}:mcu_awake`], 100 / LOGIC_CONSTANTS.STATS_INTERVAL), name: 'Awake Time', yaxis: 'y1', line: { color: 'yellow' } }
        ]
    }),
    TEMPERATURE: (heater) => ({
        title: `Temperature of ${heater}`,
        layout: {
            yaxis: { title: 'Temperature', tickformat: ',.2r', automargin: true },
            yaxis2: { title: 'PWM', overlaying: 'y', side: 'right', range: [0, 1], autorange: false, showgrid: false, tickformat: ',.0%', automargin: true }
        },
        series: (metrics) => [
            { y: metrics[`${heater}:temp`], name: `${heater} Temp`, yaxis: 'y1', line: { color: 'orange' } },
            { y: metrics[`${heater}:target`], name: `${heater} Target`, yaxis: 'y1', line: { color: 'blue' } },
            { y: metrics[`${heater}:pwm`], name: `${heater} PWM`, yaxis: 'y2', line: { color: 'darkgray', width: 0.8, dash: 'dash' } }
        ]
    }),
    TEMP_SENSOR: (sensor) => ({
        title: `Temperature of Sensor: ${sensor}`,
        layout: { yaxis: { title: 'Temperature (°C)', tickformat: ',.2r', automargin: true } },
        series: (metrics) => [
            { y: metrics[`${sensor}:temp`], name: `${sensor} Temp`, line: { color: 'purple' } }
        ]
    }),
    FREQUENCIES: {
        title: 'MCU frequencies',
        layout: { yaxis: { title: 'Microsecond deviation', tickformat: ',.2r', automargin: true } },
        series: (metrics, labels) => Object.keys(metrics)
            .filter(k => k.endsWith('_deviation'))
            .map(key => ({ y: metrics[key], name: labels[key] || key, mode: 'markers' }))
    },
    CAN_BUS: (can) => ({
        title: `CAN Bus State: ${can}`,
        layout: { yaxis: { title: 'Error Count', rangemode: 'tozero', tickformat: ',.2r', automargin: true } },
        series: (metrics) => [
            { y: metrics[`${can}:rx_error`], name: 'RX Errors', line: { shape: 'hv' } },
            { y: metrics[`${can}:tx_error`], name: 'TX Errors', line: { shape: 'hv' } },
            { y: metrics[`${can}:tx_retries`], name: 'TX Retries', line: { shape: 'hv' } }
        ]
    }),
    ADVANCED_MCU: (mcu, metric) => ({
        title: `MCU ${metric} - ${mcu}`,
        layout: { yaxis: { title: metric, tickformat: ',.2r', automargin: true } },
        series: (metrics) => [{ y: metrics[`${mcu}:${metric}`], name: `${metric} - ${mcu}`, line: { color: 'blue' } }]
    })
};

function hasData(col, bounds) {
    for (let i = bounds[0]; i < bounds[1]; i++) {
        if (col[i] === col[i]) return true;
    }
    return false;
}

function buildChartDefinitions(logData, view) {
    const { metrics, labels } = logData;
    const { devices, bounds } = view;
    const templates = [];

    templates.push(['sysload', CHART_TEMPLATES.SYSTEM_LOAD]);
    for (const mcu of devices.mcu) templates.push([`mcu-${mcu}`, CHART_TEMPLATES.MCU_PERFORMANCE(mcu)]);
    for (const heater of devices.heaters) templates.push([`heater-${heater}`, CHART_TEMPLATES.TEMPERATURE(heater)]);
    for (const sensor of devices.temp_sensors) templates.push([`sensor-${sensor}`, CHART_TEMPLATES.TEMP_SENSOR(sensor)]);
    templates.push(['freq', CHART_TEMPLATES.FREQUENCIES]);
    for (const can of devices.can) templates.push([`can-${can}`, CHART_TEMPLATES.CAN_BUS(can)]);
    const advancedMetrics = ['srtt', 'rttvar', 'rto', 'ready_bytes', 'bytes_retransmit', 'bytes_invalid'];
    for (const mcu of devices.mcu) {
        for (const metric of advancedMetrics) templates.push([`adv-${mcu}-${metric}`, CHART_TEMPLATES.ADVANCED_MCU(mcu, metric)]);
    }

    const definitions = [];
    for (const [key, template] of templates) {
        const series = template.series(metrics, labels).filter(s => s.y && hasData(s.y, bounds));
        if (series.length === 0) continue;
        definitions.push({ key, title: template.title, layout: template.layout, series });
    }
    return definitions;
}

/**
 * Samples, events and devices of the selected session. Sessions are
 * contiguous ranges of the time-sorted columns.
 */
function getSessionView(logData, selectedSession) {
    const all = { bounds: [0, logData.time.length], events: logData.events, devices: logData.devices, idlePeriods: logData.idlePeriods };
    if (selectedSession === 'all') return all;
    const session = logData.sessions.find(s => String(s.id) === String(selectedSession));
    if (!session || session.dataPointCount === 0) return all;
    const start = logData.time[session.sampleStart], end = logData.time[session.sampleEnd - 1];
    const idlePeriods = logData.idlePeriods
        .filter(([idleStart, idleEnd]) => idleStart < end && idleEnd > start)
        .map(([idleStart, idleEnd]) => [Math.max(idleStart, start), Math.min(idleEnd, end)]);
    return { bounds: [session.sampleStart, session.sampleEnd], events: session.events, devices: session.devices, idlePeriods };
}

/**
 * Session Dropdown
 */
const ControlsBar = ({ filename, sessions, selectedSession, onSessionChange, syncZoom, onSyncZoomToggle, showIdle, onShowIdleToggle, meta }) => {
    if (!filename) return null;
    const software = meta ? [meta.app, meta.version].filter(Boolean).join(' ') : '';
    return (
        <div className="file-session-container">
            <div className="session-selector">
                <label htmlFor="session-select">Session:</label>
                {sessions && sessions.length > 1 ? (
                    <select id="session-select" value={selectedSession} onChange={e => onSessionChange(e.target.value)}>
                        <option value="all">All Sessions</option>
                        {sessions.map(session => (
                            <option key={session.id} value={session.id} disabled={session.dataPointCount === 0}>
                                {session.name}
                            </option>
                        ))}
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
            {meta && (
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
                </div>
            )}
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
const Dashboard = ({ logData, theme, filename, selectedSession, onSessionChange, syncZoom, onSyncZoomToggle, showIdle, onShowIdleToggle, onPointClick }) => {
  const [xAxisRange, setXAxisRange] = useState(null);

  useEffect(() => {
      setXAxisRange(null);
  }, [logData, selectedSession]);

  const view = useMemo(() => getSessionView(logData, selectedSession), [logData, selectedSession]);
  const data = useMemo(() => ({ time: logData.time, line: logData.line }), [logData]);
  const markers = useMemo(() => createEventMarkers(view.events, theme, showIdle ? view.idlePeriods : []), [view, theme, showIdle]);
  const charts = useMemo(() => buildChartDefinitions(logData, view), [logData, view]);

  // Start bounded to the data (plus nearby event markers) rather than letting
  // Plotly autorange over every shape and annotation.
  const defaultRange = useMemo(() => {
      const [start, end] = view.bounds;
      if (end <= start) return null;
      const min = logData.time[start], max = logData.time[end - 1];
      const slack = 5 * 60 * 1000;
      let lo = min, hi = max;
      for (const event of view.events) {
          if (event.time < lo && event.time >= min - slack) lo = event.time;
          if (event.time > hi && event.time <= max + slack) hi = event.time;
      }
      const pad = Math.max((hi - lo) * 0.01, 1000);
      return [lo - pad, hi + pad];
  }, [logData, view]);

  const handleRangeChange = useCallback((range) => setXAxisRange(range), []);

  const range = (syncZoom && xAxisRange) || defaultRange;

  return (
    <div className="dashboard">
      <ControlsBar
        filename={filename}
        sessions={logData.sessions}
        selectedSession={selectedSession}
        onSessionChange={onSessionChange}
        syncZoom={syncZoom}
        onSyncZoomToggle={onSyncZoomToggle}
        showIdle={showIdle}
        onShowIdleToggle={onShowIdleToggle}
        meta={logData.meta}
      />
      {!logData.meta.hasStats && (
          <div className="status-message">
              This log contains no <code>Stats</code> lines. They are only logged while the printer is active, and Kalico can disable them with <code>log_statistics: False</code> or <code>minimal_logging: True</code> in <code>[danger_options]</code>.
          </div>
      )}
      {charts.map((chart) => (
          <div key={chart.key} className="plotly-wrapper">
              <PlotlyChart
                  chart={chart}
                  theme={theme}
                  markers={markers}
                  data={data}
                  bounds={view.bounds}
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
        if (hash === 'logExplorer') return 'logExplorer';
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

    const toggleTheme = () => setTheme(prev => prev === 'dark' ? 'light' : 'dark');
    const handleSyncZoomToggle = () => setSyncZoom(prev => !prev);
    const handleShowIdleToggle = () => setShowIdle(prev => !prev);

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
                                    onPointClick={handlePointClick}
                                />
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