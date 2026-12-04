/**
 * Business-card → lead OCR. Takes a photo of a business card and returns the
 * structured contact fields so the apps can open Create Lead pre-filled —
 * turning a handshake into a CRM lead in seconds.
 *
 * Single-shot; parse failures degrade to an all-null result so the scan button
 * never hard-errors — the rep just edits the blank form.
 *
 * ACCURACY. Reps reported cards coming back with wrong fields. Four things drive that, and all four are
 * addressed here:
 *   1. The model. This ran on `claude-haiku-4-5`, the cheapest tier, on small print at an angle. It now runs
 *      on a current, far stronger model (override with CARD_SCAN_MODEL — see the note on cost below).
 *   2. The answer shape. The reply was parsed by hunting for the first `{` in free text, so a model that said
 *      anything around the JSON degraded to all-nulls, which a rep sees as "the scan got it wrong". When the
 *      API accepts it we now constrain the reply to a JSON schema instead.
 *   3. The prompt. Indian cards carry several numbers (mobile, office landline, factory), labels like "M:",
 *      "O:", "Resi:", and a company whose name reads like a person's. Those are now called out explicitly,
 *      because picking the landline instead of the mobile is exactly the "wrong information" being reported.
 *   4. The phone itself — see `normalizeIndianMobile`. "+91 98765 43210" used to reach the apps intact and get
 *      truncated to its first ten digits. It is normalised here so every client is fixed by a deploy, without
 *      waiting for an app-store release.
 *
 * COST. A scan is one image (~1.5K tokens) plus a short reply, so the model choice is a few paise either way
 * per scan; CARD_SCAN_MODEL exists if that trade ever needs revisiting for a high-volume tenant.
 */
import { AppError } from '../../../utils';
import { AIService } from '../../ai.service';
import { logger } from '../../../lib/logger';
import { normalizeIndianMobile } from './phone';

export interface CardFields {
  first_name: string | null;
  last_name: string | null;
  company: string | null;
  title: string | null;
  email: string | null;
  phone: string | null;
  website: string | null;
  address: string | null;
}

const EMPTY: CardFields = {
  first_name: null, last_name: null, company: null, title: null,
  email: null, phone: null, website: null, address: null,
};

export type CardMediaType = 'image/jpeg' | 'image/png' | 'image/webp';

const SYSTEM = [
  'You are an OCR + contact-extraction engine for business cards, used in India.',
  'You receive ONE photo of a business card and return a JSON object of this exact shape:',
  '{ "first_name": string|null, "last_name": string|null, "company": string|null, "title": string|null, "email": string|null, "phone": string|null, "website": string|null, "address": string|null }',
  '',
  'Read the card carefully before answering. Work from what is printed, never from what is plausible.',
  '',
  'Name:',
  '- Split the person\'s name into first_name / last_name; if only one token, put it in first_name.',
  '- Drop honorifics and qualifications (Mr, Mrs, Ms, Dr, Shri, Smt, CA, Er, B.E., MBA).',
  '- The largest text on a card is often the COMPANY, not the person. An Indian company name may read like a',
  '  person\'s ("Ramesh Traders", "Patel & Sons"): if a line is followed by Pvt Ltd / Ltd / LLP / & Sons /',
  '  Traders / Industries / Enterprises / Agencies / Steel / Textiles, it is the company.',
  '',
  'Phone — this is where mistakes are most costly:',
  '- Prefer the personal MOBILE. On an Indian card that is a 10-digit number starting 6, 7, 8 or 9, often',
  '  labelled M / Mob / Mobile / Cell / Cel.',
  '- Do NOT pick an office landline (labelled O / Off / Tel / Ph / Resi / Fax, or carrying an STD code such as',
  '  011, 022, 044, 079, 080) when a mobile is also printed.',
  '- Give the number exactly as printed, INCLUDING its +91 or 0 prefix if it has one. Do not shorten it, do not',
  '  drop digits, and do not merge two different numbers into one.',
  '- If no mobile is printed, give the first landline rather than nothing.',
  '',
  'Other fields:',
  '- Strip field labels ("Mob:", "E:", "Tel", "W:") from the values.',
  '- email: lowercase, exactly as printed. Watch for OCR confusions in addresses: rn vs m, 0 vs O, 1 vs l vs I.',
  '- website: the domain as printed, without http:// or www. if the card omits them.',
  '- address: the postal address as one line, including the PIN code if printed.',
  '',
  '- Use null for any field the card does not show. NEVER invent, complete or correct data that is not printed —',
  '  a null is always better than a plausible guess.',
].join('\n');

/** The reply shape, when the API accepts a schema. Every key is required so nothing comes back merely absent. */
const SCHEMA = {
  type: 'object',
  properties: {
    first_name: { type: ['string', 'null'] },
    last_name: { type: ['string', 'null'] },
    company: { type: ['string', 'null'] },
    title: { type: ['string', 'null'] },
    email: { type: ['string', 'null'] },
    phone: { type: ['string', 'null'] },
    website: { type: ['string', 'null'] },
    address: { type: ['string', 'null'] },
  },
  required: ['first_name', 'last_name', 'company', 'title', 'email', 'phone', 'website', 'address'],
  additionalProperties: false,
} as const;

function str(v: unknown): string | null {
  const t = typeof v === 'string' ? v.trim() : '';
  return t || null;
}

/**
 * The model's text, wherever it sits. A thinking-capable model puts a `thinking` block first, so reading
 * `content[0].text` returns undefined and the whole scan degrades to blanks — the exact failure this service
 * would have hit the moment the model was upgraded.
 */
export function textOf(data: unknown): string {
  const blocks = (data as { content?: Array<{ type?: string; text?: unknown }> } | null)?.content;
  if (!Array.isArray(blocks)) return '';
  const hit = blocks.find((b) => b?.type === 'text' && typeof b.text === 'string');
  return typeof hit?.text === 'string' ? hit.text : '';
}

/** Pull the fields out of a reply, whether it is bare JSON (schema-constrained) or JSON inside prose. */
export function parseCard(text: string): CardFields {
  try {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return { ...EMPTY };
    const p = JSON.parse(text.substring(start, end + 1));
    return {
      first_name: str(p.first_name),
      last_name: str(p.last_name),
      company: str(p.company),
      title: str(p.title),
      email: str(p.email)?.toLowerCase() ?? null,
      // The card prints "+91 98765 43210"; the apps need the ten digits that can actually be dialled.
      phone: normalizeIndianMobile(p.phone) ?? str(p.phone),
      website: str(p.website),
      address: str(p.address),
    };
  } catch (err: any) {
    logger.warn(`[card-scan] parse failed: ${err?.message || err}`);
    return { ...EMPTY };
  }
}

/**
 * Post to /v1/messages, dropping the request-shaping fields and retrying once if this API version refuses
 * them. The rest of this codebase still sends `anthropic-version: 2023-06-01`, and a scan that 400s is a
 * broken button in a rep's hand — so a shape the API will not take costs one retry, never the feature.
 */
async function post(apiKey: string, body: Record<string, unknown>, enhanced: string[]): Promise<any> {
  const send = (payload: Record<string, unknown>) => fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(payload),
  });

  let response = await send(body);
  if (response.status === 400 && enhanced.length) {
    const err: any = await response.json().catch(() => ({}));
    const msg = String(err?.error?.message || '');
    if (enhanced.some((k) => msg.includes(k))) {
      logger.warn(`[card-scan] API refused ${enhanced.join('/')} — retrying without. Said: ${msg}`);
      const plain = { ...body };
      for (const k of enhanced) delete plain[k];
      response = await send(plain);
    } else {
      throw new AppError(400, msg || 'Card scan failed (400)', 'CARD_SCAN_ERROR');
    }
  }

  if (!response.ok) {
    const err: any = await response.json().catch(() => ({}));
    throw new AppError(response.status, err?.error?.message || `Card scan failed (${response.status})`, 'CARD_SCAN_ERROR');
  }
  return response.json();
}

export async function scanCard(imageBase64: string, mediaType: CardMediaType = 'image/jpeg'): Promise<CardFields> {
  const apiKey = await AIService.getFunctionalKey();
  const model = process.env.CARD_SCAN_MODEL || 'claude-opus-5-5';

  const data = await post(apiKey, {
    model,
    // Generous, because on a thinking-capable model the reasoning is charged against this ceiling too. The
    // reply itself is eight short fields, so this costs nothing when it is not used.
    max_tokens: 8000,
    system: SYSTEM,
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: mediaType, data: imageBase64 } },
        { type: 'text', text: 'Extract the contact fields from this business card. JSON only.' },
      ],
    }],
  }, ['output_config']);

  // A declined request returns 200 with no usable content; treat it as a blank scan rather than a crash.
  if (data?.stop_reason === 'refusal') {
    logger.warn('[card-scan] the model declined this image');
    return { ...EMPTY };
  }
  return parseCard(textOf(data));
}
