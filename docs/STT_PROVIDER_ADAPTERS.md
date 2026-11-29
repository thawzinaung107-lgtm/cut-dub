# STT provider adapters

## Adapter contract

`server/ai/transcription-adapters.ts` accepts verified audio bytes (or a Blob), an extension-bearing filename, MIME type, optional language, and requested timestamp granularities. It returns a normalized object containing text, nullable language/duration, segment timestamps, optional word timestamps/speaker labels, and usage with an explicit `provider_reported` or `unavailable` source.

The adapter boundary is provider-neutral and validates every response with schemas. It rejects malformed timestamps and malformed JSON, bounds response bytes, uses `redirect: 'error'`, applies the destination/SSRF policy, supports an abort signal and hard request ceiling, and exposes sanitized error codes. It does not log or return API keys or upstream response bodies.

## Implemented protocol shapes

| Adapter family | Request endpoint and fields | Normalized response | Notes |
|---|---|---|---|
| OpenAI audio / compatible | `POST /v1/audio/transcriptions`; multipart `file`, `model`, `response_format=verbose_json`, optional `language`, segment timestamps and optional word timestamps | `text`, optional `language`/`duration`, segments and words | Compatibility is selected by configured protocol, not inferred from a URL. |
| ElevenLabs speech-to-text | `POST /v1/speech-to-text`; multipart `file`, `model_id`, optional `language_code`, event/diarization options and word granularity | Word timestamps are normalized; a bounded segment envelope is derived from timed words | The adapter does not claim segment timestamps were supplied by ElevenLabs. |

Supported adapter protocol names and capability routing are separate from Phase 4A text protocols. A text-generation provider cannot be silently used for speech-to-text. Unsupported protocols fail before a network request.

## Official capability notes

These are documented provider capabilities, not project test results:

- OpenAI's transcription reference documents multipart `/audio/transcriptions`, supported input formats, language hints, `verbose_json`, segment/word timestamp granularities, and model-specific response/usage differences: [Audio transcription API](https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create/) and [speech-to-text guide](https://developers.openai.com/api/docs/guides/speech-to-text).
- OpenAI documents a 25 MB file limit for the file-transcription workflow and lists FLAC, MP3, MP4, MPEG, MPGA, M4A, OGG, WAV, and WEBM inputs. The planner therefore treats provider limits as configuration and chunks before upload rather than assuming a universal limit.
- ElevenLabs documents `POST /v1/speech-to-text`, `model_id`, language codes, word/character timestamp granularity, diarization, audio events, and broad audio/video input support: [speech-to-text API](https://elevenlabs.io/docs/api-reference/speech-to-text/convert). Its documented file-size and retention options are provider/account terms, not assumptions in this repository.

Official documentation changes. The adapter's actual supported subset is the code and configured protocol, not every option in those references. No provider call, paid account, or accuracy result is asserted here.

## Error and retry semantics

401/403 credentials are non-retryable; 429 is retryable; 5xx is retryable according to the caller's bounded policy; timeout and transport failures are retryable; cancellation is terminal for that attempt; malformed responses and unsupported protocols are non-retryable. Provider errors are sanitized to stable project codes. Retry and fallback authorization belong to the orchestration layer and are never implicit.

## Pending verification

Provider-wire fixtures, model-specific timestamp behavior, file-limit behavior, rate-limit/retry behavior, cost reconciliation, and live integration checks remain pending. Do not interpret this document as commercial validation or an accuracy benchmark.
