import crypto from 'node:crypto';
import {
  formatDateLabel,
  getAvailableSlots,
  getUpcomingWorkingDates,
} from './availability.js';
import { parseVoiceOrder } from './ai.js';

function genRef(prefix) {
  return `${prefix}-${crypto.randomInt(1000, 9999)}`;
}

function genFawryRef() {
  return String(crypto.randomInt(10000000, 99999999));
}

function money(business, amount) {
  const num = Number(amount || 0);
  const formatted = num.toFixed(2).replace(/\.00$/, '');
  return `${business.currency || 'EGP '}${formatted}`;
}

async function getActiveItems(db, businessId) {
  return db.all(
    `SELECT * FROM catalog_items
     WHERE business_id = ? AND active = 1 AND sold_out = 0
     ORDER BY sort_order ASC, id ASC`,
    businessId
  );
}

async function getAllEnabledCatalog(db, businessId) {
  return db.all(
    `SELECT * FROM catalog_items
     WHERE business_id = ? AND active = 1
     ORDER BY sort_order ASC, id ASC`,
    businessId
  );
}

async function getLastOrder(db, businessId, phone) {
  return db.get(
    `SELECT * FROM orders
     WHERE business_id = ? AND customer_phone = ? AND status != 'cancelled'
     ORDER BY created_at DESC LIMIT 1`,
    businessId,
    phone
  );
}

async function getSession(db, businessId, phone, fallbackName = '') {
  let row = await db.get(
    'SELECT * FROM sessions WHERE business_id = ? AND customer_phone = ?',
    businessId,
    phone
  );

  if (!row) {
    const now = new Date().toISOString();
    await db.run(
      `INSERT INTO sessions (business_id, customer_phone, customer_name, state, draft_json, handoff_reason, updated_at)
       VALUES (?, ?, ?, 'idle', '{}', '', ?)`,
      businessId,
      phone,
      fallbackName,
      now
    );
    row = {
      business_id: businessId,
      customer_phone: phone,
      customer_name: fallbackName,
      state: 'idle',
      draft_json: '{}',
      handoff_reason: '',
      updated_at: now,
    };
  } else if (fallbackName && !row.customer_name) {
    await db.run(
      'UPDATE sessions SET customer_name = ? WHERE business_id = ? AND customer_phone = ?',
      fallbackName,
      businessId,
      phone
    );
    row.customer_name = fallbackName;
  }

  return {
    ...row,
    draft: JSON.parse(row.draft_json || '{}'),
  };
}

async function saveSession(db, businessId, phone, state, draft, customerName, handoffReason = '') {
  const now = new Date().toISOString();
  if (customerName !== undefined) {
    await db.run(
      `UPDATE sessions SET state = ?, draft_json = ?, customer_name = ?, handoff_reason = ?, updated_at = ?
       WHERE business_id = ? AND customer_phone = ?`,
      state,
      JSON.stringify(draft),
      customerName,
      handoffReason,
      now,
      businessId,
      phone
    );
  } else {
    await db.run(
      `UPDATE sessions SET state = ?, draft_json = ?, handoff_reason = ?, updated_at = ?
       WHERE business_id = ? AND customer_phone = ?`,
      state,
      JSON.stringify(draft),
      handoffReason,
      now,
      businessId,
      phone
    );
  }
}

export async function logMessage(db, businessId, phone, direction, body, buttons = [], msgType = 'text') {
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO messages (business_id, customer_phone, direction, msg_type, body, buttons_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    businessId,
    phone,
    direction,
    msgType,
    body,
    JSON.stringify(buttons),
    now
  );
}

/**
 * Processes an inbound text or voice-note message for a business.
 */
export async function handleInboundMessage(
  db,
  business,
  { phone, name = '', text = '', msgType = 'text', audioBase64 = '', mimeType = 'audio/ogg', nowDate = new Date() }
) {
  const cleanText = String(text || '').trim();
  const lower = cleanText.toLowerCase();

  await logMessage(
    db,
    business.id,
    phone,
    'inbound',
    msgType === 'audio' ? `🎤 Voice note: "${cleanText || '[audio]'}"` : cleanText,
    [],
    msgType
  );

  const session = await getSession(db, business.id, phone, name);
  const workingDays = JSON.parse(business.working_days || '[0,1,2,3,4,5,6]');

  const reply = async (
    body,
    buttons = [],
    nextState = session.state,
    nextDraft = session.draft,
    nextName,
    handoffReason = ''
  ) => {
    await saveSession(db, business.id, phone, nextState, nextDraft, nextName, handoffReason);
    await logMessage(db, business.id, phone, 'outbound', body, buttons);
    return { text: body, buttons, state: nextState };
  };

  if (['menu', 'hi', 'hello', 'hey', 'start', 'restart', '0', 'اهلا', 'السلام عليكم', 'منيو'].includes(lower)) {
    return showMainMenu(db, business, session, reply);
  }

  if (['agent', 'human', 'help', 'support', 'موظف', 'مساعدة'].includes(lower)) {
    return reply(
      `Got it — I've paused automated replies and notified the *${business.name}* team. Someone will reply to you here shortly.\n\n(Type *menu* anytime to return to the automated assistant.)`,
      [{ id: 'menu', title: 'Back to Menu' }],
      'human_handoff',
      {},
      undefined,
      'Customer requested human agent'
    );
  }

  if (session.state === 'human_handoff') {
    return { text: null, buttons: [], state: 'human_handoff' };
  }

  if (msgType === 'audio') {
    const catalog = await getAllEnabledCatalog(db, business.id);
    const parsed = await parseVoiceOrder({
      catalog,
      transcript: cleanText,
      audioBase64,
      mimeType,
    });

    if (parsed.confidence < 0.72 || !parsed.items || parsed.items.length === 0) {
      const reason = `Voice note (${Math.round(parsed.confidence * 100)}% conf): "${parsed.transcript || cleanText || '[audio]'}" — ${parsed.ambiguity_reason}`;
      return reply(
        `سمعنا الفويس نوت بتاعك بس حابين نأكد الطلب معاك عشان ما نغلطش فيه 🙏\n\nI've forwarded your voice note to the *${business.name}* team to confirm with you directly.\n\n_(Type *menu* to browse the menu instead.)_`,
        [{ id: 'menu', title: 'Browse Menu' }],
        'human_handoff',
        {},
        undefined,
        reason
      );
    }

    if (business.type === 'booking') {
      const selected = parsed.items[0];
      const liveSvc = catalog.find((c) => c.id === selected.item_id) || selected;
      const dates = getUpcomingWorkingDates(workingDays, 5, nowDate);
      const draft = {
        serviceId: liveSvc.id,
        serviceName: liveSvc.name,
        price: liveSvc.price,
        costPrice: liveSvc.cost_price || 0,
        durationMin: liveSvc.duration_min || 30,
        availableDates: dates,
      };
      const dateLines = dates.map((d, idx) => `*${idx + 1}.* ${formatDateLabel(d)} (${d})`);
      const buttons = dates.slice(0, 3).map((d, idx) => ({
        id: `date_${d}`,
        title: `${idx + 1}. ${formatDateLabel(d)}`.slice(0, 20),
      }));
      return reply(
        `🎤 *Got your voice request!*\n_"${parsed.transcript}"_\n\nService: *${liveSvc.name}* (${money(business, liveSvc.price)}, ${draft.durationMin} min)\n\nWhich day works best?\n\n${dateLines.join('\n')}`,
        buttons,
        'choose_date',
        draft
      );
    }

    const cart = parsed.items.map((item) => ({
      item_id: item.item_id,
      name: item.name,
      price: Number(item.price),
      cost_price: Number(item.cost_price || 0),
      qty: Number(item.qty || 1),
      modifiers: Array.isArray(item.modifiers) ? item.modifiers : [],
    }));

    const subtotal = cart.reduce((sum, c) => sum + c.price * c.qty, 0);
    const lines = cart.map((c) => {
      const mods = c.modifiers.length ? ` _(${c.modifiers.join(', ')})_` : '';
      return `• ${c.qty}x *${c.name}*${mods} — ${money(business, c.price * c.qty)}`;
    });

    return reply(
      `🎤 *Got your voice order!*\n_"${parsed.transcript}"_\n\n*Clean Cart for Kitchen:*\n${lines.join('\n')}\n*Subtotal:* ${money(business, subtotal)}\n\nTap *Checkout* to pick Pickup/Delivery & Payment, or reply with more items.`,
      [
        { id: 'cart_checkout', title: 'Checkout' },
        { id: 'cart_clear', title: 'Clear Cart' },
        { id: 'agent', title: 'Edit w/ Staff' },
      ],
      'browsing_menu',
      { cart, source: 'voice' }
    );
  }

  if (['reorder_usual', 'usual', 'the usual', 'نفس الطلب', 'المعتاد'].includes(lower) && business.type === 'ordering') {
    const lastOrder = await getLastOrder(db, business.id, phone);
    if (!lastOrder) {
      return reply("We could not find a previous order for you yet. Type *menu* to browse today's items!", [
        { id: 'menu', title: 'View Menu' },
      ]);
    }
    const prevItems = JSON.parse(lastOrder.items_json || '[]');
    const activeMap = new Map((await getActiveItems(db, business.id)).map((i) => [i.id, i]));
    const cart = prevItems
      .filter((i) => activeMap.has(i.item_id))
      .map((i) => {
        const live = activeMap.get(i.item_id);
        return {
          item_id: live.id,
          name: live.name,
          price: live.price,
          cost_price: live.cost_price || 0,
          qty: i.qty,
          modifiers: i.modifiers || [],
        };
      });

    if (cart.length === 0) {
      return reply("Items from your last order are currently sold out. Type *menu* to see what's fresh today!", [
        { id: 'menu', title: 'View Menu' },
      ]);
    }

    const subtotal = cart.reduce((sum, c) => sum + c.price * c.qty, 0);
    const lines = cart.map((c) => `• ${c.qty}x ${c.name} — ${money(business, c.price * c.qty)}`);
    const feeText = business.delivery_fee > 0 ? ` (+${money(business, business.delivery_fee)} fee)` : ' (Free)';

    return reply(
      `🔁 *Loaded Your Usual:*\n${lines.join('\n')}\n*Subtotal:* ${money(business, subtotal)}\n\nHow would you like to receive it?\n*1.* Store Pickup\n*2.* Delivery${feeText}`,
      [
        { id: 'fulfill_pickup', title: '1. Store Pickup' },
        { id: 'fulfill_delivery', title: '2. Delivery' },
      ],
      'choose_fulfillment',
      { cart, source: 'reorder' }
    );
  }

  if (['status', 'my booking', 'my bookings', 'my order', 'my orders'].includes(lower)) {
    return showCustomerStatus(db, business, phone, reply);
  }

  if (lower === 'cancel' && business.type === 'booking' && session.state === 'idle') {
    const latest = await db.get(
      `SELECT * FROM bookings WHERE business_id = ? AND customer_phone = ? AND status = 'confirmed'
       ORDER BY created_at DESC LIMIT 1`,
      business.id,
      phone
    );
    if (!latest) {
      return reply('You have no active bookings to cancel. Type *menu* to book a new appointment.', [
        { id: 'menu', title: 'Main Menu' },
      ]);
    }
    await db.run("UPDATE bookings SET status = 'cancelled' WHERE id = ?", latest.id);
    return reply(
      `Booking *${latest.id}* (${latest.service_name} on ${formatDateLabel(latest.date)} at ${latest.time_slot}) has been cancelled.\n\nType *menu* to book another time.`,
      [{ id: 'menu', title: 'Book Again' }],
      'idle',
      {}
    );
  }

  if (business.type === 'booking') {
    return handleBookingFlow(db, business, session, cleanText, lower, workingDays, nowDate, reply);
  }
  return handleOrderingFlow(db, business, session, cleanText, lower, reply);
}

async function showMainMenu(db, business, session, reply) {
  const items = await getActiveItems(db, business.id);
  if (items.length === 0) {
    return reply(
      `${business.welcome_message}\n\nAll items are currently sold out or unavailable. Type *agent* to message our team.`,
      [{ id: 'agent', title: 'Talk to Team' }],
      'idle',
      {}
    );
  }

  if (business.type === 'booking') {
    const lines = items.map(
      (item, idx) =>
        `*${idx + 1}.* ${item.name} — ${money(business, item.price)} (${item.duration_min} min)`
    );
    const body = `${business.welcome_message}\n\nPlease choose a service by replying with its number:\n\n${lines.join('\n')}\n\n_Reply *status* to check your booking or *agent* for help._`;
    const buttons = items.slice(0, 3).map((item, idx) => ({
      id: `svc_${item.id}`,
      title: `${idx + 1}. ${item.name}`.slice(0, 20),
    }));
    return reply(body, buttons, 'choose_service', {});
  }

  const lastOrder = await getLastOrder(db, business.id, session.customer_phone);
  const lines = items.map(
    (item, idx) =>
      `*${idx + 1}.* ${item.name} — ${money(business, item.price)}${item.description ? `\n   _${item.description}_` : ''}`
  );

  let usualLine = '';
  const buttons = [];
  if (lastOrder) {
    const prev = JSON.parse(lastOrder.items_json || '[]');
    const summary = prev.map((p) => `${p.qty}x ${p.name}`).join(', ');
    usualLine = `\n\n🔁 *Want your usual?* (${summary}) — tap *Order The Usual* below!`;
    buttons.push({ id: 'reorder_usual', title: 'Order The Usual' });
  }

  for (let i = 0; i < items.length && buttons.length < 3; i++) {
    buttons.push({
      id: `add_${items[i].id}`,
      title: `+ ${i + 1}. ${items[i].name}`.slice(0, 20),
    });
  }

  const body = `${business.welcome_message}\n\n*Today's Menu:*\n${lines.join('\n')}${usualLine}\n\nReply with an item number (e.g. *1* or *1 x2*), or send a *voice note*!`;
  return reply(body, buttons, 'browsing_menu', { cart: [], source: 'text' });
}

async function showCustomerStatus(db, business, phone, reply) {
  if (business.type === 'booking') {
    const rows = await db.all(
      `SELECT * FROM bookings WHERE business_id = ? AND customer_phone = ? AND status != 'cancelled'
       ORDER BY date ASC, time_slot ASC LIMIT 3`,
      business.id,
      phone
    );
    if (rows.length === 0) {
      return reply('You have no upcoming bookings. Type *menu* to book one!', [
        { id: 'menu', title: 'Book Appointment' },
      ]);
    }
    const list = rows
      .map(
        (b) =>
          `• *${b.id}* — ${b.service_name}\n  ${formatDateLabel(b.date)} at ${b.time_slot} (${b.status} • ${b.payment_status})`
      )
      .join('\n');
    return reply(`*Your Bookings at ${business.name}:*\n\n${list}\n\nType *cancel* to cancel your latest booking or *menu* for options.`, [
      { id: 'menu', title: 'Main Menu' },
      { id: 'cancel', title: 'Cancel Latest' },
    ]);
  }

  const orders = await db.all(
    `SELECT * FROM orders WHERE business_id = ? AND customer_phone = ?
     ORDER BY created_at DESC LIMIT 3`,
    business.id,
    phone
  );
  if (orders.length === 0) {
    return reply('You have no recent orders. Type *menu* to start an order!', [
      { id: 'menu', title: 'View Menu' },
    ]);
  }
  const list = orders
    .map(
      (o) =>
        `• *${o.id}* — ${money(business, o.total)} (${o.fulfillment}) — *${o.status.toUpperCase()}* (${o.payment_method.toUpperCase()}: ${o.payment_status})`
    )
    .join('\n');
  return reply(`*Your Recent Orders at ${business.name}:*\n\n${list}`, [
    { id: 'menu', title: 'New Order' },
  ]);
}

function getPaymentButtons(business) {
  const methods = JSON.parse(business.payment_methods || '["instapay","fawry","cod"]');
  const map = {
    instapay: { id: 'pay_instapay', title: 'InstaPay' },
    fawry: { id: 'pay_fawry', title: 'Fawry Code' },
    cod: { id: 'pay_cod', title: 'Cash on Delivery' },
  };
  return methods.map((m) => map[m]).filter(Boolean).slice(0, 3);
}

function paymentPromptText(business, total) {
  const methods = JSON.parse(business.payment_methods || '["instapay","fawry","cod"]');
  const lines = [];
  if (methods.includes('instapay')) lines.push('• *InstaPay* (instant bank/wallet transfer)');
  if (methods.includes('fawry')) lines.push('• *Fawry* (pay at any Fawry machine with code)');
  if (methods.includes('cod')) lines.push('• *Cash on Delivery*');
  return `Total: *${money(business, total)}*\n\nHow would you like to pay?\n${lines.join('\n')}`;
}

async function handleBookingFlow(db, business, session, cleanText, lower, workingDays, nowDate, reply) {
  const items = await getActiveItems(db, business.id);
  const draft = { ...session.draft };

  if (session.state === 'idle') {
    return showMainMenu(db, business, session, reply);
  }

  if (session.state === 'choose_service') {
    let selected = null;
    if (lower.startsWith('svc_')) {
      const id = Number(lower.replace('svc_', ''));
      selected = items.find((i) => i.id === id);
    } else if (/^\d+$/.test(lower)) {
      selected = items[Number(lower) - 1];
    } else {
      selected = items.find((i) => i.name.toLowerCase().includes(lower));
    }

    if (!selected) {
      return reply('Please reply with a valid service number from the list, or type *menu*.');
    }

    draft.serviceId = selected.id;
    draft.serviceName = selected.name;
    draft.price = selected.price;
    draft.costPrice = selected.cost_price || 0;
    draft.durationMin = selected.duration_min || 30;

    const dates = getUpcomingWorkingDates(workingDays, 5, nowDate);
    if (dates.length === 0) {
      return reply('Sorry, no working days are configured right now. Type *agent* to contact us.');
    }

    draft.availableDates = dates;
    const dateLines = dates.map((d, idx) => `*${idx + 1}.* ${formatDateLabel(d)} (${d})`);
    const buttons = dates.slice(0, 3).map((d, idx) => ({
      id: `date_${d}`,
      title: `${idx + 1}. ${formatDateLabel(d)}`.slice(0, 20),
    }));

    return reply(
      `Great choice: *${selected.name}* (${money(business, selected.price)}, ${draft.durationMin} min).\n\nWhich day works best?\n\n${dateLines.join('\n')}`,
      buttons,
      'choose_date',
      draft
    );
  }

  if (session.state === 'choose_date') {
    const dates = draft.availableDates || getUpcomingWorkingDates(workingDays, 5, nowDate);
    let chosenDate = null;
    if (lower.startsWith('date_')) {
      chosenDate = lower.replace('date_', '');
    } else if (/^\d+$/.test(lower)) {
      chosenDate = dates[Number(lower) - 1];
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(lower)) {
      chosenDate = lower;
    }

    if (!chosenDate || !dates.includes(chosenDate)) {
      return reply('Please pick a valid date number from the list (e.g. *1*).');
    }

    const slots = await getAvailableSlots(db, business, chosenDate, draft.durationMin);
    if (slots.length === 0) {
      return reply(
        `Sorry, ${formatDateLabel(chosenDate)} is fully booked for ${draft.serviceName}. Please pick another day number.`
      );
    }

    draft.date = chosenDate;
    draft.availableSlots = slots;

    const shown = slots.slice(0, 12);
    const slotLines = shown.map((s, idx) => `*${idx + 1}.* ${s}`);
    const buttons = shown.slice(0, 3).map((s, idx) => ({
      id: `slot_${s}`,
      title: `${idx + 1}. ${s}`,
    }));

    return reply(
      `Available times on *${formatDateLabel(chosenDate)}*:\n\n${slotLines.join('\n')}\n\nReply with the number or time:`,
      buttons,
      'choose_time',
      draft
    );
  }

  if (session.state === 'choose_time') {
    const slots = draft.availableSlots || (await getAvailableSlots(db, business, draft.date, draft.durationMin));
    let chosenSlot = null;
    if (lower.startsWith('slot_')) {
      chosenSlot = lower.replace('slot_', '');
    } else if (/^\d+$/.test(lower)) {
      chosenSlot = slots[Number(lower) - 1];
    } else if (/^\d{1,2}:\d{2}$/.test(lower)) {
      const normalized = lower.padStart(5, '0');
      if (slots.includes(normalized)) chosenSlot = normalized;
    }

    if (!chosenSlot || !slots.includes(chosenSlot)) {
      return reply('That time slot is not available. Please reply with a number or time from the list.');
    }

    draft.timeSlot = chosenSlot;

    if (session.customer_name) {
      draft.customerName = session.customer_name;
      return promptBookingConfirm(business, draft, reply);
    }

    return reply(`Almost done! What *full name* should we put on the booking?`, [], 'enter_name', draft);
  }

  if (session.state === 'enter_name') {
    if (cleanText.length < 2) return reply('Please enter your name (at least 2 characters).');
    draft.customerName = cleanText;
    return promptBookingConfirm(business, draft, reply, cleanText);
  }

  if (session.state === 'confirm_booking') {
    if (['confirm', 'yes', '1', 'ok', 'confirm_yes'].includes(lower)) {
      const stillFree = (await getAvailableSlots(db, business, draft.date, draft.durationMin)).includes(
        draft.timeSlot
      );
      if (!stillFree) {
        return reply(
          `Sorry, *${draft.timeSlot}* on ${formatDateLabel(draft.date)} was just taken! Please reply *menu* to pick another time.`,
          [{ id: 'menu', title: 'Pick Another Time' }],
          'idle',
          {}
        );
      }

      const bookingId = genRef('BK');
      const now = new Date().toISOString();
      await db.run(
        `INSERT INTO bookings (
          id, business_id, customer_phone, customer_name, service_id,
          service_name, price, cost_price, date, time_slot, duration_min,
          status, payment_method, payment_status, notes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', 'cod', 'unpaid', '', ?)`,
        bookingId,
        business.id,
        session.customer_phone,
        draft.customerName || session.customer_name || 'Guest',
        draft.serviceId,
        draft.serviceName,
        draft.price,
        draft.costPrice || 0,
        draft.date,
        draft.timeSlot,
        draft.durationMin,
        now
      );

      return reply(
        `✅ *Booking Confirmed!*\n\nRef: *${bookingId}*\nService: ${draft.serviceName}\nDate: ${formatDateLabel(draft.date)} (${draft.date})\nTime: ${draft.timeSlot}\nName: ${draft.customerName}\nPrice: ${money(business, draft.price)}\n\nWe look forward to seeing you at *${business.name}*!\n_Type *status* anytime or *cancel* if plans change._`,
        [{ id: 'menu', title: 'Main Menu' }],
        'idle',
        {}
      );
    }

    if (['cancel', 'no', '2', 'confirm_no'].includes(lower)) {
      return reply('Booking cancelled. Type *menu* whenever you want to start over.', [
        { id: 'menu', title: 'Main Menu' },
      ], 'idle', {});
    }

    return reply('Please tap *Confirm* or reply *yes* to confirm, or *no* to cancel.', [
      { id: 'confirm_yes', title: 'Confirm Booking' },
      { id: 'confirm_no', title: 'Cancel' },
    ]);
  }

  return showMainMenu(db, business, session, reply);
}

function promptBookingConfirm(business, draft, reply, updatedName) {
  const summary = `Please confirm your appointment:\n\n• *Service:* ${draft.serviceName}\n• *Date:* ${formatDateLabel(draft.date)}\n• *Time:* ${draft.timeSlot}\n• *Name:* ${draft.customerName}\n• *Price:* ${money(business, draft.price)}\n\nReply *yes* to confirm or *no* to cancel.`;
  return reply(
    summary,
    [
      { id: 'confirm_yes', title: 'Confirm Booking' },
      { id: 'confirm_no', title: 'Cancel' },
    ],
    'confirm_booking',
    draft,
    updatedName
  );
}

async function handleOrderingFlow(db, business, session, cleanText, lower, reply) {
  const items = await getActiveItems(db, business.id);
  const draft = {
    ...session.draft,
    cart: Array.isArray(session.draft.cart) ? [...session.draft.cart] : [],
  };

  if (session.state === 'idle') {
    return showMainMenu(db, business, session, reply);
  }

  if (session.state === 'browsing_menu') {
    if (['clear', 'empty', 'cart_clear'].includes(lower)) {
      draft.cart = [];
      return reply('Cart cleared. Reply with an item number from the menu to add items.', [], 'browsing_menu', draft);
    }

    if (['checkout', 'done', 'order', 'cart_checkout'].includes(lower)) {
      if (draft.cart.length === 0) {
        return reply('Your cart is empty! Reply with an item number (e.g. *1*) to add something first.');
      }
      const feeText = business.delivery_fee > 0 ? ` (+${money(business, business.delivery_fee)} fee)` : ' (Free)';
      return reply(
        `How would you like to receive your order?\n\n*1.* Store Pickup\n*2.* Delivery${feeText}`,
        [
          { id: 'fulfill_pickup', title: '1. Store Pickup' },
          { id: 'fulfill_delivery', title: '2. Delivery' },
        ],
        'choose_fulfillment',
        draft
      );
    }

    let matchedItem = null;
    let qty = 1;

    if (lower.startsWith('add_')) {
      const id = Number(lower.replace('add_', ''));
      matchedItem = items.find((i) => i.id === id);
    } else {
      const match = lower.match(/^(\d+)(?:\s*[x*]\s*(\d+))?$/);
      if (match) {
        const idx = Number(match[1]) - 1;
        qty = match[2] ? Math.min(50, Math.max(1, Number(match[2]))) : 1;
        matchedItem = items[idx];
      } else {
        matchedItem = items.find(
          (i) => i.name.toLowerCase().includes(lower) || (i.aliases && i.aliases.toLowerCase().includes(lower))
        );
      }
    }

    if (!matchedItem) {
      return reply('Item not recognized. Reply with an item number (e.g. *1* or *1 x2*), send a voice note, or type *checkout*.');
    }

    const existing = draft.cart.find((c) => c.item_id === matchedItem.id);
    if (existing) {
      existing.qty += qty;
    } else {
      draft.cart.push({
        item_id: matchedItem.id,
        name: matchedItem.name,
        price: matchedItem.price,
        cost_price: matchedItem.cost_price || 0,
        qty,
        modifiers: [],
      });
    }

    const subtotal = draft.cart.reduce((sum, c) => sum + c.price * c.qty, 0);
    const cartLines = draft.cart.map(
      (c) => `• ${c.qty}x ${c.name} — ${money(business, c.price * c.qty)}`
    );

    return reply(
      `Added *${qty}x ${matchedItem.name}*!\n\n*Your Cart:*\n${cartLines.join('\n')}\n*Subtotal:* ${money(business, subtotal)}\n\nReply with another item number, or tap *Checkout*.`,
      [
        { id: 'cart_checkout', title: 'Checkout' },
        { id: 'cart_clear', title: 'Clear Cart' },
      ],
      'browsing_menu',
      draft
    );
  }

  if (session.state === 'choose_fulfillment') {
    if (['1', 'pickup', 'fulfill_pickup'].includes(lower)) {
      draft.fulfillment = 'pickup';
      draft.address = '';
      return moveToPaymentOrName(business, session, draft, reply);
    }

    if (['2', 'delivery', 'fulfill_delivery'].includes(lower)) {
      draft.fulfillment = 'delivery';
      return reply('Please reply with your *delivery address* (street, building, floor) or share a location pin:', [], 'enter_address', draft);
    }

    return reply('Please choose *1* for Pickup or *2* for Delivery.', [
      { id: 'fulfill_pickup', title: '1. Store Pickup' },
      { id: 'fulfill_delivery', title: '2. Delivery' },
    ]);
  }

  if (session.state === 'enter_address') {
    if (cleanText.length < 4) return reply('Please enter a complete delivery address.');
    draft.address = cleanText;
    return moveToPaymentOrName(business, session, draft, reply);
  }

  if (session.state === 'enter_order_name') {
    if (cleanText.length < 2) return reply('Please enter your name.');
    draft.customerName = cleanText;
    const total = calcOrderTotal(business, draft);
    return reply(paymentPromptText(business, total), getPaymentButtons(business), 'choose_payment', draft, cleanText);
  }

  if (session.state === 'choose_payment') {
    let method = null;
    if (['pay_instapay', 'instapay', '1'].includes(lower)) method = 'instapay';
    else if (['pay_fawry', 'fawry', '2'].includes(lower)) method = 'fawry';
    else if (['pay_cod', 'cod', 'cash', '3'].includes(lower)) method = 'cod';

    if (!method) {
      const total = calcOrderTotal(business, draft);
      return reply(`Please choose a payment method:\n\n${paymentPromptText(business, total)}`, getPaymentButtons(business));
    }

    draft.paymentMethod = method;
    return finalizeOrder(db, business, session, draft, reply);
  }

  return showMainMenu(db, business, session, reply);
}

function calcOrderTotal(business, draft) {
  const subtotal = draft.cart.reduce((sum, c) => sum + c.price * c.qty, 0);
  const deliveryFee = draft.fulfillment === 'delivery' ? Number(business.delivery_fee || 0) : 0;
  return subtotal + deliveryFee;
}

function moveToPaymentOrName(business, session, draft, reply) {
  if (session.customer_name) {
    draft.customerName = session.customer_name;
    const total = calcOrderTotal(business, draft);
    return reply(paymentPromptText(business, total), getPaymentButtons(business), 'choose_payment', draft);
  }
  return reply('What *name* should we put on the order?', [], 'enter_order_name', draft);
}

async function finalizeOrder(db, business, session, draft, reply) {
  const subtotal = draft.cart.reduce((sum, c) => sum + c.price * c.qty, 0);
  const totalCost = draft.cart.reduce((sum, c) => sum + Number(c.cost_price || 0) * c.qty, 0);
  const deliveryFee = draft.fulfillment === 'delivery' ? Number(business.delivery_fee || 0) : 0;
  const total = subtotal + deliveryFee;
  const orderId = genRef('OR');
  const now = new Date().toISOString();

  let paymentStatus = 'unpaid';
  let paymentRef = '';
  let paymentInstructions = '💵 *Cash on Delivery* — pay when your order arrives.';

  if (draft.paymentMethod === 'instapay') {
    paymentStatus = 'awaiting_verification';
    paymentRef = `IPN-${crypto.randomInt(10000, 99999)}`;
    paymentInstructions = `💳 *InstaPay Payment*\nSend *${money(business, total)}* to:\nHandle: *${business.instapay_handle || business.id + '@instapay'}*\nRef: *${paymentRef}*\n\n_Reply with a screenshot or transfer ref once sent so we verify it in 1 tap!_`;
  } else if (draft.paymentMethod === 'fawry') {
    paymentStatus = 'awaiting_verification';
    paymentRef = genFawryRef();
    paymentInstructions = `🧾 *Fawry Pay Code*\nMerchant Code: *${business.fawry_merchant_code || '78412'}*\nReference Code: *${paymentRef}*\nAmount: *${money(business, total)}* (valid for 24h)`;
  }

  await db.run(
    `INSERT INTO orders (
      id, business_id, customer_phone, customer_name, items_json,
      fulfillment, address, subtotal, delivery_fee, total, total_cost,
      status, payment_method, payment_status, payment_reference, source, notes, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, '', ?)`,
    orderId,
    business.id,
    session.customer_phone,
    draft.customerName || session.customer_name || 'Guest',
    JSON.stringify(draft.cart),
    draft.fulfillment,
    draft.address || '',
    subtotal,
    deliveryFee,
    total,
    totalCost,
    draft.paymentMethod,
    paymentStatus,
    paymentRef,
    draft.source || 'text',
    now
  );

  return reply(
    `✅ *Order Received!* (*${orderId}*)\n\n• *Total:* ${money(business, total)}\n• *Fulfillment:* ${draft.fulfillment === 'delivery' ? `Delivery to ${draft.address}` : 'Store Pickup'}\n\n${paymentInstructions}\n\n_Type *status* anytime to track your order & payment._`,
    [{ id: 'menu', title: 'Main Menu' }],
    'idle',
    {}
  );
}
