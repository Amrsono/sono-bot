# Sono WhatsApp — Booking & Ordering Platform for Small Businesses

A zero-dependency Node.js + SQLite platform built for **salons, clinics, and small shops** to take appointments and orders directly on WhatsApp, with an admin dashboard and a live WhatsApp simulator.

## Features

- **Two Bot Modes per Client**:
  - **Appointment Booking** (Salons, Clinics, Barbers): Service selection, working-day calendar, real-time slot availability, double-booking prevention, and `status` / `cancel` commands.
  - **Product Ordering** (Shops, Bakeries, Cafes): Numbered menu/catalog, quantity parsing (`1 x2`), cart management, Pickup vs. Delivery (+ delivery fee), and order tracking.
- **Human Handoff**: Customers can type `agent` or `help` to pause automated replies and appear in the dashboard's Handoff Inbox so staff can reply directly.
- **Multi-Client Agency Dashboard**: Manage multiple businesses, edit services/products, prices, hours, and view live bookings/orders.
- **Live WhatsApp Simulator**: Demo the exact flow to prospective clients in 30 seconds without waiting for Meta approval.
- **Official Meta WhatsApp Cloud API Ready**: Includes `GET /webhook` verification and `POST /webhook` interactive button/text handling.

## Quick Start

Requires **Node.js 24+** (uses built-in `node:sqlite`, `node:http`, and `node:test` — no `npm install` needed).

```bash
npm start
```

Open **http://localhost:3000** in your browser.

Run automated tests:

```bash
npm test
```

## Connecting Live WhatsApp (Meta Cloud API)

1. Deploy this app to any Node 24+ host with HTTPS (e.g., Railway, Render, Fly.io, or a VPS).
2. Set environment variables (see `.env.example`):
   - `WHATSAPP_ACCESS_TOKEN`: Your Meta permanent/system user access token.
   - `WHATSAPP_VERIFY_TOKEN`: Any secret string (default: `sono-verify-2026`).
3. In the **Settings & Webhook** tab for a client business, enter their **Meta Phone Number ID**.
4. In the Meta Developer Portal (**WhatsApp -> Configuration**):
   - Callback URL: `https://your-domain.com/webhook`
   - Verify Token: `sono-verify-2026`
   - Subscribe to the `messages` webhook field.
