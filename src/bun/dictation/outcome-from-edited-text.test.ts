/**
 * `outcomeFromEditedText`: the Dictation Outcome for a Live Transcription whose staged text
 * the user edited in the Staging Overlay. What the user typed is final, so no rewrite runs:
 * only the surrounding whitespace is trimmed. Pure: no subprocess, filesystem or webview.
 */

import { describe, expect, test } from 'bun:test'
import type { RunnableDictationPlan } from '../../shared/dictation-plan'
import { outcomeFromEditedText } from './run-dictation'

function plan(
  overrides: Partial<RunnableDictationPlan> = {}
): RunnableDictationPlan {
  return {
    status: 'runnable',
    mode: 'live',
    speechModelId: 'parakeet-tdt-0.6b-v3',
    engineId: 'whisperkit',
    crispasrBackend: null,
    transcriptionLanguageId: 'en',
    languageCode: 'en',
    translateToEnglish: false,
    ...overrides,
  }
}

describe('outcomeFromEditedText', () => {
  test('happy path: returns an ok outcome with raw === output', () => {
    expect(
      outcomeFromEditedText({
        plan: plan(),
        text: 'Hello there.',
        durationMs: 4200,
      })
    ).toEqual({
      status: 'ok',
      raw: 'Hello there.',
      output: 'Hello there.',
      formattingUsed: false,
      engineId: 'parakeet-tdt-0.6b-v3',
      languageId: 'en',
      durationMs: 4200,
    })
  })

  test('engineId is the plan speechModelId, languageId is the plan transcriptionLanguageId', () => {
    const result = outcomeFromEditedText({
      plan: plan({
        speechModelId: 'some-model-id',
        engineId: 'whisper_cpp',
        transcriptionLanguageId: 'da',
        languageCode: 'da',
      }),
      text: 'Hej',
      durationMs: 1,
    })
    expect(result.engineId).toBe('some-model-id')
    expect(result.languageId).toBe('da')
  })

  test('durationMs is passed through, including 0', () => {
    expect(
      outcomeFromEditedText({ plan: plan(), text: 'x', durationMs: 0 })
        .durationMs
    ).toBe(0)
    expect(
      outcomeFromEditedText({ plan: plan(), text: 'x', durationMs: 123456 })
        .durationMs
    ).toBe(123456)
  })

  test('surrounding whitespace (spaces, tabs, newlines) is trimmed', () => {
    const result = outcomeFromEditedText({
      plan: plan(),
      text: '  \n\t Hello there. \n ',
      durationMs: 10,
    })
    expect(result.raw).toBe('Hello there.')
    expect(result.output).toBe('Hello there.')
  })

  test('empty text yields empty raw and output', () => {
    const result = outcomeFromEditedText({
      plan: plan(),
      text: '',
      durationMs: 10,
    })
    expect(result.status).toBe('ok')
    expect(result.raw).toBe('')
    expect(result.output).toBe('')
    expect(result.formattingUsed).toBe(false)
  })

  test('whitespace-only text yields empty raw and output', () => {
    const result = outcomeFromEditedText({
      plan: plan(),
      text: '  \n\t  \n',
      durationMs: 10,
    })
    expect(result.raw).toBe('')
    expect(result.output).toBe('')
  })

  test('a Scratch Command phrase is kept verbatim', () => {
    const text = 'Send it today scratch that tomorrow'
    const result = outcomeFromEditedText({ plan: plan(), text, durationMs: 10 })
    expect(result.raw).toBe(text)
    expect(result.output).toBe(text)
  })

  test('text that is only a Scratch Command is kept', () => {
    const result = outcomeFromEditedText({
      plan: plan(),
      text: 'scratch that',
      durationMs: 10,
    })
    expect(result.output).toBe('scratch that')
  })

  test('brand-name mishearings are not corrected', () => {
    const text = 'I use cloud code and get hub every day'
    const result = outcomeFromEditedText({ plan: plan(), text, durationMs: 10 })
    expect(result.raw).toBe(text)
    expect(result.output).toBe(text)
  })

  test('internal whitespace and newlines are kept exactly', () => {
    const text = 'Line one.\n\nLine   two,\twith tab.\n  Indented line.'
    const result = outcomeFromEditedText({ plan: plan(), text, durationMs: 10 })
    expect(result.raw).toBe(text)
    expect(result.output).toBe(text)
  })

  test('internal whitespace kept while surrounding whitespace trimmed', () => {
    const result = outcomeFromEditedText({
      plan: plan(),
      text: '\n  a  b\n\nc  \n',
      durationMs: 10,
    })
    expect(result.output).toBe('a  b\n\nc')
  })

  test('formattingUsed is always false', () => {
    for (const text of ['', 'hello', 'Dear John, new paragraph, thanks']) {
      expect(
        outcomeFromEditedText({ plan: plan(), text, durationMs: 1 })
          .formattingUsed
      ).toBe(false)
    }
  })

  test('does not mutate the plan', () => {
    const p = plan()
    const copy = { ...p }
    outcomeFromEditedText({ plan: p, text: ' hi ', durationMs: 1 })
    expect(p).toEqual(copy)
  })
})
