# Interface icons

`icons.svg` is one SVG sprite with every icon the web UI uses. It is served
locally by the web server (`/icons.svg`); nothing is loaded from a CDN or the
internet.

## Source and license

The icons are [Lucide](https://lucide.dev), copied once from the official
repository `github.com/lucide-icons/lucide`, commit `be85796` (main,
2026-12-16), files `icons/<name>.svg`. No npm package is used.

Lucide is under the ISC license; the icons Lucide derived from Feather are
also under the MIT license (Cole Bemis). The full license text, as shipped by
Lucide, is in `LICENSE-lucide.txt` next to this file and must stay with
`icons.svg`.

## Which icon is which

Each `<symbol id>` is the name the app uses; its comment names the Lucide icon.

| id | Lucide icon | Used for |
|---|---|---|
| home | house | Огляд |
| pen | pencil | План і чернетки |
| bulb | lightbulb | Сигнали |
| archive | archive | Архів постів |
| chart | chart-column | Аналітика |
| users | users | Акаунти |
| send | send | Публікації в Telegram |
| persona | id-card | Персони |
| refresh | refresh-cw | Задачі збору, «Зберіть дані» |
| sliders | sliders-horizontal | Налаштування |
| logout | log-out | Вийти |
| alert | triangle-exclamation-point | Прострочено, збір не вдався |
| check | circle-check | Нічого термінового |
| clock | clock | Час публікувати |
| file | file-text | Чернетки чекають рішення |
| grid | layout-grid | Ресурси |
| menu | menu | (reserved) |

## Adding one

Copy `icons/<name>.svg` from the same repository, put its `<path>`,
`<circle>` and `<rect>` elements into a new `<symbol id="…" viewBox="0 0 24
24">` with the Lucide name in a comment, add a row above. Colour and stroke
come from CSS (`.icon`); use it in `app.js` as `icon('id')`.
