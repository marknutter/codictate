/**
 * The Staging Anchor for an editable Staging Overlay, checked against its spec: once the
 * user types or moves the cursor the native box freezes the committed speech it showed and
 * Bun sends only speech after that anchor; editing an in-progress segment skips the rest of
 * that segment until it commits. Pure functions only: no subprocess, filesystem or webview.
 */

import { describe, expect, test } from 'bun:test'
import {
  INITIAL_STAGING_ANCHOR,
  applyStagingAnchor,
  liveChunkForAnchor,
  type StagingAnchorState,
} from './staging-anchor'

interface Update {
  text: string
  committedText: string
  transcriptionLanguageId: string
}

function update(
  text: string,
  committedText = '',
  transcriptionLanguageId = 'en'
): Update {
  return { text, committedText, transcriptionLanguageId }
}

function state(
  anchor: number,
  skipUntilCommittedPast: number | null = null,
  epoch = 1
): StagingAnchorState {
  return { epoch, anchor, skipUntilCommittedPast }
}

describe('INITIAL_STAGING_ANCHOR', () => {
  test('starts at epoch 0, anchor 0, no skip', () => {
    expect(INITIAL_STAGING_ANCHOR).toEqual({
      epoch: 0,
      anchor: 0,
      skipUntilCommittedPast: null,
    })
  })

  test('passes the full update through unchanged', () => {
    const u = update('Hello world. How are', 'Hello world.')
    const result = liveChunkForAnchor(INITIAL_STAGING_ANCHOR, u)
    expect(result.chunk).toEqual(u)
    expect(result.state).toEqual(INITIAL_STAGING_ANCHOR)
  })
})

describe('applyStagingAnchor', () => {
  test('anchor without a frozen partial has no skip', () => {
    expect(
      applyStagingAnchor({ epoch: 3, rawCommittedEnd: 12, frozePartial: false })
    ).toEqual({ epoch: 3, anchor: 12, skipUntilCommittedPast: null })
  })

  test('anchor with a frozen partial skips until committed text passes it', () => {
    expect(
      applyStagingAnchor({ epoch: 4, rawCommittedEnd: 12, frozePartial: true })
    ).toEqual({ epoch: 4, anchor: 12, skipUntilCommittedPast: 12 })
  })

  test('rawCommittedEnd 0 gives anchor 0', () => {
    expect(
      applyStagingAnchor({ epoch: 1, rawCommittedEnd: 0, frozePartial: false })
    ).toEqual({ epoch: 1, anchor: 0, skipUntilCommittedPast: null })
    expect(
      applyStagingAnchor({ epoch: 1, rawCommittedEnd: 0, frozePartial: true })
    ).toEqual({ epoch: 1, anchor: 0, skipUntilCommittedPast: 0 })
  })

  test('negative rawCommittedEnd is clamped to 0', () => {
    expect(
      applyStagingAnchor({ epoch: 2, rawCommittedEnd: -5, frozePartial: false })
    ).toEqual({ epoch: 2, anchor: 0, skipUntilCommittedPast: null })
    expect(
      applyStagingAnchor({ epoch: 2, rawCommittedEnd: -5, frozePartial: true })
    ).toEqual({ epoch: 2, anchor: 0, skipUntilCommittedPast: 0 })
  })

  test('epoch is taken from the input', () => {
    expect(
      applyStagingAnchor({ epoch: 99, rawCommittedEnd: 1, frozePartial: false })
        .epoch
    ).toBe(99)
  })
})

describe('liveChunkForAnchor - normal case', () => {
  test('anchor 0 gives the update unchanged', () => {
    const u = update('One. Two', 'One.', 'da')
    const result = liveChunkForAnchor(state(0), u)
    expect(result.chunk).toEqual(u)
    expect(result.state).toEqual(state(0))
  })

  test('anchor at the full committed length gives only the partial', () => {
    const u = update('Hello world. How are', 'Hello world.')
    const result = liveChunkForAnchor(state(12), u)
    expect(result.chunk).toEqual({
      text: ' How are',
      committedText: '',
      transcriptionLanguageId: 'en',
    })
    expect(result.state).toEqual(state(12))
  })

  test('partial keeps its leading space', () => {
    const result = liveChunkForAnchor(state(3), update('Hi. there', 'Hi.'))
    expect(result.chunk.text).toBe(' there')
    expect(result.chunk.text.startsWith(' ')).toBe(true)
  })

  test('anchor in the middle of committed text slices both fields', () => {
    const u = update('One. Two. Three', 'One. Two.')
    const result = liveChunkForAnchor(state(4), u)
    expect(result.chunk).toEqual({
      text: ' Two. Three',
      committedText: ' Two.',
      transcriptionLanguageId: 'en',
    })
  })

  test('multi-segment: speech committed after the anchor is included', () => {
    // The box anchored after "One." (length 4); two more segments committed since.
    const u = update('One. Two. Three. Fou', 'One. Two. Three.')
    const result = liveChunkForAnchor(state(4), u)
    expect(result.chunk.committedText).toBe(' Two. Three.')
    expect(result.chunk.text).toBe(' Two. Three. Fou')
    expect(result.state).toEqual(state(4))
  })

  test('anchor beyond committed length clamps to the committed length', () => {
    const u = update('Hi. the', 'Hi.')
    const result = liveChunkForAnchor(state(50), u)
    expect(result.chunk).toEqual({
      text: ' the',
      committedText: '',
      transcriptionLanguageId: 'en',
    })
    expect(result.state).toEqual(state(50))
  })

  test('anchor beyond committed length does not slice into the partial', () => {
    // committedText is 3 chars, text is longer; anchor 6 must still slice at 3.
    const result = liveChunkForAnchor(state(6), update('Hi. there', 'Hi.'))
    expect(result.chunk.text).toBe(' there')
  })

  test('empty update gives empty chunk', () => {
    const result = liveChunkForAnchor(state(0), update('', ''))
    expect(result.chunk).toEqual({
      text: '',
      committedText: '',
      transcriptionLanguageId: 'en',
    })
    const anchored = liveChunkForAnchor(state(10), update('', ''))
    expect(anchored.chunk.text).toBe('')
    expect(anchored.chunk.committedText).toBe('')
  })

  test('nothing new after the anchor gives empty chunk', () => {
    const result = liveChunkForAnchor(state(4), update('One.', 'One.'))
    expect(result.chunk.text).toBe('')
    expect(result.chunk.committedText).toBe('')
  })

  test('transcriptionLanguageId is preserved', () => {
    const result = liveChunkForAnchor(state(2), update('ab cd', 'ab', 'da'))
    expect(result.chunk.transcriptionLanguageId).toBe('da')
  })

  test('chunk.text always starts with chunk.committedText', () => {
    const cases: Array<[number, Update]> = [
      [0, update('One. Two', 'One.')],
      [2, update('One. Two', 'One.')],
      [4, update('One. Two', 'One.')],
      [100, update('One. Two', 'One.')],
      [0, update('', '')],
      [5, update('abc', '')],
      [3, update('One. Two. Three', 'One. Two.')],
    ]
    for (const [anchor, u] of cases) {
      const { chunk } = liveChunkForAnchor(state(anchor), u)
      expect(chunk.text.startsWith(chunk.committedText)).toBe(true)
    }
  })
})

describe('liveChunkForAnchor - skip case', () => {
  test('while committed length equals the skip point, chunk is empty and state unchanged', () => {
    const s = state(12, 12)
    const result = liveChunkForAnchor(
      s,
      update('Hello world. How are you', 'Hello world.')
    )
    expect(result.chunk).toEqual({
      text: '',
      committedText: '',
      transcriptionLanguageId: 'en',
    })
    expect(result.state).toEqual(s)
  })

  test('committed length below the skip point also yields an empty chunk', () => {
    const s = state(12, 12)
    const result = liveChunkForAnchor(s, update('Hello wor', ''))
    expect(result.chunk.text).toBe('')
    expect(result.chunk.committedText).toBe('')
    expect(result.state).toEqual(s)
  })

  test('skip preserves transcriptionLanguageId', () => {
    const result = liveChunkForAnchor(
      state(3, 3),
      update('Hej du', 'Hej', 'da')
    )
    expect(result.chunk.transcriptionLanguageId).toBe('da')
  })

  test('once the segment commits, it is skipped entirely and the anchor moves', () => {
    const s = state(12, 12, 7)
    // "Hello world." (12) then " How are you?" committed -> 25; new partial " Fine".
    const u = update(
      'Hello world. How are you? Fine',
      'Hello world. How are you?'
    )
    const result = liveChunkForAnchor(s, u)
    expect(result.state).toEqual({
      epoch: 7,
      anchor: 25,
      skipUntilCommittedPast: null,
    })
    expect(result.chunk).toEqual({
      text: ' Fine',
      committedText: '',
      transcriptionLanguageId: 'en',
    })
  })

  test('commit with no new partial yields an empty chunk after the transition', () => {
    const result = liveChunkForAnchor(
      state(4, 4),
      update('One. Two.', 'One. Two.')
    )
    expect(result.state).toEqual(state(9, null))
    expect(result.chunk.text).toBe('')
    expect(result.chunk.committedText).toBe('')
  })

  test('skip from anchor 0 (partial frozen before anything committed)', () => {
    const s = applyStagingAnchor({
      epoch: 2,
      rawCommittedEnd: 0,
      frozePartial: true,
    })
    const waiting = liveChunkForAnchor(s, update('Hello wor', ''))
    expect(waiting.chunk.text).toBe('')
    expect(waiting.state).toEqual(s)

    const committed = liveChunkForAnchor(
      s,
      update('Hello world. Ne', 'Hello world.')
    )
    expect(committed.state).toEqual({
      epoch: 2,
      anchor: 12,
      skipUntilCommittedPast: null,
    })
    expect(committed.chunk.text).toBe(' Ne')
    expect(committed.chunk.committedText).toBe('')
  })

  test('after the transition, later updates stream normally from the new anchor', () => {
    const first = liveChunkForAnchor(
      state(4, 4),
      update('One. Two. Th', 'One. Two.')
    )
    expect(first.state.anchor).toBe(9)
    const second = liveChunkForAnchor(
      first.state,
      update('One. Two. Three. Fo', 'One. Two. Three.')
    )
    expect(second.state).toEqual(first.state)
    expect(second.chunk).toEqual({
      text: ' Three. Fo',
      committedText: ' Three.',
      transcriptionLanguageId: 'en',
    })
  })
})

describe('liveChunkForAnchor - purity', () => {
  test('epoch is never changed', () => {
    for (const s of [state(0, null, 5), state(4, 4, 5), state(4, null, 5)]) {
      for (const u of [
        update('One.', 'One.'),
        update('One. Two', 'One.'),
        update('One. Two.', 'One. Two.'),
      ]) {
        expect(liveChunkForAnchor(s, u).state.epoch).toBe(5)
      }
    }
  })

  test('does not mutate its inputs', () => {
    const s = state(4, 4, 3)
    const u = update('One. Two. Th', 'One. Two.')
    const sCopy = { ...s }
    const uCopy = { ...u }
    liveChunkForAnchor(s, u)
    expect(s).toEqual(sCopy)
    expect(u).toEqual(uCopy)

    const n = state(2)
    const nCopy = { ...n }
    const u2 = update('ab cd', 'ab')
    const u2Copy = { ...u2 }
    liveChunkForAnchor(n, u2)
    expect(n).toEqual(nCopy)
    expect(u2).toEqual(u2Copy)
  })

  test('does not mutate INITIAL_STAGING_ANCHOR', () => {
    liveChunkForAnchor(INITIAL_STAGING_ANCHOR, update('a b', 'a'))
    expect(INITIAL_STAGING_ANCHOR).toEqual({
      epoch: 0,
      anchor: 0,
      skipUntilCommittedPast: null,
    })
  })
})
