# zig~zag MIDI clock

A Tampermonkey userscript for [zig-zag.fm](https://www.zig-zag.fm) that sends a MIDI clock to external instruments, along with the root note of the track currently playing.

## Installation

1. Install [Tampermonkey](https://www.tampermonkey.net/). (in Chrome or Edge, also enable "Allow user scripts" with right click on logo Tampermonkey extension then "Manage Extension" then turn on "Allow user scripts").
2. Open [zigzag-midi-clock.user.js](https://raw.githubusercontent.com/arthurquet/zig-zag-midi-clock-mod/main/zigzag-midi-clock.user.js) and click "Install".
3. Refresh zig-zag.fm: the MIDI icon appears below the notifications icon.
> In "Advanced" section, you can update the mod.

## Shortcuts

- `P`: start / stop the MIDI clock
- `Alt + ↓`: resync the clock
- `Alt + ←` / `Alt + →`: nudge the clock by -10 ms / +10 ms

![zig~zag MIDI clock preview](preview.gif)
