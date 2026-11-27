
# Forked from sineos.github.io

This web-page uses the logic of Klipper's [graphstats.py](https://github.com/Klipper3d/klipper/blob/master/scripts/graphstats.py) to analyze a `klippy.log` and display the results in graphs. This is a direct transformation of the Python script and thus based on the original work of Kevin O'Connor.

## Changes from the original

- **Dashboard** with a saved, drag-to-reorder chart layout, per-print views, and shading for prints and idle periods.
- **Log Explorer** with full-log search, jumps by line number or timestamp, and an option to hide Stats lines. Middle-click a chart point to open its source line.
- **Log Info** with session and print summaries, MCU versions, and an event list that flags shutdowns and emergency stops.
- **Config** tab for searching and downloading configuration dumps when the log contains them.
- **Large-log performance** improvements from more compact data storage, on-demand chart rendering, and downsampling.
