/**
 * The Dictation pipeline: a runnable Dictation Plan and either a captured WAV or a staged
 * transcript in, a **Dictation Outcome** out.
 *
 * It does not paste. A transcript could not be obtained from Codictate without pasting it
 * into whatever app had focus, which is what made history, stats and the clipboard the mic
 * module's problem and left the benchmark unable to reuse any of this. Paste, history, stats
 * and the four failure surfaces belong to `setup-recording.ts`, which already owns every
 * other post-Dictation surface. See docs/adr/0006-dictation-returns-an-outcome.md.
 *
 * Nothing here is decided. The Speech Model, the Speech Engine, the crispasr backend, the
 * Transcription Language and the translate flag were all resolved once when the plan was
 * built (ADR-0005), and the audio is a parameter rather than the process-global
 * `RECORDING_PATH`. What is left is the order of the rewrites: the Scratch Command, the
 * shipped brand table, the user Dictionary, Self-correction Cleanup when the user turned it on,
 * then the Formatting Mode.
 *
 * Two entries, one pipeline. `runDictation` is a Batch Dictation: it asks the Speech Engine
 * for a transcript and hands it on. `outcomeFromTranscript` is everything after the engine, and
 * Live Transcription enters there with the text it staged while the user spoke - the Parakeet
 * Native Helper already transcribed it, so asking an engine again would discard what the user
 * watched appear. Both reach the Dictionary and the Formatting Mode through the same code.
 * See docs/adr/0008-live-transcription-stages-in-an-overlay.md.
 */

import type { RunnableDictationPlan } from '../../shared/dictation-plan'
import {
  applyScratchCommand,
  scratchCommandAppliesToLanguage,
} from '../../shared/scratch-command'
import type {
  DictionaryEntry,
  FormattingRuntimeSettings,
} from '../../shared/types'
import { applyDictionary } from '../utils/dictionary/apply-dictionary'
import { applyFormatting } from '../utils/formatting/apply-formatting'
import { applySelfCorrectionCleanup } from './self-correction-cleanup'
import { buildFormatterRequest } from '../utils/formatting/resolve-formatting-request'
import { runTranscription } from '../utils/whisper/engines/run-transcription'
import { engineProcessTimeoutMs } from '../utils/whisper/engines/process-supervisor'
import {
  transcriptionRequestFromPlan,
  type FailedTranscription,
} from '../utils/whisper/engines/transcription'
import { modelManager } from '../utils/whisper/model-manager'
import { fixBrandMishearings } from './brand-mishearings'

/** What every Dictation brings to the pipeline, whichever entry it takes. */
interface DictationPipelineRequest {
  /** Decided once, before the recorder was spawned. Nothing below re-derives any of it. */
  plan: RunnableDictationPlan
  /**
   * How long the capture was: measured from the WAV by the audio module for a Batch
   * Dictation, and from spawn to stop for a Live Transcription.
   */
  durationMs: number
  formattingSettings: FormattingRuntimeSettings
  dictionaryEntries: DictionaryEntry[]
  /**
   * Which Dictionary entries fired, reported as they fire rather than in the Outcome: the
   * next Dictation promotes them, and only this pass knows which ones matched.
   */
  onAppliedEntries?: (entries: DictionaryEntry[]) => void
}

export interface DictationRunRequest extends DictationPipelineRequest {
  /** The WAV the recorder wrote. */
  audioPath: string
}

export interface TranscriptOutcomeRequest extends DictationPipelineRequest {
  /**
   * What the Speech Engine said, before any app rewrite: a Batch Dictation's engine result,
   * or the text a Live Transcription staged.
   */
  rawTranscript: string
}

/**
 * A Dictation that produced text, and the facts a caller needs to record it.
 *
 * `engineId` and `languageId` come from the plan rather than from a config read after the
 * run, because the user can change either mid-transcription and a stats row that names a
 * Speech Model which never produced a word of it is worse than no row. Carrying them here
 * makes AGENTS.md's "stats record what ran" structural instead of a convention every call
 * site has to remember.
 */
export interface DictationOutcome {
  status: 'ok'
  /**
   * After the Scratch Command, the brand table and the Dictionary, before Self-correction
   * Cleanup and the Formatting Mode.
   */
  raw: string
  /**
   * What the caller pastes. Equal to `raw` when neither Self-correction Cleanup changed it
   * nor a Formatting Mode matched.
   */
  output: string
  formattingUsed: boolean
  /** The Speech Model that produced this, as stats names it. */
  engineId: string
  languageId: string
  durationMs: number
}

/**
 * What one Dictation produced, carried rather than raised.
 *
 * The failed arm is the Speech Engine's, unchanged from the Adapter: a Formatting Backend
 * failure is not a failed Dictation, and never reaches here as one.
 */
export type DictationRunResult = DictationOutcome | FailedTranscription

export async function runDictation(
  request: DictationRunRequest
): Promise<DictationRunResult> {
  const engineResult = await runTranscription(
    transcriptionRequestFromPlan(
      request.plan,
      request.audioPath,
      engineProcessTimeoutMs(request.durationMs),
      modelManager
    )
  )
  if (engineResult.status === 'failed') return engineResult

  return outcomeFromTranscript({
    ...request,
    rawTranscript: engineResult.rawTranscript,
  })
}

/**
 * Everything after the Speech Engine: the brand table, the Dictionary and the Formatting Mode,
 * in that order. It cannot fail - a Formatting Backend failure degrades to the Raw Transcript
 * - so it returns an Outcome rather than a Result.
 */
/**
 * The Dictation Outcome for a Live Transcription the user edited in the Staging Overlay.
 * The box's text is pasted as the user left it: no Scratch Command, brand table, Dictionary,
 * Self-correction cleanup or Formatting Mode, because each of those would rewrite text the
 * user typed. Only surrounding whitespace is trimmed.
 */
export function outcomeFromEditedText(request: {
  plan: RunnableDictationPlan
  text: string
  durationMs: number
}): DictationOutcome {
  const text = request.text.trim()
  return {
    status: 'ok',
    raw: text,
    output: text,
    formattingUsed: false,
    engineId: request.plan.speechModelId,
    languageId: request.plan.transcriptionLanguageId,
    durationMs: request.durationMs,
  }
}

export async function outcomeFromTranscript(
  request: TranscriptOutcomeRequest
): Promise<DictationOutcome> {
  const { plan } = request

  const outcome = (
    raw: string,
    output: string,
    formattingUsed: boolean
  ): DictationOutcome => ({
    status: 'ok',
    raw,
    output,
    formattingUsed,
    engineId: plan.speechModelId,
    languageId: plan.transcriptionLanguageId,
    durationMs: request.durationMs,
  })

  // A zero-exit empty transcript is a success with empty output, and it stops here. The
  // Formatting Backend has nothing to rewrite, and the caller pastes nothing, records nothing
  // and plays no error chime: pressing the shortcut and saying nothing is the normal outcome
  // of pressing the shortcut and saying nothing. See ADR-0006.
  if (request.rawTranscript.trim() === '') {
    return outcome('', '', false)
  }

  // The Scratch Command first, so a scratched phrase never reaches the Dictionary and the
  // Dictionary cannot rewrite the command itself. English and automatic detection only, by
  // the language the plan ran, not the one selected now.
  const scratched = scratchCommandAppliesToLanguage(
    plan.transcriptionLanguageId
  )
    ? applyScratchCommand(request.rawTranscript)
    : request.rawTranscript
  // A Dictation that scratched everything it said ends like one that said nothing.
  if (scratched === '') return outcome('', '', false)

  // Then the shipped brand table and the user Dictionary. All three are app rewrites of
  // what the Speech Engine said, and all sit above the engine seam so the benchmark scores
  // raw hypotheses.
  let transcript = fixBrandMishearings(scratched)
  if (request.dictionaryEntries.length > 0) {
    const applied = applyDictionary(transcript, request.dictionaryEntries, {
      trackApplied: true,
    })
    transcript = applied.text
    if (request.onAppliedEntries && applied.appliedEntries.length > 0) {
      request.onAppliedEntries(applied.appliedEntries)
    }
  }

  const raw = transcript
  const formattingSettings = {
    ...request.formattingSettings,
    // Translate mode's output is English even though the plan language names its source.
    transcriptionLanguageId: plan.translateToEnglish
      ? 'en'
      : plan.transcriptionLanguageId,
  }

  // Self-correction Cleanup: after the Dictionary, before the Formatting Mode, only when
  // turned on. A failure keeps the uncleaned text and carries on, so it never empties the
  // paste. See ./self-correction-cleanup.ts.
  transcript = (
    await applySelfCorrectionCleanup(transcript, formattingSettings)
  ).text

  const formatterRequest = await buildFormatterRequest(
    transcript,
    formattingSettings
  )
  if (formatterRequest === null) return outcome(raw, transcript, false)

  // A Formatting Backend failure degrades to the Raw Transcript rather than failing the
  // Dictation - withholding real text because the rewrite failed is worse than pasting it
  // unformatted, and unlike the engine there is something honest to paste. `applyFormatting`
  // owns that degrade and never hands the failure back here.
  return outcome(raw, await applyFormatting(formatterRequest), true)
}
