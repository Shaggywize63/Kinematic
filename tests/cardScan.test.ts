import { normalizeIndianMobile, isIndianMobile } from '../src/services/crm/ai/phone';
import { parseCard, textOf } from '../src/services/crm/ai/cardScan.service';

/**
 * Business-card scanning.
 *
 * The phone cases are the point. A card prints "+91 98765 43210"; the scan used to hand that string to the
 * apps untouched and every one of them kept the FIRST ten digits — 9198765432, a different number with the
 * last two lost. That is the bug these pin.
 */

describe('an Indian mobile, as the CRM stores it', () => {
  it('keeps the subscriber number, not the first ten digits of the country code', () => {
    // The reported bug, in every spelling a card uses.
    expect(normalizeIndianMobile('+91 98765 43210')).toBe('9876543210');
    expect(normalizeIndianMobile('+919876543210')).toBe('9876543210');
    expect(normalizeIndianMobile('91-98765-43210')).toBe('9876543210');
    expect(normalizeIndianMobile('0091 9876543210')).toBe('9876543210');
    expect(normalizeIndianMobile('09876543210')).toBe('9876543210');
    expect(normalizeIndianMobile('+91 (98765) 43210')).toBe('9876543210');
    // Never 9198765432 — the number that was reaching the CRM.
    expect(normalizeIndianMobile('+91 98765 43210')).not.toBe('9198765432');
  });

  it('leaves a plain ten-digit number alone, including one that itself begins 91', () => {
    expect(normalizeIndianMobile('9876543210')).toBe('9876543210');
    expect(normalizeIndianMobile('98765 43210')).toBe('9876543210');
    // 9123456789 is a real mobile. The country code is only ever stripped off something already too long,
    // so a national number starting 91 can never be mangled.
    expect(normalizeIndianMobile('9123456789')).toBe('9123456789');
    expect(normalizeIndianMobile('+919123456789')).toBe('9123456789');
  });

  it('drops the STD trunk zero from a landline rather than losing its last digits', () => {
    expect(normalizeIndianMobile('022 2654 3210')).toBe('2226543210');
    expect(normalizeIndianMobile('+91 022 2654 3210')).toBe('2226543210');
    expect(normalizeIndianMobile('011-4567-8901')).toBe('1145678901');
  });

  it('keeps the number when something trails it, which a blind last-ten would get wrong', () => {
    // 'slice(-10)' alone would return 7654321022 here.
    expect(normalizeIndianMobile('9876543210 ext 22')).toBe('9876543210');
    expect(normalizeIndianMobile('+91 98765 43210 / 22')).toBe('9876543210');
  });

  it('returns null rather than a half number', () => {
    expect(normalizeIndianMobile('98765')).toBeNull();
    expect(normalizeIndianMobile('')).toBeNull();
    expect(normalizeIndianMobile(null)).toBeNull();
    expect(normalizeIndianMobile(undefined)).toBeNull();
    expect(normalizeIndianMobile('not a number')).toBeNull();
    expect(normalizeIndianMobile({ phone: '9876543210' })).toBeNull();
  });

  it('knows a mobile from a landline', () => {
    expect(isIndianMobile('9876543210')).toBe(true);
    expect(isIndianMobile('6123456789')).toBe(true);
    expect(isIndianMobile('2226543210')).toBe(false);   // Mumbai landline
    expect(isIndianMobile('5123456789')).toBe(false);
    expect(isIndianMobile(null)).toBe(false);
  });
});

describe('reading the model’s reply', () => {
  it('finds the text when a thinking block comes first', () => {
    // This is what a thinking-capable model returns. Reading content[0].text gives undefined, and every scan
    // would have degraded to blanks the moment the model was upgraded.
    expect(textOf({
      content: [
        { type: 'thinking', thinking: 'The card is landscape, name at the top…' },
        { type: 'text', text: '{"first_name":"Asha"}' },
      ],
    })).toBe('{"first_name":"Asha"}');
  });

  it('survives a reply with no text at all', () => {
    expect(textOf({ content: [{ type: 'thinking', thinking: 'x' }] })).toBe('');
    expect(textOf({ content: [] })).toBe('');
    expect(textOf({})).toBe('');
    expect(textOf(null)).toBe('');
    expect(textOf('nonsense')).toBe('');
  });

  it('takes bare JSON and JSON wrapped in prose alike', () => {
    const bare = parseCard('{"first_name":"Asha","last_name":"Rao","phone":"+91 98765 43210"}');
    expect(bare.first_name).toBe('Asha');
    expect(bare.phone).toBe('9876543210');

    const chatty = parseCard('Here are the fields:\n```json\n{"first_name":"Asha","phone":"9876543210"}\n```\nHope that helps.');
    expect(chatty.first_name).toBe('Asha');
    expect(chatty.phone).toBe('9876543210');
  });

  it('normalises the phone and lowercases the email on the way through', () => {
    const c = parseCard(JSON.stringify({
      first_name: ' Asha ', last_name: 'Rao', company: 'Ramesh Traders Pvt Ltd', title: 'Director',
      email: 'ASHA@RameshTraders.CO.IN', phone: '+91 98765 43210', website: 'rameshtraders.co.in',
      address: '12 MG Road, Pune 411001',
    }));
    expect(c).toEqual({
      first_name: 'Asha', last_name: 'Rao', company: 'Ramesh Traders Pvt Ltd', title: 'Director',
      email: 'asha@rameshtraders.co.in', phone: '9876543210', website: 'rameshtraders.co.in',
      address: '12 MG Road, Pune 411001',
    });
  });

  it('keeps an unusual number rather than dropping it, so the rep can see what was printed', () => {
    // A number we cannot normalise to ten digits is still what the card says — better on the form than a blank.
    expect(parseCard('{"phone":"1800-123-4567"}').phone).toBe('1800-123-4567');
    expect(parseCard('{"phone":"   "}').phone).toBeNull();
  });

  it('degrades to blanks instead of throwing, whatever comes back', () => {
    const blank = {
      first_name: null, last_name: null, company: null, title: null,
      email: null, phone: null, website: null, address: null,
    };
    expect(parseCard('')).toEqual(blank);
    expect(parseCard('I could not read this card.')).toEqual(blank);
    expect(parseCard('{ this is not json ]')).toEqual(blank);
    expect(parseCard('{}')).toEqual(blank);
  });
});
