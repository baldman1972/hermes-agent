import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { startThinkingSound } from '@/lib/thinking-sound'
import type { BargeMonitorCallbacks } from '@/lib/voice-barge-in'
import { setVoicePlaybackState } from '@/store/voice-playback'

import type { MicRecording } from './use-mic-recorder'
import { useVoiceConversation } from './use-voice-conversation'

// The barge monitor is tested across the active agent turn so a captured
// interruption can be handled coherently with the existing response lifecycle.
// Its exact policy is kept in production code; these tests assert the observable
// hand-off semantics.

const monitorCalls: BargeMonitorCallbacks[] = []
const stopMonitor = vi.fn()

vi.mock('@/lib/voice-barge-in', () => ({
  monitorSpeechDuringPlayback: (callbacks: BargeMonitorCallbacks) => {
    monitorCalls.push(callbacks)

    return stopMonitor
  }
}))

const markVoicePlaybackInterrupted = vi.fn()
const stopVoicePlayback = vi.fn()

vi.mock('@/lib/voice-playback', () => ({
  markVoicePlaybackInterrupted: () => markVoicePlaybackInterrupted(),
  playSpeechText: vi.fn(async () => true),
  startFallbackSpeechStream: vi.fn(() => ({
    append: vi.fn(),
    done: Promise.resolve(),
    finish: vi.fn()
  })),
  startSpeechStream: vi.fn(async () => null),
  stopVoicePlayback: () => stopVoicePlayback()
}))

vi.mock('@/lib/thinking-sound', () => ({
  startThinkingSound: vi.fn(),
  stopThinkingSound: vi.fn()
}))

const micHandle = {
  cancel: vi.fn(),
  start: vi.fn(async () => undefined),
  stop: vi.fn<() => Promise<MicRecording | null>>(async () => null)
}

vi.mock('./use-mic-recorder', () => ({
  useMicRecorder: () => ({ handle: micHandle, level: 0, recording: false })
}))

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: {
      notifications: {
        voice: {
          configureSpeechToText: 'configure STT',
          couldNotStartSession: 'could not start',
          microphoneFailed: 'mic failed',
          playbackFailed: 'playback failed',
          transcriptionFailed: 'transcription failed',
          unavailable: 'unavailable'
        }
      }
    }
  })
}))

vi.mock('@/store/notifications', () => ({
  notify: vi.fn(),
  notifyError: vi.fn()
}))

interface HookProps {
  busy: boolean
  onSubmit: (text: string) => Promise<void> | void
}

function renderConversation(
  overrides: {
    onFatalError?: () => void
    onInterrupt?: () => void
    onSubmit?: (text: string) => Promise<void> | void
    onTranscribeAudio?: (audio: Blob) => Promise<string>
    pendingResponse?: () => { id: string; pending: boolean; text: string } | null
    transcript?: string
  } = {}
) {
  const onInterrupt = overrides.onInterrupt ?? vi.fn()

  // Mirrors the real app: submitting a turn makes the agent busy.
  const onBusyChange: { current: (busy: boolean) => void } = { current: () => undefined }

  const defaultOnSubmit = vi.fn(async () => {
    onBusyChange.current(true)
  })

  const onSubmit = overrides.onSubmit ?? defaultOnSubmit

  const latestSubmit: { current: (text: string) => Promise<void> | void } = { current: onSubmit }

  const onStopWord = vi.fn()

  // First transcription is the turn that starts the conversation; subsequent
  // ones are barge captures (the overridable transcript).
  let transcriptions = 0

  const defaultOnTranscribeAudio = vi.fn(async () =>
    transcriptions++ === 0 ? 'kick off the task' : (overrides.transcript ?? 'and another thing')
  )

  const onTranscribeAudio = overrides.onTranscribeAudio ?? defaultOnTranscribeAudio

  const hook = renderHook(
    ({ busy, onSubmit: submit }: HookProps) =>
      useVoiceConversation({
        busy,
        consumePendingResponse: vi.fn(),
        enabled: true,
        onFatalError: overrides.onFatalError,
        onInterrupt,
        onStopWord,
        onSubmit: submit,
        onTranscribeAudio,
        pendingResponse: overrides.pendingResponse ?? (() => null)
      }),
    { initialProps: { busy: false, onSubmit } }
  )

  onBusyChange.current = busy => hook.rerender({ busy, onSubmit: latestSubmit.current })

  return { hook, onInterrupt, onStopWord, onSubmit, onTranscribeAudio }
}

/** Drive the hook into the generation phase (turn submitted, model working). */
async function enterThinking(hook: ReturnType<typeof renderConversation>['hook']) {
  await act(async () => {
    await hook.result.current.start()
  })
  await waitFor(() => expect(hook.result.current.status).toBe('listening'))

  micHandle.stop.mockResolvedValueOnce({
    audio: new Blob(['q'], { type: 'audio/webm' }),
    durationMs: 900,
    heardSpeech: true
  })

  await act(async () => {
    hook.result.current.stopTurn()
  })
  await waitFor(() => expect(hook.result.current.status).toBe('thinking'))
}

describe('useVoiceConversation full-duplex barge-in', () => {
  beforeEach(() => {
    monitorCalls.length = 0
    vi.clearAllMocks()
    setVoicePlaybackState({ audioElement: null, messageId: null, sequence: 0, source: null, status: 'idle' })
    micHandle.start.mockResolvedValue(undefined)
    micHandle.stop.mockResolvedValue(null)
  })

  afterEach(cleanup)

  it('keeps a thought open for five seconds while explicit stop ends it immediately', async () => {
    const { hook } = renderConversation()

    await act(async () => {
      await hook.result.current.start()
    })
    await waitFor(() => expect(hook.result.current.status).toBe('listening'))
    expect(micHandle.start).toHaveBeenCalledWith(expect.objectContaining({ silenceMs: 5_000 }))

    micHandle.stop.mockResolvedValueOnce({
      audio: new Blob(['q'], { type: 'audio/webm' }),
      durationMs: 900,
      heardSpeech: true
    })
    await act(async () => {
      hook.result.current.stopTurn()
    })
    expect(micHandle.stop).toHaveBeenCalledTimes(1)
  })

  it('does not play the thinking sound while the barge monitor owns the microphone', async () => {
    const { hook } = renderConversation()

    await enterThinking(hook)

    expect(monitorCalls).toHaveLength(1)
    expect(startThinkingSound).not.toHaveBeenCalled()
  })

  it('stops the voice loop after an STT failure instead of immediately re-arming', async () => {
    const onFatalError = vi.fn()

    const { hook } = renderConversation({
      onFatalError,
      onTranscribeAudio: vi.fn(async () => {
        throw new Error('provider rejected audio')
      })
    })

    await act(async () => {
      await hook.result.current.start()
    })
    await waitFor(() => expect(hook.result.current.status).toBe('listening'))

    micHandle.stop.mockResolvedValueOnce({
      audio: new Blob(['noise'], { type: 'audio/webm' }),
      durationMs: 900,
      heardSpeech: true
    })

    await act(async () => {
      hook.result.current.stopTurn()
    })
    await waitFor(() => expect(hook.result.current.status).toBe('idle'))
    await new Promise(resolve => window.setTimeout(resolve, 20))

    expect(onFatalError).toHaveBeenCalledTimes(1)
    expect(micHandle.start).toHaveBeenCalledTimes(1)
  })

  it('arms the barge monitor during generation (before any reply audio exists)', async () => {
    const { hook } = renderConversation()

    await act(async () => {
      await hook.result.current.start()
    })
    await enterThinking(hook)

    await waitFor(() => expect(hook.result.current.status).toBe('thinking'))
    // busy=true + thinking → the full-duplex monitor must be live.
    await waitFor(() => expect(monitorCalls.length).toBeGreaterThan(0))
  })

  it('waits for the captured utterance before interrupting an in-flight turn', async () => {
    const { hook, onInterrupt } = renderConversation()

    await act(async () => {
      await hook.result.current.start()
    })
    await enterThinking(hook)
    await waitFor(() => expect(monitorCalls.length).toBeGreaterThan(0))

    const monitor = monitorCalls.at(-1)

    act(() => {
      monitor?.onSpeech()
    })

    // A sustained onset owns the pre-roll recorder but is not yet a complete
    // user turn. Cancelling here is what made a natural pause turn into a
    // cascade of interrupted model calls.
    expect(onInterrupt).not.toHaveBeenCalled()
    expect(markVoicePlaybackInterrupted).not.toHaveBeenCalled()
    expect(stopVoicePlayback).not.toHaveBeenCalled()

    await act(async () => {
      monitor?.onUtterance?.(new Blob(['x'], { type: 'audio/webm' }))
    })

    await waitFor(() => expect(onInterrupt).toHaveBeenCalledTimes(1))
  })

  it('does not re-arm playback capture while the interrupted utterance is still transcribing', async () => {
    let resolveBarge: ((text: string) => void) | undefined

    const bargeTranscript = new Promise<string>(resolve => {
      resolveBarge = resolve
    })

    const onTranscribeAudio = vi
      .fn<(...args: [Blob]) => Promise<string>>()
      .mockResolvedValueOnce('kick off the task')
      .mockReturnValueOnce(bargeTranscript)

    let replyReady = false

    const pendingResponse = () =>
      replyReady ? { id: 'stale-reply', pending: false, text: 'This reply arrived during STT.' } : null

    const { hook, onSubmit } = renderConversation({ onTranscribeAudio, pendingResponse })

    await enterThinking(hook)
    await waitFor(() => expect(monitorCalls.length).toBeGreaterThan(0))
    const armed = monitorCalls.length
    const monitor = monitorCalls.at(-1)

    act(() => {
      monitor?.onSpeech()
      monitor?.onUtterance?.(new Blob(['first'], { type: 'audio/webm' }))
    })
    await waitFor(() => expect(onTranscribeAudio).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(hook.result.current.status).toBe('transcribing'))

    // The stale model reply can complete while STT is in flight. It must not
    // start playback or arm a second recorder until the captured text is known.
    replyReady = true
    act(() => {
      hook.rerender({ busy: false, onSubmit })
    })
    await Promise.resolve()
    expect(hook.result.current.status).toBe('transcribing')
    expect(monitorCalls).toHaveLength(armed)

    await act(async () => {
      resolveBarge?.('I want to check how the system holds the thought')
    })
  })

  it('uses the latest submit callback after a barge capture settles', async () => {
    let promoteStaleSubmit: (() => void) | undefined
    const staleSubmit = vi.fn(async () => promoteStaleSubmit?.())
    const { hook } = renderConversation({ onSubmit: staleSubmit, transcript: 'actually, do it differently' })
    promoteStaleSubmit = () => hook.rerender({ busy: true, onSubmit: staleSubmit })

    await act(async () => {
      await hook.result.current.start()
    })
    await enterThinking(hook)

    // The monitor is created while the original submit closure would reject
    // work because it saw the old busy=true render.
    act(() => {
      hook.rerender({ busy: true, onSubmit: staleSubmit })
    })
    await waitFor(() => expect(monitorCalls.length).toBeGreaterThan(0))

    const monitor = monitorCalls.at(-1)
    act(() => {
      monitor?.onSpeech()
    })

    const freshSubmit = vi.fn(async () => undefined)
    act(() => {
      hook.rerender({ busy: false, onSubmit: freshSubmit })
      monitor?.onUtterance?.(new Blob(['x'], { type: 'audio/webm' }))
    })

    await waitFor(() => expect(freshSubmit).toHaveBeenCalledWith('actually, do it differently'))
    expect(staleSubmit).toHaveBeenCalledTimes(1)
  })

  it('submits the captured interruption once the interrupt settles (busy clears)', async () => {
    const { hook, onSubmit } = renderConversation({ transcript: 'no, do it differently' })

    await act(async () => {
      await hook.result.current.start()
    })
    await enterThinking(hook)
    await waitFor(() => expect(monitorCalls.length).toBeGreaterThan(0))

    const monitor = monitorCalls.at(-1)

    act(() => {
      monitor?.onSpeech()
    })

    // Interrupt lands → the turn ends → busy flips false.
    hook.rerender({ busy: false, onSubmit })

    await act(async () => {
      monitor?.onUtterance?.(new Blob(['x'], { type: 'audio/webm' }))
    })

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('no, do it differently'))
  })

  it('does not interrupt when speech trips during playback (turn already done)', async () => {
    const { hook, onInterrupt, onSubmit } = renderConversation()

    await act(async () => {
      await hook.result.current.start()
    })
    await enterThinking(hook)
    await waitFor(() => expect(monitorCalls.length).toBeGreaterThan(0))

    // Turn finished; playback phase.
    act(() => {
      hook.rerender({ busy: false, onSubmit })
      setVoicePlaybackState({
        audioElement: null,
        messageId: 'reply',
        sequence: 1,
        source: 'voice-conversation',
        status: 'speaking'
      })
      monitorCalls.at(-1)?.onSpeech()
    })

    expect(onInterrupt).not.toHaveBeenCalled()
    expect(stopVoicePlayback).toHaveBeenCalled()
  })

  it('a spoken stop command in the barge capture ends the conversation instead of submitting', async () => {
    const { hook, onStopWord, onSubmit } = renderConversation({ transcript: 'stop' })

    await act(async () => {
      await hook.result.current.start()
    })
    await enterThinking(hook)
    await waitFor(() => expect(monitorCalls.length).toBeGreaterThan(0))

    const monitor = monitorCalls.at(-1)

    act(() => {
      monitor?.onSpeech()
    })
    hook.rerender({ busy: false, onSubmit })

    await act(async () => {
      monitor?.onUtterance?.(new Blob(['s'], { type: 'audio/webm' }))
    })

    await waitFor(() => expect(onStopWord).toHaveBeenCalledTimes(1))
    // Only the kickoff turn was submitted — the "stop" capture never was.
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit).not.toHaveBeenCalledWith('stop')
  })

  it('re-arms a single monitor per turn (idempotent ensure)', async () => {
    const { hook, onSubmit } = renderConversation()

    await act(async () => {
      await hook.result.current.start()
    })
    await enterThinking(hook)
    await waitFor(() => expect(monitorCalls.length).toBeGreaterThan(0))

    const armed = monitorCalls.length

    // Effect re-runs (busy toggles, status changes) must not open more mics.
    hook.rerender({ busy: true, onSubmit })
    hook.rerender({ busy: true, onSubmit })

    expect(monitorCalls.length).toBe(armed)
  })
})
