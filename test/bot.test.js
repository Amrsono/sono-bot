import test from 'node:test';
import assert from 'node:assert/strict';
import { initDatabase } from '../src/db.js';
import { handleInboundMessage } from '../src/botEngine.js';
import { getAvailableSlots } from '../src/availability.js';
import { extractWhatsAppMessages } from '../src/whatsapp.js';
import { createApp } from '../src/server.js';
import vercelHandler from '../api/index.js';

async function getBiz(db, id) {
  return db.get('SELECT * FROM businesses WHERE id = ?', id);
}

test('Arabic dialect voice note builds clean cart + InstaPay checkout', async () => {
  const db = await initDatabase(':memory:');
  const cafe = await getBiz(db, 'cairo-brew');

  let res = await handleInboundMessage(db, cafe, {
    phone: '+201009998877',
    name: 'Omar',
    msgType: 'audio',
    text: 'عايز اتنين شاورما فراخ زيادة تومية و واحد سبانش لاتيه',
  });
  assert.equal(res.state, 'browsing_menu');
  assert.match(res.text, /2x \*Chicken Shawarma Wrap\*/);
  assert.match(res.text, /Extra Toumeya/);
  assert.match(res.text, /1x \*Iced Spanish Latte\*/);

  res = await handleInboundMessage(db, cafe, {
    phone: '+201009998877',
    name: 'Omar',
    text: 'cart_checkout',
  });
  assert.equal(res.state, 'choose_fulfillment');

  res = await handleInboundMessage(db, cafe, {
    phone: '+201009998877',
    name: 'Omar',
    text: '1',
  });
  assert.equal(res.state, 'choose_payment');

  res = await handleInboundMessage(db, cafe, {
    phone: '+201009998877',
    name: 'Omar',
    text: 'pay_instapay',
  });
  assert.equal(res.state, 'idle');
  assert.match(res.text, /cairobrew@instapay/);

  const order = await db.get(
    'SELECT * FROM orders WHERE customer_phone = ? ORDER BY created_at DESC LIMIT 1',
    '+201009998877'
  );
  assert.equal(order.payment_method, 'instapay');
  assert.equal(order.payment_status, 'awaiting_verification');
  assert.equal(order.source, 'voice');
  assert.equal(order.total, 325);
});

test('Ambiguous voice note triggers confidence-gated human handoff instead of guessing', async () => {
  const db = await initDatabase(':memory:');
  const cafe = await getBiz(db, 'cairo-brew');

  const res = await handleInboundMessage(db, cafe, {
    phone: '+201008887766',
    name: 'Heba',
    msgType: 'audio',
    text: 'عايز حاجة ساقعة و زي المرة اللي فاتت',
  });
  assert.equal(res.state, 'human_handoff');
  assert.match(res.text, /نأكد الطلب/);

  const session = await db.get(
    'SELECT * FROM sessions WHERE business_id = ? AND customer_phone = ?',
    'cairo-brew',
    '+201008887766'
  );
  assert.equal(session.state, 'human_handoff');
  assert.ok(session.handoff_reason.length > 0);
});

test('One-tap "The Usual" reorder + Fawry payment code works for returning customer', async () => {
  const db = await initDatabase(':memory:');
  const cafe = await getBiz(db, 'cairo-brew');

  let res = await handleInboundMessage(db, cafe, {
    phone: '+201001112233',
    name: 'Nourhan',
    text: 'hi',
  });
  assert.ok(res.buttons.some((b) => b.id === 'reorder_usual'));

  res = await handleInboundMessage(db, cafe, {
    phone: '+201001112233',
    name: 'Nourhan',
    text: 'reorder_usual',
  });
  assert.equal(res.state, 'choose_fulfillment');
  assert.match(res.text, /Loaded Your Usual/);

  res = await handleInboundMessage(db, cafe, {
    phone: '+201001112233',
    name: 'Nourhan',
    text: '1',
  });
  assert.equal(res.state, 'choose_payment');

  res = await handleInboundMessage(db, cafe, {
    phone: '+201001112233',
    name: 'Nourhan',
    text: 'pay_fawry',
  });
  assert.equal(res.state, 'idle');
  assert.match(res.text, /Fawry Pay Code/);
});

test('Booking flow creates booking and prevents overlapping double-booking', async () => {
  const db = await initDatabase(':memory:');
  const salon = await getBiz(db, 'glow-salon');
  const fixedNow = new Date('2026-12-01T10:00:00Z');

  let res = await handleInboundMessage(db, salon, {
    phone: '+201011112222',
    name: 'Sam',
    text: 'hi',
    nowDate: fixedNow,
  });
  assert.equal(res.state, 'choose_service');

  res = await handleInboundMessage(db, salon, {
    phone: '+201011112222',
    name: 'Sam',
    text: '1',
    nowDate: fixedNow,
  });
  assert.equal(res.state, 'choose_date');

  res = await handleInboundMessage(db, salon, {
    phone: '+201011112222',
    name: 'Sam',
    text: '1',
    nowDate: fixedNow,
  });
  assert.equal(res.state, 'choose_time');

  res = await handleInboundMessage(db, salon, {
    phone: '+201011112222',
    name: 'Sam',
    text: '10:00',
    nowDate: fixedNow,
  });
  assert.equal(res.state, 'confirm_booking');

  res = await handleInboundMessage(db, salon, {
    phone: '+201011112222',
    name: 'Sam',
    text: 'yes',
    nowDate: fixedNow,
  });
  assert.equal(res.state, 'idle');

  const slots = await getAvailableSlots(db, salon, '2026-12-01', 30);
  assert.ok(!slots.includes('10:00'));
  assert.ok(!slots.includes('10:30'));
  assert.ok(slots.includes('11:00'));
});

test('Analytics, Win-Back, Menu Photo Import, and Meta Webhook APIs work end-to-end', async () => {
  const db = await initDatabase(':memory:');
  const server = createApp(db);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const analyticsRes = await fetch(`${baseUrl}/api/businesses/cairo-brew/analytics`);
    assert.equal(analyticsRes.status, 200);
    const analytics = await analyticsRes.json();
    assert.ok(analytics.revenue > 0);
    assert.ok(analytics.profit > 0);
    assert.ok(analytics.items.length >= 3);

    const custRes = await fetch(`${baseUrl}/api/businesses/cairo-brew/customers?quietDays=14`);
    const quiet = await custRes.json();
    assert.equal(quiet.length, 2);

    const wbRes = await fetch(`${baseUrl}/api/businesses/cairo-brew/winback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phones: [quiet[0].phone] }),
    });
    const wbJson = await wbRes.json();
    assert.equal(wbJson.sent, 1);

    const impRes = await fetch(`${baseUrl}/api/businesses/cairo-brew/import-menu`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sample: true, save: true }),
    });
    const impJson = await impRes.json();
    assert.equal(impJson.saved, true);
    assert.equal(impJson.items.length, 3);

    const extracted = extractWhatsAppMessages({
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: 'demo-cairo-brew' },
                contacts: [{ wa_id: '201001112233', profile: { name: 'Nourhan' } }],
                messages: [{ id: 'wamid.1', from: '201001112233', type: 'audio', audio: { id: 'media-1', mime_type: 'audio/ogg' } }],
              },
            },
          ],
        },
      ],
    });
    assert.equal(extracted[0].msgType, 'audio');
    assert.equal(extracted[0].mediaId, 'media-1');
    // 5. Per-business Meta Access Token is stored securely and masked in GET responses
    const patchTokenRes = await fetch(`${baseUrl}/api/businesses/cairo-brew`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ whatsapp_access_token: 'EAAG-secret-client-token' }),
    });
    assert.equal(patchTokenRes.status, 200);
    const patched = await patchTokenRes.json();
    assert.equal(patched.has_access_token, true);
    assert.equal(patched.whatsapp_access_token, undefined);

    // Subsequent save with blank token preserves existing token
    const patchBlankRes = await fetch(`${baseUrl}/api/businesses/cairo-brew`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Cairo Brew & Bites', whatsapp_access_token: '' }),
    });
    const patchedBlank = await patchBlankRes.json();
    assert.equal(patchedBlank.has_access_token, true);

    // 6. Catalog item creation and editing (name, description, price, cost, aliases, photo)
    const createItemRes = await fetch(`${baseUrl}/api/businesses/cairo-brew/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Grilled Shrimp',
        aliases: 'جمبري مشوي',
        description: 'Fresh grilled shrimp',
        price: 410,
        cost_price: 400,
        photo: 'https://example.com/shrimp.jpg',
      }),
    });
    assert.equal(createItemRes.status, 201);
    const createdItem = await createItemRes.json();
    assert.equal(createdItem.photo, 'https://example.com/shrimp.jpg');

    const editItemRes = await fetch(`${baseUrl}/api/items/${createdItem.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Jumbo Grilled Shrimp',
        aliases: 'جمبري جامبو',
        description: 'Charcoal-grilled jumbo shrimp with lemon butter',
        price: 450,
        cost_price: 380,
        photo: 'data:image/jpeg;base64,ZmFrZQ==',
      }),
    });
    assert.equal(editItemRes.status, 200);
    const editedItem = await editItemRes.json();
    assert.equal(editedItem.name, 'Jumbo Grilled Shrimp');
    assert.equal(editedItem.description, 'Charcoal-grilled jumbo shrimp with lemon butter');
    assert.equal(editedItem.price, 450);
    assert.equal(editedItem.cost_price, 380);
    assert.equal(editedItem.aliases, 'جمبري جامبو');
    assert.equal(editedItem.photo, 'data:image/jpeg;base64,ZmFrZQ==');
  } finally {
    server.close();
  }
});

test('Vercel serverless handler responds to GET /webhook verification', async () => {
  process.env.DB_PATH = ':memory:';
  let statusCode = 0;
  let body = '';
  const mockReq = {
    url: '/webhook?hub.mode=subscribe&hub.verify_token=sono-verify-2026&hub.challenge=vercel-ok',
    method: 'GET',
    headers: { host: 'sono.vercel.app' },
  };
  const mockRes = {
    writeHead(code) {
      statusCode = code;
    },
    end(chunk) {
      body = String(chunk || '');
    },
  };

  await vercelHandler(mockReq, mockRes);
  assert.equal(statusCode, 200);
  assert.equal(body, 'vercel-ok');
});
