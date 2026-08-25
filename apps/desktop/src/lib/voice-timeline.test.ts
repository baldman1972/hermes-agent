import { afterEach, describe, expect, it, vi } from 'vitest'

import { traceVoiceTimeline } from './voice-timeline'

describe('traceVoiceTimeline', () => {
  afterEach(() => vi.restoreAllMocks())

  it('uses the persisted renderer warning channel', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    traceVoiceTimeline('stt_done', { chars: 12, mode: 'normal' })

    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/^\[voice-timeline\] t=\d+ event=stt_done chars=12 mode=normal$/)
    )
  })
})
