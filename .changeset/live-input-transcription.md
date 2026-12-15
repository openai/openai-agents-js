---
'@openai/agents-realtime': patch
'@openai/agents-extensions': patch
---

fix(realtime): use `gpt-live-transcribe` for Realtime input captions by default. Set `audio.input.transcription` to select another model or pass `null` to disable transcription.
