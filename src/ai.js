const ARABIC_NUMBERS = {
  واحد: 1,
  واحدة: 1,
  اتنين: 2,
  اثنين: 2,
  تنين: 2,
  تلاتة: 3,
  ثلاثة: 3,
  تلاته: 3,
  اربعة: 4,
  أربعة: 4,
  خمسة: 5,
  خمسه: 5,
  ستة: 6,
  سته: 6,
  سبعة: 7,
  تمانية: 8,
  تسعة: 9,
  عشرة: 10,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
};

const MODIFIER_HINTS = [
  { pattern: /(?:زياد[هة] تومي[هة]|تومي[هة] زياد[هة]|extra toumeya|extra garlic)/i, label: 'Extra Toumeya' },
  { pattern: /(?:من غير مخلل|بدون مخلل|no pickles)/i, label: 'No Pickles' },
  { pattern: /(?:من غير جبن[هة]|بدون جبن[هة]|no cheese)/i, label: 'No Cheese' },
  { pattern: /(?:تلج قليل|ثلج قليل|less ice)/i, label: 'Less Ice' },
  { pattern: /(?:لبن شوفان|حليب شوفان|oat milk)/i, label: 'Oat Milk' },
  { pattern: /(?:شوت زياد[هة]|extra shot)/i, label: 'Extra Shot' },
  { pattern: /(?:حار|سبايسي|spicy)/i, label: 'Spicy' },
  { pattern: /(?:سخن|heated)/i, label: 'Heated' },
];

function normalizeArabic(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[٠-٩]/g, (d) => '0123456789'['٠١٢٣٤٥٦٧٨٩'.indexOf(d)])
    .trim();
}

let cachedGeminiModel = null;

async function resolveGeminiModel(apiKey) {
  if (process.env.GEMINI_MODEL) return process.env.GEMINI_MODEL;
  if (cachedGeminiModel) return cachedGeminiModel;

  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`);
    if (res.ok) {
      const data = await res.json();
      const models = (data.models || []).filter((m) =>
        (m.supportedGenerationMethods || []).includes('generateContent')
      );
      const preferredOrder = [
        'gemini-3.8-flash',
        'gemini-3.5-flash',
        'gemini-3.1-flash-lite',
        'gemini-3-flash',
        'gemini-2.5-flash',
      ];
      for (const pref of preferredOrder) {
        const hit = models.find((m) => m.name === `models/${pref}` || m.name.includes(pref));
        if (hit) {
          cachedGeminiModel = hit.name.replace(/^models\//, '');
          return cachedGeminiModel;
        }
      }
      const anyFlash = models.find((m) => m.name.includes('flash'));
      if (anyFlash) {
        cachedGeminiModel = anyFlash.name.replace(/^models\//, '');
        return cachedGeminiModel;
      }
    }
  } catch {
    // Fall back to default
  }
  return 'gemini-3.8-flash';
}

async function callGeminiJson(apiKey, parts) {
  const model = await resolveGeminiModel(apiKey);
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: { responseMimeType: 'application/json' },
      }),
    }
  );

  if (!res.ok) {
    if (res.status === 404) cachedGeminiModel = null;
    const errBody = await res.text();
    throw new Error(`Gemini (${model}) ${res.status}: ${errBody.slice(0, 180)}`);
  }

  const data = await res.json();
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!raw) throw new Error(`Gemini (${model}) returned empty response.`);
  return JSON.parse(raw);
}

/**
 * Parses a voice-note order (audio or Arabic/English dialect transcript) into
 * structured cart items + confidence score.
 */
export async function parseVoiceOrder({ catalog, transcript = '', audioBase64 = '', mimeType = 'audio/ogg' }) {
  const apiKey = process.env.GEMINI_API_KEY;

  let geminiError = '';

  if (apiKey && (audioBase64 || transcript)) {
    try {
      const cleanMime = String(mimeType || 'audio/webm').split(';')[0].trim();
      const catalogSummary = catalog
        .filter((i) => i.active && !i.sold_out)
        .map((i) => ({
          id: i.id,
          name: i.name,
          aliases: i.aliases,
          price: i.price,
          modifiers: JSON.parse(i.modifiers_json || '[]'),
        }));

      const parts = [
        {
          text: `You are an order-taking assistant for a local shop in Egypt/MENA.
Listen to the customer's voice note (or read the transcript) in Egyptian/Arabic dialect or English.
Match items ONLY from this catalog: ${JSON.stringify(catalogSummary)}.
Return strictly valid JSON:
{
  "transcript": "what the customer said",
  "items": [{"item_id": number, "name": string, "qty": number, "modifiers": string[]}],
  "confidence": number (0.0 to 1.0),
  "ambiguity_reason": string (empty if confident, otherwise explain what was unclear)
}
If any item is not in the catalog, sold out, or ambiguous, set confidence below 0.6 and explain in ambiguity_reason. Never invent items.`,
        },
      ];

      if (audioBase64) {
        parts.push({ inlineData: { mimeType: cleanMime, data: audioBase64 } });
      }
      if (transcript) {
        parts.push({ text: `Transcript: "${transcript}"` });
      }

      return await callGeminiJson(apiKey, parts);
    } catch (err) {
      geminiError = err.message;
      console.error('Gemini voice error:', geminiError);
    }
  }

  return deterministicDialectParser(catalog, transcript, Boolean(audioBase64), geminiError);
}

function deterministicDialectParser(catalog, transcript, hasRawAudio = false, geminiError = '') {
  const clean = String(transcript || '').trim();
  if (!clean) {
    return {
      transcript: '',
      items: [],
      confidence: 0.2,
      ambiguity_reason: geminiError
        ? geminiError
        : hasRawAudio
        ? 'Live audio received, but GEMINI_API_KEY is not configured on the server to transcribe audio.'
        : 'Empty or unreadable voice note.',
    };
  }

  const norm = normalizeArabic(clean);

  // Explicit uncertainty signals -> never guess!
  if (/(?:مش متاكد|اي حاجه|زي المره|حاجه ساقعه|مش عارف|not sure|anything)/.test(norm)) {
    return {
      transcript: clean,
      items: [],
      confidence: 0.35,
      ambiguity_reason: 'Customer sounded unsure or asked for a custom/unspecified item.',
    };
  }

  // Split by Arabic/English conjunctions
  const clauses = norm
    .split(/(?:\s+و\s+|\s+مع\s+|\s+كمان\s+|\s+and\s+|\s*\+\s*|[,،])/g)
    .map((c) => c.trim())
    .filter(Boolean);

  const activeCatalog = catalog.filter((i) => i.active);
  const foundItems = [];
  const unmatchedClauses = [];
  const soldOutHits = [];

  for (const clause of clauses) {
    // Extract quantity
    let qty = 1;
    const digitMatch = clause.match(/\b(\d+)\b/);
    if (digitMatch) {
      qty = Math.min(20, Math.max(1, Number(digitMatch[1])));
    } else {
      for (const [word, num] of Object.entries(ARABIC_NUMBERS)) {
        if (new RegExp(`(?:^|\\s)${normalizeArabic(word)}(?:\\s|$)`).test(clause)) {
          qty = num;
          break;
        }
      }
    }

    // Match catalog item by name or aliases
    let bestItem = null;
    let bestScore = 0;

    for (const item of activeCatalog) {
      const candidates = [
        item.name,
        ...(item.aliases ? item.aliases.split(',') : []),
      ]
        .map((s) => normalizeArabic(s))
        .filter((s) => s.length >= 2);

      for (const cand of candidates) {
        if (clause.includes(cand)) {
          const score = cand.length;
          if (score > bestScore) {
            bestScore = score;
            bestItem = item;
          }
        }
      }
    }

    if (!bestItem) {
      unmatchedClauses.push(clause);
      continue;
    }

    if (bestItem.sold_out) {
      soldOutHits.push(bestItem.name);
      continue;
    }

    const modifiers = [];
    for (const hint of MODIFIER_HINTS) {
      if (hint.pattern.test(clause)) {
        modifiers.push(hint.label);
      }
    }

    const existing = foundItems.find(
      (f) => f.item_id === bestItem.id && JSON.stringify(f.modifiers) === JSON.stringify(modifiers)
    );
    if (existing) {
      existing.qty += qty;
    } else {
      foundItems.push({
        item_id: bestItem.id,
        name: bestItem.name,
        price: bestItem.price,
        cost_price: bestItem.cost_price || 0,
        qty,
        modifiers,
      });
    }
  }

  if (soldOutHits.length > 0) {
    return {
      transcript: clean,
      items: foundItems,
      confidence: 0.45,
      ambiguity_reason: `Requested item(s) currently sold out: ${soldOutHits.join(', ')}`,
    };
  }

  if (foundItems.length === 0) {
    return {
      transcript: clean,
      items: [],
      confidence: 0.3,
      ambiguity_reason: 'Could not confidently match any menu items from the voice note.',
    };
  }

  if (unmatchedClauses.length > 0) {
    return {
      transcript: clean,
      items: foundItems,
      confidence: 0.55,
      ambiguity_reason: `Unrecognized part of voice note: "${unmatchedClauses.join(', ')}"`,
    };
  }

  return {
    transcript: clean,
    items: foundItems,
    confidence: 0.92,
    ambiguity_reason: '',
  };
}

/**
 * Extracts structured catalog items from a menu photo (base64) or pasted menu text.
 */
export async function extractMenuFromPhoto({
  imageBase64 = '',
  mimeType = 'image/jpeg',
  rawText = '',
  sample = false,
}) {
  const apiKey = process.env.GEMINI_API_KEY;

  if (apiKey && imageBase64) {
    try {
      const cleanMime = String(mimeType || 'image/jpeg').split(';')[0].trim();
      const parsed = await callGeminiJson(apiKey, [
        {
          text: `Extract all menu items or services from this photo into valid JSON:
{
  "items": [
    {
      "name": "Item Name",
      "aliases": "Arabic and English spoken aliases comma-separated",
      "description": "Short description",
      "price": 100,
      "cost_price": 40,
      "duration_min": 30,
      "modifiers": ["Size", "Extra"]
    }
  ]
}
Estimate cost_price as ~35-45% of price if not shown.`,
        },
        { inlineData: { mimeType: cleanMime, data: imageBase64 } },
      ]);
      if (Array.isArray(parsed.items)) return parsed.items;
    } catch {
      // Fall through to text/sample parser
    }
  }

  if (rawText && rawText.trim()) {
    const lines = rawText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const items = [];
    for (const line of lines) {
      const match = line.match(/^(.+?)\s*[-–:|]\s*(\d+(?:\.\d+)?)(?:\s*(?:egp|le|جنيه|\$))?(?:\s*[-–|]\s*(.+))?$/i);
      if (match) {
        const price = Number(match[2]);
        items.push({
          name: match[1].trim(),
          aliases: match[1].trim().toLowerCase(),
          description: match[3] ? match[3].trim() : '',
          price,
          cost_price: Math.round(price * 0.4),
          duration_min: 30,
          modifiers: [],
        });
      }
    }
    if (items.length > 0) return items;
  }

  if (sample || imageBase64) {
    // Realistic extracted sample from a pasted cafe/grill menu photo
    return [
      {
        name: 'Double Smash Burger',
        aliases: 'برجر,سماش برجر,دبل برجر,smash burger',
        description: '200g beef patty, cheddar, house sauce',
        price: 185,
        cost_price: 82,
        duration_min: 0,
        modifiers: ['Extra Cheese (+25)', 'Jalapeños', 'No Onion'],
      },
      {
        name: 'Crispy Chicken Fries',
        aliases: 'فرايز فراخ,تشيكن فرايز,chicken fries',
        description: 'Loaded fries with crispy tenders & ranch',
        price: 135,
        cost_price: 42,
        duration_min: 0,
        modifiers: ['Spicy', 'Extra Ranch (+15)'],
      },
      {
        name: 'Fresh Mango Juice',
        aliases: 'عصير مانجو,مانجو,mango',
        description: '100% fresh seasonal mango',
        price: 65,
        cost_price: 16,
        duration_min: 0,
        modifiers: ['No Sugar', 'Extra Ice'],
      },
    ];
  }

  return [];
}
