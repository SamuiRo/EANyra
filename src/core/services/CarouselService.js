/**
 * «Зробити карусель»: render a draft's slides with EAVexa and attach the
 * result to the draft.
 *
 *   draft (media plan with kind "slide") ──► EAVexa POST /v1/drafts/carousel
 *        ▲                                        │ PDF + one PNG per slide,
 *        └── draft_update: slides ready + file, ◄─┘ written into MEDIA_DIR
 *            document_file = the PDF
 *
 * EAVexa only renders; EANyra saves. Nothing on the draft changes unless the
 * render succeeded and the slides are still the ones that were rendered.
 * Published drafts are never touched.
 */

import path from 'node:path';

import { CarouselError } from '../media/EAVexaClient.js';

export class CarouselService {
  #running = new Set();

  /**
   * @param {{
   *   content: import('./ContentService.js').ContentService,
   *   eavexa: import('../media/EAVexaClient.js').EAVexaClient,
   *   outDir: string,              EANyra's media folder (absolute after resolve)
   *   template?: string,           default template, '' = EAVexa's default
   *   format?: string,             default format, '' = the template's default
   * }} deps
   */
  constructor({ content, eavexa, outDir, template = '', format = '' }) {
    this.content = content;
    this.eavexa = eavexa;
    this.outDir = path.resolve(outDir);
    this.template = template;
    this.format = format;
  }

  get configured() {
    return this.eavexa.configured;
  }

  /**
   * @param {number} id
   * @param {{ template?: string, format?: string, title?: string }} options
   */
  async makeCarousel(id, { template, format, title } = {}, scope) {
    const draft = await this.content.getDraft(id);
    assertOpen(draft);
    const slides = slidesOf(draft.media);
    if (!slides.length) {
      throw new CarouselError('no_slides', `Draft ${draft.id} has no slides: add media items of kind "slide" (one per carousel page, with its text) first.`);
    }
    if (!this.eavexa.configured) throw new CarouselError('not_configured', this.eavexa.problem);
    if (this.#running.has(draft.id)) {
      throw new CarouselError('busy', `The carousel of draft ${draft.id} is already being made. Wait for it to finish.`);
    }

    this.#running.add(draft.id);
    try {
      const chosen = { template: template || this.template, format: format || this.format };
      const answer = await this.eavexa.renderDraftCarousel({
        draft: { id: draft.id, media: draft.media },
        ...(chosen.template ? { template: chosen.template } : {}),
        ...(chosen.format ? { format: chosen.format } : {}),
        ...(title ? { title } : {}),
        out_dir: this.outDir,
      });
      if (Number(answer.draft_id) !== draft.id) {
        throw new CarouselError('bad_response', `EAVexa answered for draft ${answer.draft_id}, not for draft ${draft.id}. Nothing was saved.`);
      }
      const rendered = slidesOf(answer.media);
      if (rendered.length !== slides.length) {
        throw new CarouselError('bad_response', `EAVexa returned ${rendered.length} slides for the ${slides.length} of draft ${draft.id}. Nothing was saved.`);
      }

      // The author may have edited the draft while EAVexa was rendering.
      const fresh = await this.content.getDraft(draft.id);
      assertOpen(fresh);
      if (slideKey(fresh.media) !== slideKey(draft.media)) {
        throw new CarouselError('changed', `The slides of draft ${draft.id} changed while the carousel was being made. Nothing was saved: make it again.`);
      }

      // Slides get their status and preview; every other item stays as it is now.
      let next = 0;
      const media = fresh.media.map(item => {
        const base = { kind: item.kind, description: item.description, status: item.status, ...(item.file ? { file: item.file } : {}) };
        if (item.kind !== 'slide') return base;
        const out = rendered[next++];
        const file = typeof out.file === 'string' && out.file.trim() ? out.file.trim() : base.file;
        return { ...base, status: out.status === 'ready' || out.status === 'todo' ? out.status : base.status, ...(file ? { file } : {}) };
      });

      const updated = await this.content.updateDraft(draft.id, { media, document_file: answer.document_file }, scope);
      return {
        draft: updated,
        carousel: {
          slides: slides.length,
          document_file: updated.document_file,
          previews: updated.media.filter(item => item.kind === 'slide' && item.file).length,
          ...(chosen.template ? { template: chosen.template } : {}),
        },
      };
    } finally {
      this.#running.delete(draft.id);
    }
  }
}

function assertOpen(draft) {
  if (draft.status === 'published') {
    throw new CarouselError('published', `Draft ${draft.id} is published; its carousel is not changed.`);
  }
}

const slidesOf = media => (Array.isArray(media) ? media : []).filter(item => item?.kind === 'slide');

/** What EAVexa rendered from: the slide texts, in order. */
const slideKey = media => JSON.stringify(slidesOf(media).map(item => item.description));
