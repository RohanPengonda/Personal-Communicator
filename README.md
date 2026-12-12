# Communication Coach

A focused communication practice app with three modes:

- Live Coach
- Conversation
- Interview

## Running the app

Install once:

```bash
npm install
```

**Single-server mode (recommended):**

```bash
npm run build
npm start
```

Open `http://localhost:3001`. The Express server serves both the built app and the API, so no separate Vite dev server is needed at runtime. Internet access is still required for browser speech recognition and AI features.

**Development mode (hot reload):**

```bash
npm run dev:all
```

This starts both the API server and the Vite app together. Alternatively, run `npm run server` and `npm run dev` in two separate terminals. The API runs on port 3001 and the Vite app runs on port 5173. If you change `PORT`, set `VITE_API_URL` for the dev server (see `.env.example`); production builds detect the API automatically.

Verification commands:

```bash
npm run typecheck  # client, Vite config, and server
npm test           # unit + server integration tests
npm run lint
```

`npm run build` runs the same TypeScript project checks before producing the production bundle.

Copy `.env.example` to `.env` to configure it. AI keys are read **only by the server** (never bundled into the browser). Set `GEMINI_API_KEY` and/or `OPENROUTER_API_KEY`; placeholder values are ignored so they cannot waste a request. OpenRouter is tried first by default, so an exhausted Gemini key never sits in the critical path; a provider that fails or hits quota is still put on a cooldown. `AI_PROVIDER_ORDER` is used as-is when set: include both providers to keep fallback, or set `AI_PROVIDER_ORDER=openrouter` to skip a known-bad Gemini key entirely. OpenRouter uses `openrouter/free` by default; pin a faster free slug with `OPENROUTER_MODEL` if needed. Interviews append `:online` for web sources (a small per-search fee still applies); set `INTERVIEW_WEB_GROUNDING=false` to skip search and its fee, or `AI_GROUNDING_TIMEOUT_MS` to fall back faster when search stalls. Per-attempt and total AI timeouts default to 20s/30s and are configurable. Without either key, non-interview modes use the local mock scoring engine, but interviews still require a configured AI provider.

By default the server binds to `127.0.0.1` only, so recordings and History are not reachable from other devices. If you want LAN access, set `HOST=0.0.0.0` **and** set `APP_PASSCODE` to require a login. The server refuses to start with a non-loopback `HOST` and no passcode unless you explicitly set `ALLOW_INSECURE_REMOTE=1`; it also warns when that bind is plain HTTP, so put a TLS-terminating proxy in front and set `TRUST_PROXY` in that case. With a passcode configured, the app shows a lock screen; use the lock icon in the top bar to sign out. A successful login sets an HttpOnly, SameSite cookie, so the raw passcode is never stored in the browser or sent in recording URLs. Sessions and failed-login lockouts are stored in SQLite, so signing out revokes the cookie immediately and a server restart does not reset a lockout. Every response also carries a restrictive Content-Security-Policy, `nosniff`, frame/referrer protections, and `no-store` for API/recording responses; unauthenticated requests are rejected before JSON bodies are parsed. The SQLite database and recording files are encrypted at rest using a key derived from `DB_ENCRYPTION_KEY` or an auto-generated `communication_agent.key`; existing plaintext data is migrated in place on startup. Recording URLs are stored as host-independent `/recordings/...` paths, so proxy or port changes cannot break playback or let a spoofed Host header poison saved rows. AI routes share a per-client rate limit (`RATE_LIMIT_AI_PER_MIN`, default 30/minute) and recording uploads have their own hourly limit (`RATE_LIMIT_UPLOAD_PER_HOUR`, default 30/hour). Set `CORS_ORIGINS` if you host the frontend on a different origin; production is same-origin by default.

## Online speech and transcription

The app runs in online mode only. Live transcription uses the browser Web Speech API, so use a Chromium-based browser (Chrome/Edge) with internet access. There is no offline or Whisper transcription mode.

No extra speech-to-text service is needed: the app derives word onsets from the browser's incremental recognition results (each word is timestamped when it first appears, then finalized when the result is locked in). Sessions save a `wordTimings` array, and coaching markers are aligned to it, so marker buttons jump to the actual moment a phrase was spoken instead of a fixed fraction of the recording. These timings are event-based estimates at the word level.

## Conversation practice

Conversation is voice-only: tap the mic, speak, and the coach replies aloud. There is no text composer, and the status line shows when the coach is thinking, speaking, or listening.

## Interview practice

The Interview tab is a spoken, ChatGPT-style mock interview. Choose a role preset (General HR, Behavioral, Software Engineer, Data Analyst, Product Manager, Sales) or type a role into the text area. You can also paste your own questions there — one per line — and the interviewer will use them in order before generating role-relevant follow-ups.

Questions, feedback, and model answers come from the configured AI provider. By default interviews request live web search through OpenRouter's free model router with `:online` first, then Gemini, which adds citations (a small per-search fee still applies). A failing provider is cooled down automatically, so subsequent turns do not re-pay the failed attempt. Set `INTERVIEW_WEB_GROUNDING=false` to skip web search; interviews still work, but sources will be empty. If grounding itself is slow or unavailable, the same provider is retried without grounding before another provider is tried; `AI_GROUNDING_TIMEOUT_MS` controls how long that first attempt gets. After each spoken answer, the AI gives honest feedback, an accurate model answer (correcting mistakes), and an optional probing follow-up before moving to the next question. Answers end automatically after a short pause, with a "Done answering" button as an override. The interviewer speaks the feedback and next question using browser text-to-speech; the full model answer stays visible on screen so the next question does not have to wait for it to be read aloud.

Voice answers are required; the camera is optional and off by default. When the camera is enabled, the video is recorded and saved with the session, including when you turn it on mid-interview. Interviews require a configured AI provider and web access; if grading fails, the app reports the error instead of substituting a mock score. Each saved session stores the full Q&A, per-answer scores, feedback, model answers, and sources, and it appears in History and Progress like other sessions.

## Reviewing sessions

Live Coach sessions record the camera + microphone while you speak; with the camera off the saved take is an audio recording and History labels and plays it as audio. Interview sessions record them only when you turn on the optional camera; voice is always required. Recordings stream to disk in `recordings/` (they are never buffered whole in server memory, and oversized uploads are rejected), while the transcript, score, metrics, coaching markers, and interview Q&A are saved in `communication_agent.db`. Both the database and the recording files are encrypted at rest; new recordings are encrypted as they stream in, and old plaintext files are encrypted on server startup. Playback and export decrypt on the fly, including video range requests, so seeking still works.

Open the **History** tab to replay a past session, jump to a coaching marker, and read the transcript. Search, mode filtering, sorting, and pagination all run on the server, so only one page of sessions is sent at a time. You can select multiple sessions with checkboxes and bulk-delete them, or delete a single session with a custom confirmation dialog (no browser `alert`/`confirm`). Video exports stream from the server instead of loading the whole file into browser memory. Marker buttons also appear on the results page right after a session ends.

The **Progress** tab shows your score trend, average metric scores, and attempt-to-attempt changes, aggregated server-side. When you practice a mode again, the app links your new attempt to the previous one and computes real score/metric deltas. Coaching markers are aligned to saved word timings from browser recognition events, so marker buttons jump to the moment an issue happened. Results show whether feedback came from an AI provider (Gemini or OpenRouter) or the local mock engine, and sessions with no detected speech are rejected instead of being scored against placeholder text.

The local mock engine derives every metric from measurable transcript signals (filler rate, sentence length, specificity, structure, pace, lexical diversity), so it is fully deterministic. AI scoring is prompt-guided and may vary slightly between runs; weak vs strong answers still spread across the 1–10 range instead of clustering near 7.

Recordings older than `RECORDING_RETENTION_DAYS` (default 30, set to 0 to disable) are removed automatically on server start and after uploads; transcripts and scores are kept. History shows current storage usage with a manual cleanup button.

Allow camera and microphone access, and keep `npm run server` running so recordings can be saved and played back.
