/**
 * A small client for EAVexa's `POST /v1/drafts/carousel` (EAVexa ≥ 2.4.0):
 * it renders a draft's slides into one PDF plus a PNG preview per page and
 * returns the media plan to save. EAVexa never writes to EANyra itself.
 *
 * The address and the API key come from EANyra's .env (EAVEXA_URL,
 * EAVEXA_API_KEY). Neither ever appears in an error message: errors say
 * what went wrong and which setting to check, so they can be shown on the
 * draft card, returned over MCP and logged.
 */

/** Why making a carousel failed, with the HTTP status EANyra answers with. */
export const CAROUSEL_ERROR_STATUS = {
  not_configured: 503,
  unreachable: 502,
  // Not 401: the web UI reads a 401 as «your session ended».
  unauthorized: 502,
  timeout: 504,
  render_failed: 502,
  bad_response: 502,
  no_slides: 400,
  published: 409,
  busy: 409,
  changed: 409,
};

export class CarouselError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CarouselError';
    this.code = code;
    this.status = CAROUSEL_ERROR_STATUS[code] ?? 502;
  }
}

const ROUTE = '/v1/drafts/carousel';
const MAX_DETAIL = 400;

export class EAVexaClient {
  /**
   * @param {{ url?: string, apiKey?: string, timeoutMs?: number, fetch?: typeof fetch }} options
   */
  constructor({ url = '', apiKey = '', timeoutMs = 120_000, fetch: fetchImpl = globalThis.fetch } = {}) {
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs > 0 ? timeoutMs : 120_000;
    this.fetch = fetchImpl;
    this.endpoint = null;
    this.problem = null;
    if (!url) {
      this.problem = 'EAVexa is not set up: set EAVEXA_URL (and EAVEXA_API_KEY) in EANyra\'s .env and restart EANyra.';
      return;
    }
    let base;
    try {
      base = new URL(url);
    } catch {
      base = null;
    }
    if (!base || !['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
      this.problem = 'EAVEXA_URL in EANyra\'s .env is not an http(s) address like http://127.0.0.1:8123.';
      return;
    }
    base.search = '';
    base.hash = '';
    this.endpoint = `${base.href.replace(/\/+$/, '')}${ROUTE}`;
  }

  get configured() {
    return Boolean(this.endpoint);
  }

  /**
   * @param {{ draft: { id: number, media: object[] }, template?: string, format?: string,
   *           title?: string, out_dir?: string }} body
   * @returns {Promise<{ ok: true, draft_id: number, document_file: string, media: object[], result?: object }>}
   */
  async renderDraftCarousel(body) {
    if (!this.endpoint) throw new CarouselError('not_configured', this.problem);
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (this.apiKey) headers['X-API-Key'] = this.apiKey;

    let response;
    try {
      response = await this.fetch(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        // The key must never follow a redirect to another address.
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new CarouselError('timeout', `EAVexa did not finish within ${Math.round(this.timeoutMs / 1000)} s. ` +
          'Try again; for long carousels raise EAVEXA_TIMEOUT_MS in EANyra\'s .env.');
      }
      throw new CarouselError('unreachable', 'EAVexa is not reachable: is `eavexa serve` running at EAVEXA_URL?');
    }

    const data = await response.json().catch(() => null);

    if (response.status === 401 || response.status === 403) {
      throw new CarouselError('unauthorized', `EAVexa refused the API key (HTTP ${response.status}): ` +
        'EAVEXA_API_KEY in EANyra\'s .env must match EAVEXA_API_KEY of eavexa serve.');
    }
    if (!response.ok) {
      const code = typeof data?.error?.code === 'string' ? data.error.code : null;
      if (response.status === 404 && (!code || code === 'NOT_FOUND')) {
        throw new CarouselError('render_failed', 'This EAVexa has no POST /v1/drafts/carousel: update EAVexa to 2.4.0 or later.');
      }
      const detail = typeof data?.error?.message === 'string' ? clip(data.error.message) : `HTTP ${response.status}`;
      throw new CarouselError('render_failed', `EAVexa could not make the carousel: ${detail}${code ? ` (${code})` : ''}.`);
    }
    if (!data || data.ok !== true || !Array.isArray(data.media)
      || typeof data.document_file !== 'string' || !data.document_file.trim()) {
      throw new CarouselError('bad_response', 'EAVexa answered without the carousel (no media or document_file). Is EAVEXA_URL the address of eavexa serve 2.4.0 or later?');
    }
    return data;
  }
}

/** One line, short: EAVexa's own error text, for the author to read. */
function clip(text) {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > MAX_DETAIL ? `${line.slice(0, MAX_DETAIL - 1)}…` : line;
}
