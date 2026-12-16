# Interface icons

`icons.svg` is one SVG sprite with every icon the web UI uses. It is served
locally by the web server (`/icons.svg`); nothing is loaded from a CDN or the
internet.

The icons were drawn for EANyra (24px grid, 2px round stroke, no fill) and are
covered by the project's license: ISC, see `LICENSE` in the repository root.
They carry no third-party license.

To use one: `icon('home')` in `app.js`. To add one: a new `<symbol id="…"
viewBox="0 0 24 24">` in `icons.svg` with stroked paths only; colour and
stroke come from CSS (`.icon`).

Replacing them with an open icon set (for example Lucide, ISC) means copying
the needed SVG files from the set's official repository into `icons.svg` as
symbols with the same ids, and adding that set's license text here.
