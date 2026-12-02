# Next Steps — Meta WhatsApp Cloud API Setup

> Created: 2026-12-02

The codebase already includes the webhook endpoints (`GET /webhook` and `POST /webhook` in `src/server.js`), Meta Cloud API client (`src/whatsapp.js`), and per-business credential fields (`phone_number_id`, `whatsapp_access_token`, `verify_token`).

## 1. Create the Meta App & Get Test Credentials
- [ ] Go to [Meta for Developers](https://developers.facebook.com/) → **My Apps** → **Create App**.
- [ ] Choose **Other** → **Business** (or **Connect with customers through WhatsApp**).
- [ ] Add the **WhatsApp** product in the App Dashboard.
- [ ] Open **WhatsApp → API Setup**:
  - [ ] Copy the **Phone number ID** (Meta test number, or your own number).
  - [ ] Copy the **Temporary access token** (later replace with a permanent System User token for production).
  - [ ] Under **To**, add your personal WhatsApp number as a test recipient and verify the OTP.

## 2. Choose Your Public HTTPS Endpoint
Meta requires a public `https://` URL for `/webhook`:
- [ ] **Option A (Deployed — e.g. Vercel):** Use `https://<your-domain>/webhook`.
- [ ] **Option B (Local testing):** Run `npm start` (port `3000`) and expose it with a tunnel:
  - `ngrok http 3000` or `cloudflared tunnel --url http://localhost:3000`

## 3. Configure the App & Verify Webhook
- [ ] Enter **Phone Number ID** and **Access Token** in the dashboard's **Settings & Webhook** tab for your business (or create `.env` from `.env.example` for local testing).
- [ ] In Meta (**WhatsApp → Configuration → Webhook → Edit**):
  - **Callback URL:** `https://<your-domain>/webhook`
  - **Verify token:** `sono-verify-2026` (or the value in `WHATSAPP_VERIFY_TOKEN` / business `verify_token`)
- [ ] Click **Verify and save**.
- [ ] Under **Webhook fields**, subscribe to **`messages`**.

## 4. Smoke Test
- [ ] Send a message from your verified test WhatsApp number to the Meta test number.
- [ ] Confirm the bot replies and the message appears in the dashboard.
