/**
 * Extracts normalized inbound messages (text, interactive, audio) from Meta WhatsApp Cloud API webhook.
 */
export function extractWhatsAppMessages(payload) {
  const results = [];
  const entries = payload?.entry || [];

  for (const entry of entries) {
    for (const change of entry?.changes || []) {
      const value = change?.value;
      if (!value || !Array.isArray(value.messages)) continue;

      const phoneNumberId = value.metadata?.phone_number_id || '';
      const contacts = value.contacts || [];

      for (const msg of value.messages) {
        const contact = contacts.find((c) => c.wa_id === msg.from);
        const name = contact?.profile?.name || '';
        let text = '';
        let msgType = 'text';
        let mediaId = '';
        let mimeType = '';

        if (msg.type === 'text') {
          text = msg.text?.body || '';
        } else if (msg.type === 'interactive') {
          text =
            msg.interactive?.button_reply?.id ||
            msg.interactive?.list_reply?.id ||
            msg.interactive?.button_reply?.title ||
            msg.interactive?.list_reply?.title ||
            '';
        } else if (msg.type === 'button') {
          text = msg.button?.payload || msg.button?.text || '';
        } else if (msg.type === 'audio') {
          msgType = 'audio';
          mediaId = msg.audio?.id || '';
          mimeType = msg.audio?.mime_type || 'audio/ogg';
        }

        if (msg.from && (text || mediaId)) {
          results.push({
            phoneNumberId,
            phone: msg.from,
            name,
            text,
            msgType,
            mediaId,
            mimeType,
            messageId: msg.id,
          });
        }
      }
    }
  }

  return results;
}

/**
 * Downloads media bytes from Meta Cloud API (for voice notes) when WHATSAPP_ACCESS_TOKEN is set.
 */
export async function downloadWhatsAppMedia(mediaId, customToken = '') {
  const token = customToken || process.env.WHATSAPP_ACCESS_TOKEN;
  const version = process.env.WHATSAPP_API_VERSION || 'v21.0';
  if (!token || !mediaId) return null;

  try {
    const metaRes = await fetch(`https://graph.facebook.com/${version}/${mediaId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!metaRes.ok) return null;
    const meta = await metaRes.json();
    if (!meta.url) return null;

    const fileRes = await fetch(meta.url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!fileRes.ok) return null;
    const buf = Buffer.from(await fileRes.arrayBuffer());
    return { base64: buf.toString('base64'), mimeType: meta.mime_type || 'audio/ogg' };
  } catch {
    return null;
  }
}

/**
 * Sends a WhatsApp message via Meta Cloud API if WHATSAPP_ACCESS_TOKEN is set.
 */
export async function sendWhatsAppMessage({ phoneNumberId, accessToken = '', to, text, buttons = [] }) {
  const token = accessToken || process.env.WHATSAPP_ACCESS_TOKEN;
  const version = process.env.WHATSAPP_API_VERSION || 'v21.0';

  if (!token || !phoneNumberId || phoneNumberId.startsWith('demo-')) {
    return { sent: false, skipped: true };
  }

  const url = `https://graph.facebook.com/${version}/${phoneNumberId}/messages`;

  const payload =
    buttons.length > 0 && buttons.length <= 3
      ? {
          messaging_product: 'whatsapp',
          to,
          type: 'interactive',
          interactive: {
            type: 'button',
            body: { text: text.slice(0, 1024) },
            action: {
              buttons: buttons.map((b) => ({
                type: 'reply',
                reply: {
                  id: String(b.id).slice(0, 256),
                  title: String(b.title).slice(0, 20),
                },
              })),
            },
          },
        }
      : {
          messaging_product: 'whatsapp',
          to,
          type: 'text',
          text: { body: text },
        };

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errText = await res.text();
      return { sent: false, error: `Meta API ${res.status}: ${errText}` };
    }
    return { sent: true };
  } catch (err) {
    return { sent: false, error: err.message };
  }
}
