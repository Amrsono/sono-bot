let businesses = [];
let currentBiz = null;
let catalogItems = [];
let editingItemId = null;
let itemPhotoData = '';
let pendingExtractedItems = [];
let uploadedPhotoBase64 = '';
let uploadedPhotoMime = 'image/jpeg';

const el = (id) => document.getElementById(id);

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatWaText(text) {
  return escapeHtml(text)
    .replace(/\*([^*]+)\*/g, '<strong>$1</strong>')
    .replace(/_([^_]+)_/g, '<em>$1</em>');
}

function fmtMoney(n) {
  const num = Number(n || 0);
  return `${currentBiz?.currency || 'EGP '}${num.toFixed(2).replace(/\.00$/, '')}`;
}

async function init() {
  businesses = await api('/api/businesses');
  if (!currentBiz && businesses.length > 0) {
    currentBiz = businesses[0];
  } else if (currentBiz) {
    currentBiz = businesses.find((b) => b.id === currentBiz.id) || businesses[0];
  }
  renderSidebar();
  if (currentBiz) {
    await selectBusiness(currentBiz.id);
  }
}

function renderSidebar() {
  const list = el('businessList');
  list.innerHTML = businesses
    .map(
      (b) => `
    <button class="biz-item ${currentBiz?.id === b.id ? 'active' : ''}" data-id="${b.id}">
      <div class="biz-item-name">${escapeHtml(b.name)}</div>
      <div class="biz-item-sub">${b.category} &bull; ${b.type} (${b.activeCount})</div>
    </button>`
    )
    .join('');

  list.querySelectorAll('.biz-item').forEach((btn) => {
    btn.onclick = () => selectBusiness(btn.dataset.id);
  });
}

async function selectBusiness(bizId) {
  currentBiz = businesses.find((b) => b.id === bizId);
  if (!currentBiz) return;

  renderSidebar();

  el('bizTitle').textContent = currentBiz.name;
  el('bizMeta').textContent = `${currentBiz.category.toUpperCase()} • ${
    currentBiz.type === 'booking' ? 'Appointment Booking' : 'Ordering (Voice + InstaPay/Fawry)'
  } • Hours: ${currentBiz.open_hour}:00–${currentBiz.close_hour}:00`;

  el('activityTabLabel').textContent = currentBiz.type === 'booking' ? 'Bookings' : 'Orders';
  el('catalogTabLabel').textContent = currentBiz.type === 'booking' ? 'Services' : 'Menu & Sold-Out';
  el('catalogHeading').textContent = currentBiz.type === 'booking' ? 'Services' : 'Menu & Sold-Out';

  el('waContactName').textContent = currentBiz.name;
  el('waAvatar').textContent = currentBiz.name.charAt(0).toUpperCase();

  fillSettingsForm();
  await Promise.all([
    loadActivity(),
    loadCatalog(),
    loadAnalytics(),
    loadWinback(),
    loadHandoffs(),
    loadSimulatorMessages(),
  ]);
}

function fillSettingsForm() {
  const form = el('settingsForm');
  form.name.value = currentBiz.name;
  form.currency.value = currentBiz.currency;
  form.welcome_message.value = currentBiz.welcome_message;
  form.instapay_handle.value = currentBiz.instapay_handle || '';
  form.fawry_merchant_code.value = currentBiz.fawry_merchant_code || '';
  form.open_hour.value = currentBiz.open_hour;
  form.close_hour.value = currentBiz.close_hour;
  form.slot_interval_min.value = currentBiz.slot_interval_min;
  form.delivery_fee.value = currentBiz.delivery_fee;
  form.phone_number_id.value = currentBiz.phone_number_id || '';
  form.verify_token.value = currentBiz.verify_token || '';
  form.whatsapp_access_token.value = '';
  const tokenBadge = el('tokenStatusBadge');
  if (currentBiz.has_access_token) {
    tokenBadge.textContent = 'Live Token Saved';
    tokenBadge.className = 'pay-badge pay-paid';
    form.whatsapp_access_token.placeholder = 'Token saved (paste a new token to replace)';
  } else {
    tokenBadge.textContent = 'Simulator Only (No Token)';
    tokenBadge.className = 'pay-badge pay-unpaid';
    form.whatsapp_access_token.placeholder = 'Paste permanent Meta System User token';
  }

  el('slotIntervalLabel').classList.toggle('hidden', currentBiz.type !== 'booking');
  el('deliveryFeeLabel').classList.toggle('hidden', currentBiz.type !== 'ordering');
  el('webhookUrlPreview').textContent = `${window.location.origin}/webhook`;
  renderHelpMetaStatus();
}

function getHelpChecklistKey() {
  return currentBiz ? `sono_meta_setup_${currentBiz.id}` : 'sono_meta_setup_default';
}

function renderHelpMetaStatus() {
  if (!currentBiz) return;
  const webhookUrl = `${window.location.origin}/webhook`;
  const phoneId = (currentBiz.phone_number_id || '').trim();
  const hasRealPhoneId = Boolean(phoneId && !phoneId.startsWith('demo-'));
  const hasToken = Boolean(currentBiz.has_access_token);
  const verifyToken = (currentBiz.verify_token || '').trim() || 'sono-verify-2026';

  el('helpBizName').textContent = currentBiz.name;
  el('helpWebhookUrl').textContent = webhookUrl;
  el('helpVerifyToken').textContent = verifyToken;

  const phoneBadge = el('helpPhoneIdStatus');
  phoneBadge.textContent = hasRealPhoneId ? 'Configured' : 'Missing';
  phoneBadge.className = `pay-badge ${hasRealPhoneId ? 'pay-paid' : 'pay-unpaid'}`;

  const tokenBadge = el('helpTokenStatus');
  tokenBadge.textContent = hasToken ? 'Saved' : 'Missing';
  tokenBadge.className = `pay-badge ${hasToken ? 'pay-paid' : 'pay-unpaid'}`;

  const verifyBadge = el('helpVerifyStatus');
  verifyBadge.textContent = verifyToken ? 'Ready' : 'Missing';
  verifyBadge.className = `pay-badge ${verifyToken ? 'pay-paid' : 'pay-unpaid'}`;

  const overallBadge = el('helpOverallBadge');
  if (hasRealPhoneId && hasToken) {
    overallBadge.textContent = 'Ready for Live WhatsApp';
    overallBadge.className = 'pay-badge pay-paid';
  } else {
    overallBadge.textContent = 'Simulator Only';
    overallBadge.className = 'pay-badge pay-unpaid';
  }

  let savedSteps = {};
  try {
    savedSteps = JSON.parse(localStorage.getItem(getHelpChecklistKey()) || '{}');
  } catch {
    savedSteps = {};
  }

  document.querySelectorAll('.help-step-check').forEach((cb) => {
    const checked = Boolean(savedSteps[cb.dataset.step]);
    cb.checked = checked;
    cb.closest('.help-step')?.classList.toggle('done', checked);
  });
}

async function loadActivity() {
  const container = el('activityList');
  const payBar = el('paymentSummaryBar');

  if (currentBiz.type === 'booking') {
    const bookings = await api(`/api/businesses/${currentBiz.id}/bookings`);
    const active = bookings.filter((b) => b.status === 'confirmed').length;
    el('activityBadge').textContent = active;
    payBar.innerHTML = '';

    if (bookings.length === 0) {
      container.innerHTML = `<div class="empty-state">No bookings yet. Try typing <strong>"Hi"</strong> in the WhatsApp Simulator!</div>`;
      return;
    }

    container.innerHTML = bookings
      .map(
        (b) => `
      <div class="record-card">
        <div class="record-top">
          <span class="record-id">${b.id}</span>
          <span class="status-pill status-${b.status}">${b.status}</span>
        </div>
        <div class="record-detail">
          <strong>${escapeHtml(b.service_name)}</strong> (${fmtMoney(b.price)})<br/>
          📅 ${b.date} at <strong>${b.time_slot}</strong> (${b.duration_min}m)<br/>
          👤 ${escapeHtml(b.customer_name)} &bull; ${escapeHtml(b.customer_phone)}<br/>
          <span class="pay-badge pay-${b.payment_status}">${b.payment_method.toUpperCase()} • ${b.payment_status.replace('_', ' ')}</span>
        </div>
        <div class="record-actions">
          ${
            b.payment_status !== 'paid' && b.status !== 'cancelled'
              ? `<button class="btn btn-outline btn-sm" onclick="markBookingPaid('${b.id}')">Mark Paid</button>`
              : ''
          }
          ${
            b.status === 'confirmed'
              ? `<button class="btn btn-primary btn-sm" onclick="updateBooking('${b.id}','completed')">Complete</button>
                 <button class="btn btn-danger btn-sm" onclick="updateBooking('${b.id}','cancelled')">Cancel</button>`
              : ''
          }
        </div>
      </div>`
      )
      .join('');
    return;
  }

  const orders = await api(`/api/businesses/${currentBiz.id}/orders`);
  const active = orders.filter((o) => ['pending', 'preparing', 'ready'].includes(o.status)).length;
  el('activityBadge').textContent = active;

  let paidSum = 0;
  let verifySum = 0;
  let codSum = 0;
  for (const o of orders) {
    if (o.status === 'cancelled') continue;
    if (o.payment_status === 'paid') paidSum += Number(o.total || 0);
    else if (o.payment_status === 'awaiting_verification') verifySum += Number(o.total || 0);
    else codSum += Number(o.total || 0);
  }

  payBar.innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">Collected (Paid)</div>
      <div class="kpi-val green">${fmtMoney(paidSum)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Awaiting Verification</div>
      <div class="kpi-val amber">${fmtMoney(verifySum)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">COD / Unpaid</div>
      <div class="kpi-val">${fmtMoney(codSum)}</div>
    </div>
  `;

  if (orders.length === 0) {
    container.innerHTML = `<div class="empty-state">No orders yet. Try clicking a <strong>🎤 Voice Note</strong> chip or typing <strong>"Hi"</strong>!</div>`;
    return;
  }

  container.innerHTML = orders
    .map((o) => {
      const items = JSON.parse(o.items_json || '[]');
      const itemsHtml = items
        .map((i) => {
          const mods = i.modifiers?.length ? ` (${i.modifiers.join(', ')})` : '';
          return `${i.qty}x ${escapeHtml(i.name)}${escapeHtml(mods)}`;
        })
        .join(', ');
      return `
      <div class="record-card">
        <div class="record-top">
          <span class="record-id">${o.id} ${o.source === 'voice' ? '🎤' : o.source === 'reorder' ? '🔁' : ''}</span>
          <span class="status-pill status-${o.status}">${o.status}</span>
        </div>
        <div class="record-detail">
          <strong>${itemsHtml}</strong><br/>
          💰 Total: <strong>${fmtMoney(o.total)}</strong> (${o.fulfillment})<br/>
          ${o.address ? `📍 ${escapeHtml(o.address)}<br/>` : ''}
          👤 ${escapeHtml(o.customer_name)} &bull; ${escapeHtml(o.customer_phone)}<br/>
          <span class="pay-badge pay-${o.payment_status}">${o.payment_method.toUpperCase()} • ${o.payment_status.replace('_', ' ')}${o.payment_reference ? ` (${o.payment_reference})` : ''}</span>
        </div>
        <div class="record-actions">
          ${
            o.payment_status !== 'paid' && o.status !== 'cancelled'
              ? `<button class="btn btn-outline btn-sm" onclick="verifyOrderPayment('${o.id}')">✓ Verify Paid</button>`
              : ''
          }
          ${
            o.status === 'pending'
              ? `<button class="btn btn-primary btn-sm" onclick="updateOrder('${o.id}','preparing')">Preparing</button>`
              : ''
          }
          ${
            o.status === 'preparing'
              ? `<button class="btn btn-primary btn-sm" onclick="updateOrder('${o.id}','ready')">Mark Ready</button>`
              : ''
          }
          ${
            o.status === 'ready'
              ? `<button class="btn btn-primary btn-sm" onclick="updateOrder('${o.id}','completed')">Complete</button>`
              : ''
          }
          ${
            ['pending', 'preparing'].includes(o.status)
              ? `<button class="btn btn-danger btn-sm" onclick="updateOrder('${o.id}','cancelled')">Cancel</button>`
              : ''
          }
        </div>
      </div>`;
    })
    .join('');
}

window.updateBooking = async (id, status) => {
  await api(`/api/bookings/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status, notify: true }),
  });
  await Promise.all([loadActivity(), loadAnalytics(), loadSimulatorMessages()]);
};

window.markBookingPaid = async (id) => {
  await api(`/api/bookings/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ payment_status: 'paid' }),
  });
  await Promise.all([loadActivity(), loadAnalytics()]);
};

window.updateOrder = async (id, status) => {
  await api(`/api/orders/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status, notify: true }),
  });
  await Promise.all([loadActivity(), loadAnalytics(), loadSimulatorMessages()]);
};

window.verifyOrderPayment = async (id) => {
  await api(`/api/orders/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ payment_status: 'paid', notify: true }),
  });
  await Promise.all([loadActivity(), loadAnalytics(), loadSimulatorMessages()]);
};

async function loadCatalog() {
  const items = await api(`/api/businesses/${currentBiz.id}/items`);
  catalogItems = items;
  const list = el('catalogList');
  if (items.length === 0) {
    list.innerHTML = `<div class="empty-state">No items yet. Click "📸 Import Menu Photo" or "+ Add Item" above.</div>`;
    return;
  }

  list.innerHTML = items
    .map((item) => {
      const margin = item.price > 0 ? Math.round(((item.price - (item.cost_price || 0)) / item.price) * 100) : 0;
      const thumbHtml = item.photo
        ? `<img class="catalog-thumb" src="${escapeHtml(item.photo)}" alt="${escapeHtml(item.name)}" />`
        : '';
      return `
      <div class="catalog-row ${item.active ? '' : 'inactive'}">
        <div class="catalog-main">
          ${thumbHtml}
          <div class="catalog-info">
            <h4>
              ${escapeHtml(item.name)}
              ${item.sold_out ? '<span class="sold-out-pill">SOLD OUT</span>' : ''}
            </h4>
            <p>${escapeHtml(item.description || '')} • Cost: ${fmtMoney(item.cost_price || 0)} • Margin: <strong>${margin}%</strong></p>
          </div>
        </div>
        <div class="catalog-actions">
          <span class="price-tag">${fmtMoney(item.price)}</span>
          <button class="btn btn-outline btn-sm" onclick="editItem(${item.id})">Edit</button>
          <button class="btn btn-outline btn-sm" onclick="toggleSoldOut(${item.id}, ${item.sold_out ? 0 : 1})">
            ${item.sold_out ? 'Restock' : '1-Tap Sold Out'}
          </button>
          <button class="btn btn-danger btn-sm" onclick="deleteItem(${item.id})">Delete</button>
        </div>
      </div>`;
    })
    .join('');
}

window.toggleSoldOut = async (id, soldOut) => {
  await api(`/api/items/${id}`, { method: 'PATCH', body: JSON.stringify({ sold_out: soldOut }) });
  await loadCatalog();
};

window.deleteItem = async (id) => {
  await api(`/api/items/${id}`, { method: 'DELETE' });
  await loadCatalog();
};

async function loadAnalytics() {
  const data = await api(`/api/businesses/${currentBiz.id}/analytics`);
  el('analyticsKpis').innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">Gross Revenue</div>
      <div class="kpi-val">${fmtMoney(data.revenue)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Total Cost (COGS)</div>
      <div class="kpi-val">${fmtMoney(data.cogs)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Net Profit</div>
      <div class="kpi-val green">${fmtMoney(data.profit)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Blended Margin</div>
      <div class="kpi-val">${data.marginPct}%</div>
    </div>
  `;

  if (data.items.length === 0) {
    el('analyticsTableWrap').innerHTML = `<div class="empty-state">Complete or place orders to see item-level profit &amp; margin insights.</div>`;
    return;
  }

  el('analyticsTableWrap').innerHTML = `
    <table class="analytics-table">
      <thead>
        <tr>
          <th>Item</th>
          <th>Sold</th>
          <th>Revenue</th>
          <th>Cost</th>
          <th>Net Profit</th>
          <th>Margin</th>
          <th>Insight</th>
        </tr>
      </thead>
      <tbody>
        ${data.items
          .map((it) => {
            const cls = it.tag.includes('Star')
              ? 'tag-star'
              : it.tag.includes('Gem')
              ? 'tag-gem'
              : it.tag.includes('Trap')
              ? 'tag-trap'
              : 'tag-bal';
            return `
            <tr>
              <td><strong>${escapeHtml(it.name)}</strong></td>
              <td>${it.qtySold}</td>
              <td>${fmtMoney(it.revenue)}</td>
              <td>${fmtMoney(it.cogs)}</td>
              <td><strong>${fmtMoney(it.profit)}</strong></td>
              <td>${it.unitMarginPct}%</td>
              <td><span class="tag-pill ${cls}">${it.tag}</span></td>
            </tr>`;
          })
          .join('')}
      </tbody>
    </table>
  `;
}

async function loadWinback() {
  const quietDays = Number(el('quietFilter').value || 0);
  const customers = await api(`/api/businesses/${currentBiz.id}/customers?quietDays=${quietDays}`);
  const list = el('winbackList');

  if (customers.length === 0) {
    list.innerHTML = `<div class="empty-state">No customers match this quiet period. Try switching to "All past customers".</div>`;
    return;
  }

  list.innerHTML = customers
    .map(
      (c) => `
    <div class="catalog-row">
      <div class="catalog-info">
        <h4>${escapeHtml(c.name || c.phone)} <small style="color:var(--muted);">(${escapeHtml(c.phone)})</small></h4>
        <p>The Usual: <strong>${escapeHtml(c.lastOrderSummary)}</strong> &bull; Quiet for <strong>${c.daysSinceLastOrder} days</strong> &bull; Total spend: ${fmtMoney(c.totalSpend)}</p>
      </div>
      <div class="catalog-actions">
        <button class="btn btn-primary btn-sm" onclick="sendWinback(['${c.phone}'])">Send Win-Back</button>
      </div>
    </div>`
    )
    .join('');
}

el('quietFilter').onchange = loadWinback;

window.sendWinback = async (phones) => {
  if (!phones || phones.length === 0) return;
  await api(`/api/businesses/${currentBiz.id}/winback`, {
    method: 'POST',
    body: JSON.stringify({ phones }),
  });
  await loadSimulatorMessages();
  alert(`Win-back WhatsApp message sent to ${phones.length} customer(s)!`);
};

el('sendAllWinbackBtn').onclick = async () => {
  const quietDays = Number(el('quietFilter').value || 0);
  const customers = await api(`/api/businesses/${currentBiz.id}/customers?quietDays=${quietDays}`);
  if (customers.length === 0) return;
  await window.sendWinback(customers.map((c) => c.phone));
};

async function loadHandoffs() {
  const handoffs = await api(`/api/businesses/${currentBiz.id}/handoffs`);
  const box = el('handoffSection');
  const pill = el('handoffAlert');

  if (handoffs.length === 0) {
    box.classList.add('hidden');
    pill.classList.add('hidden');
    return;
  }

  pill.classList.remove('hidden');
  box.classList.remove('hidden');
  box.innerHTML = `
    <strong>Human Handoff Needed (${handoffs.length}) — Bot Refused to Guess</strong>
    ${handoffs
      .map(
        (h) => `
      <div style="margin-top:6px; font-size:12px; color:#92400e;">
        ${escapeHtml(h.handoff_reason || 'Customer requested staff')}
      </div>
      <div class="handoff-row">
        <span>${escapeHtml(h.customer_name || h.customer_phone)}:</span>
        <input type="text" id="reply-${h.customer_phone}" placeholder="Confirm with customer..." />
        <button class="btn btn-primary btn-sm" onclick="sendHumanReply('${h.customer_phone}')">Send &amp; Resume Bot</button>
      </div>`
      )
      .join('')}
  `;
}

window.sendHumanReply = async (phone) => {
  const input = document.getElementById(`reply-${phone}`);
  const text = input?.value?.trim();
  if (!text) return;
  await api(`/api/businesses/${currentBiz.id}/reply`, {
    method: 'POST',
    body: JSON.stringify({ phone, text, resumeBot: true }),
  });
  await Promise.all([loadHandoffs(), loadSimulatorMessages()]);
};

// Simulator
async function loadSimulatorMessages() {
  const phone = el('simPhone').value.trim() || '+201001112233';
  const data = await api(
    `/api/messages?businessId=${encodeURIComponent(currentBiz.id)}&phone=${encodeURIComponent(phone)}`
  );
  renderSimulatorMessages(data.messages);
}

function renderSimulatorMessages(messages) {
  const container = el('waMessages');
  const qrContainer = el('waQuickReplies');

  if (messages.length === 0) {
    container.innerHTML = `
      <div class="wa-bubble outbound">
        <div>Tap <strong>Say "Hi"</strong> or click a <strong>🎤 Arabic Voice Note</strong> below!</div>
      </div>`;
    qrContainer.innerHTML = `<button class="wa-qr-btn" onclick="sendSimText('Hi')">Say "Hi"</button>`;
    return;
  }

  container.innerHTML = messages
    .map((m) => {
      const time = new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      return `
      <div class="wa-bubble ${m.direction}">
        <div>${formatWaText(m.body)}</div>
        <div class="wa-time">${time}</div>
      </div>`;
    })
    .join('');

  container.scrollTop = container.scrollHeight;

  const lastOutbound = [...messages].reverse().find((m) => m.direction === 'outbound');
  const buttons = lastOutbound ? JSON.parse(lastOutbound.buttons_json || '[]') : [];
  qrContainer.innerHTML = buttons
    .map(
      (b) =>
        `<button class="wa-qr-btn" onclick="sendSimText('${escapeHtml(b.id)}')">${escapeHtml(b.title)}</button>`
    )
    .join('');
}

window.sendSimText = async (text, msgType = 'text', extra = {}) => {
  const phone = el('simPhone').value.trim() || '+201001112233';
  const name = el('simName').value.trim();
  try {
    const data = await api('/api/simulate', {
      method: 'POST',
      body: JSON.stringify({
        businessId: currentBiz.id,
        phone,
        name,
        text,
        msgType,
        ...extra,
      }),
    });
    renderSimulatorMessages(data.messages);
    await Promise.all([loadActivity(), loadAnalytics(), loadWinback(), loadHandoffs()]);
  } catch (err) {
    alert(`Simulator error: ${err.message}`);
  }
};

el('waInputForm').onsubmit = async (e) => {
  e.preventDefault();
  const input = el('waInput');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  await window.sendSimText(text, 'text');
};

let mediaRecorder = null;
let recordedChunks = [];

el('sendVoiceBtn').onclick = async () => {
  const btn = el('sendVoiceBtn');
  const input = el('waInput');
  const text = input.value.trim();

  // If user typed text, send it as a simulated Arabic/English voice-note transcript
  if (text && (!mediaRecorder || mediaRecorder.state === 'inactive')) {
    input.value = '';
    await window.sendSimText(text, 'audio');
    return;
  }

  // Stop active recording
  if (mediaRecorder && mediaRecorder.state === 'recording') {
    mediaRecorder.stop();
    btn.classList.remove('recording');
    btn.textContent = '🎤';
    return;
  }

  // Start real microphone recording
  if (!navigator.mediaDevices?.getUserMedia) {
    alert('Microphone recording is not supported in this browser. Type a message or tap one of the voice-note chips above.');
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mimeType = MediaRecorder.isTypeSupported('audio/webm')
      ? 'audio/webm'
      : MediaRecorder.isTypeSupported('audio/mp4')
      ? 'audio/mp4'
      : '';
    mediaRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    recordedChunks = [];

    mediaRecorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) recordedChunks.push(ev.data);
    };

    mediaRecorder.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      const rawMime = mediaRecorder.mimeType || 'audio/webm';
      const actualMime = rawMime.split(';')[0].trim() || 'audio/webm';
      const blob = new Blob(recordedChunks, { type: rawMime });
      const reader = new FileReader();
      reader.onloadend = async () => {
        const dataUrl = String(reader.result || '');
        const audioBase64 = dataUrl.split(',')[1] || '';
        if (audioBase64) {
          await window.sendSimText('', 'audio', { audioBase64, mimeType: actualMime });
        }
      };
      reader.readAsDataURL(blob);
    };

    mediaRecorder.start();
    btn.classList.add('recording');
    btn.textContent = '⏹';
  } catch (err) {
    alert(`Could not access microphone: ${err.message}`);
  }
};

el('voiceSampleClear').onclick = () =>
  window.sendSimText('عايز اتنين شاورما فراخ زيادة تومية و واحد سبانش لاتيه', 'audio');

el('voiceSampleUnclear').onclick = () =>
  window.sendSimText('عايز حاجة ساقعة و زي المرة اللي فاتت', 'audio');

el('resetSimBtn').onclick = async () => {
  const phone = el('simPhone').value.trim() || '+201001112233';
  await api('/api/messages/reset', {
    method: 'POST',
    body: JSON.stringify({ businessId: currentBiz.id, phone }),
  });
  await Promise.all([loadSimulatorMessages(), loadHandoffs()]);
};

// Navigation Tabs
document.querySelectorAll('.nav-tab').forEach((tab) => {
  tab.onclick = () => {
    document.querySelectorAll('.nav-tab').forEach((t) => t.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach((c) => c.classList.remove('active'));
    tab.classList.add('active');
    el(`tab-${tab.dataset.tab}`).classList.add('active');
  };
});

// Help & Meta Setup Interactions
el('goToSettingsBtn').onclick = () => {
  const settingsTab = document.querySelector('.nav-tab[data-tab="settings"]');
  settingsTab?.click();
};

document.querySelectorAll('.help-copy-btn').forEach((btn) => {
  btn.onclick = async () => {
    const target = el(btn.dataset.copyTarget);
    if (!target) return;
    try {
      await navigator.clipboard.writeText(target.textContent);
      const prev = btn.textContent;
      btn.textContent = 'Copied!';
      setTimeout(() => {
        btn.textContent = prev;
      }, 1500);
    } catch {
      // Fallback ignored if clipboard blocked
    }
  };
});

document.querySelectorAll('.help-step-check').forEach((cb) => {
  cb.onchange = () => {
    cb.closest('.help-step')?.classList.toggle('done', cb.checked);
    let savedSteps = {};
    try {
      savedSteps = JSON.parse(localStorage.getItem(getHelpChecklistKey()) || '{}');
    } catch {
      savedSteps = {};
    }
    savedSteps[cb.dataset.step] = cb.checked;
    localStorage.setItem(getHelpChecklistKey(), JSON.stringify(savedSteps));
  };
});

// Settings Save
el('settingsForm').onsubmit = async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const updated = await api(`/api/businesses/${currentBiz.id}`, {
    method: 'PATCH',
    body: JSON.stringify({
      name: fd.get('name'),
      currency: fd.get('currency'),
      welcome_message: fd.get('welcome_message'),
      instapay_handle: fd.get('instapay_handle'),
      fawry_merchant_code: fd.get('fawry_merchant_code'),
      open_hour: Number(fd.get('open_hour')),
      close_hour: Number(fd.get('close_hour')),
      slot_interval_min: Number(fd.get('slot_interval_min')),
      delivery_fee: Number(fd.get('delivery_fee')),
      phone_number_id: fd.get('phone_number_id'),
      whatsapp_access_token: fd.get('whatsapp_access_token'),
      verify_token: fd.get('verify_token'),
    }),
  });
  businesses = businesses.map((b) => (b.id === updated.id ? { ...b, ...updated } : b));
  currentBiz = businesses.find((b) => b.id === updated.id);
  fillSettingsForm();
  renderSidebar();
  el('bizTitle').textContent = currentBiz.name;
  el('waContactName').textContent = currentBiz.name;
  const msg = el('settingsSavedMsg');
  msg.classList.remove('hidden');
  setTimeout(() => msg.classList.add('hidden'), 2000);
};

// Modals: New Business & New Item
el('newBizBtn').onclick = () => el('newBizModal').classList.remove('hidden');
el('cancelNewBiz').onclick = () => el('newBizModal').classList.add('hidden');
el('newBizForm').onsubmit = async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const created = await api('/api/businesses', {
    method: 'POST',
    body: JSON.stringify({
      name: fd.get('name'),
      category: fd.get('category'),
      type: fd.get('type'),
      currency: fd.get('currency'),
    }),
  });
  e.target.reset();
  el('newBizModal').classList.add('hidden');
  businesses = await api('/api/businesses');
  await selectBusiness(created.id);
};

function setItemPhotoPreview(src) {
  itemPhotoData = src || '';
  const wrap = el('itemPhotoPreviewWrap');
  const img = el('itemPhotoPreview');
  if (itemPhotoData) {
    img.src = itemPhotoData;
    wrap.classList.remove('hidden');
  } else {
    img.removeAttribute('src');
    wrap.classList.add('hidden');
  }
}

function resizeImageToDataUrl(file, maxSize = 480) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => resolve(String(reader.result || ''));
      img.onload = () => {
        const scale = Math.min(1, maxSize / Math.max(img.width || 1, img.height || 1));
        const width = Math.max(1, Math.round(img.width * scale));
        const height = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

el('itemPhotoFile').onchange = async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const dataUrl = await resizeImageToDataUrl(file);
  el('itemPhotoUrl').value = '';
  setItemPhotoPreview(dataUrl);
};

el('itemPhotoUrl').oninput = (e) => {
  const url = e.target.value.trim();
  if (url) el('itemPhotoFile').value = '';
  setItemPhotoPreview(url);
};

el('removeItemPhotoBtn').onclick = () => {
  el('itemPhotoFile').value = '';
  el('itemPhotoUrl').value = '';
  setItemPhotoPreview('');
};

function openItemModal(item = null) {
  const form = el('newItemForm');
  form.reset();
  el('itemPhotoFile').value = '';
  editingItemId = item ? item.id : null;

  el('itemModalTitle').textContent = item ? 'Edit Service / Product' : 'Add Service / Product';
  el('saveItemBtn').textContent = item ? 'Save Changes' : 'Add Item';
  el('newItemDurationWrap').classList.toggle('hidden', currentBiz.type !== 'booking');

  if (item) {
    form.elements.name.value = item.name || '';
    form.elements.aliases.value = item.aliases || '';
    form.elements.description.value = item.description || '';
    form.elements.price.value = item.price ?? 0;
    form.elements.cost_price.value = item.cost_price ?? 0;
    form.elements.duration_min.value = item.duration_min ?? 30;
    const photo = item.photo || '';
    el('itemPhotoUrl').value = photo.startsWith('data:') ? '' : photo;
    setItemPhotoPreview(photo);
  } else {
    el('itemPhotoUrl').value = '';
    setItemPhotoPreview('');
  }

  el('newItemModal').classList.remove('hidden');
}

el('addItemBtn').onclick = () => openItemModal(null);

window.editItem = (id) => {
  const item = catalogItems.find((i) => i.id === id);
  if (!item) return;
  openItemModal(item);
};

el('cancelNewItem').onclick = () => {
  editingItemId = null;
  el('newItemModal').classList.add('hidden');
};

el('newItemForm').onsubmit = async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const payload = {
    name: fd.get('name'),
    aliases: fd.get('aliases'),
    description: fd.get('description'),
    price: Number(fd.get('price')),
    cost_price: Number(fd.get('cost_price')),
    duration_min: Number(fd.get('duration_min') || 30),
    photo: itemPhotoData || '',
  };

  if (editingItemId !== null) {
    await api(`/api/items/${editingItemId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  } else {
    await api(`/api/businesses/${currentBiz.id}/items`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  editingItemId = null;
  e.target.reset();
  setItemPhotoPreview('');
  el('newItemModal').classList.add('hidden');
  await loadCatalog();
};

// Modal: Menu Photo Import
el('importPhotoBtn').onclick = () => {
  pendingExtractedItems = [];
  uploadedPhotoBase64 = '';
  el('extractedPreview').classList.add('hidden');
  el('saveExtractedBtn').classList.add('hidden');
  el('importPhotoModal').classList.remove('hidden');
};
el('cancelImportPhoto').onclick = () => el('importPhotoModal').classList.add('hidden');

el('menuPhotoInput').onchange = (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  uploadedPhotoMime = file.type || 'image/jpeg';
  const reader = new FileReader();
  reader.onload = () => {
    const res = String(reader.result || '');
    uploadedPhotoBase64 = res.split(',')[1] || '';
  };
  reader.readAsDataURL(file);
};

document.addEventListener('paste', (e) => {
  if (el('importPhotoModal').classList.contains('hidden')) return;
  const item = Array.from(e.clipboardData?.items || []).find((i) => i.type.startsWith('image/'));
  if (!item) return;
  const file = item.getAsFile();
  if (!file) return;
  uploadedPhotoMime = file.type;
  const reader = new FileReader();
  reader.onload = () => {
    uploadedPhotoBase64 = String(reader.result || '').split(',')[1] || '';
    runExtractMenu(false);
  };
  reader.readAsDataURL(file);
});

async function runExtractMenu(sample = false) {
  const data = await api(`/api/businesses/${currentBiz.id}/import-menu`, {
    method: 'POST',
    body: JSON.stringify({
      imageBase64: uploadedPhotoBase64,
      mimeType: uploadedPhotoMime,
      rawText: el('menuRawText').value,
      sample,
      save: false,
    }),
  });
  pendingExtractedItems = data.items || [];
  const preview = el('extractedPreview');
  if (pendingExtractedItems.length === 0) {
    preview.innerHTML = 'No items detected. Try pasting "Item Name - Price" lines or click Try Sample Menu Photo.';
    preview.classList.remove('hidden');
    el('saveExtractedBtn').classList.add('hidden');
    return;
  }
  preview.innerHTML = pendingExtractedItems
    .map(
      (it) =>
        `<div>• <strong>${escapeHtml(it.name)}</strong> — ${fmtMoney(it.price)} (Est. Cost: ${fmtMoney(it.cost_price)})</div>`
    )
    .join('');
  preview.classList.remove('hidden');
  el('saveExtractedBtn').classList.remove('hidden');
}

el('extractMenuBtn').onclick = () => runExtractMenu(false);
el('trySamplePhotoBtn').onclick = () => runExtractMenu(true);

el('saveExtractedBtn').onclick = async () => {
  await api(`/api/businesses/${currentBiz.id}/import-menu`, {
    method: 'POST',
    body: JSON.stringify({
      imageBase64: uploadedPhotoBase64,
      mimeType: uploadedPhotoMime,
      rawText: el('menuRawText').value,
      sample: !uploadedPhotoBase64 && !el('menuRawText').value.trim(),
      save: true,
    }),
  });
  el('importPhotoModal').classList.add('hidden');
  await loadCatalog();
};

init();
