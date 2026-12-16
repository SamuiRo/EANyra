// EANyra local web UI. No build step, no dependencies.
// Collected posts and messages are untrusted: they are only ever inserted
// with textContent, never as HTML.

const $ = selector => document.querySelector(selector);

// ── DOM helper ────────────────────────────────────────────────────────────────

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** An icon from /icons.svg (stroke and size come from .icon in style.css). */
function icon(name, label = null) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'icon');
  if (label) {
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
  } else {
    svg.setAttribute('aria-hidden', 'true');
  }
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', `/icons.svg#${name}`);
  svg.append(use);
  return svg;
}

const badge = (text, kind = text) => h('span', { class: `badge ${String(kind).toLowerCase()}` }, text);
const card = (...children) => h('section', { class: 'card stack' }, ...children);
const empty = text => h('div', { class: 'empty' }, text);

function when(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('uk-UA', { dateStyle: 'short', timeStyle: 'short' });
}

function age(hours) {
  if (hours === null || hours === undefined) return 'ніколи';
  if (hours < 1) return 'щойно';
  if (hours < 48) return `${Math.round(hours)} год тому`;
  return `${Math.round(hours / 24)} дн тому`;
}

/** Days without a post, as a person says it: 288 дн, 4 р. 9 міс. */
function daysText(days) {
  if (days === null || days === undefined) return '—';
  const whole = Math.floor(days);
  if (whole < 1) return 'менше доби';
  if (whole < 365) return `${whole} дн`;
  const years = Math.floor(whole / 365);
  const months = Math.floor((whole % 365) / 30.4);
  return months ? `${years} р. ${months} міс` : `${years} р.`;
}

/** Ukrainian plural: 1 чернетка, 2 чернетки, 5 чернеток. */
function plural(n, one, few, many) {
  const last = n % 10;
  const tens = n % 100;
  if (last === 1 && tens !== 11) return one;
  if (last >= 2 && last <= 4 && (tens < 12 || tens > 14)) return few;
  return many;
}

/** One thing to do on the overview: what, why, and the button that does it. */
function todoRow(name, title, detail, action) {
  return h('div', { class: 'todo-row' },
    icon(name),
    h('div', { class: 'todo-text' }, h('strong', {}, title), detail ? h('div', { class: 'muted' }, detail) : null),
    action);
}

const fmt = n => (n === null || n === undefined ? '—' : Number(n).toLocaleString('uk-UA'));

// ── API ───────────────────────────────────────────────────────────────────────

class ApiError extends Error {
  constructor(status, message, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: method === 'POST' ? { 'Content-Type': 'application/json', 'X-EANyra': '1' } : {},
    body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== '/api/login') {
    showLogin();
    throw new ApiError(401, 'Сесія завершилась. Увійдіть знову.');
  }
  if (!response.ok) throw new ApiError(response.status, data.error ?? `HTTP ${response.status}`, data.code ?? null);
  return data;
}

const tool = (name, args = {}) => api(`/api/tools/${name}`, { method: 'POST', body: args });

// ── Shell ─────────────────────────────────────────────────────────────────────

let session = null;
let currentView = 'overview';
let refreshTimer = null;
// The #N of a draft or post opened by link: #drafts/9, #posts/42.
let routeId = null;
const ROUTE_VIEW = { drafts: 'content', posts: 'posts' };

/**
 * The sidebar: sections in groups. [view, label, icon]; a group without a
 * label is a single top-level section.
 */
const NAV = [
  { items: [['overview', 'Огляд', 'home']] },
  { label: 'Контент', items: [['content', 'План і чернетки', 'pen'], ['signals', 'Сигнали', 'bulb'], ['posts', 'Архів постів', 'archive']] },
  { items: [['analytics', 'Аналітика', 'chart']] },
  { label: 'Акаунти й канали', items: [['resources', 'Ресурси', 'grid'], ['accounts', 'Акаунти', 'users'], ['telegram-posts', 'Публікації в Telegram', 'send']] },
  { items: [['personas', 'Персони', 'persona']] },
  { label: 'Система', items: [['jobs', 'Задачі збору', 'refresh'], ['settings', 'Налаштування', 'sliders']] },
];
// Addresses of earlier versions (bookmarks) → their section now.
const OLD_ROUTES = { context: 'personas', telegram: 'telegram-posts' };

function renderNav() {
  $('#tabs').replaceChildren(...NAV.map(group => h('div', { class: 'nav-group' },
    group.label && h('div', { class: 'nav-label' }, group.label),
    group.items.map(([view, label, name]) => h('button', { class: 'nav-item', dataset: { view } }, icon(name), h('span', {}, label))))));
  $('#logout').prepend(icon('logout'));
}

function toast(message, ms = 4000) {
  const node = $('#toast');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { node.hidden = true; }, ms);
}

function confirmDialog(title, body, okLabel = 'Підтвердити') {
  const dialog = $('#confirm');
  $('#confirm-title').textContent = title;
  $('#confirm-body').textContent = body;
  $('#confirm-ok').textContent = okLabel;
  return new Promise(resolve => {
    const done = value => {
      dialog.close();
      $('#confirm-ok').onclick = null;
      $('#confirm-cancel').onclick = null;
      resolve(value);
    };
    $('#confirm-ok').onclick = () => done(true);
    $('#confirm-cancel').onclick = () => done(false);
    dialog.oncancel = () => done(false);
    dialog.showModal();
  });
}

function askDialog(title, label, { value = '', placeholder = '', type = 'text' } = {}) {
  const dialog = $('#ask');
  $('#ask-title').textContent = title;
  $('#ask-label').textContent = label;
  const input = $('#ask-input');
  input.type = type;
  input.value = value;
  input.placeholder = placeholder;
  return new Promise(resolve => {
    const done = result => {
      $('#ask-form').onsubmit = null;
      $('#ask-cancel').onclick = null;
      if (dialog.open) dialog.close();
      resolve(result);
    };
    $('#ask-form').onsubmit = event => { event.preventDefault(); done(input.value.trim()); };
    $('#ask-cancel').onclick = () => done(null);
    dialog.oncancel = () => done(null);
    dialog.showModal();
    input.focus();
  });
}

function showLogin() {
  clearInterval(refreshTimer);
  $('#app').hidden = true;
  $('#login').hidden = false;
  const tokenMode = session?.mode === 'token';
  $('#login-label').textContent = tokenMode ? 'Токен доступу' : 'Майстер-пароль';
  $('#login-hint').textContent = tokenMode
    ? 'Сховища ще немає. Введіть токен, який сервер показав у терміналі.'
    : 'Пароль також розблоковує сховище для збору й публікації.';
  $('#login-password').focus();
}

function showApp() {
  $('#login').hidden = true;
  $('#app').hidden = false;
  $('#version').textContent = session?.version ? `v${session.version}` : '';
  navigate(location.hash.slice(1) || 'overview');
}

/** `#N`, `N` or ` # N ` → N; anything else → null. */
function parseNumber(value) {
  const match = String(value ?? '').trim().match(/^#?\s*(\d{1,12})$/);
  const id = match ? Number(match[1]) : 0;
  return id >= 1 && Number.isSafeInteger(id) ? id : null;
}

/** Keep the address bar in step with an opened #N without re-rendering. */
function setRoute(route, id = null) {
  routeId = id;
  const hash = id ? `${route}/${id}` : route;
  if (location.hash.slice(1) !== hash) history.replaceState(null, '', `#${hash}`);
}

async function navigate(route) {
  const [given, arg] = String(route).split('/');
  const name = OLD_ROUTES[given] ?? given;
  const id = arg === undefined ? null : parseNumber(arg);
  let view = ROUTE_VIEW[name] ?? name;
  if (!VIEWS[view]) view = 'overview';
  currentView = view;
  setRoute(id && ROUTE_VIEW[name] ? name : view, ROUTE_VIEW[name] ? id : null);
  for (const button of document.querySelectorAll('#tabs button')) {
    button.classList.toggle('active', button.dataset.view === view);
    if (button.dataset.view === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  document.body.classList.remove('menu-open');
  $('#menu-toggle').setAttribute('aria-expanded', 'false');
  clearInterval(refreshTimer);
  await render();
}

async function render() {
  const view = currentView;
  const target = $('#view');
  try {
    const content = await VIEWS[view]();
    if (view === currentView) target.replaceChildren(...[content].flat(Infinity).filter(item => item !== null && item !== undefined && item !== false));
  } catch (error) {
    if (error.status === 401) return;
    target.replaceChildren(card(h('h2', {}, 'Помилка'), h('p', { class: 'error' }, error.message)));
  }
}

function alertsCard(alerts) {
  const channel = (label, value) => h('span', { class: 'row' }, label,
    value ? badge(value.enabled ? 'увімкнено' : 'вимкнено', value.enabled ? 'ok' : 'skipped') : badge('не налаштовано', 'skipped'));
  const test = async () => {
    try {
      const { results } = await api('/api/notify/test', { method: 'POST' });
      toast(results.join(' · ') || 'Немає увімкнених каналів.', 8000);
    } catch (error) {
      toast(error.message, 8000);
    }
  };
  return card(
    h('div', { class: 'row between' }, h('h2', {}, 'Сповіщення про проблеми'),
      alerts.configured ? h('button', { class: 'small', onclick: test }, 'Надіслати тест') : null),
    h('div', { class: 'row' }, channel('Telegram', alerts.telegram), channel('Discord', alerts.discord)),
    alerts.error && h('p', { class: 'error' }, alerts.error),
    !alerts.configured && h('p', { class: 'muted' }, 'Налаштуйте Telegram-бота або Discord-вебхук у розділі «Налаштування».'),
    alerts.problems.length
      ? h('div', { class: 'stack' }, h('div', { class: 'muted' }, 'Зараз виявлено (повідомлення надсилаються після кожного збору, без повторів частіше ніж раз на добу):'),
        alerts.problems.map(text => h('div', { class: 'preserve' }, text)))
      : h('p', { class: 'muted' }, 'Проблем не виявлено.'),
  );
}

async function stopJob(job) {
  const ok = await confirmDialog('Зупинити збір?',
    'Поточний акаунт буде дозібрано, логіни збережуться, решта акаунтів збереться наступного разу.', 'Зупинити');
  if (!ok) return;
  try {
    const result = await api('/api/jobs/stop', { method: 'POST', body: { job_id: job.job_id } });
    toast(result.note ?? 'Зупиняється…', 7000);
  } catch (error) {
    toast(error.message, 7000);
  }
  render();
}

async function startScrape(args, label) {
  try {
    const job = await tool('scraper_run', args);
    toast(`Збір запущено: ${label}`);
    if (currentView === 'overview' || currentView === 'jobs') render();
    return job;
  } catch (error) {
    toast(`Не вдалося запустити збір: ${error.message}`, 7000);
    return null;
  }
}

/** Re-render periodically while a collection job is active. */
function autoRefresh(active) {
  clearInterval(refreshTimer);
  if (active) refreshTimer = setInterval(render, 5000);
}

// ── Views ─────────────────────────────────────────────────────────────────────

const HEALTH = { ok: 'Все гаразд', degraded: 'Потребує уваги', error: 'Помилки', running: 'Іде збір', unknown: 'Немає даних' };
const STATE = { ok: 'ok', stale: 'застаріло', never: 'не збиралось', error: 'помилка' };

/** Session states come from the CLI report in English; show them in Ukrainian. */
function sessionState(state) {
  const days = state.match(/valid (\d+) more day/);
  if (days) return `ok · ще ${days[1]} дн`;
  if (state.startsWith('from .env')) return 'з .env (без шифрування)';
  return { ok: 'ok', MISSING: 'немає логіна', EXPIRED: 'прострочено', 'logged out': 'не залогінено', 'needs the vault': 'потрібне сховище' }[state] ?? state;
}
const sessionKind = row => (row.ok ? (row.state.startsWith('from .env') ? 'stale' : 'ok') : 'error');

async function syncContext() {
  try {
    const result = await api('/api/context/sync', { method: 'POST' });
    const errors = result.errors?.length ? ` Помилки (файли не оновлено): ${result.errors.join('; ')}` : '';
    const warnings = result.warnings?.length ? ` Попередження: ${result.warnings.join('; ')}` : '';
    toast(`Контекст синхронізовано: оновлено ${result.updated?.length ?? 0}.${errors}${warnings}`, errors || warnings ? 15000 : 4000);
    render();
  } catch (error) {
    toast(`Синхронізація не вдалася: ${error.message}`, 7000);
  }
}

const VIEWS = {
  async overview() {
    const [status, plan, alerts] = await Promise.all([
      tool('scraper_status', { history_limit: 10 }),
      tool('content_plan_get').catch(() => null),
      api('/api/notify').catch(() => null),
    ]);
    autoRefresh(Boolean(status.active_job));

    const planItems = plan ? plan.personas.flatMap(group => group.accounts.map(item => ({ ...item, persona: group.persona }))) : [];
    const staleData = planItems.some(item => item.data_warning);
    const toDo = [];
    // Drafts the author has to decide on come first: they are ready to go out.
    const waiting = planItems.reduce((sum, item) => sum + (item.drafts_waiting ?? 0), 0);
    if (waiting) {
      toDo.push(todoRow('file', `${waiting} ${plural(waiting, 'чернетка чекає', 'чернетки чекають', 'чернеток чекають')} вашого рішення`,
        'Схваліть, поправте або відхиліть, щоб пости вийшли за планом.',
        h('button', { class: 'primary', onclick: () => navigate('content') }, 'Переглянути')));
    }
    for (const item of planItems.filter(entry => ['overdue', 'due'].includes(entry.status))) {
      const since = item.days_since_last_post === null ? 'ще не публікував' : `${daysText(item.days_since_last_post)} без поста`;
      toDo.push(todoRow(item.status === 'overdue' ? 'alert' : 'clock',
        h('span', {}, h('span', { class: 'mono' }, item.account), ` — ${since}`),
        [badge(PLAN[item.status], PLAN_KIND[item.status]), item.target ? ` Ціль: ${item.target.text}.` : ''],
        item.drafts_waiting
          ? h('button', { onclick: () => navigate('content') }, `${item.drafts_waiting} ${plural(item.drafts_waiting, 'чернетка', 'чернетки', 'чернеток')}`)
          : h('button', { onclick: () => copyText(aiRequest(item.persona, item), 'Запит для ШІ скопійовано') }, 'Запит для ШІ')));
    }
    const collectNow = staleData || status.data_age_hours === null || status.data_age_hours > 36;
    if (collectNow) {
      toDo.push(todoRow('refresh', status.data_age_hours === null ? 'Зберіть дані' : 'Дані застарілі',
        status.data_age_hours === null
          ? 'Збору ще не було: план і статистика порожні, доки його не буде.'
          : `Останній успішний збір: ${age(status.data_age_hours)}. Пости, що вийшли після нього, у плані ще не враховані.`,
        h('button', { disabled: Boolean(status.active_job), onclick: () => startScrape({}, 'усі акаунти') }, status.active_job ? 'Збір триває…' : 'Зібрати все')));
    }
    const failing = status.accounts_needing_attention.filter(a => a.state === 'error');
    if (failing.length) {
      toDo.push(todoRow('alert', `Збір не вдався: ${failing.length} ${plural(failing.length, 'акаунт', 'акаунти', 'акаунтів')}`,
        failing.map(a => `${a.platform}/${a.username}`).join(', '),
        h('a', { class: 'linkbutton', href: '#overview-attention' }, 'Деталі')));
    }

    const platforms = Object.entries(status.platforms).map(([id, p]) => h('div', { class: 'platform-line' },
      h('strong', {}, p.display_name),
      badge(p.error ? 'помилки' : p.stale + p.never ? 'застаріло' : 'ok', p.error ? 'error' : p.stale + p.never ? 'stale' : 'ok'),
      h('span', { class: 'muted' }, `${p.accounts} ${plural(p.accounts, 'акаунт', 'акаунти', 'акаунтів')} · дані ${age(p.freshest_age_hours)}`),
      h('button', { class: 'small ghost', onclick: () => startScrape({ platform: id }, p.display_name) }, 'Зібрати'),
    ));

    const attention = status.accounts_needing_attention.length
      ? card(h('h2', { id: 'overview-attention' }, 'Акаунти, які потребують уваги'), h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Акаунт'), h('th', {}, 'Стан'), h('th', {}, 'Дані'), h('th', {}, 'Остання помилка'))),
        h('tbody', {}, status.accounts_needing_attention.map(a => h('tr', {},
          h('td', {}, `${a.platform}/${a.username}`),
          h('td', {}, badge(STATE[a.state] ?? a.state, a.state)),
          h('td', {}, age(a.age_hours)),
          h('td', { class: 'preserve' }, a.last_error ?? '—'),
        ))))))
      : null;

    const runs = h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, 'Початок'), h('th', {}, 'Стан'), h('th', {}, 'Акаунти'), h('th', {}, 'Нові пости'), h('th', {}, 'Нові сигнали'), h('th', {}, 'Тривалість'))),
      h('tbody', {}, status.recent_runs.map(run => h('tr', { class: 'clickable', onclick: () => showRun(run.id) },
        h('td', {}, run.id), h('td', {}, when(run.started_at)), h('td', {}, badge(run.status)),
        h('td', {}, fmt(run.accounts_processed)), h('td', {}, fmt(run.posts_saved)), h('td', {}, fmt(run.signals_saved)),
        h('td', {}, run.duration_seconds === null ? '—' : `${Math.round(run.duration_seconds / 60)} хв`),
      )))));

    return [
      session?.mode === 'token' ? vaultSetupCard() : null,
      h('section', { class: 'card stack todo' },
        h('h1', {}, 'Що зробити зараз'),
        toDo.length ? h('div', { class: 'todo-list' }, toDo)
          : h('div', { class: 'todo-done' }, icon('check'), h('span', {}, 'Нічого термінового: чернетки розібрані, акаунти публікуються за планом, збір свіжий.'))),
      card(
        h('div', { class: 'row between' },
          h('div', { class: 'row' }, h('h2', {}, 'Стан збору'), badge(HEALTH[status.health] ?? status.health, status.health)),
          // The same button is already in «Що зробити зараз» when data are stale.
          collectNow ? null : h('button', { disabled: Boolean(status.active_job), onclick: () => startScrape({}, 'усі акаунти') },
            status.active_job ? 'Збір триває…' : 'Зібрати все')),
        h('p', { class: 'muted' }, `Останній успішний збір: ${age(status.data_age_hours)}`,
          status.active_job ? [' · зараз триває (', status.active_job.source, ')'] : ''),
        platforms.length ? h('div', { class: 'platform-lines' }, platforms) : empty('Немає активних акаунтів. Додайте їх у розділі «Акаунти».'),
      ),
      attention,
      alerts && alertsCard(alerts),
      card(h('details', {},
        h('summary', {}, `Останні прогони збору (${status.recent_runs.length})`),
        h('p', { class: 'muted' }, 'Натисніть рядок, щоб побачити результат по кожному акаунту.'), runs, h('div', { id: 'run-detail' }))),
    ];
  },

  async content() {
    const [plan, personas] = await Promise.all([tool('content_plan_get'), tool('personas_list')]);
    const state = VIEWS.content.state ??= { show: 'active', persona: '', platform: '' };
    const list = h('div', { class: 'stack' }, empty('Завантаження…'));

    const showAll = () => { setRoute('content'); loadDrafts(); };
    const loadDrafts = async () => {
      try {
        if (routeId) {
          const id = routeId;
          const draft = await tool('draft_get', { id }).catch(error => {
            if (error.status === 404 || /Unknown draft/.test(error.message)) return null;
            throw error;
          });
          list.replaceChildren(
            h('div', { class: 'row between' }, h('strong', {}, `Чернетка #${id}`),
              h('button', { class: 'small ghost', onclick: showAll }, 'Показати всі чернетки')),
            draft ? renderContentDraft(draft) : empty(`Чернетки #${id} немає.`),
          );
          return;
        }
        const drafts = (await tool('drafts_list', {
          limit: 200, ...(state.persona ? { persona: state.persona } : {}), ...(state.platform ? { platform: state.platform } : {}),
        })).filter(d => state.show === 'all' || (state.show === 'active' ? OPEN_DRAFT.includes(d.status) : d.status === state.show));
        list.replaceChildren(...(drafts.length ? drafts.map(renderContentDraft) : [empty('Чернеток немає. Попросіть ШІ написати пост (промпт write_post або content_week) або створіть чернетку вище.')]));
      } catch (error) {
        list.replaceChildren(h('p', { class: 'error' }, error.message));
      }
    };
    VIEWS.content.reload = loadDrafts;

    const planRows = plan.personas.flatMap(group => group.accounts.map(item => h('tr', {},
      h('td', {}, group.persona?.name ?? h('span', { class: 'muted' }, 'без персони')),
      h('td', { class: 'mono' }, item.account),
      h('td', {}, item.target ? item.target.text : h('span', { class: 'muted' }, 'не задано')),
      h('td', {}, item.last_post_at ? `${when(item.last_post_at)} (${daysText(item.days_since_last_post)})` : 'ще не було'),
      h('td', {}, badge(PLAN[item.status] ?? item.status, PLAN_KIND[item.status]), item.data_warning ? h('div', { class: 'muted' }, 'дані застарілі') : null),
      h('td', {}, `${item.posts_last_7_days} / ${item.posts_last_30_days}`),
      h('td', {}, item.drafts_waiting ? badge(`${item.drafts_waiting} чекає`, 'running') : '—'),
      h('td', {}, ['due', 'overdue'].includes(item.status) && !item.drafts_waiting
        ? h('button', { class: 'small', onclick: () => copyText(aiRequest(group.persona, item), 'Запит для ШІ скопійовано') }, 'Запит для ШІ')
        : null),
    )));

    const filters = h('div', { class: 'filters' },
      selectField('Показати', [['active', 'Чекають рішення'], ['needs_changes', 'Потрібні правки'], ['published', 'Опубліковані'], ['discarded', 'Відхилені'], ['all', 'Усі']], state.show, v => { state.show = v; showAll(); }),
      selectField('Персона', [['', 'Усі'], ...personas.personas.map(p => [p.slug, p.name])], state.persona, v => { state.persona = v; showAll(); }),
      selectField('Платформа', [['', 'Усі'], ['twitter', 'X'], ['telegram', 'Telegram'], ['linkedin', 'LinkedIn'], ['threads', 'Threads']], state.platform, v => { state.platform = v; showAll(); }),
    );
    const jump = numberJump('Перейти до чернетки', id => { setRoute('drafts', id); loadDrafts(); });
    loadDrafts();
    return [
      card(
        h('h2', {}, 'План публікацій'),
        h('p', { class: 'muted' }, 'Ритм із posting_frequency персони порівнюється з реально зібраними постами (без репостів і відповідей). «Пости 7/30» — за останні 7 і 30 днів.'),
        planRows.length ? h('div', { class: 'table-wrap' }, h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'Персона'), h('th', {}, 'Акаунт'), h('th', {}, 'Ціль'), h('th', {}, 'Останній пост'), h('th', {}, 'Стан'), h('th', {}, 'Пости 7/30'), h('th', {}, 'Чернетки'), h('th', {}, ''))),
          h('tbody', {}, planRows))) : empty('Немає акаунтів для публікацій.'),
      ),
      newDraftForm(personas),
      card(h('div', { class: 'row between' }, h('h2', {}, 'Чернетки'), h('div', { class: 'row' }, filters, jump)), list),
    ];
  },

  /** Numbers: what worked among published drafts, profile numbers entered by hand. */
  async analytics() {
    const [plan, perf, linkedin] = await Promise.all([
      tool('content_plan_get'), tool('content_performance_get', { days: 90 }).catch(() => null),
      tool('linkedin_profile_stats', { days: 365 }).catch(() => null),
    ]);
    const parts = [perf && performanceCard(perf), linkedinProfileCard(linkedin, plan)].filter(Boolean);
    return parts.length ? parts : card(h('h2', {}, 'Аналітика'), empty('Цифр ще немає: вони з’являться після перших опублікованих чернеток і внесених показників профілю.'));
  },

  async resources() {
    const state = VIEWS.resources.state ??= { group: 'character', show: 'all' };
    const data = await tool('resources_overview', { include_archived: state.show === 'archived' });
    REGISTRY.data = data;
    const byId = new Map(data.resources.map(item => [String(item.id), item]));
    const shownIds = new Set(data.resources.filter(item => ({
      all: !item.archived, unused: !item.archived && data.unused.includes(item.id),
      needed: !item.archived && item.status === 'needed', archived: item.archived,
    })[state.show]).map(item => String(item.id)));
    const pick = ids => ids.map(id => byId.get(String(id))).filter(item => item && shownIds.has(String(item.id)));
    const cards = items => h('div', { class: 'resource-grid' }, items.map(resourceCard));
    const toggle = (value, options) => h('div', { class: 'segmented', role: 'group' }, options.map(([key, label]) =>
      h('button', { class: key === value.current ? 'active' : '', 'aria-pressed': String(key === value.current), onclick: () => { value.set(key); render(); } }, label)));

    let groups;
    if (state.group === 'character') {
      groups = data.characters.filter(character => state.show === 'archived' ? true : !character.archived).map(character => ({
        head: characterHead(character), items: pick(character.resources),
        keep: state.show === 'all' || state.show === 'archived',
        none: 'Ще без платформи: прив’яжіть бота чи канал у формі ресурсу.',
      }));
      groups.push({ head: h('h2', {}, 'Без персонажа'), items: pick(data.resources.filter(item => !item.characters.length).map(item => item.id)) });
    } else if (state.group === 'persona') {
      groups = data.by_persona.map(entry => ({
        head: h('div', { class: 'stack tight' }, h('h2', {}, entry.name),
          entry.missing_platforms.length > 0 && h('p', { class: 'muted' }, 'Бракує: ', entry.missing_platforms.map(platformLabelOf).join(', '))),
        items: pick(entry.resources),
      }));
      groups.push({ head: h('h2', {}, 'Без персони'), items: pick(data.resources.filter(item => !item.personas.length).map(item => item.id)) });
    } else if (state.group === 'project') {
      groups = data.by_project.map(entry => ({ head: h('h2', {}, entry.name, !entry.known && h('span', { class: 'muted' }, ' (немає файлу проекту)')), items: pick(entry.resources) }));
      groups.push({ head: h('h2', {}, 'Без проекту'), items: pick(data.resources.filter(item => !item.projects.length).map(item => item.id)) });
    } else {
      groups = data.by_platform.map(entry => ({ head: h('h2', { class: 'row' }, platformMark(entry.platform), entry.label), items: pick(entry.resources) }));
    }
    groups = groups.filter(group => group.items.length || group.keep);

    const lacking = [...data.missing.map(entry => `${personaNameOf(entry.persona)}: ${entry.platform_label}`),
      ...data.resources.filter(item => item.status === 'needed' && !item.archived).map(item => `${item.platform_label}: ${item.name}`)];
    return [
      card(
        h('div', { class: 'row between' },
          h('div', { class: 'stack tight' }, h('h1', {}, 'Ресурси'),
            h('p', { class: 'muted' }, `${data.totals.resources} ресурсів · ${data.totals.characters} персонажів · ${data.unused.length} не задіяно`)),
          h('div', { class: 'row' },
            h('button', { onclick: () => editCharacter(null) }, 'Додати персонажа'),
            h('button', { class: 'primary', onclick: () => editResource(null) }, 'Додати ресурс'))),
        h('p', { class: 'muted' }, 'Усе, що є: акаунти, канали, боти, додатки, сервери, сайти — і за ким вони закріплені. Агенти бачать те саме через resources_overview. Акаунти, які EANyra збирає, з’являються тут самі; «Додати в реєстр» дописує до них нотатку, аватар і зв’язки. Токени й паролі сюди не вносяться.'),
        lacking.length > 0 && h('div', { class: 'stack tight' }, h('h3', { class: 'row' }, icon('alert'), 'Чого бракує'),
          h('ul', { class: 'plain-list' }, lacking.map(line => h('li', {}, line)))),
        h('div', { class: 'row between' },
          h('div', { class: 'row' }, h('span', { class: 'muted' }, 'Групувати:'),
            toggle({ current: state.group, set: v => { state.group = v; } },
              [['character', 'Персонаж'], ['persona', 'Персона'], ['project', 'Проект'], ['platform', 'Платформа']])),
          h('div', { class: 'row' }, h('span', { class: 'muted' }, 'Показати:'),
            toggle({ current: state.show, set: v => { state.show = v; } },
              [['all', 'Усі'], ['unused', 'Не задіяні'], ['needed', 'Треба завести'], ['archived', 'Архів']]))),
      ),
      groups.length ? groups.map(group => h('section', { class: 'resource-group stack' }, group.head,
        group.items.length ? cards(group.items) : h('p', { class: 'muted' }, group.none ?? 'Немає ресурсів, що відповідають фільтру.')))
        : card(empty(state.show === 'all' ? 'Реєстр порожній — додайте перший ресурс або персонажа.' : 'Нічого не знайдено за цим фільтром.')),
    ];

    function characterHead(character) {
      return h('div', { class: 'character-head' },
        avatarImage(character.avatar, character.name, 'large'),
        h('div', { class: 'stack tight' },
          h('div', { class: 'row' }, h('h2', {}, character.name), statusBadge(character.status, character.status_label),
            character.archived && badge('архів', 'skipped')),
          character.role && h('p', {}, character.role),
          character.description && h('p', { class: 'muted preserve' }, character.description),
          ownerChips({ personas: character.personas, projects: character.projects }),
          h('div', { class: 'row' },
            h('button', { class: 'small', onclick: () => editCharacter(character) }, 'Редагувати'),
            h('button', { class: 'small ghost', onclick: () => archiveRegistry('character', character.id, !character.archived) }, character.archived ? 'Відновити' : 'Архівувати'))));
    }
  },

  async accounts() {
    const [list, personas, sessions, config, apiKeys, accountPersona] = await Promise.all([
      tool('accounts_list', { active_only: false }),
      tool('personas_list'),
      api('/api/sessions'),
      api('/api/accounts/config'),
      api('/api/secrets/api').catch(() => ({ telegram_api: false })),
      api('/api/context/account-personas').catch(() => ({})),
    ]);
    const stats = new Map(list.accounts.map(a => [`${a.platform}/${a.username}`, a]));
    const sessionByAccount = new Map();
    for (const row of sessions.sessions) {
      for (const ref of row.accounts) {
        if (!ref.endsWith('(publish)')) sessionByAccount.set(ref, row);
      }
    }
    ACCOUNT_CONTEXT.platforms = config.platforms;
    ACCOUNT_CONTEXT.sessions = sessions.sessions;
    ACCOUNT_CONTEXT.personas = personas.personas;
    ACCOUNT_CONTEXT.accountPersona = accountPersona;

    const rows = config.accounts.map(entry => {
      const key = `${entry.platform}/${entry.username}`;
      const a = stats.get(key);
      const s = sessionByAccount.get(key);
      const archived = entry.archive === true;
      const active = !archived && entry.active !== false;
      return h('tr', {},
        h('td', {}, h('div', {}, entry.display_name ?? entry.username), h('div', { class: 'muted mono' }, key)),
        h('td', {}, accountPersona[key] ?? h('span', { class: 'muted' }, 'без персони')),
        h('td', {}, s ? h('span', {}, s.name, ' ', badge(sessionState(s.state), sessionKind(s))) : '—'),
        h('td', {}, archived ? badge('архів', 'skipped') : active ? when(a?.last_scraped_at) : badge('вимкнено', 'skipped')),
        h('td', {}, fmt(a?.posts_in_db ?? 0), ' / ', fmt(a?.signals_in_db ?? 0)),
        h('td', {}, h('div', { class: 'draft-actions' },
          active && h('button', { class: 'small', onclick: () => startScrape({ platform: entry.platform, account: entry.username }, key) }, 'Зібрати'),
          h('button', { class: 'small', onclick: () => editAccount(entry) }, 'Редагувати'),
          h('button', { class: 'small ghost', onclick: () => archiveAccount(key, !archived) }, archived ? 'Відновити' : 'Архівувати'),
        )),
      );
    });

    const sessionRows = sessions.sessions.map(s => h('tr', {},
      h('td', { class: 'mono' }, `${s.kind}/${s.name}`),
      h('td', {}, badge(sessionState(s.state), sessionKind(s))),
      h('td', {}, s.accounts.join(', ') || h('span', { class: 'muted' }, 'не використовується')),
      h('td', {}, h('div', { class: 'draft-actions' }, sessionActions(s.kind, s.name, s))),
    ));

    return [
      card(
        h('div', { class: 'row between' }, h('h2', {}, `Акаунти (${config.accounts.length})`),
          h('button', { class: 'primary small', onclick: () => editAccount(null) }, 'Додати акаунт')),
        h('p', { class: 'muted' }, 'Зміни зберігаються в instance/accounts.json з перевіркою; застосовуються з наступним збором. Архів зберігає історію.'),
        rows.length ? h('div', { class: 'table-wrap' }, h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'Акаунт'), h('th', {}, 'Персона'), h('th', {}, 'Сесія'), h('th', {}, 'Останній збір'), h('th', {}, 'Пости / сигнали'), h('th', {}, ''))),
          h('tbody', {}, rows))) : empty('Акаунтів ще немає — додайте перший.'),
      ),
      card(
        h('div', { class: 'row between' }, h('h2', {}, 'Сесії та логіни'),
          h('div', { class: 'row' },
            badge(sessions.encrypted ? (sessions.unlocked ? 'сховище відкрите' : 'сховище закрите') : 'без шифрування', sessions.encrypted ? (sessions.unlocked ? 'ok' : 'stale') : 'error'),
            h('button', { class: 'primary small', onclick: newSession, disabled: !sessions.encrypted }, 'Нова сесія'))),
        !sessions.encrypted && h('p', { class: 'error' }, 'Логіни зберігаються лише в зашифрованому сховищі: створіть його на «Огляді».'),
        h('p', { class: 'muted' }, 'Значення секретів ніколи не показуються — їх можна лише задати або видалити.'),
        sessionRows.length ? h('div', { class: 'table-wrap' }, h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'Сесія'), h('th', {}, 'Стан'), h('th', {}, 'Акаунти'), h('th', {}, ''))),
          h('tbody', {}, sessionRows))) : empty('Немає сесій.'),
        h('div', { class: 'row between' },
          h('span', {}, 'Telegram API (my.telegram.org): ', badge(apiKeys.telegram_api ? 'задано' : 'не задано', apiKeys.telegram_api ? 'ok' : 'stale')),
          h('button', { class: 'small', onclick: setTelegramApi, disabled: !sessions.encrypted }, 'Задати…')),
      ),
      card(
        h('div', { class: 'row between' }, h('h2', {}, `Персони (${personas.count})`),
          h('button', { class: 'small', onclick: syncContext }, 'Синхронізувати контекст')),
        h('p', { class: 'muted' }, 'Кожна персона має власний голос, біо й правила платформ — редагуються в розділі «Персони». Акаунт додається до персони в його редакторі («Редагувати» → «Персона»). Після ручних змін у файлах натисніть «Синхронізувати контекст».'),
        personas.personas.length ? h('div', { class: 'grid' }, personas.personas.map(p => h('div', { class: 'card stack' },
          h('h3', {}, p.name), personaFacts(p), p.description && h('p', { class: 'muted preserve' }, p.description),
          h('div', { class: 'mono' }, p.accounts.join(', ')),
        ))) : empty('Персон ще немає — створіть їх у розділі «Персони».'),
      ),
    ];
  },

  async personas() {
    const [files, synced] = await Promise.all([
      api('/api/context/files'), tool('personas_list').catch(() => ({ personas: [] })),
    ]);
    const personaOf = rel => synced.personas.find(p => `personas/${p.slug}.yaml` === rel);
    const state = VIEWS.personas.state ??= { path: null, original: null, content: null, dirty: false };
    if (!files.some(file => file.path === state.path)) {
      state.path = (files.find(file => file.path.startsWith('personas/')) ?? files[0])?.path ?? null;
    }

    const editor = h('textarea', { class: 'yaml-editor', spellcheck: 'false', 'aria-label': 'YAML' });
    const messages = h('div', { class: 'messages' });
    const title = h('h2', {});
    const status = h('span', { class: 'muted' });
    const facts = h('div', {});
    const save = h('button', { class: 'primary' }, 'Зберегти й синхронізувати');
    const revert = h('button', { class: 'ghost' }, 'Відкотити');
    const remove = h('button', { class: 'ghost' }, 'Видалити…');
    let timer = null;

    const showValidation = result => {
      messages.replaceChildren(
        ...result.errors.map(text => h('div', { class: 'error' }, `✖ ${text}`)),
        ...result.warnings.map(text => h('div', { class: 'warn' }, `⚠ ${text}`)),
        ...(result.ok && !result.warnings.length ? [h('div', { class: 'muted' }, '✓ Перевірено: помилок немає.')] : []),
      );
      save.disabled = !result.ok || !state.dirty;
    };
    const validate = async () => {
      try {
        showValidation(await api('/api/context/validate', { method: 'POST', body: { path: state.path, content: editor.value } }));
      } catch (error) {
        messages.replaceChildren(h('div', { class: 'error' }, error.message));
      }
    };
    const markDirty = () => {
      state.content = editor.value;
      state.dirty = editor.value !== state.original;
      status.textContent = state.dirty ? 'є незбережені зміни' : '';
      revert.disabled = !state.dirty;
      clearTimeout(timer);
      timer = setTimeout(validate, 400);
    };
    editor.addEventListener('input', markDirty);
    // Tab inserts two spaces instead of leaving the editor (YAML indentation).
    editor.addEventListener('keydown', event => {
      if (event.key !== 'Tab' || event.shiftKey) return;
      event.preventDefault();
      editor.setRangeText('  ', editor.selectionStart, editor.selectionEnd, 'end');
      markDirty();
    });

    const open = async (rel, { force = false, preset } = {}) => {
      if (!force && state.dirty && rel !== state.path &&
          !await confirmDialog('Незбережені зміни', `Зміни у ${state.path} буде втрачено.`, 'Відкинути')) return;
      const file = preset ?? await api('/api/context/read', { method: 'POST', body: { path: rel } });
      state.path = rel;
      state.exists = file.exists;
      state.original = preset ? '' : file.content;
      editor.value = file.content;
      state.dirty = Boolean(preset);
      title.textContent = rel;
      const persona = personaOf(rel);
      facts.replaceChildren(...(persona ? [personaFacts(persona, { detailed: true })] : []));
      status.textContent = file.exists ? '' : 'файлу ще немає — буде створено при збереженні';
      remove.hidden = !/^(projects|personas)\//.test(rel) || !file.exists;
      revert.disabled = !state.dirty;
      list.querySelectorAll('button[data-path]').forEach(button => button.classList.toggle('active', button.dataset.path === rel));
      await validate();
    };

    save.addEventListener('click', async () => {
      try {
        const result = await api('/api/context/save', { method: 'POST', body: { path: state.path, content: editor.value } });
        state.original = editor.value;
        state.dirty = false;
        status.textContent = 'збережено';
        const syncErrors = result.sync?.errors?.length ? ` Синхронізація: ${result.sync.errors.join('; ')}` : '';
        toast(`Збережено й синхронізовано.${syncErrors}`, syncErrors ? 10000 : 4000);
        // A file created by this save: refresh the list labels.
        if (!state.exists || !files.some(file => file.path === state.path)) render();
        else showValidation(result.validation);
      } catch (error) {
        messages.replaceChildren(h('div', { class: 'error' }, error.message));
      }
    });
    revert.addEventListener('click', () => {
      editor.value = state.original ?? '';
      markDirty();
    });
    remove.addEventListener('click', async () => {
      if (!await confirmDialog(`Видалити ${state.path}?`,
        'Файл переміститься в context/.trash/. Проєкт стане архівним, персона розгрупує акаунти.', 'Видалити')) return;
      try {
        await api('/api/context/delete', { method: 'POST', body: { path: state.path } });
        state.dirty = false;
        state.path = null;
        toast('Переміщено в context/.trash/.');
        render();
      } catch (error) {
        toast(error.message, 7000);
      }
    });

    const create = async kind => {
      const slug = await askDialog(kind === 'project' ? 'Новий проєкт' : 'Нова персона', 'Назва файлу (латиницею, через дефіс)', { placeholder: kind === 'project' ? 'my-project' : 'brand' });
      if (!slug) return;
      try {
        const file = await api('/api/context/create', { method: 'POST', body: { kind, slug } });
        const button = h('button', { dataset: { path: file.path }, onclick: () => open(file.path) }, `${file.path.split('/')[1]} (новий)`);
        list.querySelector(`[data-group="${kind}"]`).after(button);
        await open(file.path, { force: true, preset: file });
      } catch (error) {
        toast(error.message, 7000);
      }
    };

    const group = (label, kind, items, newLabel) => [
      h('h3', { dataset: { group: kind } }, label),
      ...items.map(file => h('button', { dataset: { path: file.path }, onclick: () => open(file.path), title: file.description ?? '' },
        file.path.replace(/^(projects|personas)\//, '').replace(/\.yaml$/, ''), file.exists ? '' : ' (немає)',
        personaOf(file.path)?.disclosure && personaOf(file.path).disclosure !== 'public'
          ? h('span', { class: 'muted' }, ` · ${DISCLOSURE_LABELS[personaOf(file.path).disclosure]}`) : null)),
      newLabel && h('button', { class: 'muted', onclick: () => create(kind) }, `+ ${newLabel}`),
    ];
    const legacy = files.filter(f => !f.path.includes('/'));
    const migrate = async () => {
      if (!await confirmDialog('Перенести загальні файли в персони?',
        'Кожна персона отримає з voice/bio/platforms лише те, чого в ній ще немає, і лише для платформ її акаунтів. Загальні файли перемістяться в context/.trash/.', 'Перенести')) return;
      try {
        const result = await api('/api/context/migrate-legacy', { method: 'POST' });
        state.dirty = false;
        state.path = null;
        toast(`Перенесено. Оновлено персон: ${result.updated.length}. Загальні файли в context/.trash/.`, 8000);
        render();
      } catch (error) {
        toast(error.message, 9000);
      }
    };
    const list = h('nav', { class: 'file-list', 'aria-label': 'Файли контексту' },
      group('Персони', 'persona', files.filter(f => f.path.startsWith('personas/')), 'персона'),
      group('Проєкти', 'project', files.filter(f => f.path.startsWith('projects/')), 'проєкт'),
      legacy.length ? [
        ...group('Застарілі (не використовуються)', 'top', legacy, null),
        h('button', { class: 'small primary', onclick: migrate }, 'Перенести в персони'),
      ] : null,
    );

    const view = [card(
      h('p', { class: 'muted' }, 'Кожна персона самодостатня: власний голос (voice), біо (bio), правила платформ (platforms) і список акаунтів. Проєкти спільні — персона вибирає, про які з них говорить. Помилки блокують збереження, попередження — підказки. Коментарі у файлах зберігаються.'),
      legacy.length ? h('p', { class: 'warn' }, '⚠ Загальні voice.yaml / bio.yaml / platforms.yaml більше не використовуються. Натисніть «Перенести в персони», щоб скопіювати їх значення в кожну персону.') : null,
      h('div', { class: 'context-layout' },
        list,
        h('div', { class: 'stack' },
          h('div', { class: 'row between' }, title, status),
          facts, editor, messages,
          h('div', { class: 'row end' }, remove, revert, save)),
      ),
    )];
    if (state.path) queueMicrotask(() => open(state.path, { force: true }));
    else {
      title.textContent = 'Створіть першу персону';
      editor.disabled = true;
      save.disabled = true;
      revert.disabled = true;
      remove.hidden = true;
    }
    return view;
  },

  async settings() {
    const s = await api('/api/settings');
    const post = (path, body = {}) => api(path, { method: 'POST', body });
    const act = (fn, ok) => async () => {
      try {
        const result = await fn();
        if (ok) toast(typeof ok === 'function' ? ok(result) : ok, 6000);
        render();
      } catch (error) {
        toast(error.message, 8000);
      }
    };
    const n = s.notify;

    // ── Alerts ──
    const bot = h('input', { type: 'text', value: n.telegram?.bot ?? 'default', list: 'alert-bots' });
    const chatsBox = h('div', { class: 'stack' });
    const findChats = async () => {
      chatsBox.replaceChildren(h('span', { class: 'muted' }, 'Шукаю чати…'));
      try {
        const { chats } = await post('/api/settings/notify/telegram-chats', { bot: bot.value.trim() });
        chatsBox.replaceChildren(...chats.map(chat => h('div', { class: 'row between' },
          h('span', {}, `${chat.title || 'без назви'} · ${chat.type} · ${chat.id}`),
          h('button', { class: 'small primary', onclick: act(() => post('/api/settings/notify', { telegram: { enabled: true, bot: bot.value.trim() || 'default', chat_id: chat.id } }), 'Telegram-сповіщення увімкнено.') }, 'Обрати'))));
      } catch (error) {
        chatsBox.replaceChildren(h('p', { class: 'error' }, error.message));
      }
    };
    const webhook = h('input', { type: 'password', autocomplete: 'off', placeholder: 'https://discord.com/api/webhooks/…' });
    const rules = n.rules ?? {};
    const ruleInput = (key, value) => h('input', { type: 'number', min: 0, step: 1, value: String(value), dataset: { rule: key } });
    const rulesForm = h('form', { class: 'filters', onsubmit: event => {
      event.preventDefault();
      const values = Object.fromEntries([...rulesForm.querySelectorAll('[data-rule]')].map(input =>
        [input.dataset.rule, input.type === 'checkbox' ? input.checked : Number(input.value)]));
      act(() => post('/api/settings/notify', { rules: values }), 'Правила збережено.')();
    } },
    h('label', {}, 'Попереджати про логін X за, дн', ruleInput('auth_expiring_days', rules.auth_expiring_days ?? 3)),
    h('label', {}, 'Дані застарілі після, год', ruleInput('stale_hours', rules.stale_hours ?? 48)),
    h('label', {}, 'Повторювати не частіше, год', ruleInput('repeat_hours', rules.repeat_hours ?? 24)),
    h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: rules.notify_resolved !== false, dataset: { rule: 'notify_resolved' } }), 'Писати «вирішено»'),
    h('button', { type: 'submit' }, 'Зберегти правила'));

    const alerts = card(
      h('div', { class: 'row between' }, h('h2', {}, 'Сповіщення про проблеми'),
        h('button', { class: 'small', disabled: !n.configured, onclick: act(async () => (await api('/api/notify/test', { method: 'POST' })).results.join(' · ') || 'Немає увімкнених каналів.', r => r) }, 'Надіслати тест')),
      n.error && h('p', { class: 'error' }, n.error),
      h('h3', {}, 'Telegram-бот'),
      h('div', { class: 'row' },
        n.telegram ? badge(n.telegram.enabled ? `увімкнено → чат ${n.telegram.chat_id}` : 'вимкнено', n.telegram.enabled ? 'ok' : 'skipped') : badge('не налаштовано', 'skipped'),
        n.telegram && h('button', { class: 'small ghost', onclick: act(() => post('/api/settings/notify', { telegram: { enabled: !n.telegram.enabled } }), n.telegram.enabled ? 'Вимкнено.' : 'Увімкнено.') }, n.telegram.enabled ? 'Вимкнути' : 'Увімкнути')),
      h('p', { class: 'muted' }, 'Відкрийте свого бота в Telegram і натисніть Start, потім «Знайти чат». Токен бота задається в «Акаунти» → «Нова сесія» → Telegram-бот.'),
      h('div', { class: 'filters' }, h('label', {}, 'Бот', bot), h('button', { onclick: findChats }, 'Знайти чат')),
      datalist('alert-bots', ['default']),
      chatsBox,
      h('h3', {}, 'Discord-вебхук'),
      h('div', { class: 'row' },
        n.discord ? badge(n.discord.enabled ? (n.discord.webhook_set ? 'увімкнено' : 'увімкнено, але вебхука немає') : 'вимкнено', n.discord.enabled && n.discord.webhook_set ? 'ok' : 'skipped') : badge('не налаштовано', 'skipped'),
        n.discord && h('button', { class: 'small ghost', onclick: act(() => post('/api/settings/notify', { discord: { enabled: !n.discord.enabled } }), n.discord.enabled ? 'Вимкнено.' : 'Увімкнено.') }, n.discord.enabled ? 'Вимкнути' : 'Увімкнути')),
      h('div', { class: 'filters' }, h('label', {}, 'URL вебхука (зберігається зашифровано)', webhook),
        h('button', { onclick: act(() => post('/api/settings/notify/discord-webhook', { url: webhook.value }), 'Discord-вебхук збережено й увімкнено.') }, 'Зберегти')),
      h('h3', {}, 'Правила'), rulesForm,
    );

    // ── LinkedIn ──
    const liAccount = h('select', {}, s.linkedin.accounts.map(a => h('option', { value: a.username }, `${a.username} → ${a.import_file}`)));
    const liFile = h('input', { type: 'file', accept: '.csv,text/csv' });
    const linkedin = card(
      h('h2', {}, 'Імпорт LinkedIn'),
      h('p', { class: 'muted' }, 'LinkedIn → Settings → Data privacy → Get a copy of your data → Posts. Розпакуйте архів і виберіть Shares.csv. Імпорт запуститься одразу.'),
      s.linkedin.accounts.length ? h('div', { class: 'filters' },
        h('label', {}, 'Акаунт', liAccount), h('label', {}, 'Shares.csv', liFile),
        h('button', { class: 'primary', onclick: act(async () => {
          if (!liFile.files[0]) throw new Error('Виберіть файл Shares.csv.');
          return post('/api/settings/linkedin/upload', { account: liAccount.value, content: await liFile.files[0].text() });
        }, r => `Збережено як ${r.saved}; імпорт запущено (розділ «Задачі збору»).`) }, 'Завантажити й імпортувати'))
        : empty('Немає акаунтів LinkedIn — додайте у розділі «Акаунти».'),
      s.linkedin.history.length ? h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Коли'), h('th', {}, 'Акаунт'), h('th', {}, 'Файл'), h('th', {}, 'Стан'), h('th', {}, 'Рядків / нових'))),
        h('tbody', {}, s.linkedin.history.map(row => h('tr', {},
          h('td', {}, when(row.imported_at)), h('td', {}, row.username), h('td', { class: 'mono' }, row.file_name),
          h('td', {}, badge(row.status, row.status === 'imported' ? 'ok' : 'error'), row.error ? h('div', { class: 'error' }, row.error) : null),
          h('td', {}, `${row.rows} / ${row.new_posts}${row.conflicts ? ` (конфліктів ${row.conflicts})` : ''}`),
        ))))) : null,
    );

    // ── Backups and encryption at rest ──
    const includeEnv = h('input', { type: 'checkbox' });
    const backups = card(
      h('div', { class: 'row between' }, h('h2', {}, 'Бекапи'),
        h('div', { class: 'row' }, h('label', { class: 'row' }, includeEnv, 'з .env'),
          h('button', { class: 'primary small', onclick: act(() => post('/api/settings/backup', { include_env: includeEnv.checked }),
            r => `Бекап готовий: ${r.dir} (${r.files} файлів, ${(r.bytes / 1048576).toFixed(1)} МБ).`) }, 'Створити бекап'))),
      h('p', { class: 'muted' }, 'Знімок бази без зупинки збору + сховище, акаунти, сповіщення, контекст. Скопіюйте папку на інший диск. Відновлення: зупиніть сервер і виконайте npm.cmd run instance:restore -- <папка> --yes (у PowerShell саме npm.cmd, інакше прапорці не дійдуть).'),
      s.backups.length ? h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Папка'), h('th', {}, 'Створено'), h('th', {}, 'Версія'), h('th', {}, 'Розмір'))),
        h('tbody', {}, s.backups.map(b => h('tr', {}, h('td', { class: 'mono' }, b.name), h('td', {}, when(b.created_at)), h('td', {}, b.version ?? '—'), h('td', {}, `${(b.bytes / 1048576).toFixed(1)} МБ`)))))) : empty('Бекапів ще немає.'),
    );
    const efs = card(
      h('h2', {}, 'Шифрування на диску (Windows EFS)'),
      !s.efs.available ? h('p', { class: 'muted' }, 'Доступно лише у Windows. На macOS/Linux використовуйте FileVault, LUKS або fscrypt.')
        : s.efs.error ? h('p', { class: 'error' }, s.efs.error)
          : [h('div', { class: 'row' }, badge(`${s.efs.encrypted} з ${s.efs.total} зашифровано`, s.efs.encrypted === s.efs.total ? 'ok' : 'stale')),
            s.efs.plaintext.length ? h('div', { class: 'muted mono' }, s.efs.plaintext.join(', ')) : null,
            h('p', { class: 'muted' }, 'Не вмикається автоматично. Сховище з логінами вже зашифроване майстер-паролем; EFS додатково шифрує базу, акаунти й контекст ключем вашого користувача Windows. Щоб увімкнути: зупиніть npm run serve, npm start і MCP, виконайте npm run instance:protect, потім один раз збережіть сертифікат EFS: cipher /x (без нього після перевстановлення Windows файли не відкриються).')],
    );

    // ── Vault and MCP ──
    const current = h('input', { type: 'password', autocomplete: 'current-password' });
    const next = h('input', { type: 'password', autocomplete: 'new-password' });
    const repeat = h('input', { type: 'password', autocomplete: 'new-password' });
    const v = s.vault;
    const vaultCard = card(
      h('h2', {}, 'Сховище й доступ'),
      !v.encrypted ? h('p', { class: 'error' }, 'Сховища ще немає: створіть його на «Огляді».') : [
        h('div', { class: 'row between' },
          h('span', {}, 'Запам’ятати на цьому ПК (MCP і розклад без пароля): ', badge(v.remembered ? 'так' : 'ні', v.remembered ? 'ok' : 'skipped')),
          v.dpapi && h('button', { class: 'small', onclick: act(() => post(v.remembered ? '/api/settings/vault/forget' : '/api/settings/vault/remember'), v.remembered ? 'Забуто.' : 'Запам’ятовано (Windows DPAPI).') }, v.remembered ? 'Забути' : 'Запам’ятати')),
        h('h3', {}, 'Змінити майстер-пароль'),
        h('form', { class: 'filters', onsubmit: event => {
          event.preventDefault();
          act(() => post('/api/settings/vault/password', { current: current.value, next: next.value, repeat: repeat.value }), 'Майстер-пароль змінено. Перезапустіть MCP, якщо він працює окремо.')();
        } }, h('label', {}, 'Поточний', current), h('label', {}, 'Новий (від 10 символів)', next), h('label', {}, 'Ще раз', repeat), h('button', { type: 'submit' }, 'Змінити')),
        h('h3', {}, 'Токен MCP для ШІ-клієнтів (npm.cmd run serve -- --mcp)'),
        h('div', { class: 'row between' }, badge(v.mcp_token ? 'створено' : 'немає', v.mcp_token ? 'ok' : 'skipped'),
          h('button', { class: 'small', onclick: () => mcpToken(v.mcp_token) }, v.mcp_token ? 'Замінити…' : 'Створити')),
      ],
    );

    return [alerts, linkedin, backups, efs, vaultCard];
  },

  async posts() {
    const personas = await tool('personas_list');
    const state = VIEWS.posts.state ??= { persona: '', platform: '', type: 'recent', search: '', limit: 30 };
    const results = h('div', { class: 'stack' }, empty('Завантаження…'));

    if (routeId) state.search = `#${routeId}`;
    const load = async () => {
      const args = { limit: state.limit, ...(state.persona ? { persona: state.persona } : {}), ...(state.platform ? { platform: state.platform } : {}) };
      // "#42" opens post 42 whatever the filters; other text is a full-text search.
      const id = /^#\s*\d+$/.test(state.search.trim()) ? parseNumber(state.search) : null;
      setRoute('posts', id);
      try {
        const data = id
          ? await tool('posts_get', { id })
          : state.search
          ? await tool('posts_search', { ...args, query: state.search })
          : await tool('posts_get', { ...args, type: state.type });
        results.replaceChildren(...(data.posts.length ? data.posts.map(renderPost) : [empty(id ? `Поста #${id} немає.` : 'Нічого не знайдено.')]));
      } catch (error) {
        results.replaceChildren(h('p', { class: 'error' }, error.message));
      }
    };

    const filters = h('form', { class: 'filters', onsubmit: event => { event.preventDefault(); load(); } },
      selectField('Персона', [['', 'Усі'], ...personas.personas.map(p => [p.slug, p.name])], state.persona, v => { state.persona = v; load(); }),
      selectField('Платформа', [['', 'Усі'], ['twitter', 'X'], ['telegram', 'Telegram'], ['linkedin', 'LinkedIn'], ['threads', 'Threads']], state.platform, v => { state.platform = v; load(); }),
      selectField('Відбір', [['recent', 'Нові'], ['top_engagement', 'Найпопулярніші'], ['sample', 'Мікс для стилю']], state.type, v => { state.type = v; load(); }),
      h('label', {}, 'Пошук', h('input', { type: 'search', value: state.search, placeholder: 'текст або #N', title: '#N відкриває пост із цим номером', oninput: e => { state.search = e.target.value; } })),
      h('button', { type: 'submit' }, 'Знайти'),
    );
    load();
    // The posts belong to the search that found them: one section, posts as tiles inside.
    return [card(h('div', { class: 'row between' }, h('h2', {}, 'Опубліковані пости'), filters), results)];
  },

  async signals() {
    const [data, personas] = await Promise.all([tool('signals_get', { limit: 50 }), tool('personas_list')]);
    return [ideaForm(personas), card(
      h('h2', {}, `Невикористані сигнали (${data.count})`),
      h('p', { class: 'muted' }, 'Сировина для майбутніх постів: релізи, коміти, нові репозиторії.'),
      data.signals.length ? h('div', { class: 'stack' }, data.signals.map(s => h('article', { class: 'card post' },
        h('div', { class: 'post-meta' }, badge(s.signal_type ?? s.type ?? 'signal', 'running'), h('span', {}, s.source), h('span', {}, when(s.occurred_at)), s.account && h('span', {}, `@${s.account}`)),
        h('strong', {}, s.title ?? ''),
        s.body && h('div', { class: 'preserve muted' }, String(s.body).slice(0, 600)),
        s.url && safeLink(s.url, 'Відкрити'),
      ))) : empty('Нових сигналів немає.'),
    )];
  },

  async 'telegram-posts'() {
    const [targets, drafts] = await Promise.all([tool('telegram_publish_targets'), api('/api/telegram/drafts')]);
    const form = composeForm(targets);
    const list = drafts.length ? h('div', { class: 'stack' }, drafts.map(renderDraft)) : empty('Чернеток ще немає. Їх готує ШІ через MCP або ця форма.');
    return [form, card(h('h2', {}, 'Чернетки та публікації'), list)];
  },

  async jobs() {
    const jobs = await tool('scraper_jobs_list', { limit: 30 });
    autoRefresh(jobs.some(job => ['queued', 'running'].includes(job.status)));
    return card(
      h('h2', {}, 'Задачі збору'),
      h('p', { class: 'muted' }, 'Задачі з MCP, браузера й планувальника. Оновлюється автоматично, поки є активна.'),
      jobs.length ? h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Створено'), h('th', {}, 'Джерело'), h('th', {}, 'Що'), h('th', {}, 'Стан'), h('th', {}, 'Результат'), h('th', {}, ''))),
        h('tbody', {}, jobs.map(job => h('tr', { class: job.result?.run_id ? 'clickable' : '', onclick: job.result?.run_id ? () => showRun(job.result.run_id, true) : null },
          h('td', {}, when(job.created_at)),
          h('td', {}, job.source),
          h('td', { class: 'mono' }, job.accounts?.join(', ') ?? job.platform ?? 'усі акаунти'),
          h('td', {}, badge(job.status)),
          h('td', { class: 'preserve' }, job.error ?? (job.result ? `+${job.result.posts_saved ?? 0} постів, +${job.result.signals_saved ?? 0} сигналів` : '—')),
          h('td', {}, ['queued', 'running'].includes(job.status)
            ? h('button', { class: 'small', onclick: event => { event.stopPropagation(); stopJob(job); } }, 'Зупинити')
            : null),
        ))))) : empty('Задач ще не було.'),
      h('div', { id: 'run-detail' }),
    );
  },
};

// ── View parts ────────────────────────────────────────────────────────────────

function selectField(label, options, value, onChange) {
  return h('label', {}, label, h('select', { onchange: e => onChange(e.target.value) },
    options.map(([v, text]) => h('option', { value: v, selected: v === value }, text))));
}

function safeLink(url, text) {
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    return h('a', { href: parsed.href, target: '_blank', rel: 'noopener noreferrer' }, text);
  } catch {
    return null;
  }
}

/** The #N agents use for a draft or post; a link that opens it. */
function numberLink(route, id) {
  return h('a', { class: 'item-id mono', href: `#${route}/${id}`, title: `Посилання на #${id}` }, `#${id}`);
}

/** Small "go to #N" form. */
function numberJump(label, onJump) {
  const input = h('input', { type: 'text', inputmode: 'numeric', placeholder: '#N', size: 6, 'aria-label': label });
  return h('form', { class: 'filters', onsubmit: event => {
    event.preventDefault();
    const id = parseNumber(input.value);
    if (!id) { toast('Введіть номер, наприклад #9.'); return; }
    input.value = '';
    onJump(id);
  } }, h('label', {}, label, input), h('button', { type: 'submit' }, 'Перейти'));
}

function renderPost(post) {
  return h('article', { class: 'card post' },
    h('div', { class: 'post-meta' },
      numberLink('posts', post.id),
      badge(post.platform, 'running'), post.account && h('span', {}, `@${post.account}`), h('span', {}, when(post.posted_at)),
      h('span', {}, `♥ ${fmt(post.likes)}`), h('span', {}, `↻ ${fmt(post.reposts)}`), h('span', {}, `💬 ${fmt(post.replies)}`),
      post.views !== null && h('span', {}, `👁 ${fmt(post.views)}`),
      post.raw_url && safeLink(post.raw_url, 'оригінал'),
    ),
    h('div', { class: 'preserve' }, post.text ?? ''),
  );
}

async function showRun(runId, inJobs = false) {
  const target = document.getElementById('run-detail');
  if (!target) return;
  const status = await tool('scraper_status', { history_limit: 1, run_id: runId });
  target.replaceChildren(card(
    h('div', { class: 'row between' }, h('h2', {}, `Прогін #${runId}`), h('button', { class: 'ghost small', onclick: () => target.replaceChildren() }, 'Закрити')),
    status.run_accounts.length ? h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Акаунт'), h('th', {}, 'Сесія'), h('th', {}, 'Стан'), h('th', {}, 'Знайдено'), h('th', {}, 'Нових'), h('th', {}, 'Помилка'))),
      h('tbody', {}, status.run_accounts.map(row => h('tr', {},
        h('td', {}, `${row.platform}/${row.username}`), h('td', {}, row.session ?? '—'), h('td', {}, badge(row.status)),
        h('td', {}, fmt(row.records_found)), h('td', {}, fmt(row.records_saved)), h('td', { class: 'preserve' }, row.error ?? ''),
      ))))) : empty(inJobs ? 'Деталі по акаунтах ще не записані.' : 'Для цього прогону немає деталей (старіший формат).'),
  ));
  target.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function composeForm(targets) {
  const textarea = h('textarea', { required: true, maxlength: 4096, placeholder: 'Текст поста (звичайний текст, без Markdown)' });
  const counter = h('span', { class: 'muted' }, '0 / 4096');
  textarea.addEventListener('input', () => { counter.textContent = `${textarea.value.length} / 4096`; });
  const channel = h('select', { required: true }, targets.map(t => h('option', { value: t.account }, `${t.display_name} (@${t.account})${t.bot ? ` · бот ${t.bot}` : ''}`)));
  const preview = h('input', { type: 'checkbox', checked: true });
  const error = h('p', { class: 'error' });

  const form = h('form', { class: 'stack', onsubmit: async event => {
    event.preventDefault();
    error.textContent = '';
    try {
      // The author writes as the channel's persona; the server still checks it.
      const owners = await api('/api/context/account-personas');
      const persona = owners[`telegram/${channel.value}`];
      if (!persona) throw new Error(`Канал @${channel.value} не належить жодній персоні. Призначте його персоні в «Акаунти» → «Редагувати».`);
      const draft = await tool('telegram_post_prepare', {
        request_id: `web-${crypto.randomUUID()}`, account: channel.value, persona, text: textarea.value, disable_preview: preview.checked,
      });
      textarea.value = '';
      counter.textContent = '0 / 4096';
      toast(`Чернетку збережено для @${draft.account}. Перевірте її нижче й опублікуйте.`);
      render();
    } catch (e) {
      error.textContent = e.message;
    }
  } },
    h('label', { class: 'field' }, h('span', {}, 'Канал'), channel),
    textarea,
    h('div', { class: 'row between' }, h('label', { class: 'row' }, preview, 'Без прев’ю посилань'), counter),
    h('div', { class: 'row end' }, h('button', { type: 'submit', class: 'primary' }, 'Зберегти чернетку')),
    error,
  );
  return card(
    h('h2', {}, 'Нова чернетка Telegram'),
    targets.length
      ? [h('p', { class: 'muted' }, 'Чернетка нічого не надсилає. Публікація — окрема дія з підтвердженням.'), form]
      : empty('Немає каналів для публікації. Додайте "publish_enabled": true акаунту Telegram в accounts.json.'),
  );
}

function renderDraft(draft) {
  const receipt = draft.receipt ? JSON.parse(draft.receipt) : null;
  const canPublish = ['draft', 'failed'].includes(draft.status);
  return h('article', { class: 'card post' },
    h('div', { class: 'post-meta' },
      badge(draft.status, draft.status === 'unknown' ? 'unknown-state' : draft.status),
      h('span', {}, `@${draft.account}`), h('span', {}, when(draft.created_at)),
      h('span', { class: 'mono' }, draft.request_id),
      receipt?.url && safeLink(receipt.url, 'відкрити пост'),
    ),
    h('div', { class: 'preserve' }, draft.text),
    draft.error && h('p', { class: 'error' }, draft.error),
    ['sending', 'unknown'].includes(draft.status) && h('p', { class: 'error' }, 'Стан доставки невідомий. Перевірте канал у Telegram; повторно ця чернетка автоматично не надсилається.'),
    canPublish && h('div', { class: 'row end' }, h('button', { class: 'danger', onclick: () => publishDraft(draft) }, 'Опублікувати…')),
  );
}

async function publishDraft(draft) {
  const ok = await confirmDialog(`Опублікувати в @${draft.account}?`, draft.text, 'Опублікувати');
  if (!ok) return;
  try {
    const current = await tool('telegram_post_get', { request_id: draft.request_id });
    const result = await tool('telegram_post_publish', { request_id: draft.request_id, content_hash: current.content_hash });
    toast(result.status === 'sent' ? 'Опубліковано.' : `Стан: ${result.status}${result.error ? ` — ${result.error}` : ''}`, 7000);
  } catch (error) {
    toast(`Публікація не вдалася: ${error.message}`, 8000);
  }
  render();
}

function ideaForm(personas) {
  const kind = h('select', {}, [['idea', 'Ідея'], ['article', 'Стаття / посилання'], ['note', 'Нотатка']].map(([v, t]) => h('option', { value: v }, t)));
  const title = h('input', { type: 'text', required: true, maxlength: 300, placeholder: 'Про що написати' });
  const url = h('input', { type: 'url', placeholder: 'https://… (необов’язково)' });
  const persona = h('select', {}, [h('option', { value: '' }, 'будь-яка'), ...personas.personas.map(p => h('option', { value: p.slug }, p.name))]);
  const body = h('textarea', { placeholder: 'Деталі, цитати, кут подачі (необов’язково)' });
  const error = h('p', { class: 'error' });
  const form = h('form', { class: 'stack', onsubmit: async event => {
    event.preventDefault();
    error.textContent = '';
    try {
      await tool('signal_add', {
        kind: kind.value, title: title.value,
        ...(body.value.trim() ? { body: body.value } : {}), ...(url.value.trim() ? { url: url.value.trim() } : {}),
        ...(persona.value ? { persona: persona.value } : {}),
      });
      toast('Ідею збережено. ШІ побачить її в signals_get.');
      render();
    } catch (e) {
      error.textContent = e.message;
    }
  } },
    h('div', { class: 'filters' }, h('label', {}, 'Тип', kind), h('label', {}, 'Персона', persona)),
    h('label', { class: 'field' }, h('span', {}, 'Заголовок'), title),
    h('label', { class: 'field' }, h('span', {}, 'Посилання'), url),
    body,
    h('div', { class: 'row end' }, h('button', { type: 'submit', class: 'primary' }, 'Зберегти ідею')),
    error,
  );
  return h('section', { class: 'card stack' }, h('details', {}, h('summary', {}, 'Додати ідею або посилання'), form));
}

// ── Accounts and sessions management ─────────────────────────────────────────

const ACCOUNT_CONTEXT = { platforms: [], sessions: [], personas: [], accountPersona: {} };
const SESSION_KINDS = {
  twitter: 'X (логін)', telegram: 'Telegram (логін)', github: 'GitHub (токен)',
  'telegram-bot': 'Telegram-бот (токен)', 'discord-bot': 'Discord-бот (токен)',
};
const USERNAME_HINT = {
  twitter: 'нік без @', telegram: 'username каналу без @ або -100…', github: 'логін GitHub',
  linkedin: 'будь-яка назва профілю', discord: 'числовий id каналу (Developer Mode → Copy Channel ID)',
};

/** Generic modal: returns { body, close }; resolves `closed` when dismissed. */
function openModal(title, ...content) {
  const dialog = $('#modal');
  $('#modal-title').textContent = title;
  const body = $('#modal-body');
  body.replaceChildren(...content.flat().filter(Boolean));
  let onClose = null;
  const close = () => {
    if (dialog.open) dialog.close();
  };
  dialog.onclose = () => { onClose?.(); onClose = null; };
  $('#modal-close').onclick = close;
  dialog.showModal();
  return { body, close, onClose: fn => { onClose = fn; } };
}

function field(label, input, hint) {
  return h('label', { class: 'field' }, h('span', {}, label), input, hint && h('span', { class: 'muted' }, hint));
}

function sessionNames(kind) {
  return [...new Set(['default', ...ACCOUNT_CONTEXT.sessions.filter(s => s.kind === kind).map(s => s.name)])];
}

function datalist(id, values) {
  return h('datalist', { id }, values.map(value => h('option', { value })));
}

// ── Resource registry ─────────────────────────────────────────────────────────

/** The last resources_overview, for the forms (catalog, characters, accounts). */
const REGISTRY = { data: null };
const STATUS_KIND = { active: 'ok', main: 'ok', reserved: 'draft', spare: 'draft', idea: 'draft', needed: 'missing', inactive: 'skipped' };

const platformLabelOf = id => REGISTRY.data?.catalog.platforms[id] ?? id;
const personaNameOf = slug => REGISTRY.data?.catalog.personas.find(p => p.slug === slug)?.name ?? slug;
const projectNameOf = slug => REGISTRY.data?.catalog.projects.find(p => p.slug === slug)?.name ?? slug;
const statusBadge = (status, label) => h('span', { class: `badge ${STATUS_KIND[status] ?? 'skipped'}` }, label ?? status);

/**
 * The platform's mark on its own colour: its logo from /platforms.svg (Simple
 * Icons), a short sign where there is no logo (LinkedIn, sites), or the first
 * letters of a platform EANyra does not know.
 */
const PLATFORM_LOGOS = new Set(['twitter', 'telegram', 'threads', 'discord', 'github', 'instagram', 'tiktok', 'youtube',
  'reddit', 'steam', 'twitch', 'facebook', 'mastodon', 'bluesky']);
const PLATFORM_MARKS = { linkedin: 'in', website: 'www', domain: '.', other: '…' };
function platformMark(platform) {
  const known = PLATFORM_LOGOS.has(platform) || PLATFORM_MARKS[platform];
  const node = h('span', { class: `platform-mark pf-${known ? platform : 'custom'}`, title: platformLabelOf(platform), 'aria-hidden': 'true' });
  if (PLATFORM_LOGOS.has(platform)) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    const use = document.createElementNS(ns, 'use');
    use.setAttribute('href', `/platforms.svg#${platform}`);
    svg.append(use);
    node.append(svg);
  } else {
    node.append(PLATFORM_MARKS[platform] ?? platform.slice(0, 2).toUpperCase());
  }
  return node;
}

/** An avatar from a https link or the media folder; initials when there is none or it fails. */
function avatarImage(avatar, name, size = '') {
  const initials = h('span', { class: `avatar initials ${size}`, 'aria-hidden': 'true' },
    String(name ?? '?').split(/\s+/).filter(Boolean).slice(0, 2).map(word => [...word][0]).join('').toUpperCase() || '?');
  if (!avatar) return initials;
  const src = /^https:\/\//i.test(avatar) ? avatar : `/api/media/file?path=${encodeURIComponent(avatar)}`;
  const img = h('img', { class: `avatar ${size}`, src, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
  img.addEventListener('error', () => img.replaceWith(initials), { once: true });
  return img;
}

function ownerChips({ personas = [], characters = [], projects = [] }) {
  const chips = [
    ...personas.map(slug => h('span', { class: 'chip' }, 'персона: ', personaNameOf(slug))),
    ...characters.map(character => h('span', { class: 'chip' }, 'персонаж: ', character.name)),
    ...projects.map(slug => h('span', { class: 'chip' }, 'проект: ', projectNameOf(slug))),
  ];
  return chips.length ? h('div', { class: 'row chips' }, chips) : null;
}

function resourceCard(item) {
  const link = item.url && safeLink(item.url, 'Відкрити ↗');
  return h('article', { class: 'resource-card stack tight' },
    h('div', { class: 'resource-top' },
      h('div', { class: 'avatar-wrap' }, avatarImage(item.avatar ?? characterAvatar(item), item.name), platformMark(item.platform)),
      h('div', { class: 'stack tight grow' },
        h('h3', {}, item.name),
        h('div', { class: 'muted' }, [item.platform_label, item.kind_label, item.handle].filter(Boolean).join(' · '))),
      statusBadge(item.status, item.status_label)),
    item.purpose && h('p', {}, item.purpose),
    item.note && h('p', { class: 'preserve' }, item.note),
    ownerChips(item),
    h('div', { class: 'row between' },
      h('div', { class: 'row' }, link, item.collected && badge('збирається', 'running'), item.archived && badge('архів', 'skipped')),
      h('div', { class: 'row' },
        item.from_accounts_json
          ? h('button', { class: 'small', onclick: () => editResource(null, { platform: item.platform, kind: 'account', name: item.name, handle: item.handle, account_key: item.account_key }) }, 'Додати в реєстр')
          : [h('button', { class: 'small', onclick: () => editResource(item) }, 'Редагувати'),
            h('button', { class: 'small ghost', onclick: () => archiveRegistry('resource', item.id, !item.archived) }, item.archived ? 'Відновити' : 'Архівувати')])));
}

function characterAvatar(item) {
  const characters = REGISTRY.data?.characters ?? [];
  return item.characters.map(ref => characters.find(c => c.id === ref.id)?.avatar).find(Boolean) ?? null;
}

async function archiveRegistry(kind, id, archived) {
  try {
    await tool(kind === 'resource' ? 'resource_archive' : 'character_archive', { id, archived });
    toast(archived ? 'В архіві. Нічого не видалено.' : 'Відновлено.');
    render();
  } catch (e) {
    toast(e.message, 8000);
  }
}

/** Avatar: a https link, or a picture from this computer saved into the media folder. */
function avatarField(current, name) {
  let value = current ?? '';
  const preview = h('div', {}, avatarImage(value, name(), 'large'));
  const urlInput = h('input', { type: 'url', placeholder: 'https://…', value: /^https:/i.test(value) ? value : '' });
  const fileInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif' });
  const status = h('span', { class: 'muted' }, value && !/^https:/i.test(value) ? 'Збережений файл.' : '');
  const show = () => preview.replaceChildren(avatarImage(value, name(), 'large'));
  urlInput.addEventListener('change', () => { value = urlInput.value.trim(); status.textContent = ''; show(); });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0];
    if (!file) return;
    status.textContent = 'Зберігаю…';
    try {
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      value = (await tool('avatar_save', { name: name() || file.name, data_base64: data })).avatar;
      urlInput.value = '';
      status.textContent = 'Збережено в папці медіа.';
      show();
    } catch (e) {
      status.textContent = e.message;
    }
  });
  const clear = h('button', { type: 'button', class: 'small ghost', onclick: () => { value = ''; urlInput.value = ''; fileInput.value = ''; status.textContent = ''; show(); } }, 'Прибрати');
  return {
    node: h('div', { class: 'field' }, h('span', {}, 'Аватар'),
      h('div', { class: 'row' }, preview, h('div', { class: 'stack tight grow' }, urlInput, fileInput, h('div', { class: 'row' }, status, clear)))),
    value: () => value,
  };
}

function checkList(options, selected) {
  const boxes = options.map(([value, label]) => {
    const box = h('input', { type: 'checkbox', value, checked: selected.includes(value) });
    return { box, node: h('label', { class: 'row' }, box, label) };
  });
  return { node: h('div', { class: 'check-list' }, boxes.length ? boxes.map(b => b.node) : h('span', { class: 'muted' }, 'Ще немає.')), value: () => boxes.filter(b => b.box.checked).map(b => b.box.value) };
}

const listText = text => text.split(',').map(part => part.trim()).filter(Boolean);

function registryLinks(item, { characters }) {
  const catalog = REGISTRY.data?.catalog ?? { personas: [], projects: [] };
  const personas = checkList(catalog.personas.map(p => [p.slug, p.name]), item?.personas ?? []);
  const chars = characters && checkList((REGISTRY.data?.characters ?? []).filter(c => !c.archived).map(c => [String(c.id), c.name]),
    (item?.characters ?? []).map(c => String(c.id)));
  const projects = h('input', { type: 'text', value: (item?.projects ?? []).join(', '), list: 'registry-projects', placeholder: 'my-project, other-project' });
  return {
    nodes: [
      field('Персони', personas.node),
      chars && field('Персонажі', chars.node),
      field('Проекти', projects, 'Слаги через кому; проект без файлу теж можна вказати.'),
      datalist('registry-projects', catalog.projects.map(p => p.slug)),
    ],
    values: () => ({ personas: personas.value(), ...(chars ? { characters: chars.value() } : {}), projects: listText(projects.value) }),
  };
}

function statusSelect(current) {
  return h('select', {}, Object.entries(REGISTRY.data?.catalog.statuses ?? {}).map(([value, label]) =>
    h('option', { value, selected: value === (current ?? 'active') }, label)));
}

function editResource(item, preset = null) {
  const base = item ?? preset ?? {};
  const catalog = REGISTRY.data?.catalog ?? { platforms: {}, kinds: {} };
  const platform = h('input', { type: 'text', value: base.platform ?? '', list: 'registry-platforms', required: true, placeholder: 'telegram' });
  const kind = h('input', { type: 'text', value: base.kind ?? '', list: 'registry-kinds', required: true, placeholder: 'channel' });
  const name = h('input', { type: 'text', value: base.name ?? '', required: true });
  const handle = h('input', { type: 'text', value: base.handle ?? '', placeholder: '@name' });
  const url = h('input', { type: 'url', value: base.url ?? '', placeholder: 'https://…' });
  const status = statusSelect(base.status);
  const purpose = h('input', { type: 'text', value: base.purpose ?? '' });
  const note = h('textarea', { rows: 5 }, base.note ?? '');
  const accounts = (REGISTRY.data?.resources ?? []).filter(r => r.account_key && (r.from_accounts_json || r.id === item?.id)).map(r => r.account_key);
  const accountKey = h('select', {}, [['', '— не збирається —'], ...accounts.map(key => [key, key])]
    .map(([value, label]) => h('option', { value, selected: value === (base.account_key ?? '') }, label)));
  const avatar = avatarField(base.avatar, () => name.value.trim());
  const links = registryLinks(item, { characters: true });
  const error = h('p', { class: 'error' });

  const form = h('form', { class: 'stack', onsubmit: async event => {
    event.preventDefault();
    error.textContent = '';
    try {
      const { warnings } = await tool('resource_save', {
        ...(item ? { id: item.id } : {}),
        platform: platform.value, kind: kind.value, name: name.value, handle: handle.value, url: url.value,
        avatar: avatar.value(), status: status.value, purpose: purpose.value, note: note.value,
        account_key: accountKey.value, ...links.values(),
      });
      modal.close();
      toast([item ? 'Збережено.' : 'Додано до реєстру.', ...(warnings ?? [])].join(' '), warnings?.length ? 8000 : 4000);
      render();
    } catch (e) {
      error.textContent = e.message;
    }
  } },
    h('div', { class: 'form-grid' },
      field('Платформа', platform, 'Зі списку або своя: mastodon, website…'),
      field('Тип', kind, 'акаунт, канал, бот, додаток, сервер… або свій'),
      field('Назва', name),
      field('Handle', handle),
      field('Посилання', url),
      field('Стан', status)),
    field('Для чого', purpose, 'Одним рядком: що цей ресурс робить або для чого збережений.'),
    field('Нотатка', note, 'Без токенів і паролів: такі значення не приймаються.'),
    avatar.node,
    ...links.nodes,
    field('Збирається як акаунт', accountKey, 'Акаунт з accounts.json, якщо EANyra його збирає.'),
    datalist('registry-platforms', Object.keys(catalog.platforms)),
    datalist('registry-kinds', Object.keys(catalog.kinds)),
    h('div', { class: 'row end' }, h('button', { type: 'submit', class: 'primary' }, item ? 'Зберегти' : 'Додати')),
    error,
  );
  const modal = openModal(item ? `Ресурс: ${item.name}` : 'Новий ресурс', form);
}

function editCharacter(character) {
  const name = h('input', { type: 'text', value: character?.name ?? '', required: true });
  const role = h('input', { type: 'text', value: character?.role ?? '', placeholder: 'головний редактор, менеджер заявок…' });
  const description = h('textarea', { rows: 6 }, character?.description ?? '');
  const status = statusSelect(character?.status);
  const avatar = avatarField(character?.avatar, () => name.value.trim());
  const links = registryLinks(character, { characters: false });
  const error = h('p', { class: 'error' });
  const form = h('form', { class: 'stack', onsubmit: async event => {
    event.preventDefault();
    error.textContent = '';
    try {
      const { warnings } = await tool('character_save', {
        ...(character ? { id: character.id } : {}),
        name: name.value, role: role.value, description: description.value, status: status.value, avatar: avatar.value(), ...links.values(),
      });
      modal.close();
      toast([character ? 'Збережено.' : 'Персонажа додано. Його ботів і канали прив’яжіть у формі ресурсу.', ...(warnings ?? [])].join(' '), 6000);
      render();
    } catch (e) {
      error.textContent = e.message;
    }
  } },
    h('div', { class: 'form-grid' }, field('Ім’я', name), field('Роль', role), field('Стан', status)),
    field('Хто це', description, 'Характер, історія, як його використовуєте.'),
    avatar.node,
    ...links.nodes,
    h('div', { class: 'row end' }, h('button', { type: 'submit', class: 'primary' }, character ? 'Зберегти' : 'Додати')),
    error,
  );
  const modal = openModal(character ? `Персонаж: ${character.name}` : 'Новий персонаж', form);
}

function editAccount(entry) {
  const editing = Boolean(entry);
  const platform = h('select', { disabled: editing },
    ACCOUNT_CONTEXT.platforms.map(p => h('option', { value: p.id, selected: p.id === (entry?.platform ?? 'twitter') }, p.displayName)));
  const username = h('input', { type: 'text', value: entry?.username ?? '', required: true });
  const display = h('input', { type: 'text', value: entry?.display_name ?? '' });
  const active = h('input', { type: 'checkbox', checked: entry ? entry.active !== false : true });
  const session = h('input', { type: 'text', value: entry?.session ?? '', placeholder: 'default', list: 'session-names' });
  const publish = h('input', { type: 'checkbox', checked: entry?.publish_enabled === true });
  const bot = h('input', { type: 'text', value: entry?.bot ?? '', placeholder: 'default', list: 'bot-names' });
  const transport = h('select', {}, [['', 'типово (бот)'], ['bot', 'бот'], ['mtproto', 'сесія користувача']]
    .map(([v, t]) => h('option', { value: v, selected: (entry?.publish_transport ?? '') === v }, t)));
  const importFile = h('input', { type: 'text', value: entry?.import_file ?? '', placeholder: 'Shares.csv' });
  const discordFilter = h('select', {}, [['', 'лише питання'], ['all', 'усі повідомлення']]
    .map(([v, t]) => h('option', { value: v, selected: (entry?.discord_filter ?? '') === v }, t)));
  const originalPersona = entry ? ACCOUNT_CONTEXT.accountPersona?.[`${entry.platform}/${entry.username}`] ?? '' : '';
  const persona = h('select', {}, [['', '— без персони —'], ...(ACCOUNT_CONTEXT.personas ?? []).map(p => [p.slug, p.name])]
    .map(([v, t]) => h('option', { value: v, selected: v === originalPersona }, t)));
  const hint = h('span', { class: 'muted' });
  const extra = h('div', { class: 'stack' });
  const error = h('p', { class: 'error' });
  const lists = h('div', {});

  const refresh = () => {
    const p = platform.value;
    const kind = ACCOUNT_CONTEXT.platforms.find(item => item.id === p)?.session;
    hint.textContent = USERNAME_HINT[p] ?? '';
    lists.replaceChildren(datalist('session-names', kind ? sessionNames(kind) : []), datalist('bot-names', sessionNames('telegram-bot')));
    extra.replaceChildren(...[
      kind && field('Сесія (логін)', session, 'Назва логіна зі сховища; порожньо — default.'),
      p === 'telegram' && h('label', { class: 'row' }, publish, 'Дозволити публікацію в цей канал'),
      p === 'telegram' && field('Бот для публікації', bot),
      p === 'telegram' && field('Спосіб публікації', transport),
      p === 'linkedin' && field('Файл експорту', importFile, 'У папці імпорту; окремий для кожного акаунта LinkedIn.'),
      p === 'discord' && field('Що збирати', discordFilter),
    ].filter(Boolean));
  };
  platform.addEventListener('change', refresh);
  refresh();

  const form = h('form', { class: 'stack', onsubmit: async event => {
    event.preventDefault();
    error.textContent = '';
    const p = platform.value;
    const account = {
      platform: p, username: username.value.trim(), display_name: display.value.trim(), active: active.checked ? null : false,
      ...(ACCOUNT_CONTEXT.platforms.find(item => item.id === p)?.session ? { session: session.value.trim() } : {}),
      ...(p === 'telegram' ? { publish_enabled: publish.checked ? true : null, bot: bot.value.trim(), publish_transport: transport.value } : {}),
      ...(p === 'linkedin' ? { import_file: importFile.value.trim() } : {}),
      ...(p === 'discord' ? { discord_filter: discordFilter.value } : {}),
    };
    try {
      await api('/api/accounts/save', { method: 'POST', body: { account, original_key: entry ? `${entry.platform}/${entry.username}` : '' } });
    } catch (e) {
      error.textContent = e.message;
      return;
    }
    let personaNote = '';
    if (persona.value !== originalPersona) {
      try {
        await api('/api/context/account-persona', { method: 'POST', body: { account: `${p}/${account.username}`, persona: persona.value || null } });
        personaNote = persona.value ? ` Персона: ${persona.selectedOptions[0].textContent}.` : ' Прибрано з персони.';
      } catch (e) {
        personaNote = ` Персону не змінено: ${e.message}`;
      }
    }
    modal.close();
    toast(`${editing ? 'Акаунт оновлено.' : 'Акаунт додано. Він збиратиметься з наступним прогоном.'}${personaNote}`, personaNote.includes('не змінено') ? 9000 : 4000);
    render();
  } },
    field('Платформа', platform),
    field('Акаунт', username, hint),
    field('Назва для себе', display),
    field('Персона', persona, 'Чиїм голосом ШІ пише для цього акаунта. Нову персону створіть у розділі «Персони».'),
    h('label', { class: 'row' }, active, 'Активний (збирати)'),
    extra, lists,
    h('div', { class: 'row end' }, h('button', { type: 'submit', class: 'primary' }, editing ? 'Зберегти' : 'Додати')),
    error,
  );
  const modal = openModal(editing ? `Акаунт ${entry.platform}/${entry.username}` : 'Новий акаунт', form);
}

async function archiveAccount(key, archived) {
  const ok = await confirmDialog(archived ? `Архівувати ${key}?` : `Відновити ${key}?`,
    archived ? 'Акаунт більше не збиратиметься; пости й історія лишаються.' : 'Акаунт знову збиратиметься.', archived ? 'Архівувати' : 'Відновити');
  if (!ok) return;
  try {
    await api('/api/accounts/archive', { method: 'POST', body: { key, archived } });
    toast(archived ? 'Архівовано.' : 'Відновлено.');
  } catch (error) {
    toast(error.message, 7000);
  }
  render();
}

function sessionActions(kind, name, row) {
  const actions = [];
  if (kind === 'twitter') {
    actions.push(h('button', { class: 'small', onclick: () => importCookies(name) }, 'Cookies…'));
    actions.push(h('button', { class: 'small', onclick: () => twitterWindowLogin(name) }, 'Увійти у вікні…'));
  } else if (kind === 'telegram') {
    actions.push(h('button', { class: 'small', onclick: () => telegramQrLogin(name) }, 'Увійти через QR…'));
  } else if (SESSION_KINDS[kind]) {
    actions.push(h('button', { class: 'small', onclick: () => setToken(kind, name) }, 'Задати токен…'));
  }
  if (row && !/MISSING|needs the vault|from \.env/.test(row.state)) {
    actions.push(h('button', { class: 'small ghost', onclick: () => deleteSecret(kind, name) }, 'Видалити…'));
  }
  return actions;
}

function newSession() {
  const kind = h('select', {}, Object.entries(SESSION_KINDS).map(([v, t]) => h('option', { value: v }, t)));
  const name = h('input', { type: 'text', value: 'default', pattern: '[a-z0-9][a-z0-9_-]{0,63}', required: true });
  const modal = openModal('Нова сесія', h('form', { class: 'stack', onsubmit: event => {
    event.preventDefault();
    modal.close();
    const n = name.value.trim();
    if (kind.value === 'twitter') twitterChoice(n);
    else if (kind.value === 'telegram') telegramQrLogin(n);
    else setToken(kind.value, n);
  } },
  field('Тип', kind), field('Назва', name, 'Малими латинськими, напр. brand-a. Цю назву вказуєте в полі «Сесія» акаунта.'),
  h('div', { class: 'row end' }, h('button', { type: 'submit', class: 'primary' }, 'Далі'))));
}

function twitterChoice(name) {
  const modal = openModal(`X: сесія «${name}»`,
    h('p', {}, 'Як додати логін?'),
    h('div', { class: 'stack' },
      h('button', { onclick: () => { modal.close(); importCookies(name); } }, 'Вставити cookies (рекомендовано)'),
      h('button', { onclick: () => { modal.close(); twitterWindowLogin(name); } }, 'Увійти у вікні браузера на цьому ПК')));
}

function importCookies(name) {
  const area = h('textarea', { placeholder: '[{"name":"auth_token","value":"…","domain":".x.com", …}]' });
  const file = h('input', { type: 'file', accept: '.json,application/json' });
  file.addEventListener('change', async () => { if (file.files[0]) area.value = await file.files[0].text(); });
  const error = h('p', { class: 'error' });
  const modal = openModal(`Cookies X для «${name}»`,
    h('p', { class: 'muted' }, 'У звичайному браузері, де ви увійшли в X цим акаунтом, експортуйте cookies x.com розширенням (JSON) і вставте або виберіть файл. Видаліть файл експорту після імпорту.'),
    file, area, error,
    h('div', { class: 'row end' }, h('button', { class: 'primary', onclick: async () => {
      error.textContent = '';
      try {
        const result = await api('/api/sessions/twitter/cookies', { method: 'POST', body: { name, cookies: area.value } });
        area.value = '';
        modal.close();
        toast(`Сесію X «${name}» збережено в сховищі (${result.cookies} cookies).`);
        render();
      } catch (e) {
        error.textContent = e.message;
      }
    } }, 'Зберегти')));
}

async function twitterWindowLogin(name) {
  let login;
  try {
    login = await api('/api/sessions/twitter/login', { method: 'POST', body: { name } });
  } catch (error) {
    toast(error.message, 8000);
    return;
  }
  const error = h('p', { class: 'error' });
  let finished = false;
  const modal = openModal(`Вхід у X: «${name}»`,
    h('p', {}, login.message),
    h('p', { class: 'muted' }, 'X іноді блокує вхід у браузері під автоматизацією — тоді скористайтесь імпортом cookies.'),
    error,
    h('div', { class: 'row end' },
      h('button', { class: 'ghost', onclick: () => modal.close() }, 'Скасувати'),
      h('button', { class: 'primary', onclick: async () => {
        error.textContent = '';
        try {
          const result = await api('/api/sessions/twitter/finish', { method: 'POST', body: { id: login.id } });
          finished = true;
          modal.close();
          toast(result.message);
          render();
        } catch (e) {
          error.textContent = e.message;
        }
      } }, 'Готово, я увійшов')));
  modal.onClose(() => { if (!finished) api('/api/sessions/login/cancel', { method: 'POST', body: { id: login.id } }).catch(() => {}); });
}

async function telegramQrLogin(name) {
  let login;
  try {
    login = await api('/api/sessions/telegram/login', { method: 'POST', body: { name } });
  } catch (error) {
    toast(error.message, 8000);
    return;
  }
  const message = h('p', {});
  const qr = h('img', { alt: 'QR-код входу в Telegram', width: 240, height: 240, hidden: true });
  const password = h('input', { type: 'password', autocomplete: 'off' });
  const passwordForm = h('form', { class: 'stack', hidden: true, onsubmit: async event => {
    event.preventDefault();
    try {
      await api('/api/sessions/telegram/password', { method: 'POST', body: { id: login.id, password: password.value } });
      password.value = '';
    } catch (e) {
      message.textContent = e.message;
    }
  } }, field('Пароль 2FA', password), h('div', { class: 'row end' }, h('button', { type: 'submit', class: 'primary' }, 'Надіслати')));
  let done = false;
  const modal = openModal(`Вхід у Telegram: «${name}»`, message, qr, passwordForm,
    h('div', { class: 'row end' }, h('button', { class: 'ghost', onclick: () => modal.close() }, 'Закрити')));
  const show = state => {
    message.textContent = state.message ?? '';
    if (state.qr_svg) qr.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(state.qr_svg)}`;
    qr.hidden = state.status !== 'qr';
    passwordForm.hidden = state.status !== 'password';
    if (state.status === 'password') password.focus();
  };
  show(login);
  const timer = setInterval(async () => {
    try {
      const state = await api('/api/sessions/login/status', { method: 'POST', body: { id: login.id } });
      show(state);
      if (['done', 'failed', 'cancelled'].includes(state.status)) {
        clearInterval(timer);
        done = true;
        if (state.status === 'done') {
          modal.close();
          toast(state.message);
          render();
        }
      }
    } catch {
      clearInterval(timer);
    }
  }, 1500);
  modal.onClose(() => {
    clearInterval(timer);
    if (!done) api('/api/sessions/login/cancel', { method: 'POST', body: { id: login.id } }).catch(() => {});
  });
}

function setToken(kind, name) {
  const input = h('input', { type: 'password', autocomplete: 'off', required: true });
  const error = h('p', { class: 'error' });
  const help = {
    github: 'Fine-grained token з доступом лише на читання (Contents, Metadata).',
    'telegram-bot': 'Токен від @BotFather.',
    'discord-bot': 'Discord Developer Portal → Bot → Reset Token. Увімкніть Message Content intent.',
  }[kind];
  const modal = openModal(`${SESSION_KINDS[kind]}: «${name}»`, h('form', { class: 'stack', onsubmit: async event => {
    event.preventDefault();
    try {
      await api('/api/secrets/set', { method: 'POST', body: { kind, name, token: input.value } });
      input.value = '';
      modal.close();
      toast('Токен збережено в сховищі.');
      render();
    } catch (e) {
      error.textContent = e.message;
    }
  } }, help && h('p', { class: 'muted' }, help), field('Токен', input), error,
  h('div', { class: 'row end' }, h('button', { type: 'submit', class: 'primary' }, 'Зберегти'))));
}

function setTelegramApi() {
  const apiId = h('input', { type: 'text', inputmode: 'numeric', required: true });
  const apiHash = h('input', { type: 'password', autocomplete: 'off', required: true });
  const error = h('p', { class: 'error' });
  const modal = openModal('Telegram API', h('form', { class: 'stack', onsubmit: async event => {
    event.preventDefault();
    try {
      await api('/api/secrets/set', { method: 'POST', body: { kind: 'telegram-api', api_id: apiId.value.trim(), api_hash: apiHash.value.trim() } });
      modal.close();
      toast('Ключі Telegram API збережено.');
      render();
    } catch (e) {
      error.textContent = e.message;
    }
  } }, h('p', { class: 'muted' }, 'my.telegram.org → API development tools.'), field('api_id', apiId), field('api_hash', apiHash), error,
  h('div', { class: 'row end' }, h('button', { type: 'submit', class: 'primary' }, 'Зберегти'))));
}

async function deleteSecret(kind, name) {
  const password = await askDialog(`Видалити ${kind}/${name}?`, 'Підтвердіть майстер-паролем. Акаунти з цією сесією перестануть збиратись.', { type: 'password' });
  if (password === null) return;
  try {
    const result = await api('/api/secrets/delete', { method: 'POST', body: { kind, name, password } });
    toast(result.removed ? 'Видалено.' : 'Такої сесії не було.');
  } catch (error) {
    toast(error.message, 7000);
  }
  render();
}

/** First run: create the encrypted vault (the session was opened with the terminal token). */
function vaultSetupCard() {
  const password = h('input', { type: 'password', autocomplete: 'new-password', required: true, minlength: 10 });
  const repeat = h('input', { type: 'password', autocomplete: 'new-password', required: true });
  const remember = h('input', { type: 'checkbox', checked: true });
  const submit = h('button', { type: 'submit', class: 'primary' }, 'Створити сховище');
  return h('section', { class: 'card stack' },
    h('h2', {}, 'Перший запуск: створіть зашифроване сховище'),
    h('p', {}, 'Усі логіни, cookies і токени зберігаються лише зашифрованими майстер-паролем. Далі ви входите цим паролем замість токена з термінала.'),
    h('p', { class: 'error' }, 'Майстер-пароль неможливо відновити — збережіть його в менеджері паролів.'),
    h('form', { class: 'filters', onsubmit: async event => {
      event.preventDefault();
      submit.disabled = true;
      try {
        const result = await api('/api/setup/vault', { method: 'POST', body: { password: password.value, repeat: repeat.value, remember: remember.checked } });
        session = { ...session, mode: 'vault' };
        toast(`Сховище створено${result.imported.length ? `; з .env імпортовано: ${result.imported.join(', ')}` : ''}. Тепер додайте акаунти й логіни у розділі «Акаунти».`, 10000);
        render();
      } catch (error) {
        toast(error.message, 8000);
        submit.disabled = false;
      }
    } },
    h('label', {}, 'Майстер-пароль (від 10 символів)', password),
    h('label', {}, 'Ще раз', repeat),
    h('label', { class: 'row' }, remember, 'Запам’ятати на цьому ПК (розклад і MCP без пароля, лише Windows)'),
    submit));
}

async function mcpToken(exists) {
  if (exists && !await confirmDialog('Замінити токен MCP?', 'Старий токен одразу перестане працювати; оновіть конфіг ШІ-клієнта.', 'Замінити')) return;
  try {
    const result = await api('/api/settings/mcp-token', { method: 'POST', body: { rotate: Boolean(exists) } });
    const header = h('input', { type: 'text', readonly: true, value: result.header, class: 'mono' });
    openModal('Токен MCP',
      h('p', {}, 'Скопіюйте зараз — повторно токен не показується.'),
      field('Заголовок для клієнта', header),
      h('p', { class: 'muted' }, `Адреса: ${location.origin}/mcp (сервер має бути запущений з --mcp).`),
      h('div', { class: 'row end' }, h('button', { class: 'primary', onclick: () => copyText(result.header, 'Скопійовано') }, 'Копіювати')));
    render();
  } catch (error) {
    toast(error.message, 8000);
  }
}

// ── Content: drafts ───────────────────────────────────────────────────────────

const PLAN = { overdue: 'прострочено', due: 'час публікувати', on_track: 'за планом', no_target: 'без цілі' };
const PLAN_KIND = { overdue: 'error', due: 'stale', on_track: 'ok', no_target: 'skipped' };
const DRAFT = { draft: 'чернетка', needs_changes: 'потрібні правки', approved: 'схвалено', published: 'опубліковано', discarded: 'відхилено' };
const DRAFT_KIND = { draft: 'draft', needs_changes: 'error', approved: 'running', published: 'success', discarded: 'skipped' };
/** Drafts that still wait for the author or the agent. */
const OPEN_DRAFT = ['draft', 'needs_changes', 'approved'];

/** The three review actions: what the field means and what happens. */
const REVIEW = {
  approve: {
    label: 'Схвалити з правкою…', title: 'Схвалити з правкою',
    hint: 'Виправте текст і схваліть. Пара «було → стало» стане для агента зразком голосу цієї персони.',
    submit: 'Схвалити', done: 'Схвалено з правкою.', kind: 'primary',
  },
  changes: {
    label: 'Потрібні правки…', title: 'Потрібні правки',
    hint: 'Що не так або як переписати. Чернетка повернеться агенту з цим відгуком.',
    placeholder: 'Наприклад: забагато пафосу, коротше, перший рядок — гачок', submit: 'Повернути агенту',
    done: 'Повернуто агенту.', kind: 'primary', required: true,
  },
  discard: {
    label: 'Відхилити…', title: 'Відхилити з причиною',
    hint: 'Чому не підходить. Причина стане для агента антиприкладом голосу.',
    placeholder: 'Наприклад: тема не для цієї персони', submit: 'Відхилити', done: 'Відхилено.', kind: 'danger',
  },
};
const PLATFORM_LABEL = { twitter: 'X', telegram: 'Telegram', linkedin: 'LinkedIn', threads: 'Threads' };
const LIMIT = { twitter: 280, linkedin: 3000, telegram: 4096, threads: 500 };

async function copyText(text, message = 'Скопійовано') {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    toast('Не вдалося скопіювати: браузер заборонив доступ до буфера.', 6000);
  }
}

const TYPE_LABELS = { person: 'людина', brand: 'бренд', fan: 'фан-акаунт', faceless: 'безлика' };
const DISCLOSURE_LABELS = { public: 'публічна', linked: 'пов\'язана', isolated: 'ізольована' };
const DISCLOSURE_HINTS = {
  public: 'видна агенту й може згадуватися будь-де',
  linked: 'згадує лише персони зі списку linked_to; заборона на решту додається автоматично',
  isolated: 'агент бачить її лише за явним slug; інструменти без персони її даних не повертають',
};

/** Type, disclosure, links and projects of a synced persona. */
function personaFacts(persona, { detailed = false } = {}) {
  const disclosure = persona.disclosure ?? 'public';
  const parts = [
    `Тип: ${persona.type ? TYPE_LABELS[persona.type] ?? persona.type : 'не задано'}`,
    `Розкриття: ${DISCLOSURE_LABELS[disclosure] ?? disclosure}`,
    ...(disclosure === 'linked' ? [`Пов'язана з: ${persona.linked_to?.length ? persona.linked_to.join(', ') : 'ніким'}`] : []),
    ...(detailed ? [`Проєкти: ${persona.talks_about_projects?.length ? persona.talks_about_projects.join(', ') : 'жодного'}`] : []),
  ];
  return h('div', { class: 'stack' },
    h('div', { class: disclosure === 'isolated' ? 'warn' : 'muted' }, parts.join(' · ')),
    detailed ? h('div', { class: 'muted' }, `Після останньої синхронізації. ${DISCLOSURE_HINTS[disclosure] ?? ''}`) : null);
}

function aiRequest(persona, item) {
  return `Напиши пост для ${item.account}${persona ? ` (персона ${persona.slug})` : ''} через EANyra: ` +
    'context_get, візьми матеріал із signals_get, збережи через draft_create.';
}

/** Official share dialogs with the text filled in; the author presses Post. */
function composeUrl(platform, text) {
  if (platform === 'twitter') return `https://x.com/intent/post?text=${encodeURIComponent(text)}`;
  if (platform === 'linkedin') return `https://www.linkedin.com/feed/?shareActive=true&text=${encodeURIComponent(text)}`;
  if (platform === 'threads') return `https://www.threads.net/intent/post?text=${encodeURIComponent(text)}`;
  return null;
}

/** Length against the platform limit; drafts and version targets carry it from the platform catalog. */
function lengthCounter(platform, length, textLimit) {
  const limit = textLimit?.limit ?? LIMIT[platform];
  return h('span', { class: `counter muted ${limit && length > limit ? 'over' : ''}` }, limit ? `${length} / ${limit}` : `${length}`);
}

/** The other drafts of the same idea, each with where it goes and where it stands. */
function draftVersions(draft) {
  return h('div', { class: 'post-meta draft-versions' },
    h('span', { class: 'muted' }, draft.parent_id ? 'Версія ідеї. Інші:' : 'Ця ідея ще на:'),
    ...draft.versions.map(version => h('span', { class: 'draft-version' },
      numberLink('drafts', version.id),
      h('span', {}, `${PLATFORM_LABEL[version.platform] ?? version.platform}${version.account ? ` @${version.account}` : ''}`),
      badge(DRAFT[version.status] ?? version.status, DRAFT_KIND[version.status]),
      version.original && h('span', { class: 'muted' }, 'оригінал'))));
}

/** The persona's rules for a platform (platforms.<platform>), as short lines. */
function platformRules(rules) {
  if (!rules || typeof rules !== 'object') return null;
  const lines = Object.entries(rules)
    .filter(([, value]) => value !== null && value !== '' && !(Array.isArray(value) && !value.length))
    .map(([key, value]) => h('li', {}, h('span', { class: 'muted' }, `${key}: `),
      Array.isArray(value) ? value.join(', ') : typeof value === 'object' ? JSON.stringify(value) : String(value)));
  return lines.length ? h('ul', { class: 'rules-list' }, lines) : null;
}

/**
 * «Версія для…»: the same idea for another account of the persona. The text
 * starts as a copy of this draft; the author adapts it to the target's rules.
 */
async function versionForm(draft, anchor) {
  let full;
  try {
    full = await tool('draft_get', { id: draft.id });
  } catch (error) {
    toast(error.message, 7000);
    return;
  }
  const free = full.version_targets.filter(target => !target.version);
  if (!free.length) {
    toast(full.version_targets.length
      ? 'Версії для всіх акаунтів персони вже є.'
      : 'У персони немає інших акаунтів, куди можна зробити версію.', 6000);
    return;
  }
  const key = target => `${target.platform}/${target.account}`;
  const select = h('select', {}, free.map(target => h('option', { value: key(target) },
    `${PLATFORM_LABEL[target.platform] ?? target.platform_name} · @${target.account}`)));
  const area = h('textarea', {}, draft.text);
  const counter = h('span', {});
  const rules = h('div', {});
  const current = () => free.find(target => key(target) === select.value);
  const refresh = () => {
    const target = current();
    counter.replaceChildren(lengthCounter(target.platform, [...area.value].length, target.text_limit));
    const list = platformRules(target.rules);
    rules.replaceChildren(...(list
      ? [h('span', { class: 'muted' }, `Правила персони для ${PLATFORM_LABEL[target.platform] ?? target.platform_name}:`), list]
      : [h('span', { class: 'muted' }, 'Для цієї платформи в персоні правил немає.')]));
  };
  area.addEventListener('input', refresh);
  select.addEventListener('change', refresh);
  refresh();
  const submit = async () => {
    const target = current();
    try {
      const created = await api('/api/drafts', { method: 'POST', body: {
        version_of: draft.id, platform: target.platform, account: target.account, text: area.value,
      } });
      toast(`Версію #${created.id} збережено.`);
      VIEWS.content.reload?.();
    } catch (error) {
      toast(error.message, 7000);
    }
  };
  const panel = h('div', { class: 'review stack version-form' },
    h('strong', {}, 'Версія для іншої платформи'),
    h('p', { class: 'muted' }, 'Та сама ідея для іншого акаунта персони. Текст скопійовано з цієї чернетки: перепишіть його під платформу.'),
    h('label', { class: 'field' }, h('span', { class: 'muted' }, 'Куди'), select),
    rules,
    area,
    h('div', { class: 'row between' }, counter, h('div', { class: 'row' },
      h('button', { class: 'ghost', onclick: () => panel.remove() }, 'Скасувати'),
      h('button', { class: 'primary', onclick: submit }, 'Зберегти версію'))));
  anchor.before(panel);
  area.focus();
}

function newDraftForm(personas) {
  const platform = h('select', {}, Object.entries(PLATFORM_LABEL).map(([v, label]) => h('option', { value: v }, label)));
  const account = h('input', { type: 'text', placeholder: 'username (необов’язково)' });
  const persona = h('select', {}, [h('option', { value: '' }, '—'), ...personas.personas.map(p => h('option', { value: p.slug }, p.name))]);
  const text = h('textarea', { required: true, placeholder: 'Текст поста' });
  const counter = h('span', {});
  const updateCounter = () => counter.replaceChildren(lengthCounter(platform.value, [...text.value].length));
  text.addEventListener('input', updateCounter);
  platform.addEventListener('change', updateCounter);
  updateCounter();
  const error = h('p', { class: 'error' });
  const form = h('form', { class: 'stack', onsubmit: async event => {
    event.preventDefault();
    error.textContent = '';
    try {
      await api('/api/drafts', { method: 'POST', body: { platform: platform.value, account: account.value.trim(), persona: persona.value, text: text.value } });
      text.value = '';
      updateCounter();
      toast('Чернетку збережено.');
      VIEWS.content.reload?.();
    } catch (e) {
      error.textContent = e.message;
    }
  } },
    h('div', { class: 'filters' },
      h('label', {}, 'Платформа', platform), h('label', {}, 'Акаунт', account), h('label', {}, 'Персона', persona)),
    text,
    h('div', { class: 'row between' }, counter, h('button', { type: 'submit', class: 'primary' }, 'Зберегти чернетку')),
    error,
  );
  const details = h('details', {}, h('summary', {}, 'Нова чернетка вручну'), form);
  return h('section', { class: 'card stack' }, details);
}

function renderContentDraft(draft) {
  const node = h('article', { class: 'card post draft' });
  // append() would print null/undefined as text; h() skips empty children.
  const fill = (...children) => node.replaceChildren(...h('div', {}, ...children).childNodes);
  const update = async (changes, message) => {
    try {
      await tool('draft_update', { id: draft.id, ...changes });
      if (message) toast(message);
      VIEWS.content.reload?.();
    } catch (error) {
      toast(error.message, 7000);
    }
  };
  const open = OPEN_DRAFT.includes(draft.status);
  const sending = draft.telegram && ['sending', 'unknown'].includes(draft.telegram.status);
  const textView = h('div', { class: 'preserve draft-text' }, draft.text);

  const edit = () => {
    const area = h('textarea', {}, draft.text);
    const counter = h('span', {});
    const refresh = () => counter.replaceChildren(lengthCounter(draft.platform, [...area.value].length, draft.text_limit));
    area.addEventListener('input', refresh);
    refresh();
    textView.replaceWith(h('div', { class: 'stack' }, area, h('div', { class: 'row between' }, counter, h('div', { class: 'row' },
      h('button', { class: 'ghost', onclick: () => VIEWS.content.reload?.() }, 'Скасувати'),
      h('button', { class: 'primary', onclick: () => update({ text: area.value }, 'Збережено.') }, 'Зберегти')))));
    area.focus();
  };

  // One of the three review actions, with its text field, in place of the text.
  const review = action => {
    const spec = REVIEW[action];
    const note = h('textarea', { class: 'review-note', placeholder: spec.placeholder ?? 'Коментар (необовʼязково)' });
    const area = action === 'approve' ? h('textarea', {}, draft.text) : null;
    const counter = h('span', {});
    const refresh = () => counter.replaceChildren(area ? lengthCounter(draft.platform, [...area.value].length, draft.text_limit) : '');
    area?.addEventListener('input', refresh);
    refresh();
    const submit = async () => {
      if (spec.required && !note.value.trim()) { toast('Напишіть, що змінити.'); note.focus(); return; }
      try {
        await api('/api/drafts/review', { method: 'POST', body: {
          id: draft.id, action, note: note.value, ...(area ? { text: area.value } : {}),
        } });
        toast(spec.done);
        VIEWS.content.reload?.();
      } catch (error) {
        toast(error.message, 7000);
      }
    };
    const panel = h('div', { class: 'review stack' },
      h('strong', {}, spec.title),
      h('p', { class: 'muted' }, spec.hint),
      area, area && h('label', { class: 'muted' }, 'Коментар до правки (необовʼязково)'),
      note,
      h('div', { class: 'row between' }, counter, h('div', { class: 'row' },
        h('button', { class: 'ghost', onclick: () => VIEWS.content.reload?.() }, 'Скасувати'),
        h('button', { class: spec.kind, onclick: submit }, spec.submit))));
    textView.replaceWith(panel);
    actionBar?.remove();
    (area ?? note).focus();
  };

  const actions = [];
  let actionBar = null;
  if (open && !sending) actions.push(h('button', { class: 'small', onclick: edit }, 'Редагувати'));
  if (['draft', 'needs_changes'].includes(draft.status)) actions.push(h('button', { class: 'small', onclick: () => update({ status: 'approved' }, 'Схвалено.') }, 'Схвалити'));
  if (open && !sending && draft.status !== 'approved') actions.push(h('button', { class: 'small', onclick: () => review('approve') }, REVIEW.approve.label));
  if (open && !sending && draft.status !== 'needs_changes') actions.push(h('button', { class: 'small', onclick: () => review('changes') }, REVIEW.changes.label));
  if (draft.status === 'approved') actions.push(h('button', { class: 'small', onclick: () => update({ status: 'draft' }) }, 'Повернути в чернетки'));
  actions.push(h('button', { class: 'small', onclick: () => copyText(draft.text, 'Текст скопійовано') }, 'Копіювати'));
  if (open && draft.publishing === 'manual') {
    const url = composeUrl(draft.platform, draft.text);
    if (url) actions.push(h('a', { class: 'linkbutton small', href: url, target: '_blank', rel: 'noopener noreferrer' }, `Відкрити в ${PLATFORM_LABEL[draft.platform]} ↗`));
    actions.push(h('button', { class: 'small primary', onclick: () => markPublished(draft) }, 'Я опублікував…'));
  }
  if (open && draft.platform === 'telegram' && !sending) {
    actions.push(h('button', { class: 'small danger', onclick: () => publishTelegramDraft(draft) }, 'Опублікувати в Telegram…'));
  }
  // A version for another account of the persona: open and published drafts alike (repurposing a published post).
  if (draft.persona && draft.status !== 'discarded' && !sending) {
    actions.push(h('button', { class: 'small', onclick: event => {
      const bar = event.currentTarget.closest('.draft-actions');
      if (!bar.previousElementSibling?.classList.contains('version-form')) versionForm(draft, bar);
    } }, 'Версія для…'));
  }
  if (open && !sending) actions.push(h('button', { class: 'small ghost', onclick: () => review('discard') }, REVIEW.discard.label));
  // An empty media plan is only an action, not a section on every card.
  if (!draft.media.length && open && !sending) {
    actions.splice(1, 0, h('button', { class: 'small', onclick: event => {
      event.currentTarget.closest('.draft-actions').before(mediaEditor(draft, media => update({ media }, 'Медіа-план збережено.')));
      event.currentTarget.remove();
    } }, 'Додати медіа'));
  }
  if (actions.length) actionBar = h('div', { class: 'draft-actions' }, actions);

  // On a wide screen the post is on the left and what the agent says about it on the right.
  const side = [
    draft.notes && draftNotes(draft.notes),
    draft.revision_count > 1 && revisionHistory(draft),
  ].filter(Boolean);
  if (side.length) node.classList.add('has-side');

  fill(
    // Header: which draft, where it goes and where it stands; then quieter details.
    h('header', { class: 'draft-head' },
      numberLink('drafts', draft.id),
      badge(DRAFT[draft.status] ?? draft.status, DRAFT_KIND[draft.status]),
      h('span', { class: 'draft-target' }, PLATFORM_LABEL[draft.platform] ?? draft.platform,
        h('span', { class: 'muted' }, ' · '), draft.account ? `@${draft.account}` : 'акаунт не вибрано')),
    h('div', { class: 'post-meta draft-meta' },
      draft.persona && h('span', {}, `персона ${draft.persona}`),
      h('span', {}, draft.created_by === 'user' ? 'вручну' : 'від ШІ'),
      h('span', {}, when(draft.updated_at)),
      lengthCounter(draft.platform, draft.length, draft.text_limit),
      draft.signal_ids.length ? h('span', {}, `на основі ${draft.signal_ids.length} сигн.`) : null,
      draft.published_url && safeLink(draft.published_url, 'відкрити пост'),
    ),
    h('div', { class: 'draft-main stack' },
      draft.versions?.length > 0 && draftVersions(draft),
      draft.post && h('div', { class: 'post-meta' },
        h('strong', {}, 'Результат:'), h('span', {}, `♥ ${fmt(draft.post.likes)}`), h('span', {}, `↻ ${fmt(draft.post.reposts)}`),
        h('span', {}, `💬 ${fmt(draft.post.replies)}`), draft.post.views !== null && h('span', {}, `👁 ${fmt(draft.post.views)}`)),
      draft.status === 'published' && !draft.post && !draft.analytics_snapshots && draft.platform !== 'linkedin'
        && h('div', { class: 'muted' }, 'Метрики з’являться після наступного збору цього акаунта.'),
      textView,
      draft.review_feedback && h('p', { class: 'warn preserve' }, `Що виправити: ${draft.review_feedback}`),
      draft.discard_reason && h('p', { class: 'warn preserve' }, `Причина відхилення: ${draft.discard_reason}`),
      draft.media.length > 0 && mediaPlan(draft, { editable: open && !sending, save: media => update({ media }, 'Медіа-план збережено.') }),
      open && !sending && draft.media_summary?.carousel && carouselAction(draft),
      draft.document_file && h('div', { class: 'draft-document' },
        h('span', { class: 'muted' }, 'Документ (PDF)'),
        mediaFile(draft.document_file, { label: documentName(draft.document_file) })),
      draft.status === 'published' && postAnalyticsSection(draft),
      draft.warning && h('p', { class: 'error' }, `Довше за ${draft.text_limit?.limit ?? LIMIT[draft.platform]} символів.`),
      draft.telegram?.error && h('p', { class: 'error' }, `Telegram: ${draft.telegram.error}`),
      sending && h('p', { class: 'error' }, 'Стан доставки в Telegram невідомий. Перевірте канал; автоматично ця чернетка повторно не надсилається.'),
    ),
    side.length > 0 && h('aside', { class: 'draft-side stack' }, ...side),
    actionBar,
  );
  return node;
}

const MEDIA_KIND = { image: 'картинка', screenshot: 'скрін', slide: 'слайд', video: 'відео' };
const MEDIA_STATUS = { todo: 'треба зробити', ready: 'готово' };
/** The last part of a path or URL, to name the link («carousel.pdf ↗»). */
function documentName(file) {
  const name = file.split(/[?#]/)[0].split(/[\\/]/).filter(Boolean).pop();
  return `${name && name.length <= 60 ? name : 'відкрити'} ↗`;
}

const MEDIA_FILE_PROBLEM = {
  outside: 'поза дозволеними теками — EANyra цей файл не віддає',
  missing: 'файлу ще немає',
  type: 'такий тип файлу не показується',
  invalid: 'це не шлях до файлу',
};

/**
 * Local files of the cards on screen are checked together, in pages of 100:
 * POST /api/media/check says which may be shown and with which URL.
 */
let mediaBatch = null;
function checkMediaFile(file) {
  if (!mediaBatch) {
    const batch = mediaBatch = { files: new Set() };
    batch.result = new Promise(resolve => setTimeout(resolve, 0)).then(async () => {
      mediaBatch = null;
      const paths = [...batch.files];
      const pages = [];
      for (let start = 0; start < paths.length; start += 100) pages.push(paths.slice(start, start + 100));
      const results = await Promise.all(pages.map(page => api('/api/media/check', { method: 'POST', body: { paths: page } })));
      return { roots: results[0]?.roots ?? [], files: Object.assign({}, ...results.map(result => result.files)) };
    });
  }
  mediaBatch.files.add(file);
  return mediaBatch.result.then(data => ({ roots: data.roots, ...(data.files[file] ?? { ok: false, reason: 'invalid' }) }));
}

/**
 * A file of the media plan or the draft's document: a link for a URL; for a
 * local path, the preview / the PDF when it is in an allowed media folder,
 * otherwise the path and why it is not shown.
 */
function mediaFile(file, { label = 'файл ↗', preview = false } = {}) {
  const link = safeLink(file, label);
  if (link) return link;
  const node = h('span', { class: 'media-file' }, h('span', { class: 'muted' }, 'перевіряю файл…'));
  const open = (result, child) => h('a', { href: result.url, target: '_blank', rel: 'noopener', title: file }, child);
  checkMediaFile(file).then(result => {
    if (result.ok) {
      node.replaceChildren(preview && result.kind === 'image'
        ? open(result, h('img', { class: 'media-thumb', src: result.url, alt: `Превʼю: ${documentName(file).slice(0, -2)}`, loading: 'lazy' }))
        : open(result, result.kind === 'pdf' || !preview ? label : `${documentName(file)}`));
      return;
    }
    const where = result.reason === 'outside' && result.roots.length ? ` Дозволені теки: ${result.roots.join('; ')}.` : '';
    node.replaceChildren(
      h('span', { class: 'mono' }, file),
      h('span', { class: 'media-warning', title: `${result.message ?? ''}${where}` }, MEDIA_FILE_PROBLEM[result.reason] ?? result.reason));
  }).catch(() => node.replaceChildren(h('span', { class: 'mono' }, file)));
  return node;
}

/** Why «Зробити карусель» did not work, by the code EANyra answers with. */
const CAROUSEL_PROBLEM = {
  not_configured: 'EAVexa не налаштована: додайте EAVEXA_URL і EAVEXA_API_KEY у .env EANyra і перезапустіть EANyra.',
  unreachable: 'EAVexa не відповідає. Запустіть eavexa serve і спробуйте ще раз.',
  unauthorized: 'EAVexa не прийняла ключ: EAVEXA_API_KEY у .env EANyra має збігатися з ключем eavexa serve.',
  timeout: 'EAVexa не встигла зробити карусель. Спробуйте ще раз або збільште EAVEXA_TIMEOUT_MS.',
  render_failed: 'EAVexa не змогла зробити карусель.',
  bad_response: 'EAVexa відповіла не так, як очікувалось.',
  no_slides: 'У медіа-плані немає слайдів.',
  published: 'Опубліковану чернетку не змінюємо.',
  busy: 'Карусель цієї чернетки вже робиться.',
  changed: 'Слайди змінились, поки робилась карусель. Зробіть її ще раз.',
};

/**
 * «Зробити карусель»: EAVexa renders the slides into a PDF and one preview per
 * slide; the card then shows them. A failure changes nothing on the draft.
 */
function carouselAction(draft) {
  const slides = draft.media.filter(item => item.kind === 'slide').length;
  const label = draft.document_file ? 'Зробити карусель заново' : 'Зробити карусель';
  const state = h('span', { class: 'muted', role: 'status' }, `${slides} ${slides === 1 ? 'слайд' : slides < 5 ? 'слайди' : 'слайдів'} → PDF і превʼю`);
  const problem = h('div', { class: 'carousel-problem', role: 'alert', hidden: true });
  const button = h('button', { class: 'small' }, label);
  button.onclick = async () => {
    problem.hidden = true;
    if (session?.carousel === false) {
      problem.replaceChildren(h('p', { class: 'error' }, CAROUSEL_PROBLEM.not_configured));
      problem.hidden = false;
      return;
    }
    button.disabled = true;
    button.textContent = 'Роблю карусель…';
    state.textContent = 'EAVexa рендерить слайди, це може тривати хвилину.';
    try {
      const result = await tool('draft_make_carousel', { id: draft.id });
      toast(`Карусель готова: ${result.carousel.slides} сл., PDF прикріплено.`);
      VIEWS.content.reload?.();
    } catch (error) {
      const known = CAROUSEL_PROBLEM[error.code];
      const detail = known && ['render_failed', 'bad_response'].includes(error.code);
      problem.replaceChildren(h('p', { class: 'error' }, known ?? error.message), ...(detail ? [h('p', { class: 'muted preserve' }, error.message)] : []));
      problem.hidden = false;
      button.disabled = false;
      button.textContent = label;
      state.textContent = 'Чернетку не змінено.';
    }
  };
  return h('div', { class: 'carousel-action stack' }, h('div', { class: 'row' }, button, state), problem);
}

/** A media item as draft_update takes it (no position, no empty file). */
const mediaItem = ({ kind, description, status, file }) => ({ kind, description, status, ...(file ? { file } : {}) });

/** The ordered images / carousel slides of a draft, with status; editable while the draft is open. */
function mediaPlan(draft, { editable, save }) {
  const node = h('div', { class: 'media-plan stack' });
  const summary = draft.media_summary;
  const header = h('div', { class: 'row between' },
    h('strong', {}, 'Медіа', summary ? ` · ${summary.ready}/${summary.total} готово${summary.carousel ? ' · карусель' : ''}` : ''),
    editable && h('button', { class: 'small', onclick: () => node.replaceWith(mediaEditor(draft, save)) },
      draft.media.length ? 'Редагувати медіа' : 'Додати медіа'));
  const toggle = item => save(draft.media.map(entry => mediaItem(entry.position === item.position
    ? { ...entry, status: entry.status === 'ready' ? 'todo' : 'ready' } : entry)));
  const rows = draft.media.map(item => h('li', { class: 'media-item' },
    h('div', { class: 'post-meta' },
      badge(MEDIA_KIND[item.kind] ?? item.kind, 'running'),
      badge(MEDIA_STATUS[item.status] ?? item.status, item.status === 'ready' ? 'success' : 'draft'),
      editable && h('button', { class: 'small ghost', onclick: () => toggle(item) }, item.status === 'ready' ? 'Ще не готово' : 'Готово')),
    h('div', { class: 'preserve' }, item.description),
    item.file && mediaFile(item.file, { preview: true })));
  node.append(header, rows.length ? h('ol', { class: 'media-list' }, rows) : h('p', { class: 'muted' }, 'Картинок чи слайдів ще не заплановано.'));
  return node;
}

/** Edit the whole plan: order, kind, what it shows, status, file. */
function mediaEditor(draft, save) {
  const items = draft.media.map(mediaItem);
  const node = h('div', { class: 'media-plan stack' });
  const render = () => {
    const rows = items.map((item, index) => {
      const set = key => event => { items[index][key] = event.target.value; };
      const move = delta => () => {
        const target = index + delta;
        if (target < 0 || target >= items.length) return;
        [items[index], items[target]] = [items[target], items[index]];
        render();
      };
      return h('li', { class: 'media-item stack' },
        h('div', { class: 'row' },
          h('select', { onchange: set('kind'), 'aria-label': 'Тип' },
            Object.entries(MEDIA_KIND).map(([value, text]) => h('option', { value, selected: value === item.kind }, text))),
          h('select', { onchange: set('status'), 'aria-label': 'Статус' },
            Object.entries(MEDIA_STATUS).map(([value, text]) => h('option', { value, selected: value === item.status }, text))),
          h('button', { class: 'small ghost', onclick: move(-1), disabled: index === 0, title: 'Вище' }, '↑'),
          h('button', { class: 'small ghost', onclick: move(1), disabled: index === items.length - 1, title: 'Нижче' }, '↓'),
          h('button', { class: 'small ghost', onclick: () => { items.splice(index, 1); render(); }, title: 'Прибрати' }, '✕')),
        h('textarea', { class: 'media-description', placeholder: 'Що на ньому (і текст слайда)', oninput: set('description') }, item.description),
        h('input', { type: 'text', placeholder: 'Файл або посилання (необовʼязково)', value: item.file ?? '', oninput: set('file') }));
    });
    node.replaceChildren(
      h('strong', {}, 'Медіа-план'),
      h('p', { class: 'muted' }, 'Порядок = порядок картинок або слайдів каруселі.'),
      rows.length ? h('ol', { class: 'media-list' }, rows) : h('p', { class: 'muted' }, 'Порожньо.'),
      h('div', { class: 'row between' },
        h('button', { class: 'small', onclick: () => { items.push({ kind: items.at(-1)?.kind ?? 'image', description: '', status: 'todo' }); render(); } }, '+ Додати'),
        h('div', { class: 'row' },
          h('button', { class: 'ghost', onclick: () => VIEWS.content.reload?.() }, 'Скасувати'),
          h('button', { class: 'primary', onclick: () => save(items.map(item => mediaItem({ ...item, description: item.description.trim(), file: item.file?.trim() }))) }, 'Зберегти'))));
  };
  render();
  return node;
}

const REVISION_AUTHOR = { agent: 'ШІ', author: 'ви', unknown: 'до історії версій' };
const REVISION_KIND = { created: 'створено', edit: 'правка', published: 'опубліковано', imported: 'текст до v5.3.0' };

/** Every text the draft had, loaded when opened. */
// Agent notes are free text. A line «=== … ===» starts a log of earlier iterations; a paragraph that
// opens with an upper-case label («ПИТАННЯ ДО ВЛАСНИКА:», «VISUAL:») is a section of its own.
const NOTE_LOG = /^\s*===\s*(.+?)\s*===\s*$/;
const NOTE_LABEL = /^([^:\n]{3,48}):\s*(.*)$/;
const NOTE_KEEP_OPEN = /питан|question/i;
const NOTE_LONG = { lines: 4, chars: 320 };

/** Split agent notes into paragraphs; long labelled sections and the iteration log collapse. */
function noteSections(notes) {
  const sections = [];
  let log = null;
  for (const paragraph of String(notes).split(/\n\s*\n/)) {
    if (!paragraph.trim()) continue;
    const [first, ...rest] = paragraph.split('\n');
    const logTitle = first.match(NOTE_LOG)?.[1];
    if (logTitle) {
      log = { title: logTitle, text: rest.join('\n'), collapsed: true, open: false };
      sections.push(log);
      continue;
    }
    if (log) { log.text = [log.text, paragraph].filter(Boolean).join('\n\n'); continue; }
    const label = first.match(NOTE_LABEL);
    const isLabel = label && label[1] === label[1].toUpperCase() && /\p{L}{3}/u.test(label[1]);
    const long = paragraph.split('\n').length > NOTE_LONG.lines || paragraph.length > NOTE_LONG.chars;
    if (isLabel && long) {
      sections.push({ title: label[1].trim(), text: [label[2], ...rest].filter(Boolean).join('\n'), collapsed: true, open: NOTE_KEEP_OPEN.test(label[1]) });
    } else {
      sections.push({ text: paragraph, collapsed: false });
    }
  }
  return sections;
}

function draftNotes(notes) {
  return h('div', { class: 'draft-notes stack' },
    h('strong', {}, 'Нотатки агента'),
    ...noteSections(notes).map(section => section.collapsed
      ? h('details', { class: 'note-section', ...(section.open ? { open: '' } : {}) },
        h('summary', {}, section.title), h('div', { class: 'preserve' }, section.text))
      : h('div', { class: 'preserve' }, section.text)));
}

function revisionHistory(draft) {
  const list = h('div', { class: 'stack' }, empty('Завантаження…'));
  const details = h('details', { class: 'revisions' }, h('summary', {}, `Історія версій (${draft.revision_count})`), list);
  details.addEventListener('toggle', async () => {
    if (!details.open || details.dataset.loaded) return;
    try {
      const { revisions } = await tool('draft_get', { id: draft.id });
      details.dataset.loaded = '1';
      list.replaceChildren(...[...revisions].reverse().map(revision => h('div', { class: 'revision stack' },
        h('div', { class: 'post-meta' },
          badge(REVISION_KIND[revision.kind] ?? revision.kind, revision.kind === 'published' ? 'success' : 'skipped'),
          h('span', {}, REVISION_AUTHOR[revision.author] ?? revision.author), h('span', {}, when(revision.created_at))),
        h('div', { class: 'preserve' }, revision.text))));
    } catch (error) {
      list.replaceChildren(h('p', { class: 'error' }, error.message));
    }
  });
  return details;
}

function ratio(value) {
  if (value === null || value === undefined) return '—';
  return h('span', { class: `badge ${value >= 1.2 ? 'ok' : value <= 0.8 ? 'error' : 'skipped'}` }, `×${value}`);
}

function performanceCard(perf) {
  const types = Object.entries(perf.by_signal_type);
  return card(
    h('h2', {}, 'Що працює (90 днів)'),
    h('p', { class: 'muted' }, '×1 — як типовий пост цього акаунта, ×2 — вдвічі більше реакцій (лайки + 2·репости + відповіді).'),
    perf.measured ? [
      h('div', { class: 'grid' },
        h('div', {}, h('div', { class: 'muted' }, 'Чернетки від ШІ'), h('div', { class: 'row' }, ratio(perf.by_author.ai.median_vs_account), h('span', { class: 'muted' }, `${perf.by_author.ai.measured} пост.`))),
        h('div', {}, h('div', { class: 'muted' }, 'Написані вручну'), h('div', { class: 'row' }, ratio(perf.by_author.author.median_vs_account), h('span', { class: 'muted' }, `${perf.by_author.author.measured} пост.`))),
      ),
      types.length ? h('div', { class: 'row' }, h('span', { class: 'muted' }, 'За типом матеріалу:'),
        types.map(([type, entry]) => h('span', { class: 'row' }, h('span', { class: 'mono' }, type), ratio(entry.median_vs_account)))) : null,
      h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Пост'), h('th', {}, 'Акаунт'), h('th', {}, 'Реакції'), h('th', {}, 'Відносно типового'))),
        h('tbody', {}, perf.drafts.slice(0, 10).map(d => h('tr', {},
          h('td', { class: 'preserve' }, numberLink('drafts', d.id), ' ', d.text.length > 120 ? `${d.text.slice(0, 120)}…` : d.text),
          h('td', { class: 'mono' }, `${d.platform}/${d.account ?? '—'}`),
          h('td', {}, `♥ ${fmt(d.likes)} ↻ ${fmt(d.reposts)} 💬 ${fmt(d.replies)}`),
          h('td', {}, ratio(d.vs_median)),
        ))))),
    ] : perf.analytics?.length ? null : empty(perf.published
      ? `Опубліковано ${perf.published}, але пости ще не зібрані. Запустіть збір відповідних акаунтів.`
      : 'Ще немає опублікованих чернеток за цей період.'),
    perf.not_yet_collected.length && perf.measured
      ? h('p', { class: 'muted' }, `Ще без метрик: ${perf.not_yet_collected.length} (чекають на збір).`) : null,
    perf.analytics?.length ? [
      h('h3', {}, 'Внесена статистика (LinkedIn Post analytics)'),
      h('p', { class: 'muted' }, 'Останній знімок кожного поста. Порівнюйте пости однакового віку (год після публікації).'),
      h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Пост'), h('th', {}, 'Вихід'), h('th', {}, 'Формат / тест'), h('th', {}, 'Покази'),
          h('th', {}, 'Залученість'), h('th', {}, 'Год'), h('th', {}, 'Знімків'))),
        h('tbody', {}, perf.analytics.map(entry => h('tr', {},
          h('td', { class: 'preserve' }, numberLink('drafts', entry.id), ' ', entry.text.length > 90 ? `${entry.text.slice(0, 90)}…` : entry.text),
          h('td', {}, entry.published_weekday ? `${entry.published_weekday} ${String(entry.published_hour).padStart(2, '0')}:00` : '—'),
          h('td', {}, [entry.post_format && (POST_FORMAT[entry.post_format] ?? entry.post_format), entry.test && `${entry.test.variable} = ${entry.test.value ?? '—'}`].filter(Boolean).join(' · ') || '—'),
          h('td', {}, entry.impressions === null ? '—' : fmt(entry.impressions)),
          h('td', {}, entry.engagement_rate === null ? '—' : percent(Math.round(entry.engagement_rate * 1000) / 10)),
          h('td', {}, entry.age_hours ?? '—'),
          h('td', {}, entry.snapshots))))))] : null,
  );
}

const POST_COUNTS = [
  ['impressions', 'Покази'], ['members_reached', 'Охоплення'], ['reactions', 'Реакції'], ['comments', 'Коментарі'],
  ['reposts', 'Репости'], ['saves', 'Збереження'], ['sends', 'Надсилання'], ['profile_viewers', 'Перегляди профілю'],
  ['followers_gained', 'Нові фоловери'], ['document_page_views', 'Перегляди сторінок док.'],
];
const POST_FORMAT = { text: 'текст', image: 'картинка', document: 'документ (PDF)', video: 'відео', article: 'стаття', poll: 'опитування' };
const percent = value => value === null || value === undefined ? '—' : `${String(value).replace('.', ',')}%`;
const localInput = date => {
  const d = new Date(date);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

/**
 * "Top demographics" typed one per line: «Seniority: Senior — 31%».
 * The percent needs a % sign, so values like «2-10 employees» stay whole.
 */
function parseDemographics(text) {
  const rows = [];
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (!line) continue;
    const match = line.match(/^([^:]+):\s*(.+?)(?:\s*[—–-]?\s*(\d+(?:[.,]\d+)?)\s*%)?$/);
    if (!match) throw new Error(`Демографія, рядок ${index + 1}: напишіть «вимір: значення — 31%».`);
    rows.push({ dimension: match[1].trim(), value: match[2].trim(), ...(match[3] ? { percent: Number(match[3].replace(',', '.')) } : {}) });
  }
  return rows;
}

/** Hand-entered analytics of a published draft: the latest snapshot, history, and a form for a new one. */
function postAnalyticsSection(draft) {
  const node = h('div', { class: 'post-analytics stack' });
  const body = h('div', { class: 'stack' });
  const add = h('button', { class: 'small', onclick: () => { body.replaceChildren(postAnalyticsForm(draft, load)); add.remove(); } }, 'Внести знімок…');
  node.append(h('div', { class: 'row between' },
    h('strong', {}, 'Статистика поста', draft.analytics_snapshots ? ` · знімків: ${draft.analytics_snapshots}` : ''), add), body);

  async function load() {
    try {
      const data = await tool('post_analytics_get', { draft_id: draft.id });
      node.replaceWith(postAnalyticsSection({ ...draft, analytics_snapshots: data.count, ...data.draft, _data: data }));
    } catch (error) {
      toast(error.message, 7000);
    }
  }
  const show = data => {
    const latest = data.latest;
    if (!latest) { body.replaceChildren(h('p', { class: 'muted' }, 'Ще немає цифр. Внесіть їх з LinkedIn → Post analytics; знімок через 12 год і через 7 днів покаже динаміку.')); return; }
    const change = key => data.change?.[key] ? ` (${data.change[key] > 0 ? '+' : ''}${fmt(data.change[key])})` : '';
    // replaceChildren would print false/null as text; h() skips them.
    body.replaceChildren(...h('div', {},
      h('div', { class: 'post-meta' },
        h('span', {}, `станом на ${when(latest.captured_at)}`),
        latest.age_hours !== null && h('span', {}, `через ${latest.age_hours} год після публікації`),
        data.draft.post_format && h('span', {}, POST_FORMAT[data.draft.post_format] ?? data.draft.post_format),
        data.draft.test && h('span', {}, `тест: ${data.draft.test.variable} = ${data.draft.test.value ?? '—'}`)),
      h('div', { class: 'grid analytics-grid' },
        ...POST_COUNTS.filter(([key]) => latest[key] !== null).map(([key, label]) => h('div', {},
          h('div', { class: 'muted' }, label), h('div', { class: 'stat-small' }, fmt(latest[key]), h('span', { class: 'muted' }, change(key))))),
        latest.out_of_network_pct !== null && h('div', {}, h('div', { class: 'muted' }, 'Поза мережею'), h('div', { class: 'stat-small' }, percent(latest.out_of_network_pct))),
        latest.engagement_rate !== null && h('div', {}, h('div', { class: 'muted' }, 'Залученість'), h('div', { class: 'stat-small' }, percent(Math.round(latest.engagement_rate * 1000) / 10)))),
      latest.demographics.length > 0 && h('div', { class: 'post-meta' }, h('span', {}, 'Аудиторія:'),
        ...latest.demographics.map(row => h('span', {}, `${row.value} ${percent(row.percent)}`))),
      data.count > 1 && h('details', {},
        h('summary', {}, `Усі знімки (${data.count})`),
        h('div', { class: 'table-wrap' }, h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'Коли'), h('th', {}, 'Год'), ...POST_COUNTS.map(([, label]) => h('th', {}, label)), h('th', {}, 'Поза мережею'))),
          h('tbody', {}, [...data.snapshots].reverse().map(snapshot => h('tr', {},
            h('td', {}, when(snapshot.captured_at)), h('td', {}, snapshot.age_hours ?? '—'),
            ...POST_COUNTS.map(([key]) => h('td', {}, snapshot[key] === null ? '—' : fmt(snapshot[key]))),
            h('td', {}, percent(snapshot.out_of_network_pct)))))))),
    ).childNodes);
  };
  if (draft._data) show(draft._data);
  else if (draft.analytics_snapshots) tool('post_analytics_get', { draft_id: draft.id }).then(show).catch(error => body.replaceChildren(h('p', { class: 'error' }, error.message)));
  else show({ latest: null });
  return node;
}

function postAnalyticsForm(draft, done) {
  const now = new Date();
  const captured = h('input', { type: 'datetime-local', value: localInput(now), max: localInput(now) });
  const published = h('input', { type: 'datetime-local', value: draft.published_at ? localInput(draft.published_at) : '' });
  const inputs = Object.fromEntries(POST_COUNTS.map(([key]) => [key, h('input', { type: 'number', min: '0', step: '1', inputmode: 'numeric' })]));
  const outside = h('input', { type: 'number', min: '0', max: '100', step: '0.1' });
  const format = h('select', {}, h('option', { value: '' }, '—'),
    ...Object.entries(POST_FORMAT).map(([value, label]) => h('option', { value, ...(draft.post_format === value ? { selected: '' } : {}) }, label)));
  const variable = h('input', { type: 'text', value: draft.test?.variable ?? '', placeholder: 'напр. hashtags' });
  const value = h('input', { type: 'text', value: draft.test?.value ?? '', placeholder: 'напр. none' });
  const demographics = h('textarea', { class: 'review-note', placeholder: 'Seniority: Senior — 31%\nCompany size: 2-10 employees — 19%\nIndustry: IT Services — 19%' });
  const note = h('input', { type: 'text', placeholder: 'необовʼязково' });
  const submit = async event => {
    event.preventDefault();
    try {
      const numbers = {};
      for (const [key, input] of Object.entries(inputs)) if (input.value.trim() !== '') numbers[key] = Number(input.value);
      if (outside.value.trim() !== '') numbers.out_of_network_pct = Number(outside.value.replace(',', '.'));
      const publishedAt = published.value ? new Date(published.value).toISOString() : null;
      await tool('post_analytics_record', {
        draft_id: draft.id, captured_at: new Date(captured.value || now).toISOString(), ...numbers,
        demographics: parseDemographics(demographics.value),
        ...(publishedAt && publishedAt !== draft.published_at ? { published_at: publishedAt } : {}),
        ...(format.value ? { format: format.value } : {}),
        ...(variable.value.trim() ? { test_variable: variable.value.trim() } : {}),
        ...(value.value.trim() ? { test_value: value.value.trim() } : {}),
        ...(note.value.trim() ? { note: note.value.trim() } : {}),
      });
      toast('Знімок збережено.');
      await done();
    } catch (error) {
      toast(error.message, 7000);
    }
  };
  return h('form', { class: 'stack', onsubmit: submit },
    h('p', { class: 'muted' }, 'Цифри з LinkedIn → Post analytics. Кожне внесення — новий знімок; порожні поля пропускаються.'),
    h('div', { class: 'filters' },
      h('label', {}, 'Коли зчитано', captured),
      ...POST_COUNTS.map(([key, label]) => h('label', {}, label, inputs[key])),
      h('label', {}, 'Поза мережею, %', outside)),
    h('div', { class: 'filters' },
      h('label', {}, 'Опубліковано', published),
      h('label', {}, 'Формат', format),
      h('label', {}, 'Що тестуємо', variable),
      h('label', {}, 'Значення тесту', value)),
    h('label', { class: 'field' }, h('span', {}, 'Аудиторія (Top demographics), рядок на пару'), demographics),
    h('label', { class: 'field' }, h('span', {}, 'Нотатка'), note),
    h('div', { class: 'row end' },
      h('button', { type: 'button', class: 'ghost', onclick: () => VIEWS.content.reload?.() }, 'Скасувати'),
      h('button', { type: 'submit', class: 'primary' }, 'Зберегти знімок')));
}

const PROFILE_METRIC = [
  ['search_appearances', 'Появи в пошуку', 'за 7 днів'],
  ['profile_views_7d', 'Перегляди профілю', 'за 7 днів'],
  ['profile_views', 'Перегляди профілю', 'за 90 днів'],
  ['post_impressions', 'Покази постів', 'за 7 днів'],
  ['followers', 'Фоловери', ''],
  ['connections', 'Контакти', ''],
];

/**
 * LinkedIn profile numbers entered by hand from the profile dashboard, with history.
 * A configured profile with nothing entered yet is shown too, so its first day can be entered.
 */
function linkedinProfileCard(stats, plan) {
  if (!stats) return null;
  const known = new Set(stats.profiles.map(profile => profile.account));
  const blank = plan.personas.flatMap(group => group.accounts
    .filter(item => item.account.startsWith('linkedin/') && !known.has(item.account))
    .map(item => ({
      account: item.account, persona: group.persona?.slug ?? null, history: [],
      latest: Object.fromEntries(PROFILE_METRIC.map(([key]) => [key, null])),
      change: Object.fromEntries(PROFILE_METRIC.map(([key]) => [key, null])),
    })));
  stats = { ...stats, profiles: [...stats.profiles, ...blank] };
  if (!stats.profiles.length) return null;
  const signed = value => value === null ? '' : value > 0 ? `+${fmt(value)}` : value < 0 ? `−${fmt(-value)}` : '±0';
  // After an entry only this card is drawn again, so the page does not jump.
  const reload = async () => node.replaceWith(linkedinProfileCard(await tool('linkedin_profile_stats', { days: 365 }), plan));
  const node = card(
    h('h2', {}, 'LinkedIn: показники профілю'),
    h('p', { class: 'muted' }, 'LinkedIn не віддає ці цифри, тож їх вносять вручну з панелі профілю. Головна — появи в пошуку. Зміна — від першого до останнього запису за рік.'),
    ...stats.profiles.map(profile => {
      const history = [...profile.history].reverse();
      return h('div', { class: 'stack' },
        stats.profiles.length > 1 && h('strong', { class: 'mono' }, profile.account),
        h('div', { class: 'grid profile-metrics' }, PROFILE_METRIC.map(([key, label, window]) => {
          const latest = profile.latest[key];
          return h('div', {},
            h('div', { class: 'muted' }, label, window && ` · ${window}`),
            h('div', { class: 'stat' }, latest ? fmt(latest.value) : '—'),
            h('div', { class: 'muted' }, latest ? [signed(profile.change[key]), ' ', `на ${latest.day}`] : 'ще не внесено'));
        })),
        profileMetricsForm(profile, reload),
        history.length ? h('details', {},
          h('summary', {}, `Історія (${history.length})`),
          h('div', { class: 'table-wrap' }, h('table', {},
            h('thead', {}, h('tr', {}, h('th', {}, 'День'), ...PROFILE_METRIC.map(([, label, window]) => h('th', {}, window ? `${label} · ${window}` : label)), h('th', {}, 'Нотатка'))),
            h('tbody', {}, history.map(entry => h('tr', {},
              h('td', {}, entry.day),
              ...PROFILE_METRIC.map(([key]) => h('td', {}, entry[key] === null ? '—' : fmt(entry[key]))),
              h('td', { class: 'muted' }, entry.note ?? '')))))))
          : null,
      );
    }),
  );
  return node;
}

function profileMetricsForm(profile, reload) {
  const today = new Date().toISOString().slice(0, 10);
  const day = h('input', { type: 'date', value: today, max: today });
  const inputs = Object.fromEntries(PROFILE_METRIC.map(([key]) => [key, h('input', { type: 'number', min: '0', step: '1', inputmode: 'numeric' })]));
  const note = h('input', { type: 'text', placeholder: 'необовʼязково, напр. «після каруселі»' });
  const submit = async event => {
    event.preventDefault();
    const numbers = {};
    for (const [key, input] of Object.entries(inputs)) {
      if (input.value.trim() !== '') numbers[key] = Number(input.value);
    }
    if (!Object.keys(numbers).length) { toast('Впишіть хоча б одну цифру.'); return; }
    try {
      const saved = await tool('linkedin_profile_metrics_record', {
        account: profile.account, ...(profile.persona ? { persona: profile.persona } : {}),
        day: day.value || today, ...numbers, ...(note.value.trim() ? { note: note.value.trim() } : {}),
      });
      toast(saved.updated ? `Запис за ${saved.entry.day} оновлено.` : `Збережено за ${saved.entry.day}.`);
      await reload();
    } catch (error) {
      toast(error.message, 7000);
    }
  };
  return h('form', { class: 'filters', onsubmit: submit },
    h('label', {}, 'День', day),
    ...PROFILE_METRIC.map(([key, label, window]) => h('label', {}, window ? `${label} · ${window}` : label, inputs[key])),
    h('label', { class: 'profile-note' }, 'Нотатка', note),
    h('button', { type: 'submit', class: 'primary' }, 'Внести'));
}

async function markPublished(draft) {
  const url = await askDialog('Пост опубліковано?', 'Посилання на опублікований пост (необов’язково)', { placeholder: 'https://x.com/…/status/…' });
  if (url === null) return;
  try {
    await tool('draft_mark_published', { id: draft.id, ...(url ? { url } : {}) });
    toast('Позначено як опубліковане. Сигнали-джерела позначені використаними.');
  } catch (error) {
    toast(error.message, 7000);
  }
  VIEWS.content.reload?.();
}

async function publishTelegramDraft(draft) {
  try {
    const prepared = await tool('draft_prepare_telegram', { id: draft.id });
    const ok = await confirmDialog(`Опублікувати в @${prepared.account}?`, prepared.text, 'Опублікувати');
    if (!ok) return;
    const result = await tool('telegram_post_publish', { request_id: prepared.request_id, content_hash: prepared.content_hash });
    toast(result.status === 'sent' ? 'Опубліковано в Telegram.' : `Стан: ${result.status}${result.error ? ` — ${result.error}` : ''}`, 7000);
  } catch (error) {
    toast(`Публікація не вдалася: ${error.message}`, 8000);
  }
  VIEWS.content.reload?.();
}

// ── Boot ──────────────────────────────────────────────────────────────────────

$('#login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.target.querySelector('button');
  button.disabled = true;
  $('#login-error').textContent = '';
  try {
    await api('/api/login', { method: 'POST', body: { password: $('#login-password').value } });
    $('#login-password').value = '';
    session = await api('/api/session');
    showApp();
  } catch (error) {
    $('#login-error').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

$('#logout').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  session.authenticated = false;
  showLogin();
});

renderNav();
$('#tabs').addEventListener('click', event => {
  const view = event.target.closest('button')?.dataset.view;
  if (view) navigate(view);
});
// Narrow screens: the sections fold under one button.
$('#menu-toggle').addEventListener('click', () => {
  const open = document.body.classList.toggle('menu-open');
  $('#menu-toggle').setAttribute('aria-expanded', String(open));
});
window.addEventListener('hashchange', () => navigate(location.hash.slice(1)));

session = await api('/api/session').catch(() => ({ authenticated: false, mode: 'vault' }));
if (session.authenticated) showApp();
else showLogin();
