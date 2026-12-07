# Production Backend Deployment Prep

This note prepares Ace Domain's backend-only Ace AI endpoint for deployment. It does not deploy secrets, change live infrastructure, or require phone testing.

## Recommended First Deployment Target

Use Vercel first for the Ace AI backend route because the project already has:

- A Vite web build that outputs to `dist`.
- A root `api/ai-chat.ts` endpoint compatible with Vercel Functions.
- Backend-only provider keys read from `process.env`.
- A local Vite middleware that reuses the same handler during development.

Other options remain possible later, but Vercel is the smallest move from the current repository shape.

## Current Endpoint

- Route: `POST /api/ai-chat`
- Source: `api/ai-chat.ts`
- Frontend caller: `src/services/aiChatService.ts`
- Local default URL: `/api/ai-chat`
- Optional production/native override: `VITE_ACE_AI_API_URL`

Success response:

```json
{ "reply": "..." }
```

Safe error response:

```json
{ "error": "clear safe error message" }
```

## Vercel Project Settings

The repository includes `vercel.json` with:

- Framework preset: Vite
- Build command: `npm run build`
- Output directory: `dist`

Suggested dashboard settings:

- Install command: default npm install
- Production branch: `master`, unless the branch strategy changes later

## Required Environment Variables

Frontend/public variables:

- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`
- `VITE_ACE_AI_API_URL`

Backend-only variables:

- `AI_PROVIDER`
- `AWS_BEARER_TOKEN_BEDROCK`
- `BEDROCK_REGION`
- `BEDROCK_MODEL_ID`
- `ACE_AI_ALLOWED_ORIGINS`
- Optional `OPENAI_API_KEY`
- Optional `OPENAI_MODEL`
- `UPSTASH_REDIS_REST_URL`
- `UPSTASH_REDIS_REST_TOKEN`

Supabase bearer tokens are verified server-side against the Supabase Auth user endpoint using the public Supabase URL and anon key. The frontend attaches the signed-in user's access token to `/api/ai-chat`. Do not use or add a Supabase service-role key.

Production requires both Upstash Redis REST variables. The endpoint fails closed if shared usage controls are unavailable. Its atomic Redis limits allow up to 5 requests per user per minute, 40 requests and 40,000 input characters per user per UTC day, and 1,000 requests and 1,000,000 input characters globally per UTC day. Messages are capped at 4,000 characters each, 12,000 total input characters, and 900 provider output tokens. Local development uses an in-memory limiter when Upstash is not configured.

Recommended first production AI provider:

```env
AI_PROVIDER=bedrock
BEDROCK_REGION=us-east-1
BEDROCK_MODEL_ID=amazon.nova-lite-v1:0
```

Set `AWS_BEARER_TOKEN_BEDROCK` in the deployment platform dashboard only. Do not commit it.

Recommended hosted/native CORS allow-list:

```env
ACE_AI_ALLOWED_ORIGINS=https://your-production-domain.example,capacitor://localhost,https://localhost,http://localhost
```

Use the real deployed web origin in place of `https://your-production-domain.example`. This value is not a secret, but it should still be configured carefully to reduce unwanted browser-based calls to the hosted AI endpoint.

## Native App URL Requirement

For hosted web on Vercel, the frontend can call:

```text
/api/ai-chat
```

For a packaged Capacitor native app, configure:

```env
VITE_ACE_AI_API_URL=https://your-production-domain.example/api/ai-chat
```

This is safe because it is only a public endpoint URL. It is not an API key.

## Manual Deployment Steps

1. Import the GitHub repo into Vercel.
2. Confirm Vercel reads `vercel.json`: Vite, `npm run build`, output `dist`.
3. Add Supabase public env values.
4. Add backend-only Bedrock env values.
5. Create an Upstash Redis database and add `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` as backend-only environment values.
6. Add `ACE_AI_ALLOWED_ORIGINS` with the deployed web origin and Capacitor local origins. CORS is only a browser access rule; every request still requires a verified Supabase user token.
7. Deploy.
8. Open the deployed app and sign in.
9. Test Ace AI with a short prompt, then confirm unauthenticated calls fail and usage limits are enforced.
10. If using native builds, set `VITE_ACE_AI_API_URL` to the deployed `/api/ai-chat` URL before `npm run build` and `npm run cap:sync`.

## Safe Endpoint Test

After deployment:

```bash
curl -X POST https://your-production-domain.example/api/ai-chat \
  -H "Content-Type: application/json" \
  -d "{\"message\":\"Say hello from Ace Domain in one sentence.\"}"
```

Expected shape:

```json
{ "reply": "..." }
```

If the response is:

```json
{ "error": "..." }
```

check provider env values, model access, region, and deployment logs. Do not print keys.

## Safety Rules

- Do not expose Bedrock or OpenAI keys with a `VITE_` prefix.
- Do not commit `.env`.
- Do not print full env values in logs or docs.
- Do not use Supabase service-role keys in frontend code.
- Keep Ace AI separate from user-to-user chat.
- Keep demo/local fallback available.
- Keep `ACE_AI_ALLOWED_ORIGINS` limited to the deployed web origin and native app origins.

## Remaining Production Work

- Deploy Ace AI backend and confirm the production route.
- Set `VITE_ACE_AI_API_URL` for native builds.
- Run `npm run lint`, `npx tsc -b --pretty false`, `npm run build`, and `npm run cap:sync`.
- Test on a physical Android phone when available.
- Later, test iOS through macOS/Xcode.
