import { Screen, type Display } from 'electrobun/bun'
import type {
  AppSettings,
  AppStatus,
  RecordingIndicatorMode,
} from '../shared/types'
import { indicatorShouldBeVisible } from './utils/window/indicator-state'
import {
  createNativeIndicatorHelper,
  type NativeIndicatorHelper,
} from './utils/window/native-indicator-helper'
import {
  EMPTY_STAGING_OVERLAY_TEXT,
  shapeStagingOverlayText,
  stagingOverlayTextEquals,
  stagingOverlayTextIsEmpty,
  type LiveTranscriptUpdate,
  type StagingOverlayText,
} from './utils/window/staging-overlay-text'
import {
  INITIAL_STAGING_ANCHOR,
  applyStagingAnchor,
  liveChunkForAnchor,
  type StagingAnchorState,
} from './utils/window/staging-anchor'

/** Window frame around the circular HUD (56px circle + padding). */
const INDICATOR_FRAME_PX = 72

/**
 * Minimum gap between two Staging Overlay `text` commands: at most 20 per second. Parakeet
 * can emit partials faster than that; the latest one wins and the ones in between are
 * dropped, because each one replaces the last.
 */
export const STAGING_OVERLAY_MIN_INTERVAL_MS = 50

/** The editable box scrolls, so it is sent the whole live chunk rather than a tail. */
const EDITABLE_OVERLAY_MAX_CHARS = 1_000_000

/** How long a Dictation waits for the box's text before pasting the transcript instead. */
const COLLECT_TIMEOUT_MS = 1_500

/** Time for focus to land back in the previous app before the paste is sent. */
const FOCUS_RETURN_SETTLE_MS = 120

/** What the editable box held at the end of a Live Transcription the user edited. */
export type EditedStagingText = { text: string }

export type IndicatorWindowHandle = {
  onAppStatus: (status: AppStatus) => void
  /**
   * The running transcript of a Live Transcription changed. Shown in the Staging Overlay
   * while the status is `streaming` and the indicator is visible; ignored otherwise, so a
   * late event after the session ended cannot reopen the overlay.
   */
  onLiveText: (update: LiveTranscriptUpdate) => void
  /**
   * The end of a Live Transcription. When the user edited the box during it (macOS), sends
   * the final transcript into the box, takes the box's text, returns focus to the app the
   * user was in and resolves to that text; otherwise resolves to `null` and the transcript
   * is pasted as before. Either way the box is emptied afterwards.
   */
  collectEditedText: (
    finalTranscript: string
  ) => Promise<EditedStagingText | null>
  /** The editable box has keyboard focus. */
  isEditing: () => boolean
  /** Return keyboard focus from the box to the app the user was in. */
  releaseFocus: () => void
  onConfigChanged: () => void
  dispose: () => void
}

/**
 * Resolve saved vs onboarding-preview mode and whether the indicator process
 * should keep a window alive.
 */
function readIndicatorPlan(
  getSettings: () => AppSettings,
  previewMode: RecordingIndicatorMode | null
): {
  mode: RecordingIndicatorMode
  wantLifecycle: boolean
} {
  const settings = getSettings()
  const savedMode = settings.recordingIndicatorMode ?? ('always' as const)
  const mode = previewMode ?? savedMode
  const wantLifecycle =
    mode !== 'off' && (settings.onboardingCompleted || previewMode !== null)
  return { mode, wantLifecycle }
}

function bottomCenterFrame(display?: Display): {
  x: number
  y: number
  width: number
  height: number
} {
  const targetDisplay = display ?? Screen.getPrimaryDisplay()
  const area = targetDisplay.workArea ?? targetDisplay.bounds
  const margin = 16
  const x = Math.round(area.x + (area.width - INDICATOR_FRAME_PX) / 2)
  const y = Math.round(area.y + area.height - INDICATOR_FRAME_PX - margin)
  return { x, y, width: INDICATOR_FRAME_PX, height: INDICATOR_FRAME_PX }
}

export function setupIndicatorWindow(deps: {
  getSettings: () => AppSettings
  getRecordingIndicatorPosition: () => AppSettings['recordingIndicatorPosition']
  saveRecordingIndicatorPosition: (x: number, y: number) => void | Promise<void>
  getOnboardingIndicatorPreviewMode: () => RecordingIndicatorMode | null
  /** Shift+Return in the editable box: stop the Live Transcription and paste. */
  onSubmit?: () => void
}): IndicatorWindowHandle {
  let lastStatus: AppStatus = 'ready'
  /** Anchor bookkeeping for the editable box: which speech is still live. */
  let anchorState: StagingAnchorState = INITIAL_STAGING_ANCHOR
  /** The newest running transcript, resent for a new anchor. */
  let latestUpdate: LiveTranscriptUpdate | null = null
  /** The user typed or moved the cursor during this Dictation. */
  let anchoredThisSession = false
  let editing = false
  let shownEpoch = 0
  let nextCollectId = 1
  const collectWaiters = new Map<number, (text: string) => void>()
  let positionSaveTimer: ReturnType<typeof setTimeout> | null = null
  let helper: NativeIndicatorHelper | null = null
  /** What the helper is drawing now. Empty means the orb alone. */
  let shownText: StagingOverlayText = EMPTY_STAGING_OVERLAY_TEXT
  /** The newest text not yet sent, held back by the throttle. */
  let pendingText: StagingOverlayText | null = null
  let pendingEpoch = 0
  let lastTextSentAtMs = 0
  let textTimer: ReturnType<typeof setTimeout> | null = null

  function cancelPendingText() {
    if (textTimer) {
      clearTimeout(textTimer)
      textTimer = null
    }
    pendingText = null
  }

  function isEditableOverlay(): boolean {
    return deps.getSettings().capabilities.platform === 'macos'
  }

  function sendText(text: StagingOverlayText, epoch = anchorState.epoch) {
    if (!helper) return
    if (stagingOverlayTextEquals(shownText, text) && shownEpoch === epoch)
      return
    if (isEditableOverlay()) {
      helper.setText(text, {
        epoch,
        rawCommittedEnd: latestUpdate?.committedText.length ?? 0,
      })
    } else {
      helper.setText(text)
    }
    shownText = text
    shownEpoch = epoch
    lastTextSentAtMs = Date.now()
  }

  /** The running transcript shaped for the overlay: the live chunk only, when editable. */
  function shapeForOverlay(update: LiveTranscriptUpdate): StagingOverlayText {
    if (!isEditableOverlay()) return shapeStagingOverlayText(update)
    const { state, chunk } = liveChunkForAnchor(anchorState, update)
    anchorState = state
    return shapeStagingOverlayText(chunk, EDITABLE_OVERLAY_MAX_CHARS)
  }

  function resetEditState() {
    anchorState = INITIAL_STAGING_ANCHOR
    latestUpdate = null
    anchoredThisSession = false
    shownEpoch = 0
  }

  function flushPendingText() {
    textTimer = null
    const text = pendingText
    pendingText = null
    if (text === null || lastStatus !== 'streaming') return
    sendText(text, pendingEpoch)
  }

  /** Collapse the overlay back to the orb and drop anything the throttle still holds. */
  function clearStagingText() {
    cancelPendingText()
    if (isEditableOverlay()) {
      helper?.reset()
      shownText = EMPTY_STAGING_OVERLAY_TEXT
      resetEditState()
      return
    }
    if (!stagingOverlayTextIsEmpty(shownText)) {
      sendText(EMPTY_STAGING_OVERLAY_TEXT)
    }
  }

  function clearPositionSaveTimer() {
    if (positionSaveTimer) {
      clearTimeout(positionSaveTimer)
      positionSaveTimer = null
    }
  }

  function destroyWindow() {
    clearPositionSaveTimer()
    cancelPendingText()
    helper?.dispose()
    helper = null
    // A new helper process starts with the orb alone.
    shownText = EMPTY_STAGING_OVERLAY_TEXT
  }

  function intersectsAnyDisplay(
    x: number,
    y: number,
    w: number,
    h: number
  ): boolean {
    const displays = Screen.getAllDisplays()
    if (displays.length === 0) return true
    for (const d of displays) {
      const b = d.bounds
      if (
        x + w > b.x &&
        x < b.x + b.width &&
        y + h > b.y &&
        y < b.y + b.height
      ) {
        return true
      }
    }
    return false
  }

  function getDisplayContainingFrame(
    x: number,
    y: number,
    width: number,
    height: number
  ): Display | null {
    const displays = Screen.getAllDisplays()
    for (const display of displays) {
      const b = display.bounds
      const fullyContained =
        x >= b.x &&
        y >= b.y &&
        x + width <= b.x + b.width &&
        y + height <= b.y + b.height
      if (fullyContained) return display
    }
    return null
  }

  function clampFrameToDisplay(
    display: Display,
    frame: { x: number; y: number; width: number; height: number }
  ): { x: number; y: number; width: number; height: number } {
    const b = display.bounds
    const maxX = b.x + Math.max(0, b.width - frame.width)
    const maxY = b.y + Math.max(0, b.height - frame.height)
    return {
      x: Math.min(Math.max(frame.x, b.x), maxX),
      y: Math.min(Math.max(frame.y, b.y), maxY),
      width: frame.width,
      height: frame.height,
    }
  }

  function displayContainsPoint(
    display: Display,
    x: number,
    y: number
  ): boolean {
    const b = display.bounds
    return x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height
  }

  function getCursorDisplay(): Display | null {
    const cursor = Screen.getCursorScreenPoint()
    const displays = Screen.getAllDisplays()
    for (const display of displays) {
      if (displayContainsPoint(display, cursor.x, cursor.y)) return display
    }
    return displays[0] ?? null
  }

  function resolvePreferredDisplay(): Display {
    return getCursorDisplay() ?? Screen.getPrimaryDisplay()
  }

  function defaultIndicatorFrameForSettings(): {
    x: number
    y: number
    width: number
    height: number
  } {
    const settings = deps.getSettings()
    if (settings.capabilities.platform === 'windows') {
      return bottomCenterFrame(Screen.getPrimaryDisplay())
    }
    return bottomCenterFrame(resolvePreferredDisplay())
  }

  function resolveInitialIndicatorFrame(): {
    x: number
    y: number
    width: number
    height: number
  } {
    const settings = deps.getSettings()
    if (settings.capabilities.platform === 'windows') {
      return defaultIndicatorFrameForSettings()
    }

    const saved = deps.getRecordingIndicatorPosition()
    if (saved === null) return defaultIndicatorFrameForSettings()
    const { x, y } = saved
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !intersectsAnyDisplay(x, y, INDICATOR_FRAME_PX, INDICATOR_FRAME_PX)
    ) {
      return defaultIndicatorFrameForSettings()
    }

    const rounded = {
      x: Math.round(x),
      y: Math.round(y),
      width: INDICATOR_FRAME_PX,
      height: INDICATOR_FRAME_PX,
    }

    const containingDisplay = getDisplayContainingFrame(
      rounded.x,
      rounded.y,
      rounded.width,
      rounded.height
    )
    if (containingDisplay) return rounded

    return clampFrameToDisplay(resolvePreferredDisplay(), rounded)
  }

  function scheduleSaveIndicatorPosition(x: number, y: number) {
    clearPositionSaveTimer()
    positionSaveTimer = setTimeout(() => {
      positionSaveTimer = null
      void deps.saveRecordingIndicatorPosition(x, y)
    }, 450)
  }

  function getOrCreateHelper(): NativeIndicatorHelper | null {
    if (!deps.getSettings().capabilities.supportsNativeIndicator) return null
    if (helper) return helper
    helper = createNativeIndicatorHelper({
      onMove: (x, y) => {
        if (!Number.isFinite(x) || !Number.isFinite(y)) return
        scheduleSaveIndicatorPosition(Math.round(x), Math.round(y))
      },
      onAnchor: (event) => {
        anchorState = applyStagingAnchor(event)
        anchoredThisSession = true
        // The helper pulled the segment in progress out; put it back at the cursor now.
        if (latestUpdate !== null && lastStatus === 'streaming') {
          cancelPendingText()
          sendText(shapeForOverlay(latestUpdate))
        }
      },
      onSubmit: () => {
        if (lastStatus === 'streaming') deps.onSubmit?.()
      },
      onEditing: (active) => {
        editing = active
      },
      onCollected: ({ requestId, text }) => {
        const waiter = collectWaiters.get(requestId)
        if (!waiter) return
        collectWaiters.delete(requestId)
        waiter(text)
      },
    })
    return helper
  }

  function applyVisibleOverlayBehavior(status: AppStatus) {
    const frame = resolveInitialIndicatorFrame()
    const nativeHelper = getOrCreateHelper()
    if (!nativeHelper) return
    nativeHelper.show(frame, status, deps.getSettings().themePreference)
  }

  function parkIndicatorWindow() {
    clearPositionSaveTimer()
    clearStagingText()
    helper?.hide()
  }

  /** Whether the indicator is meant to be on screen for this status right now. */
  function indicatorWantsVisible(status: AppStatus): boolean {
    const { mode, wantLifecycle } = readIndicatorPlan(
      deps.getSettings,
      deps.getOnboardingIndicatorPreviewMode()
    )
    return wantLifecycle && indicatorShouldBeVisible(mode, status)
  }

  const onAppStatus = (status: AppStatus) => {
    const previous = lastStatus
    lastStatus = status
    if (status === 'streaming' && previous !== 'streaming') resetEditState()
    // The overlay belongs to a running Live Transcription only. Any other status - the
    // stream committed (`transcribing`), was abandoned or cancelled (`ready`) - ends it.
    // A box the user edited stays up through `transcribing` until `collectEditedText`
    // takes its text; `ready` (cancel, abandon) always clears it.
    const keepForCollect =
      status === 'transcribing' && isEditableOverlay() && anchoredThisSession
    if (status !== 'streaming' && !keepForCollect) clearStagingText()
    const previewMode = deps.getOnboardingIndicatorPreviewMode()
    const { mode, wantLifecycle } = readIndicatorPlan(
      deps.getSettings,
      previewMode
    )
    const wantVisible = wantLifecycle && indicatorShouldBeVisible(mode, status)

    if (!wantLifecycle) {
      destroyWindow()
      return
    }

    if (wantVisible) {
      applyVisibleOverlayBehavior(status)
      helper?.setStatus(status)
    } else {
      parkIndicatorWindow()
    }
  }

  const onConfigChanged = () => {
    helper?.setTheme(deps.getSettings().themePreference)
    onAppStatus(lastStatus)
  }

  const onLiveText = (update: LiveTranscriptUpdate) => {
    if (lastStatus !== 'streaming' || !helper) return
    // Indicator mode Off (or not yet onboarded): no overlay either.
    if (!indicatorWantsVisible(lastStatus)) return
    latestUpdate = update
    pendingText = shapeForOverlay(update)
    pendingEpoch = anchorState.epoch
    if (textTimer) return
    const waitMs = Math.max(
      0,
      lastTextSentAtMs + STAGING_OVERLAY_MIN_INTERVAL_MS - Date.now()
    )
    if (waitMs === 0) flushPendingText()
    else textTimer = setTimeout(flushPendingText, waitMs)
  }

  const collectEditedText = async (
    finalTranscript: string
  ): Promise<EditedStagingText | null> => {
    const nativeHelper = helper
    if (!nativeHelper || !isEditableOverlay() || !anchoredThisSession) {
      clearStagingText()
      return null
    }
    // The final transcript into the box first, so the last words land at the cursor.
    cancelPendingText()
    latestUpdate = {
      text: finalTranscript,
      committedText: finalTranscript,
      transcriptionLanguageId: latestUpdate?.transcriptionLanguageId ?? 'auto',
    }
    sendText(shapeForOverlay(latestUpdate))

    const requestId = nextCollectId++
    const text = await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        collectWaiters.delete(requestId)
        resolve(null)
      }, COLLECT_TIMEOUT_MS)
      collectWaiters.set(requestId, (collected) => {
        clearTimeout(timer)
        resolve(collected)
      })
      nativeHelper.collect(requestId)
    })
    clearStagingText()
    if (text === null) return null
    await new Promise((resolve) => setTimeout(resolve, FOCUS_RETURN_SETTLE_MS))
    return { text }
  }

  const isEditing = () => editing

  const releaseFocus = () => {
    helper?.releaseFocus()
  }

  const dispose = () => {
    destroyWindow()
  }

  return {
    onAppStatus,
    onLiveText,
    collectEditedText,
    isEditing,
    releaseFocus,
    onConfigChanged,
    dispose,
  }
}
