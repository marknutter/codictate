/**
 * The Staging Anchor for an editable Staging Overlay, checked against its spec: once the
 * user types or moves the cursor the native box freezes all the speech it showed (committed
 * and the in-progress partial alike) and Bun sends only speech after it. The first N words
 * after the anchor (N = words in the frozen partial) are skipped, so Parakeet's revisions of
 * those words are ignored, until they commit and the anchor moves past them.
 * Pure functions only: no subprocess, filesystem or webview.
 */

import { describe, expect, test } from 'bun:test'
import {
  INITIAL_STAGING_ANCHOR,
  applyStagingAnchor,
  countWords,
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

function state(anchor: number, skipWords = 0, epoch = 1): StagingAnchorState {
  return { epoch, anchor, skipWords }
}

function chunk(
  text: string,
  committedText = '',
  transcriptionLanguageId = 'en'
): Update {
  return { text, committedText, transcriptionLanguageId }
}

// "Intro." is 6 characters long.
const INTRO = 'Intro.'

describe('INITIAL_STAGING_ANCHOR', () => {
  test('starts at epoch 0, anchor 0, no words to skip', () => {
    expect(INITIAL_STAGING_ANCHOR).toEqual({
      epoch: 0,
      anchor: 0,
      skipWords: 0,
    })
  })

  test('passes the full update through unchanged', () => {
    const u = update('Hello world. How are', 'Hello world.')
    const result = liveChunkForAnchor(INITIAL_STAGING_ANCHOR, u)
    expect(result.chunk).toEqual(u)
    expect(result.state).toEqual(INITIAL_STAGING_ANCHOR)
  })
})

describe('countWords', () => {
  test('empty and whitespace-only strings have no words', () => {
    expect(countWords('')).toBe(0)
    expect(countWords(' ')).toBe(0)
    expect(countWords('   \t\n ')).toBe(0)
  })

  test('counts maximal non-whitespace runs', () => {
    expect(countWords('a')).toBe(1)
    expect(countWords('hello wor')).toBe(2)
    expect(countWords('hello, world!')).toBe(2)
    expect(countWords(' a  b\tc\n')).toBe(3)
    expect(countWords('one.two three')).toBe(2)
  })
})

describe('applyStagingAnchor', () => {
  test('anchor with an empty frozen partial skips no words', () => {
    expect(
      applyStagingAnchor({ epoch: 3, rawCommittedEnd: 12, frozenPartial: '' })
    ).toEqual({ epoch: 3, anchor: 12, skipWords: 0 })
  })

  test('skipWords is the word count of the frozen partial', () => {
    expect(
      applyStagingAnchor({
        epoch: 4,
        rawCommittedEnd: 6,
        frozenPartial: 'hello wor',
      })
    ).toEqual({ epoch: 4, anchor: 6, skipWords: 2 })
    expect(
      applyStagingAnchor({
        epoch: 4,
        rawCommittedEnd: 6,
        frozenPartial: '  hello   wor  ',
      })
    ).toEqual({ epoch: 4, anchor: 6, skipWords: 2 })
    expect(
      applyStagingAnchor({ epoch: 4, rawCommittedEnd: 6, frozenPartial: '   ' })
        .skipWords
    ).toBe(0)
  })

  test('rawCommittedEnd 0 gives anchor 0', () => {
    expect(
      applyStagingAnchor({ epoch: 1, rawCommittedEnd: 0, frozenPartial: 'Hi' })
    ).toEqual({ epoch: 1, anchor: 0, skipWords: 1 })
  })

  test('negative rawCommittedEnd is clamped to 0', () => {
    expect(
      applyStagingAnchor({ epoch: 2, rawCommittedEnd: -5, frozenPartial: '' })
    ).toEqual({ epoch: 2, anchor: 0, skipWords: 0 })
  })

  test('epoch is taken from the input', () => {
    expect(
      applyStagingAnchor({ epoch: 99, rawCommittedEnd: 1, frozenPartial: '' })
        .epoch
    ).toBe(99)
  })
})

describe('liveChunkForAnchor - plain slicing (skipWords 0)', () => {
  test('anchor 0 gives the update unchanged', () => {
    const u = update('One. Two', 'One.', 'da')
    const result = liveChunkForAnchor(state(0), u)
    expect(result.chunk).toEqual(u)
    expect(result.state).toEqual(state(0))
  })

  test('anchor in the middle of committed text slices both fields', () => {
    const result = liveChunkForAnchor(
      state(4),
      update('One. Two. Three', 'One. Two.')
    )
    expect(result.chunk).toEqual(chunk(' Two. Three', ' Two.'))
    expect(result.state).toEqual(state(4))
  })

  test('anchor at the full committed length gives only the partial, leading space kept', () => {
    const result = liveChunkForAnchor(
      state(12),
      update('Hello world. How are', 'Hello world.')
    )
    expect(result.chunk).toEqual(chunk(' How are'))
    expect(result.state).toEqual(state(12))
  })

  test('anchor beyond committed length clamps to it, and the state records the clamp', () => {
    const result = liveChunkForAnchor(
      state(50, 0, 3),
      update('Hi. there', 'Hi.')
    )
    expect(result.chunk).toEqual(chunk(' there'))
    expect(result.state).toEqual(state(3, 0, 3))
  })

  test('nothing new after the anchor gives an empty chunk', () => {
    const result = liveChunkForAnchor(state(4), update('One.', 'One.'))
    expect(result.chunk).toEqual(chunk(''))
  })

  test('empty update gives an empty chunk', () => {
    expect(liveChunkForAnchor(state(0), update('', '')).chunk).toEqual(
      chunk('')
    )
    const anchored = liveChunkForAnchor(state(10), update('', ''))
    expect(anchored.chunk).toEqual(chunk(''))
    expect(anchored.state).toEqual(state(0))
  })

  test('frozenPartial "" behaves like plain slicing', () => {
    const s = applyStagingAnchor({
      epoch: 2,
      rawCommittedEnd: 6,
      frozenPartial: '',
    })
    const result = liveChunkForAnchor(s, update(`${INTRO} and more`, INTRO))
    expect(result.chunk).toEqual(chunk(' and more'))
    expect(result.state).toEqual({ epoch: 2, anchor: 6, skipWords: 0 })
  })
})

describe('liveChunkForAnchor - frozen partial still in progress', () => {
  const frozen = applyStagingAnchor({
    epoch: 5,
    rawCommittedEnd: INTRO.length,
    frozenPartial: 'hello wor',
  })

  test('the frozen words are skipped and only later speech is sent', () => {
    const result = liveChunkForAnchor(
      frozen,
      update(`${INTRO} hello world and more`, INTRO)
    )
    expect(result.chunk).toEqual(chunk('and more'))
    expect(result.state).toEqual(frozen)
  })

  test('revisions of the frozen words are ignored', () => {
    const result = liveChunkForAnchor(
      frozen,
      update(`${INTRO} Hello, world again`, INTRO)
    )
    expect(result.chunk).toEqual(chunk('again'))
    expect(result.state).toEqual(frozen)
  })

  test('extra whitespace after the skipped words is dropped too', () => {
    const result = liveChunkForAnchor(
      frozen,
      update(`${INTRO} hello world   and`, INTRO)
    )
    expect(result.chunk.text).toBe('and')
  })

  test('fewer words than skipWords gives an empty chunk', () => {
    for (const text of [`${INTRO} hello wor`, `${INTRO} hello`, INTRO]) {
      const result = liveChunkForAnchor(frozen, update(text, INTRO))
      expect(result.chunk).toEqual(chunk(''))
      expect(result.state).toEqual(frozen)
    }
  })

  test('exactly skipWords words gives an empty chunk', () => {
    const result = liveChunkForAnchor(
      frozen,
      update(`${INTRO} hello world`, INTRO)
    )
    expect(result.chunk).toEqual(chunk(''))
    expect(result.state).toEqual(frozen)
  })

  test('committed text with fewer words than skipWords after the anchor keeps skipping', () => {
    const s = state(6, 3, 5)
    const result = liveChunkForAnchor(
      s,
      update(`${INTRO} one two. three four`, `${INTRO} one two.`)
    )
    expect(result.chunk).toEqual(chunk('four'))
    expect(result.state).toEqual(s)
  })

  test('skip preserves transcriptionLanguageId', () => {
    const result = liveChunkForAnchor(
      state(3, 1),
      update('Hej du der', 'Hej', 'da')
    )
    expect(result.chunk).toEqual(chunk('der', '', 'da'))
  })
})

describe('liveChunkForAnchor - frozen segment commits', () => {
  const frozen = applyStagingAnchor({
    epoch: 5,
    rawCommittedEnd: INTRO.length,
    frozenPartial: 'hello wor',
  })
  // "Intro. hello world " is 19 characters long.
  const AFTER_FROZEN = 19

  test('anchor moves past the frozen words and the following space', () => {
    const committed = `${INTRO} hello world and more.`
    const result = liveChunkForAnchor(
      frozen,
      update(`${committed} Next`, committed)
    )
    expect(result.state).toEqual({
      epoch: 5,
      anchor: AFTER_FROZEN,
      skipWords: 0,
    })
    expect(result.chunk).toEqual(chunk('and more. Next', 'and more.'))
  })

  test('later updates stream normally from the moved anchor', () => {
    const committed = `${INTRO} hello world and more.`
    const first = liveChunkForAnchor(
      frozen,
      update(`${committed} Next`, committed)
    )
    const second = liveChunkForAnchor(
      first.state,
      update(`${committed} Next one`, committed)
    )
    expect(second.chunk).toEqual(chunk('and more. Next one', 'and more.'))
    expect(second.state).toEqual(first.state)

    const committed2 = `${committed} Next one.`
    const third = liveChunkForAnchor(
      second.state,
      update(`${committed2} Ok`, committed2)
    )
    expect(third.chunk).toEqual(
      chunk('and more. Next one. Ok', 'and more. Next one.')
    )
    expect(third.state).toEqual(first.state)
  })

  test('commit ending exactly at the frozen words leaves an empty chunk', () => {
    const committed = `${INTRO} hello world.`
    const result = liveChunkForAnchor(frozen, update(committed, committed))
    // Past "world." with no whitespace after it: 6 + " hello world.".length = 19.
    expect(result.state).toEqual({ epoch: 5, anchor: 19, skipWords: 0 })
    expect(result.chunk).toEqual(chunk(''))
  })

  test('no whitespace after the last frozen word in committed text: anchor stops at the word', () => {
    const committed = `${INTRO} hello world`
    const result = liveChunkForAnchor(
      frozen,
      update(`${committed} and`, committed)
    )
    // 6 + " hello world".length = 18; the partial keeps its leading space.
    expect(result.state).toEqual({ epoch: 5, anchor: 18, skipWords: 0 })
    expect(result.chunk).toEqual(chunk(' and'))
  })

  test('frozen before anything committed (anchor 0)', () => {
    const s = applyStagingAnchor({
      epoch: 2,
      rawCommittedEnd: 0,
      frozenPartial: 'Hello wor',
    })
    const waiting = liveChunkForAnchor(s, update('Hello world', ''))
    expect(waiting.chunk).toEqual(chunk(''))
    expect(waiting.state).toEqual(s)

    const committed = liveChunkForAnchor(
      s,
      update('Hello world. Ne', 'Hello world.')
    )
    expect(committed.state).toEqual({ epoch: 2, anchor: 12, skipWords: 0 })
    expect(committed.chunk).toEqual(chunk(' Ne'))
  })
})

describe('liveChunkForAnchor - multiple anchors in sequence', () => {
  test('a second anchor after the first one resolved', () => {
    const first = applyStagingAnchor({
      epoch: 1,
      rawCommittedEnd: INTRO.length,
      frozenPartial: 'hello wor',
    })
    const c1 = `${INTRO} hello world and more.`
    const r1 = liveChunkForAnchor(first, update(`${c1} Next`, c1))
    expect(r1.state).toEqual({ epoch: 1, anchor: 19, skipWords: 0 })
    expect(r1.chunk).toEqual(chunk('and more. Next', 'and more.'))

    // The user edits again with everything up to c1 committed and "Next" in grey.
    const second = applyStagingAnchor({
      epoch: 2,
      rawCommittedEnd: c1.length,
      frozenPartial: 'Next',
    })
    expect(second).toEqual({ epoch: 2, anchor: 28, skipWords: 1 })

    const r2 = liveChunkForAnchor(second, update(`${c1} Next one two`, c1))
    expect(r2.chunk).toEqual(chunk('one two'))
    expect(r2.state).toEqual(second)

    const c2 = `${c1} Next one.`
    const r3 = liveChunkForAnchor(r2.state, update(`${c2} Three`, c2))
    // Past " Next " -> 28 + 6 = 34.
    expect(r3.state).toEqual({ epoch: 2, anchor: 34, skipWords: 0 })
    expect(r3.chunk).toEqual(chunk('one. Three', 'one.'))

    const r4 = liveChunkForAnchor(r3.state, update(`${c2} Three four`, c2))
    expect(r4.chunk).toEqual(chunk('one. Three four', 'one.'))
    expect(r4.state).toEqual(r3.state)
  })

  test('a second anchor while the first frozen partial is still skipping replaces it', () => {
    const first = state(6, 2, 1)
    const r1 = liveChunkForAnchor(
      first,
      update(`${INTRO} hello world and`, INTRO)
    )
    expect(r1.chunk).toEqual(chunk('and'))

    const second = applyStagingAnchor({
      epoch: 2,
      rawCommittedEnd: INTRO.length,
      frozenPartial: 'hello world and',
    })
    const r2 = liveChunkForAnchor(
      second,
      update(`${INTRO} hello world and more`, INTRO)
    )
    expect(r2.chunk).toEqual(chunk('more'))
    expect(r2.state).toEqual({ epoch: 2, anchor: 6, skipWords: 3 })
  })
})

describe('liveChunkForAnchor - invariants and purity', () => {
  const states = [
    state(0),
    state(4),
    state(100),
    state(0, 1),
    state(4, 1),
    state(4, 2),
    state(6, 2),
    state(6, 5),
  ]
  const updates = [
    update('One. Two', 'One.'),
    update('One. Two. Three', 'One. Two.'),
    update('One. Two.', 'One. Two.'),
    update('', ''),
    update('abc def', ''),
    update(`${INTRO} hello world and more`, INTRO),
    update(
      `${INTRO} hello world and more. Next`,
      `${INTRO} hello world and more.`
    ),
  ]

  test('chunk.text always starts with chunk.committedText', () => {
    for (const s of states) {
      for (const u of updates) {
        const { chunk: c } = liveChunkForAnchor(s, u)
        expect(c.text.startsWith(c.committedText)).toBe(true)
      }
    }
  })

  test('transcriptionLanguageId is always preserved', () => {
    for (const s of states) {
      for (const u of updates) {
        const u2 = { ...u, transcriptionLanguageId: 'da' }
        expect(liveChunkForAnchor(s, u2).chunk.transcriptionLanguageId).toBe(
          'da'
        )
      }
    }
  })

  test('epoch is never changed', () => {
    for (const s of states) {
      for (const u of updates) {
        const withEpoch = { ...s, epoch: 7 }
        expect(liveChunkForAnchor(withEpoch, u).state.epoch).toBe(7)
      }
    }
  })

  test('does not mutate its inputs', () => {
    for (const s of states) {
      for (const u of updates) {
        const sCopy = { ...s }
        const uCopy = { ...u }
        liveChunkForAnchor(s, u)
        expect(s).toEqual(sCopy)
        expect(u).toEqual(uCopy)
      }
    }
  })

  test('applyStagingAnchor does not mutate its input', () => {
    const input = { epoch: 3, rawCommittedEnd: -2, frozenPartial: 'a b' }
    const copy = { ...input }
    applyStagingAnchor(input)
    expect(input).toEqual(copy)
  })

  test('does not mutate INITIAL_STAGING_ANCHOR', () => {
    liveChunkForAnchor(INITIAL_STAGING_ANCHOR, update('a b', 'a'))
    liveChunkForAnchor(INITIAL_STAGING_ANCHOR, update('', ''))
    expect(INITIAL_STAGING_ANCHOR).toEqual({
      epoch: 0,
      anchor: 0,
      skipWords: 0,
    })
  })
})
