/**
 * Which part of a running Live Transcription is still "live" in the editable Staging
 * Overlay (macOS).
 *
 * Pure: no Bun, no process. The overlay's text box holds the user's own text plus one live
 * range that Bun keeps rewriting with the speech it is still receiving. When the user types
 * or moves the cursor, the native helper freezes everything it shows in place - committed
 * speech and the grey segment in progress alike - starts a new empty live range at the
 * cursor, and reports an anchor with the grey text it froze. From then on Bun sends only the
 * speech that comes after what was frozen, so new words land at the cursor and nothing
 * already shown moves.
 *
 * The frozen grey text is a prefix of a segment Parakeet is still transcribing. Parakeet keeps
 * revising and extending that segment, so the first `skipWords` words of whatever follows the
 * anchor are the frozen ones and are skipped; later revisions to them are ignored, because
 * the user already has (and may have edited) that text.
 */

import type { LiveTranscriptUpdate } from './staging-overlay-text'

export interface StagingAnchorState {
  /** Matches the helper's epoch; a chunk for an older epoch is dropped by the helper. */
  epoch: number
  /** Offset into the raw committed transcript where the live chunk starts. */
  anchor: number
  /** Words after `anchor` that the box already froze, skipped from every chunk. */
  skipWords: number
}

export const INITIAL_STAGING_ANCHOR: StagingAnchorState = {
  epoch: 0,
  anchor: 0,
  skipWords: 0,
}

export interface StagingAnchorEventInput {
  epoch: number
  /** The raw committed length of the last chunk the helper showed. */
  rawCommittedEnd: number
  /** The grey (not yet committed) text the helper froze, as it was shown. */
  frozenPartial: string
}

const WORD = /\S+/g

export function countWords(text: string): number {
  return text.match(WORD)?.length ?? 0
}

/** Offset just past the `n`-th word of `text` and the whitespace after it. */
function offsetAfterWords(text: string, n: number): number {
  if (n <= 0) return 0
  WORD.lastIndex = 0
  let seen = 0
  let match: RegExpExecArray | null
  while ((match = WORD.exec(text)) !== null) {
    seen++
    if (seen === n) {
      let end = match.index + match[0].length
      while (end < text.length && /\s/.test(text[end])) end++
      WORD.lastIndex = 0
      return end
    }
  }
  WORD.lastIndex = 0
  return text.length
}

export function applyStagingAnchor(
  event: StagingAnchorEventInput
): StagingAnchorState {
  return {
    epoch: event.epoch,
    anchor: Math.max(0, event.rawCommittedEnd),
    skipWords: countWords(event.frozenPartial),
  }
}

/**
 * The part of `update` that belongs in the live range for `state`, and the state to keep
 * for the next update. `text` always starts with `committedText` (see
 * `LiveTranscriptSnapshot`), and the chunk keeps that true.
 *
 * Once the committed text after the anchor holds at least `skipWords` words, the frozen
 * segment is final: the anchor moves past those words and `skipWords` drops to zero, so
 * later chunks are plain slices again.
 */
export function liveChunkForAnchor(
  state: StagingAnchorState,
  update: LiveTranscriptUpdate
): { state: StagingAnchorState; chunk: LiveTranscriptUpdate } {
  const anchor = Math.min(state.anchor, update.committedText.length)
  const tailCommitted = update.committedText.slice(anchor)
  const tailWhole = update.text.slice(anchor)

  if (state.skipWords > 0 && countWords(tailCommitted) >= state.skipWords) {
    const next: StagingAnchorState = {
      ...state,
      anchor: anchor + offsetAfterWords(tailCommitted, state.skipWords),
      skipWords: 0,
    }
    return liveChunkForAnchor(next, update)
  }

  if (state.skipWords === 0) {
    return {
      state: { ...state, anchor },
      chunk: { ...update, text: tailWhole, committedText: tailCommitted },
    }
  }

  // Still inside the frozen segment: none of the committed tail is new, and the frozen
  // words are dropped from the front of the rest.
  return {
    state,
    chunk: {
      ...update,
      text: tailWhole.slice(offsetAfterWords(tailWhole, state.skipWords)),
      committedText: '',
    },
  }
}
