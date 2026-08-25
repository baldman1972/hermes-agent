// Maximum quiet gap kept inside one spoken thought. Batch STT cannot make a
// semantic end-of-turn decision, so the user can explicitly finish sooner with
// Space while Voice Conversation is listening.
export const VOICE_TURN_SILENCE_MS = 5_000
