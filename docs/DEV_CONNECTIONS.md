# Development connections through Phase 5F

Use `.env.example` as the configuration template. Copy it to `.env` only if `.env` does not exist; merge missing settings into an existing file. `.env` and runtime credentials must remain outside Git. These are setup instructions, not a claim that a persistent development stack has been started.

## Connection map

| Connection | Development configuration | Needed for |
|---|---|---|
| Browser → Vite | `http://localhost:5173` | Frontend |
| Vite → API | `http://127.0.0.1:3001`; `/api` and `/health` are proxied | Authentication, projects, media and jobs |
| API/workers → PostgreSQL | `DATABASE_URL`; template uses `127.0.0.1:5433/capdub` | All persistent application state |
| API/workers → Redis | `PROCESSING_REDIS_URL`; template uses `redis://127.0.0.1:6386` | Processing, transcription, translation, recap, voice and render dispatch |
| Browser/API/workers → private S3-compatible storage | `STORAGE_ENDPOINT`, `STORAGE_REGION`, `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`, `STORAGE_FORCE_PATH_STYLE` | Upload, playback, voice artifacts and MP4 export |
| API/workers → AI providers | Provider base URL, protocol, credential, model and purpose route in `/admin/ai` | Real transcription, translation, recap and narration |
| API → mail | `MAIL_TRANSPORT=file`, `MAIL_DIR=var/mail` locally; optional SMTP settings | Verification/reset links |

Redis is currently restricted to loopback by code. Workers for the same environment must use the same database, storage and matching domain queue prefixes. Different environments need different queue prefixes. Domain Redis overrides are `TRANSCRIPTION_REDIS_URL`, `TRANSLATION_REDIS_URL`, `RECAP_REDIS_URL`, `VOICE_REDIS_URL` and `RENDER_REDIS_URL`; otherwise each uses `PROCESSING_REDIS_URL`. The template explicitly sets the render URL, so update it too when changing Redis's port.

Set `FRONTEND_ORIGIN` and `PUBLIC_APP_URL` to the exact browser origin, including scheme and port. For a remote HTTPS development URL use that URL, configure secure cookies, and allow the hostname in Vite's `server.allowedHosts`. Browser API requests remain relative to `/api`. To change the API proxy target, export `CAPDUB_API_TARGET=http://127.0.0.1:<port>` in the frontend process environment before starting Vite; the current Vite config reads it from `process.env`.

Storage is accessed directly by the browser with signed URLs as well as by API/workers. Its endpoint must be reachable from all of them. A server-only `127.0.0.1` endpoint will not work from a remote browser without a matching tunnel. Use private bucket access and configure CORS for the exact frontend origin, upload/download methods and exposed `ETag`; see `R2_CONFIGURATION.md`. Use HTTPS outside loopback. `STORAGE_FORCE_PATH_STYLE=true` is suitable for local S3-compatible services; select the setting required by the actual provider.

## Secrets and AI configuration

Generate separate values with `openssl rand -base64 48` for `SESSION_SECRET` and `openssl rand -base64 32` for the AI encryption key. Put the latter in `.env` as:

```dotenv
AI_CREDENTIAL_KEYS=dev1:<base64-encoded-32-byte-key>
AI_CREDENTIAL_ACTIVE_KEY_ID=dev1
```

Replace the placeholders. Keep the AI key persistent: removing a key needed by existing ciphertext makes those provider credentials unreadable. Give the API and AI workers the same keyring. Vendor API keys go into the Super Admin console, not `VITE_*` variables. The AI keyring is needed when storing/using encrypted vendor credentials; ordinary frontend/project development does not require a live vendor account.

Register an account, verify it through the local captured mail link, then promote that existing account with `npm run admin:bootstrap -- your-email@example.com` against the intended development database. `/admin/ai` requires `super_admin`. Create an enabled provider, credential and enabled model, assign model capabilities/pricing, then configure these routes:

| Purpose | Capability | Implemented live protocol |
|---|---|---|
| `transcription` | `speech_to_text` | `openai_transcriptions`, `openai_compatible_transcriptions`, `elevenlabs_transcriptions` |
| `translation` | `translation` | `openai_chat` |
| `recap` | `recap` | `openai_chat` |
| `voice` | `text_to_speech` | `vibi_tts` |

Translation and recap can share one provider/model if it has both capabilities. Voice additionally needs an enabled voice configuration, provider voice ID, model/language settings and character pricing. The current `vibi_tts` adapter calls `/v1/text-to-speech/{voiceId}` and expects an `audio_url` response; a generic ElevenLabs TTS endpoint is not interchangeable with that contract. Consult `VOICE_ARCHITECTURE.md` before choosing the endpoint. Base URLs must match the adapter's fixed path joining; see `STT_PROVIDER_ADAPTERS.md` and `AI_PROVIDER_GATEWAY.md`.

Mock protocols are available for development; `mock_tts` produces labelled tones, not speech. Provider destinations normally require public HTTPS. An intentionally trusted local HTTP provider needs an exact `AI_INTERNAL_ALLOWLIST=host:port` entry. A successful connection check alone does not prove a real inference call works. Rendering existing videos without AI narration requires no AI provider connection.

## Start commands

With PostgreSQL, Redis and private storage configured and running, install dependencies and apply additive migrations through 0014 to the chosen development database:

```sh
npm ci
npm run db:migrate
npm run db:seed
node --input-type=module -e 'import {ensureBrowser} from "@remotion/renderer"; await ensureBrowser()'
```

Run each long-lived command in its own terminal or supervisor process from the repository root, with the same `.env`:

```sh
npm run dev:api
npm run dev -- --host 127.0.0.1 --port 5173 --strictPort
npm run start:worker
npm run worker:translation
npm run worker:recap
npm run worker:voice
npm run worker:render
```

`start:worker` starts media processing and its transcription worker. There is no separate transcription npm command. Jobs for translation, recap, voice and MP4 require their corresponding worker; starting Vite/API alone leaves those jobs waiting. Rendering and processing must run as non-root users. The processing worker requires the existing bubblewrap sandbox launcher at `/usr/local/libexec/capdub-phase3a-bwrap`, FFmpeg/FFprobe and its configured private workspace; see `PROCESSING_WORKER.md`. The render worker needs Remotion's installed browser, Linux browser libraries, `/usr/bin/ffprobe` and a writable `RENDER_WORKSPACE_ROOT`; see `RENDER_WORKER.md`. Merely providing API credentials does not install these runtime prerequisites.

Use `GET /health/live` and `GET /health/ready` through Vite to check API/process and database availability. Readiness checks PostgreSQL only. Verify storage with an actual upload/playback, AI with a small consented job, and rendering with a short MP4 export. Phase 5 isolated test ports (5438/6395/9095) are test fixtures, not the default development connections above.
