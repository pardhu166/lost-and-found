# Lost & Found Detective

A React, Tailwind CSS, Express, and SQLite app for reporting lost and found items, reviewing nearby matches, and safely verifying ownership.

## Run locally

1. Install Node.js 20.19+ or 22.12+.
2. Run `npm install`.
3. Copy `.env.example` to `.env`. Add a Gemini API key to enable the AI guider, hidden-detail extraction, background detective matching, and match notifications.
4. Run `npm run dev` and open `http://localhost:5173`.

The Vite server proxies `/api` and `/uploads` to the Express API on port 3001. The API initializes `data/detective.sqlite` and the `uploads/` directory automatically. A few sample reports are inserted into a new database.

The wizard calls `POST /api/ai/guide` as users type a description or add a photo. Suggestions and one clarifying tip return to the client; Found-item hidden details stay in server-side drafts and move into SQLite only when submitted. After submission, the detective agent compares time-valid, nearby opposite-type reports with Gemini structured JSON output. Scores of 75 or higher create a match and in-app notifications for both reporters.

Without `GEMINI_API_KEY`, reports can still be filed and matched using the local text/location fallback, but AI guidance and autonomous Gemini scans are unavailable. Email sign-in and claim verification use six-digit OTP codes; local development returns the demo code directly from the API response. Sample cases are available for trying the handover flow.

## Configuration

`GEMINI_API_KEY` enables Gemini 2.5 Flash for guided entry, visual summaries, structured background matching, and in-app match notifications. `JWT_SECRET` should be set to a persistent random value in deployments so sessions remain valid across restarts. Configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, and `SMTP_FROM` to deliver OTP email; production refuses to return demo OTPs when SMTP is unavailable. `PORT`, `CLIENT_ORIGIN`, and `PUBLIC_APP_URL` can be set for a different API port or deployment origin. Location search uses the free Nominatim service through `/api/geocode`, with a short server cache and one-request-per-second upstream throttle. Set `NOMINATIM_USER_AGENT` to a contactable app identifier for deployment and follow the Nominatim usage policy.

Uploaded images and the SQLite database are local development storage. Before a public deployment, add real user authentication, email verification, rate limiting, secure managed image storage, and a production database. The sample app identifies claimants by the name and email they enter and is not an identity provider.

## Commands

- `npm run dev`: start the API and frontend together.
- `npm run dev:api`: start only the API.
- `npm run dev:web`: start only the frontend.
- `npm run build`: create the production frontend bundle.
- `npm run lint`: run Oxlint.
