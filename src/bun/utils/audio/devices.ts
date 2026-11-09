import { findMicRecorderBinary } from './find-mic-recorder'
import type { AudioDeviceDetails } from '../../../shared/types'

export interface AudioDeviceSnapshot {
  devices: Record<string, string>
  details: Record<string, AudioDeviceDetails>
}

const EMPTY_SNAPSHOT: AudioDeviceSnapshot = { devices: {}, details: {} }

function normalizeDeviceSnapshot(parsed: unknown): AudioDeviceSnapshot {
  const devices: Record<string, string> = {}
  const details: Record<string, AudioDeviceDetails> = {}

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return EMPTY_SNAPSHOT
  }

  for (const [key, value] of Object.entries(parsed)) {
    const index = Number(key)
    if (!Number.isInteger(index)) continue

    if (typeof value === 'string') {
      devices[key] = value
      details[key] = { index, name: value, id: null }
      continue
    }

    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const device = value as Record<string, unknown>
      const name = typeof device.name === 'string' ? device.name : null
      if (!name) continue
      devices[key] = name
      details[key] = {
        index:
          typeof device.index === 'number' && Number.isInteger(device.index)
            ? device.index
            : index,
        name,
        id:
          typeof device.id === 'string' && device.id.length > 0
            ? device.id
            : null,
      }
    }
  }

  return { devices, details }
}

/** Input device snapshot. Keys are current helper indices; Windows details include stable endpoint IDs. */
export async function findDevices(): Promise<AudioDeviceSnapshot> {
  let micPath: string
  try {
    micPath = await findMicRecorderBinary()
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn(
      `[recording] MicRecorder not found — device list empty. ${msg}`
    )
    return EMPTY_SNAPSHOT
  }

  const proc = Bun.spawn([micPath, '--list-devices'], {
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const [stdoutRaw, stderrText, exitCode] = await Promise.all([
    proc.stdout.text(),
    proc.stderr.text(),
    proc.exited,
  ])
  const stdout = stdoutRaw.trim()
  if (exitCode !== 0) {
    console.warn(
      `[recording] MicRecorder --list-devices failed (exit ${exitCode})`,
      stderrText.slice(0, 200) || ''
    )
    return EMPTY_SNAPSHOT
  }

  try {
    const parsed = JSON.parse(stdout) as unknown
    return normalizeDeviceSnapshot(parsed)
  } catch {
    console.warn('[recording] MicRecorder --list-devices returned invalid JSON')
  }
  return EMPTY_SNAPSHOT
}

const DEVICE_WATCH_RESTART_MS = 30_000

/**
 * Watches the input device set through one long-lived helper (`--watch-devices`), which
 * prints a snapshot at start and on every change. Replaces spawning `--list-devices`
 * every 5s for the app's whole lifetime. If the watcher dies it is restarted after a
 * pause rather than in a tight loop. Returns a stop function.
 */
export function watchDevices(
  onSnapshot: (snapshot: AudioDeviceSnapshot) => void
): () => void {
  let stopped = false
  let proc: ReturnType<typeof Bun.spawn> | null = null
  let restartTimer: ReturnType<typeof setTimeout> | null = null

  const start = async () => {
    let micPath: string
    try {
      micPath = await findMicRecorderBinary()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(
        `[recording] MicRecorder not found — device watch off. ${msg}`
      )
      return
    }
    if (stopped) return

    const child = Bun.spawn([micPath, '--watch-devices'], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    proc = child

    void (async () => {
      const decoder = new TextDecoder()
      let buffer = ''
      for await (const chunk of child.stdout) {
        buffer += decoder.decode(chunk, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          try {
            onSnapshot(normalizeDeviceSnapshot(JSON.parse(line) as unknown))
          } catch {
            console.warn('[recording] device watcher printed invalid JSON')
          }
        }
      }
    })()

    void child.exited.then(async (code) => {
      if (proc === child) proc = null
      if (stopped) return
      const stderrText = await new Response(child.stderr).text().catch(() => '')
      console.warn(
        `[recording] device watcher exited (code ${code}); restarting in ${DEVICE_WATCH_RESTART_MS / 1000}s`,
        stderrText.slice(0, 200)
      )
      restartTimer = setTimeout(() => void start(), DEVICE_WATCH_RESTART_MS)
    })
  }

  void start()

  return () => {
    stopped = true
    if (restartTimer) clearTimeout(restartTimer)
    if (proc) {
      try {
        const stdin = proc.stdin
        if (stdin && typeof stdin !== 'number') stdin.end()
      } catch {
        /* already gone */
      }
      proc.kill()
      proc = null
    }
  }
}
