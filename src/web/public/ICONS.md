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

# Platform logos

`platforms.svg` holds the logos on the platform marks of «Ресурси» (one
`<symbol>` per EANyra platform id: twitter, telegram, threads, discord, github,
instagram, tiktok, youtube, reddit, steam, twitch, facebook, mastodon,
bluesky). Served locally at `/platforms.svg`; nothing is loaded from a CDN.

## Source and license

[Simple Icons](https://simpleicons.org), copied once from the official
repository `github.com/simple-icons/simple-icons`, commit `e435c5f` (develop,
2026-12-16), files `icons/<slug>.svg`. No npm package is used. Simple Icons is
CC0 1.0 (`LICENSE-simple-icons.md` next to this file); for these icons it lists
no other license.

The logos are trademarks of their owners. They are used only to show which
platform a resource is on, in their own colours, as each brand's guidelines
ask; nothing suggests endorsement. Simple Icons asks users to read its
disclaimer: https://github.com/simple-icons/simple-icons/blob/develop/DISCLAIMER.md

LinkedIn is not in Simple Icons (removed at the brand's request), so its mark
is the text «in»; sites, domains and platforms EANyra does not know get a short
text mark too.

## Adding one

Copy `icons/<slug>.svg` from the same repository, put its `<path>` into a
new `<symbol id="<platform id>" viewBox="0 0 24 24">` with the slug in a
comment, add the id to `PLATFORM_LOGOS` in `app.js` and a `--pf-<id>` colour
(the icon's hex from Simple Icons) in `style.css`.
