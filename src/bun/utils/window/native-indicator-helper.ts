import { findBinary } from '../../platform/binaries'
import type { AppStatus, ThemePreference } from '../../../shared/types'
import { getPlatformRuntime } from '../../platform/runtime'
import { indicatorWireStatus } from './indicator-state'
import type { StagingOverlayText } from './staging-overlay-text'

type HelperEvent = {
  type?: string
  x?: number
  y?: number
  epoch?: number
  rawCommittedEnd?: number
  frozenPartial?: string
  active?: boolean
  requestId?: number
  text?: string
  edited?: boolean
}

/** The user moved the insertion point in the editable Staging Overlay (macOS). */
export type StagingAnchorEvent = {
  epoch: number
  rawCommittedEnd: number
  /** The grey text the helper froze in place, as shown. */
  frozenPartial: string
}

/** The box's text, returned for a `collect` request. */
export type StagingCollected = {
  requestId: number
  text: string
  edited: boolean
}

export type NativeIndicatorEvents = {
  onMove?: (x: number, y: number) => void
  onAnchor?: (event: StagingAnchorEvent) => void
  onEditing?: (active: boolean) => void
  onCollected?: (collected: StagingCollected) => void
  /** Shift+Return in the box: stop the Dictation and paste, like the shortcut. */
  onSubmit?: () => void
}

export type NativeIndicatorHelper = {
  show: (
    frame: { x: number; y: number; width: number; height: number },
    status: AppStatus,
    theme?: ThemePreference
  ) => void
  hide: () => void
  setStatus: (status: AppStatus) => void
  setTheme: (theme: ThemePreference) => void
  /**
   * The Staging Overlay's text. Both parts empty collapses the overlay back to the orb.
   * See the `text` command in docs/RECORDING_INDICATOR.md.
   */
  setText: (
    text: StagingOverlayText,
    meta?: { epoch: number; rawCommittedEnd: number }
  ) => void
  /** Empty the box and forget its edit state; the end of a Dictation. */
  reset: () => void
  /** Give keyboard focus back to the app the user was in. */
  releaseFocus: () => void
  /** Ask for the box's text; answered by `onCollected` with the same `requestId`. */
  collect: (requestId: number) => void
  dispose: () => void
}

export function createNativeIndicatorHelper(
  events: NativeIndicatorEvents = {}
): NativeIndicatorHelper | null {
  const helperPath = findBinary('window')
  if (!helperPath) return null

  const args =
    getPlatformRuntime() === 'windows'
      ? [helperPath, 'indicator']
      : [helperPath]

  const proc = Bun.spawn(args, {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'inherit',
  })

  const reader = proc.stdout.getReader()
  void (async () => {
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newlineIndex = buffer.indexOf('\n')
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim()
        buffer = buffer.slice(newlineIndex + 1)
        if (line !== '') {
          try {
            const event = JSON.parse(line) as HelperEvent
            if (
              event.type === 'move' &&
              typeof event.x === 'number' &&
              typeof event.y === 'number'
            ) {
              events.onMove?.(event.x, event.y)
            } else if (
              event.type === 'anchor' &&
              typeof event.epoch === 'number' &&
              typeof event.rawCommittedEnd === 'number'
            ) {
              events.onAnchor?.({
                epoch: event.epoch,
                rawCommittedEnd: event.rawCommittedEnd,
                frozenPartial:
                  typeof event.frozenPartial === 'string'
                    ? event.frozenPartial
                    : '',
              })
            } else if (event.type === 'submit') {
              events.onSubmit?.()
            } else if (event.type === 'editing') {
              events.onEditing?.(event.active === true)
            } else if (
              event.type === 'collected' &&
              typeof event.requestId === 'number'
            ) {
              events.onCollected?.({
                requestId: event.requestId,
                text: typeof event.text === 'string' ? event.text : '',
                edited: event.edited === true,
              })
            }
          } catch {
            /* ignore non-protocol stdout */
          }
        }
        newlineIndex = buffer.indexOf('\n')
      }
    }
  })()

  function send(command: Record<string, unknown>) {
    proc.stdin.write(JSON.stringify(command) + '\n')
    proc.stdin.flush()
  }

  return {
    show(frame, status, theme) {
      send({
        command: 'show',
        ...frame,
        status: indicatorWireStatus(status),
        ...(theme ? { theme } : {}),
      })
    },
    hide() {
      send({ command: 'hide' })
    },
    setStatus(status) {
      send({ command: 'status', status: indicatorWireStatus(status) })
    },
    setTheme(theme) {
      send({ command: 'theme', theme })
    },
    setText(text, meta) {
      send({
        command: 'text',
        committed: text.committed,
        partial: text.partial,
        ...(meta ?? {}),
      })
    },
    reset() {
      send({ command: 'reset' })
    },
    releaseFocus() {
      send({ command: 'releaseFocus' })
    },
    collect(requestId) {
      send({ command: 'collect', requestId })
    },
    dispose() {
      try {
        send({ command: 'quit' })
      } catch {
        /* already gone */
      }
    },
  }
}
