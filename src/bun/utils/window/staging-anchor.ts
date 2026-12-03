/**
 * Which part of a running Live Transcription is still "live" in the editable Staging
 * Overlay (macOS).
 *
 * Pure: no Bun, no process. The overlay's text box holds the user's own text plus one live
 * range that Bun keeps rewriting with the speech it is still receiving. When the user types
 * or moves the cursor, the native helper freezes the committed speech it is showing, pulls
 * the segment in progress out, starts a new empty live range at the cursor, and reports an
 * anchor. From then on Bun only sends the speech after that anchor, so speech the box has
 * already frozen is never sent again and new speech lands at the cursor.
 */

import type { LiveTranscriptUpdate } from './staging-overlay-text'

export interface StagingAnchorState {
  /** Matches the helper's epoch; a chunk for an older epoch is dropped by the helper. */
  epoch: number
  /** Offset into the raw committed transcript where the live chunk starts. */
  anchor: number
  /**
   * Set when the user edited speech that was still in progress, which froze that segment as
   * shown. The rest of that segment is skipped: Parakeet will keep revising it, and the box
   * already holds the user's version. Live text resumes with the next committed segment.
   */
  skipUntilCommittedPast: number | null
}

export const INITIAL_STAGING_ANCHOR: StagingAnchorState = {
  epoch: 0,
  anchor: 0,
  skipUntilCommittedPast: null,
}

export interface StagingAnchorEventInput {
  epoch: number
  /** The raw committed length of the last chunk the helper showed. */
  rawCommittedEnd: number
  /** The user edited the segment in progress, so it froze as shown. */
  frozePartial: boolean
}

export function applyStagingAnchor(
  event: StagingAnchorEventInput
): StagingAnchorState {
  const anchor = Math.max(0, event.rawCommittedEnd)
  return {
    epoch: event.epoch,
    anchor,
    skipUntilCommittedPast: event.frozePartial ? anchor : null,
  }
}

/**
 * The part of `update` that belongs in the live range for `state`, and the state to keep
 * for the next update. `text` always starts with `committedText` (see
 * `LiveTranscriptSnapshot`), so slicing both at the anchor keeps that true for the chunk.
 */
export function liveChunkForAnchor(
  state: StagingAnchorState,
  update: LiveTranscriptUpdate
): { state: StagingAnchorState; chunk: LiveTranscriptUpdate } {
  let next = state
  if (next.skipUntilCommittedPast !== null) {
    if (update.committedText.length > next.skipUntilCommittedPast) {
      next = {
        ...next,
        anchor: update.committedText.length,
        skipUntilCommittedPast: null,
      }
    } else {
      return { state: next, chunk: { ...update, text: '', committedText: '' } }
    }
  }
  const anchor = Math.min(next.anchor, update.committedText.length)
  return {
    state: next,
    chunk: {
      ...update,
      text: update.text.slice(anchor),
      committedText: update.committedText.slice(anchor),
    },
  }
}
