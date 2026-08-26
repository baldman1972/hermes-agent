export type VoiceTimelineEvent =
  | 'capture_start'
  | 'endpoint_explicit'
  | 'endpoint_silence'
  | 'monitor_arm'
  | 'speech_detected'
  | 'utterance_ready'
  | 'stt_start'
  | 'stt_done'
  | 'submit_accepted'
  | 'llm_text_available'
  | 'tts_request'
  | 'tts_audio_ready'
  | 'playback_start'

export function traceVoiceTimeline(event: VoiceTimelineEvent, fields: Record<string, number | string> = {}): void {
  const details = Object.entries(fields)
    .map(([key, value]) => `${key}=${String(value).replace(/\s+/g, '_')}`)
    .join(' ')

  console.warn(`[voice-timeline] t=${Date.now()} event=${event}${details ? ` ${details}` : ''}`)
}
