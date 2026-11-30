import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDatabase } from './db.js';
import { handleInboundMessage, logMessage } from './botEngine.js';
import {
  downloadWhatsAppMedia,
  extractWhatsAppMessages,
  sendWhatsAppMessage,
} from './whatsapp.js';
import { extractMenuFromPhoto } from './ai.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

async function readJsonBody(req) {
  // Vercel may pre-parse req.body
  if (req.body && typeof req.body === 'object') {
    return req.body;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) {
      throw new Error('Payload too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || `biz-${Date.now()}`;
}

function sanitizeBusiness(b) {
  if (!b) return b;
  const { whatsapp_access_token, ...rest } = b;
  return { ...rest, has_access_token: Boolean(whatsapp_access_token) };
}

export function createRequestHandler(db) {
  return async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const method = req.method;

      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          node: process.version,
          tursoConfigured: Boolean(process.env.TURSO_DATABASE_URL && process.env.TURSO_AUTH_TOKEN),
        });
      }

      // 1. Meta WhatsApp Webhook Verification
      if (method === 'GET' && pathname === '/webhook') {
        const mode = url.searchParams.get('hub.mode');
        const token = url.searchParams.get('hub.verify_token');
        const challenge = url.searchParams.get('hub.challenge') || '';
        const envToken = process.env.WHATSAPP_VERIFY_TOKEN || 'sono-verify-2026';

        const matchingBiz = await db.get(
          'SELECT id FROM businesses WHERE verify_token = ? LIMIT 1',
          token || ''
        );

        if (mode === 'subscribe' && (token === envToken || matchingBiz)) {
          return sendText(res, 200, challenge);
        }
        return sendText(res, 403, 'Verification failed');
      }

      // 2. Meta WhatsApp Incoming Messages
      if (method === 'POST' && pathname === '/webhook') {
        const payload = await readJsonBody(req);
        const inbound = extractWhatsAppMessages(payload);

        for (const msg of inbound) {
          let business = await db.get(
            'SELECT * FROM businesses WHERE phone_number_id = ? LIMIT 1',
            msg.phoneNumberId
          );
          if (!business) {
            business = await db.get('SELECT * FROM businesses ORDER BY created_at ASC LIMIT 1');
          }
          if (!business) continue;

          let audioBase64 = '';
          let mimeType = msg.mimeType || 'audio/ogg';
          if (msg.msgType === 'audio' && msg.mediaId) {
            const media = await downloadWhatsAppMedia(msg.mediaId, business.whatsapp_access_token);
            if (media) {
              audioBase64 = media.base64;
              mimeType = media.mimeType;
            }
          }

          const result = await handleInboundMessage(db, business, {
            phone: msg.phone,
            name: msg.name,
            text: msg.text,
            msgType: msg.msgType,
            audioBase64,
            mimeType,
          });

          if (result.text) {
            await sendWhatsAppMessage({
              phoneNumberId: msg.phoneNumberId || business.phone_number_id,
              accessToken: business.whatsapp_access_token,
              to: msg.phone,
              text: result.text,
              buttons: result.buttons,
            });
          }
        }

        return sendJson(res, 200, { status: 'ok', processed: inbound.length });
      }

      // 3. Simulator Endpoint
      if (method === 'POST' && pathname === '/api/simulate') {
        const body = await readJsonBody(req);
        const business = await db.get('SELECT * FROM businesses WHERE id = ?', body.businessId);
        if (!business) return sendJson(res, 404, { error: 'Business not found' });

        const phone = String(body.phone || '+201001112233').trim();
        const name = String(body.name || '').trim();
        const text = String(body.text || '').trim();
        const msgType = body.msgType === 'audio' ? 'audio' : 'text';

        if (!text && !body.audioBase64) {
          return sendJson(res, 400, { error: 'Message text or audio is required' });
        }

        const reply = await handleInboundMessage(db, business, {
          phone,
          name,
          text,
          msgType,
          audioBase64: body.audioBase64 || '',
          mimeType: body.mimeType || 'audio/ogg',
        });

        const messages = await db.all(
          'SELECT * FROM messages WHERE business_id = ? AND customer_phone = ? ORDER BY id ASC',
          business.id,
          phone
        );

        return sendJson(res, 200, { reply, messages });
      }

      if (method === 'GET' && pathname === '/api/messages') {
        const businessId = url.searchParams.get('businessId');
        const phone = url.searchParams.get('phone');
        if (!businessId || !phone) return sendJson(res, 400, { error: 'businessId and phone required' });

        const messages = await db.all(
          'SELECT * FROM messages WHERE business_id = ? AND customer_phone = ? ORDER BY id ASC',
          businessId,
          phone
        );
        const session = await db.get(
          'SELECT * FROM sessions WHERE business_id = ? AND customer_phone = ?',
          businessId,
          phone
        );

        return sendJson(res, 200, { messages, session: session || null });
      }

      if (method === 'POST' && pathname === '/api/messages/reset') {
        const body = await readJsonBody(req);
        if (!body.businessId || !body.phone) {
          return sendJson(res, 400, { error: 'businessId and phone required' });
        }
        await db.run(
          'DELETE FROM messages WHERE business_id = ? AND customer_phone = ?',
          body.businessId,
          body.phone
        );
        await db.run(
          'DELETE FROM sessions WHERE business_id = ? AND customer_phone = ?',
          body.businessId,
          body.phone
        );
        return sendJson(res, 200, { ok: true });
      }

      // 4. Businesses CRUD
      if (method === 'GET' && pathname === '/api/businesses') {
        const rows = await db.all('SELECT * FROM businesses ORDER BY created_at ASC');
        const enriched = await Promise.all(
          rows.map(async (b) => {
            const itemCount = (
              await db.get(
                'SELECT COUNT(*) AS cnt FROM catalog_items WHERE business_id = ? AND active = 1',
                b.id
              )
            ).cnt;
            const activeCount =
              b.type === 'booking'
                ? (
                    await db.get(
                      "SELECT COUNT(*) AS cnt FROM bookings WHERE business_id = ? AND status = 'confirmed'",
                      b.id
                    )
                  ).cnt
                : (
                    await db.get(
                      "SELECT COUNT(*) AS cnt FROM orders WHERE business_id = ? AND status IN ('pending','preparing','ready')",
                      b.id
                    )
                  ).cnt;
            return { ...sanitizeBusiness(b), itemCount, activeCount };
          })
        );
        return sendJson(res, 200, enriched);
      }

      if (method === 'POST' && pathname === '/api/businesses') {
        const body = await readJsonBody(req);
        if (!body.name || !body.type || !body.category) {
          return sendJson(res, 400, { error: 'name, type, and category are required' });
        }
        let id = slugify(body.id || body.name);
        const exists = await db.get('SELECT id FROM businesses WHERE id = ?', id);
        if (exists) id = `${id}-${Math.floor(Math.random() * 900 + 100)}`;

        const now = new Date().toISOString();
        const welcome =
          body.welcome_message ||
          `Welcome to ${body.name}! Reply with a number below or send a voice note.`;

        await db.run(
          `INSERT INTO businesses (
            id, name, type, category, currency, welcome_message,
            phone_number_id, whatsapp_access_token, verify_token, open_hour, close_hour,
            slot_interval_min, working_days, delivery_fee,
            instapay_handle, fawry_merchant_code, payment_methods, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          body.name.trim(),
          body.type,
          body.category,
          body.currency || 'EGP ',
          welcome,
          body.phone_number_id || '',
          body.whatsapp_access_token || '',
          body.verify_token || 'sono-verify-2026',
          Number(body.open_hour ?? 9),
          Number(body.close_hour ?? 22),
          Number(body.slot_interval_min ?? 30),
          JSON.stringify(body.working_days || [0, 1, 2, 3, 4, 5, 6]),
          Number(body.delivery_fee ?? 0),
          body.instapay_handle || `${id}@instapay`,
          body.fawry_merchant_code || '78412',
          JSON.stringify(body.payment_methods || ['instapay', 'fawry', 'cod']),
          now
        );

        return sendJson(
          res,
          201,
          sanitizeBusiness(await db.get('SELECT * FROM businesses WHERE id = ?', id))
        );
      }

      const bizPatchMatch = pathname.match(/^\/api\/businesses\/([^/]+)$/);
      if (bizPatchMatch) {
        const bizId = decodeURIComponent(bizPatchMatch[1]);
        const existing = await db.get('SELECT * FROM businesses WHERE id = ?', bizId);
        if (!existing) return sendJson(res, 404, { error: 'Business not found' });

        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const nextToken = body.clear_access_token
            ? ''
            : body.whatsapp_access_token
            ? String(body.whatsapp_access_token).trim()
            : existing.whatsapp_access_token;

          await db.run(
            `UPDATE businesses SET
              name = ?, currency = ?, welcome_message = ?,
              phone_number_id = ?, whatsapp_access_token = ?, verify_token = ?,
              open_hour = ?, close_hour = ?, slot_interval_min = ?,
              working_days = ?, delivery_fee = ?,
              instapay_handle = ?, fawry_merchant_code = ?
             WHERE id = ?`,
            body.name ?? existing.name,
            body.currency ?? existing.currency,
            body.welcome_message ?? existing.welcome_message,
            body.phone_number_id ?? existing.phone_number_id,
            nextToken,
            body.verify_token ?? existing.verify_token,
            Number(body.open_hour ?? existing.open_hour),
            Number(body.close_hour ?? existing.close_hour),
            Number(body.slot_interval_min ?? existing.slot_interval_min),
            body.working_days ? JSON.stringify(body.working_days) : existing.working_days,
            Number(body.delivery_fee ?? existing.delivery_fee),
            body.instapay_handle ?? existing.instapay_handle,
            body.fawry_merchant_code ?? existing.fawry_merchant_code,
            bizId
          );
          return sendJson(
            res,
            200,
            sanitizeBusiness(await db.get('SELECT * FROM businesses WHERE id = ?', bizId))
          );
        }

        if (method === 'DELETE') {
          await db.run('DELETE FROM businesses WHERE id = ?', bizId);
          return sendJson(res, 200, { deleted: true });
        }
      }

      // 5. Catalog Items CRUD + Menu Photo Import
      const bizItemsMatch = pathname.match(/^\/api\/businesses\/([^/]+)\/items$/);
      if (bizItemsMatch) {
        const bizId = decodeURIComponent(bizItemsMatch[1]);
        if (method === 'GET') {
          const items = await db.all(
            'SELECT * FROM catalog_items WHERE business_id = ? ORDER BY sort_order ASC, id ASC',
            bizId
          );
          return sendJson(res, 200, items);
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          if (!body.name) return sendJson(res, 400, { error: 'Item name is required' });
          const info = await db.run(
            `INSERT INTO catalog_items (
              business_id, name, aliases, description, price, cost_price,
              duration_min, modifiers_json, photo, sold_out, active, sort_order
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?)`,
            bizId,
            body.name.trim(),
            body.aliases || '',
            body.description || '',
            Number(body.price ?? 0),
            Number(body.cost_price ?? 0),
            Number(body.duration_min ?? 30),
            JSON.stringify(body.modifiers || []),
            typeof body.photo === 'string' ? body.photo.trim() : '',
            Number(body.sort_order ?? 99)
          );
          return sendJson(
            res,
            201,
            await db.get('SELECT * FROM catalog_items WHERE id = ?', info.lastInsertRowid)
          );
        }
      }

      const importMenuMatch = pathname.match(/^\/api\/businesses\/([^/]+)\/import-menu$/);
      if (importMenuMatch && method === 'POST') {
        const bizId = decodeURIComponent(importMenuMatch[1]);
        const biz = await db.get('SELECT * FROM businesses WHERE id = ?', bizId);
        if (!biz) return sendJson(res, 404, { error: 'Business not found' });

        const body = await readJsonBody(req);
        const extracted = await extractMenuFromPhoto({
          imageBase64: body.imageBase64 || '',
          mimeType: body.mimeType || 'image/jpeg',
          rawText: body.rawText || '',
          sample: Boolean(body.sample),
        });

        if (body.save && extracted.length > 0) {
          let order = 10;
          for (const item of extracted) {
            await db.run(
              `INSERT INTO catalog_items (
                business_id, name, aliases, description, price, cost_price,
                duration_min, modifiers_json, sold_out, active, sort_order
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?)`,
              bizId,
              item.name,
              item.aliases || '',
              item.description || '',
              Number(item.price || 0),
              Number(item.cost_price || 0),
              Number(item.duration_min || 30),
              JSON.stringify(item.modifiers || []),
              order++
            );
          }
        }

        return sendJson(res, 200, { items: extracted, saved: Boolean(body.save) });
      }

      const itemMatch = pathname.match(/^\/api\/items\/(\d+)$/);
      if (itemMatch) {
        const itemId = Number(itemMatch[1]);
        const existing = await db.get('SELECT * FROM catalog_items WHERE id = ?', itemId);
        if (!existing) return sendJson(res, 404, { error: 'Item not found' });

        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const nextName =
            typeof body.name === 'string' && body.name.trim() ? body.name.trim() : existing.name;
          await db.run(
            `UPDATE catalog_items SET
              name = ?, aliases = ?, description = ?, price = ?, cost_price = ?,
              duration_min = ?, photo = ?, sold_out = ?, active = ?
             WHERE id = ?`,
            nextName,
            body.aliases ?? existing.aliases,
            body.description ?? existing.description,
            Number(body.price ?? existing.price),
            Number(body.cost_price ?? existing.cost_price),
            Number(body.duration_min ?? existing.duration_min),
            body.photo !== undefined ? String(body.photo || '').trim() : existing.photo || '',
            body.sold_out !== undefined ? (body.sold_out ? 1 : 0) : existing.sold_out,
            body.active !== undefined ? (body.active ? 1 : 0) : existing.active,
            itemId
          );
          return sendJson(res, 200, await db.get('SELECT * FROM catalog_items WHERE id = ?', itemId));
        }

        if (method === 'DELETE') {
          await db.run('DELETE FROM catalog_items WHERE id = ?', itemId);
          return sendJson(res, 200, { deleted: true });
        }
      }

      // 6. Bookings & Orders + Payment Verification
      const bizBookingsMatch = pathname.match(/^\/api\/businesses\/([^/]+)\/bookings$/);
      if (bizBookingsMatch && method === 'GET') {
        const bizId = decodeURIComponent(bizBookingsMatch[1]);
        const rows = await db.all(
          'SELECT * FROM bookings WHERE business_id = ? ORDER BY date ASC, time_slot ASC',
          bizId
        );
        return sendJson(res, 200, rows);
      }

      const bookingStatusMatch = pathname.match(/^\/api\/bookings\/([^/]+)$/);
      if (bookingStatusMatch && method === 'PATCH') {
        const bookingId = decodeURIComponent(bookingStatusMatch[1]);
        const booking = await db.get('SELECT * FROM bookings WHERE id = ?', bookingId);
        if (!booking) return sendJson(res, 404, { error: 'Booking not found' });

        const body = await readJsonBody(req);
        const nextStatus = body.status ?? booking.status;
        const nextPayStatus = body.payment_status ?? booking.payment_status;
        const paidAt =
          nextPayStatus === 'paid' && !booking.paid_at ? new Date().toISOString() : booking.paid_at;

        await db.run(
          'UPDATE bookings SET status = ?, payment_status = ?, paid_at = ? WHERE id = ?',
          nextStatus,
          nextPayStatus,
          paidAt,
          bookingId
        );

        if (body.notify) {
          const biz = await db.get('SELECT * FROM businesses WHERE id = ?', booking.business_id);
          const msg = `Update from *${biz.name}*: Your booking *${booking.id}* (${booking.service_name} on ${booking.date} at ${booking.time_slot}) is now *${nextStatus.toUpperCase()}*.`;
          await logMessage(db, biz.id, booking.customer_phone, 'outbound', msg);
          await sendWhatsAppMessage({
            phoneNumberId: biz.phone_number_id,
            accessToken: biz.whatsapp_access_token,
            to: booking.customer_phone,
            text: msg,
          });
        }

        return sendJson(res, 200, await db.get('SELECT * FROM bookings WHERE id = ?', bookingId));
      }

      const bizOrdersMatch = pathname.match(/^\/api\/businesses\/([^/]+)\/orders$/);
      if (bizOrdersMatch && method === 'GET') {
        const bizId = decodeURIComponent(bizOrdersMatch[1]);
        const rows = await db.all(
          'SELECT * FROM orders WHERE business_id = ? ORDER BY created_at DESC',
          bizId
        );
        return sendJson(res, 200, rows);
      }

      const orderStatusMatch = pathname.match(/^\/api\/orders\/([^/]+)$/);
      if (orderStatusMatch && method === 'PATCH') {
        const orderId = decodeURIComponent(orderStatusMatch[1]);
        const order = await db.get('SELECT * FROM orders WHERE id = ?', orderId);
        if (!order) return sendJson(res, 404, { error: 'Order not found' });

        const body = await readJsonBody(req);
        const nextStatus = body.status ?? order.status;
        const nextPayStatus = body.payment_status ?? order.payment_status;
        const paidAt =
          nextPayStatus === 'paid' && !order.paid_at ? new Date().toISOString() : order.paid_at;

        await db.run(
          'UPDATE orders SET status = ?, payment_status = ?, paid_at = ? WHERE id = ?',
          nextStatus,
          nextPayStatus,
          paidAt,
          orderId
        );

        if (body.notify) {
          const biz = await db.get('SELECT * FROM businesses WHERE id = ?', order.business_id);
          const msg =
            body.payment_status === 'paid' && body.status === undefined
              ? `✅ Payment verified by *${biz.name}* for Order *${order.id}*! Thank you.`
              : `Update from *${biz.name}*: Your order *${order.id}* is now *${nextStatus.toUpperCase()}*!`;
          await logMessage(db, biz.id, order.customer_phone, 'outbound', msg);
          await sendWhatsAppMessage({
            phoneNumberId: biz.phone_number_id,
            accessToken: biz.whatsapp_access_token,
            to: order.customer_phone,
            text: msg,
          });
        }

        return sendJson(res, 200, await db.get('SELECT * FROM orders WHERE id = ?', orderId));
      }

      // 7. Margin-Aware Analytics
      const analyticsMatch = pathname.match(/^\/api\/businesses\/([^/]+)\/analytics$/);
      if (analyticsMatch && method === 'GET') {
        const bizId = decodeURIComponent(analyticsMatch[1]);
        const biz = await db.get('SELECT * FROM businesses WHERE id = ?', bizId);
        if (!biz) return sendJson(res, 404, { error: 'Business not found' });

        const analytics = await computeMarginAnalytics(db, biz);
        return sendJson(res, 200, analytics);
      }

      // 8. Customers & Win-Back Campaigns
      const customersMatch = pathname.match(/^\/api\/businesses\/([^/]+)\/customers$/);
      if (customersMatch && method === 'GET') {
        const bizId = decodeURIComponent(customersMatch[1]);
        const quietDays = Number(url.searchParams.get('quietDays') ?? 0);
        const customers = await getBusinessCustomers(db, bizId, quietDays);
        return sendJson(res, 200, customers);
      }

      const winbackMatch = pathname.match(/^\/api\/businesses\/([^/]+)\/winback$/);
      if (winbackMatch && method === 'POST') {
        const bizId = decodeURIComponent(winbackMatch[1]);
        const biz = await db.get('SELECT * FROM businesses WHERE id = ?', bizId);
        if (!biz) return sendJson(res, 404, { error: 'Business not found' });

        const body = await readJsonBody(req);
        const phones = Array.isArray(body.phones) ? body.phones : [];
        let sentCount = 0;

        for (const phone of phones) {
          const lastOrder = await db.get(
            "SELECT * FROM orders WHERE business_id = ? AND customer_phone = ? AND status != 'cancelled' ORDER BY created_at DESC LIMIT 1",
            bizId,
            phone
          );

          const usual = lastOrder
            ? JSON.parse(lastOrder.items_json || '[]')
                .map((i) => `${i.qty}x ${i.name}`)
                .join(', ')
            : '';

          const text =
            body.message ||
            `👋 وحشتنا يا ${lastOrder?.customer_name || 'صديقنا'}! في *${biz.name}* فاكرين طلبك المعتاد${usual ? ` (${usual})` : ''}.\n\nاضغط تحت عشان تطلبه في ثانية واحدة!`;

          const buttons = usual
            ? [{ id: 'reorder_usual', title: 'Order The Usual' }]
            : [{ id: 'menu', title: 'View Menu' }];
          await logMessage(db, biz.id, phone, 'outbound', text, buttons);
          await sendWhatsAppMessage({
            phoneNumberId: biz.phone_number_id,
            accessToken: biz.whatsapp_access_token,
            to: phone,
            text,
            buttons,
          });
          sentCount++;
        }

        return sendJson(res, 200, { sent: sentCount });
      }

      // 9. Human Handoff Inbox
      const handoffMatch = pathname.match(/^\/api\/businesses\/([^/]+)\/handoffs$/);
      if (handoffMatch && method === 'GET') {
        const bizId = decodeURIComponent(handoffMatch[1]);
        const rows = await db.all(
          "SELECT * FROM sessions WHERE business_id = ? AND state = 'human_handoff' ORDER BY updated_at DESC",
          bizId
        );
        return sendJson(res, 200, rows);
      }

      const replyMatch = pathname.match(/^\/api\/businesses\/([^/]+)\/reply$/);
      if (replyMatch && method === 'POST') {
        const bizId = decodeURIComponent(replyMatch[1]);
        const biz = await db.get('SELECT * FROM businesses WHERE id = ?', bizId);
        if (!biz) return sendJson(res, 404, { error: 'Business not found' });

        const body = await readJsonBody(req);
        if (!body.phone || !body.text) {
          return sendJson(res, 400, { error: 'phone and text required' });
        }

        await logMessage(db, biz.id, body.phone, 'outbound', body.text);
        await sendWhatsAppMessage({
          phoneNumberId: biz.phone_number_id,
          accessToken: biz.whatsapp_access_token,
          to: body.phone,
          text: body.text,
        });

        if (body.resumeBot) {
          await db.run(
            "UPDATE sessions SET state = 'idle', handoff_reason = '' WHERE business_id = ? AND customer_phone = ?",
            biz.id,
            body.phone
          );
        }

        return sendJson(res, 200, { ok: true });
      }

      // 10. Static Assets (local dev; Vercel serves public/ directly via CDN)
      if (method === 'GET') {
        const safePath = pathname === '/' ? '/index.html' : pathname;
        const filePath = path.resolve(PUBLIC_DIR, `.${safePath}`);
        if (!filePath.startsWith(PUBLIC_DIR)) {
          return sendText(res, 403, 'Forbidden');
        }
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath);
          res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
          fs.createReadStream(filePath).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      console.error('Server error:', err);
      sendJson(res, 500, { error: err.message || 'Internal server error' });
    }
  };
}

export function createApp(db) {
  return http.createServer(createRequestHandler(db));
}

async function computeMarginAnalytics(db, biz) {
  const catalog = await db.all('SELECT * FROM catalog_items WHERE business_id = ?', biz.id);
  const catalogMap = new Map(catalog.map((c) => [c.id, c]));

  let revenue = 0;
  let cogs = 0;
  const paymentBreakdown = { paid: 0, awaiting_verification: 0, unpaid: 0 };
  const itemStats = new Map();

  if (biz.type === 'ordering') {
    const orders = await db.all(
      "SELECT * FROM orders WHERE business_id = ? AND status != 'cancelled'",
      biz.id
    );

    for (const o of orders) {
      revenue += Number(o.subtotal || 0);
      if (paymentBreakdown[o.payment_status] !== undefined) {
        paymentBreakdown[o.payment_status] += Number(o.total || 0);
      }
      const items = JSON.parse(o.items_json || '[]');
      for (const line of items) {
        const cat = catalogMap.get(line.item_id);
        const unitCost = Number(line.cost_price ?? cat?.cost_price ?? 0);
        const lineRev = Number(line.price || 0) * Number(line.qty || 1);
        const lineCost = unitCost * Number(line.qty || 1);
        cogs += lineCost;

        const prev = itemStats.get(line.name) || {
          name: line.name,
          qtySold: 0,
          revenue: 0,
          cogs: 0,
          profit: 0,
        };
        prev.qtySold += Number(line.qty || 1);
        prev.revenue += lineRev;
        prev.cogs += lineCost;
        prev.profit = prev.revenue - prev.cogs;
        itemStats.set(line.name, prev);
      }
    }
  } else {
    const bookings = await db.all(
      "SELECT * FROM bookings WHERE business_id = ? AND status != 'cancelled'",
      biz.id
    );

    for (const b of bookings) {
      const rev = Number(b.price || 0);
      const cost = Number(b.cost_price || catalogMap.get(b.service_id)?.cost_price || 0);
      revenue += rev;
      cogs += cost;
      if (paymentBreakdown[b.payment_status] !== undefined) {
        paymentBreakdown[b.payment_status] += rev;
      }

      const prev = itemStats.get(b.service_name) || {
        name: b.service_name,
        qtySold: 0,
        revenue: 0,
        cogs: 0,
        profit: 0,
      };
      prev.qtySold += 1;
      prev.revenue += rev;
      prev.cogs += cost;
      prev.profit = prev.revenue - prev.cogs;
      itemStats.set(b.service_name, prev);
    }
  }

  const profit = revenue - cogs;
  const marginPct = revenue > 0 ? Math.round((profit / revenue) * 100) : 0;

  const rankedItems = Array.from(itemStats.values())
    .map((it) => {
      const unitMarginPct = it.revenue > 0 ? Math.round((it.profit / it.revenue) * 100) : 0;
      let tag = 'Balanced';
      if (unitMarginPct >= 65 && it.qtySold >= 2) tag = 'High-Margin Star';
      else if (unitMarginPct >= 65 && it.qtySold < 2) tag = 'Hidden Gem (Promote!)';
      else if (unitMarginPct < 45 && it.qtySold >= 2) tag = 'Low-Margin Trap';
      return { ...it, unitMarginPct, tag };
    })
    .sort((a, b) => b.profit - a.profit);

  return { revenue, cogs, profit, marginPct, paymentBreakdown, items: rankedItems };
}

async function getBusinessCustomers(db, bizId, quietDays = 0) {
  const orders = await db.all(
    "SELECT * FROM orders WHERE business_id = ? AND status != 'cancelled' ORDER BY created_at DESC",
    bizId
  );

  const now = Date.now();
  const byPhone = new Map();

  for (const o of orders) {
    const existing = byPhone.get(o.customer_phone);
    const items = JSON.parse(o.items_json || '[]');
    const summary = items.map((i) => `${i.qty}x ${i.name}`).join(', ');
    if (!existing) {
      const daysSince = Math.floor((now - new Date(o.created_at).getTime()) / 86400000);
      byPhone.set(o.customer_phone, {
        phone: o.customer_phone,
        name: o.customer_name,
        lastOrderAt: o.created_at,
        daysSinceLastOrder: daysSince,
        lastOrderSummary: summary,
        totalSpend: Number(o.total || 0),
        orderCount: 1,
      });
    } else {
      existing.totalSpend += Number(o.total || 0);
      existing.orderCount += 1;
    }
  }

  return Array.from(byPhone.values())
    .filter((c) => c.daysSinceLastOrder >= quietDays)
    .sort((a, b) => b.daysSinceLastOrder - a.daysSinceLastOrder);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const db = await initDatabase();
  const server = createApp(db);
  server.listen(port, () => {
    console.log(`Sono WhatsApp Bot & Dashboard running at http://localhost:${port}`);
  });
}
