# Cut Dub

Video editing, transcription, translation, recap, narration and MP4 export with a React frontend and a Fastify API.

For a live HTTPS installation on a Linux VPS, follow [the production deployment guide](docs/ONLINE_DEPLOYMENT.md). It includes the environment template, Caddy HTTPS configuration and systemd services for the web app and all five workers.

For local development, see [development connections](docs/DEV_CONNECTIONS.md) and copy `.env.example` only if `.env` does not already exist. The app needs Node.js 22+, PostgreSQL, loopback Redis, private S3-compatible storage and the media worker prerequisites described in those guides.

```sh
npm ci
npm run dev:api
npm run dev
```

Production web startup, after configuring the environment and database:

```sh
npm run build
npm start
```

`npm start` serves the compiled frontend and `/api` from one listener when `NODE_ENV=production`. Background processing requires the dedicated workers; starting the web process alone does not execute media or AI jobs.
