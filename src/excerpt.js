/**
 * Post excerpts: written by the author, or generated from the start of the
 * body when they don't supply one. Nothing records which kind a stored one
 * is, so an update works it out by regenerating from the *old* body and
 * comparing — a generated excerpt keeps following the body, and one the
 * author wrote is never replaced unless they send a new one.
 */

import { excerptFrom } from '../assets/js/markdown.js';

const EXCERPT_LENGTH = 190;

export function generateExcerpt(bodyMd) {
  return excerptFrom(bodyMd, EXCERPT_LENGTH);
}

function isGenerated(post) {
  if (!post.excerpt) return true;
  return post.excerpt === generateExcerpt(post.body_md) ||
    // Excerpts generated before shortcodes were left out of them (#82).
    post.excerpt === excerptFrom(post.body_md, EXCERPT_LENGTH, { keepShortcodes: true });
}

/**
 * The excerpt `post` should have once its body is `bodyMd`. `sent` is the
 * request's own excerpt: undefined if it didn't include one, and empty to
 * ask for a generated one.
 */
export function excerptForUpdate(post, bodyMd, sent) {
  if (sent !== undefined) return (sent || '').trim() || generateExcerpt(bodyMd);
  return isGenerated(post) ? generateExcerpt(bodyMd) : post.excerpt;
}
