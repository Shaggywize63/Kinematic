/**
 * IndiaMART provider — payload mapping, envelope handling and the rate-limit
 * classification that decides whether an integration is retried or parked.
 *
 * The push payload below is IndiaMART's OWN documented sample, copied verbatim
 * from their Push API integration guide, so these assertions pin the mapping
 * to the real contract rather than to our assumptions about it.
 */
jest.mock('../src/lib/logger', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../src/lib/supabase', () => ({ supabaseAdmin: {} }));
jest.mock('../src/services/crm/integrations/credentialsVault', () => ({
  readCredentials: jest.fn(), storeCredentials: jest.fn(),
}));

import {
  extractIndiamartLeads, mapLead, parsePullEnvelope, formatIndiamartTimestamp,
  indiamartTimeToIso, normaliseBuyerPhone, queryTypeLabel, IndiamartApiError,
  INDIAMART_MIN_HIT_INTERVAL_MS, INDIAMART_BLOCK_COOLDOWN_MS,
} from '../src/services/crm/integrations/providers/indiamart';

// Verbatim from IndiaMART's Push API documentation.
const DOC_PUSH_PAYLOAD = {
  method: 'POST',
  json: true,
  headers: { 'Content-Type': 'application/json' },
  Url: 'http://webhook-endpoint.example-client.io/Client-identifier',
  body: {
    CODE: 200,
    STATUS: 'SUCCESS',
    RESPONSE: {
      UNIQUE_QUERY_ID: '621654886',
      QUERY_TYPE: 'B',
      QUERY_TIME: '2024-04-10 11:17:14',
      SENDER_NAME: 'Prabhat',
      SENDER_MOBILE: '+91-9999999999',
      SENDER_EMAIL: 'abcdeprabhat@gmail.com',
      SUBJECT: 'Requirement for Empty Mineral Water Bottle',
      SENDER_COMPANY: 'ABC Pvt Ltd.',
      SENDER_ADDRESS: 'Sec 135, Noida, Uttar Pradesh',
      SENDER_CITY: 'Noida',
      SENDER_STATE: 'Uttar Pradesh',
      SENDER_PINCODE: '201304',
      SENDER_COUNTRY_ISO: 'IN',
      SENDER_MOBILE_ALT: '+91-8888888888',
      SENDER_PHONE: '0120-22222222',
      SENDER_PHONE_ALT: '0120-11111111',
      SENDER_EMAIL_ALT: 'prabhatabcde@gmail.com',
      QUERY_PRODUCT_NAME: 'Mineral Water Bottle',
      QUERY_MESSAGE: 'I want to purchase an Empty Mineral Water Bottle. Kindly send me price and other details.Quantity: 100000 Piece',
      QUERY_MCAT_NAME: 'Mineral Water Bottle',
      CALL_DURATION: '',
      RECEIVER_MOBILE: '',
    },
  },
  timeout: 10000,
};

describe('extractIndiamartLeads', () => {
  it('unwraps the documented push envelope (lead at body.RESPONSE)', () => {
    const rows = extractIndiamartLeads(DOC_PUSH_PAYLOAD);
    expect(rows).toHaveLength(1);
    expect(rows[0].UNIQUE_QUERY_ID).toBe('621654886');
  });

  it('accepts the inner body posted directly, which real senders also do', () => {
    const rows = extractIndiamartLeads(DOC_PUSH_PAYLOAD.body);
    expect(rows).toHaveLength(1);
    expect(rows[0].SENDER_NAME).toBe('Prabhat');
  });

  it('accepts the pull shape, where RESPONSE is an array', () => {
    const rows = extractIndiamartLeads({
      CODE: 200, STATUS: 'SUCCESS', TOTAL_RECORDS: 2,
      RESPONSE: [{ UNIQUE_QUERY_ID: '1' }, { UNIQUE_QUERY_ID: '2' }],
    });
    expect(rows.map((r) => r.UNIQUE_QUERY_ID)).toEqual(['1', '2']);
  });

  it('accepts a bare lead object with no envelope at all', () => {
    const rows = extractIndiamartLeads({ UNIQUE_QUERY_ID: '9', SENDER_MOBILE: '+91-9000000000' });
    expect(rows).toHaveLength(1);
  });

  it('returns nothing for junk rather than inventing a lead', () => {
    expect(extractIndiamartLeads(null)).toEqual([]);
    expect(extractIndiamartLeads('nope')).toEqual([]);
    expect(extractIndiamartLeads({ CODE: 204, RESPONSE: [] })).toEqual([]);
    expect(extractIndiamartLeads({ hello: 'world' })).toEqual([]);
  });
});

describe('mapLead', () => {
  const lead = mapLead(extractIndiamartLeads(DOC_PUSH_PAYLOAD)[0]);

  it('maps the buyer identity', () => {
    expect(lead.first_name).toBe('Prabhat');
    expect(lead.last_name).toBeNull();
    expect(lead.email).toBe('abcdeprabhat@gmail.com');
    expect(lead.company).toBe('ABC Pvt Ltd.');
  });

  it('reduces the +91 mobile to the national 10 digits so dedup matches', () => {
    // hashPhone() hashes ALL digits, so "+91-9999999999" stored verbatim would
    // never match the same person typed in by a rep as "9999999999".
    expect(lead.phone).toBe('9999999999');
  });

  it('keeps every other number as an alternate, without the primary', () => {
    expect(lead.alternate_mobiles).toEqual(['8888888888', '012022222222', '012011111111']);
  });

  it('maps the address block', () => {
    expect(lead.city).toBe('Noida');
    expect(lead.state).toBe('Uttar Pradesh');
    expect(lead.postal_code).toBe('201304');
    expect(lead.country).toBe('IN');
    expect(lead.address_line1).toBe('Sec 135, Noida, Uttar Pradesh');
  });

  it('carries UNIQUE_QUERY_ID as external_id — IndiaMART’s dedup key', () => {
    expect(lead.external_id).toBe('621654886');
  });

  it('treats the lead as B2B and attributes it to IndiaMART', () => {
    expect(lead.is_b2c).toBe(false);
    expect(lead.utm_source).toBe('indiamart');
    expect(lead.utm_medium).toBe('marketplace');
    expect(lead.utm_campaign).toBe('Mineral Water Bottle');
    expect(lead.tags).toEqual(['IndiaMART', 'Buy-Lead']);
  });

  it('qualifies QUERY_TIME as IST instead of leaving it to be read as UTC', () => {
    expect(lead.custom_fields?.indiamart_query_time).toBe('2024-04-10T11:17:14+05:30');
    expect(lead.custom_fields?.indiamart_query_time_ist).toBe('2024-04-10 11:17:14');
  });

  it('puts the enquiry detail in the notes', () => {
    expect(lead.notes).toContain('IndiaMART Buy-Lead');
    expect(lead.notes).toContain('Requirement for Empty Mineral Water Bottle');
    expect(lead.notes).toContain('Mineral Water Bottle');
    expect(lead.notes).toContain('I want to purchase an Empty Mineral Water Bottle');
  });

  it('omits empty optional fields rather than storing blank strings', () => {
    expect(lead.custom_fields?.indiamart_call_duration).toBeUndefined();
    expect(lead.custom_fields?.indiamart_receiver_mobile).toBeUndefined();
  });

  it('splits a multi-word buyer name', () => {
    const l = mapLead({ SENDER_NAME: 'Asha Rani Gupta', SENDER_MOBILE: '9876543210' });
    expect(l.first_name).toBe('Asha');
    expect(l.last_name).toBe('Rani Gupta');
  });

  it('survives a lead that has only the always-present fields', () => {
    const l = mapLead({
      UNIQUE_QUERY_ID: '5', QUERY_TYPE: 'P', QUERY_TIME: '2024-04-10 11:17:14',
      SENDER_NAME: 'IndiaMART Buyer', SENDER_MOBILE: '+91-9811111111', SENDER_COUNTRY_ISO: 'IN',
    });
    expect(l.phone).toBe('9811111111');
    expect(l.email).toBeNull();
    expect(l.company).toBeNull();
    expect(l.alternate_mobiles).toBeUndefined();
    expect(l.tags).toEqual(['IndiaMART', 'PNS Call']);
  });
});

describe('normaliseBuyerPhone', () => {
  it('strips the +91 country code off Indian mobiles', () => {
    expect(normaliseBuyerPhone('+91-9876543210', 'IN')).toBe('9876543210');
    expect(normaliseBuyerPhone('91 98765 43210', 'IN')).toBe('9876543210');
    expect(normaliseBuyerPhone('09876543210', 'IN')).toBe('9876543210');
    expect(normaliseBuyerPhone('0091-9876543210', 'IN')).toBe('9876543210');
    expect(normaliseBuyerPhone('9876543210', '')).toBe('9876543210');
  });

  it('leaves a foreign number intact instead of mangling it into 10 digits', () => {
    expect(normaliseBuyerPhone('+1-415-555-2671', 'US')).toBe('+14155552671');
    expect(normaliseBuyerPhone('+971 50 123 4567', 'AE')).toBe('+971501234567');
  });

  it('returns null for nothing usable', () => {
    expect(normaliseBuyerPhone('', 'IN')).toBeNull();
    expect(normaliseBuyerPhone(null, 'IN')).toBeNull();
    expect(normaliseBuyerPhone('n/a', 'IN')).toBeNull();
  });
});

describe('formatIndiamartTimestamp', () => {
  it('emits DD-MM-YYYYHH:MM:SS in IST regardless of the server timezone', () => {
    // 11:17:14 UTC is 16:47:14 IST on the same day.
    expect(formatIndiamartTimestamp(new Date('2024-04-10T11:17:14Z'))).toBe('10-04-202416:47:14');
  });

  it('rolls the date forward when IST crosses midnight ahead of UTC', () => {
    expect(formatIndiamartTimestamp(new Date('2024-04-10T20:00:00Z'))).toBe('11-04-202401:30:00');
  });
});

describe('indiamartTimeToIso', () => {
  it('qualifies the IST wall-clock time with +05:30', () => {
    expect(indiamartTimeToIso('2024-04-10 11:17:14')).toBe('2024-04-10T11:17:14+05:30');
  });
  it('returns null for an unparseable value instead of a wrong date', () => {
    expect(indiamartTimeToIso('10/04/2024')).toBeNull();
    expect(indiamartTimeToIso('')).toBeNull();
  });
});

describe('queryTypeLabel', () => {
  it('names every documented lead type', () => {
    expect(queryTypeLabel('W')).toBe('Direct Enquiry');
    expect(queryTypeLabel('B')).toBe('Buy-Lead');
    expect(queryTypeLabel('P')).toBe('PNS Call');
    expect(queryTypeLabel('BIZ')).toBe('Catalog View');
    expect(queryTypeLabel('WA')).toBe('WhatsApp Enquiry');
  });
  it('passes an unknown code through rather than dropping it', () => {
    expect(queryTypeLabel('XYZ')).toBe('XYZ');
    expect(queryTypeLabel('')).toBe('Enquiry');
  });
});

describe('parsePullEnvelope', () => {
  it('returns the leads on CODE 200', () => {
    const rows = parsePullEnvelope({
      CODE: 200, STATUS: 'SUCCESS', TOTAL_RECORDS: 1,
      RESPONSE: [{ UNIQUE_QUERY_ID: '7' }],
    });
    expect(rows).toHaveLength(1);
  });

  it('treats CODE 204 as an empty window, NOT an error', () => {
    // IndiaMART sends STATUS "FAILURE" here, but it only means "no leads in
    // this time range" — parking the integration in 'error' for a quiet five
    // minutes would be wrong.
    expect(parsePullEnvelope({
      CODE: 204, STATUS: 'FAILURE',
      MESSAGE: 'There are no leads in the given time duration. Please try for a different duration.',
      TOTAL_RECORDS: 0, RESPONSE: [],
    })).toEqual([]);
  });

  it('treats the "available after 24 hours" 204 as empty too', () => {
    expect(parsePullEnvelope({
      CODE: 204, STATUS: 'FAILURE',
      MESSAGE: 'Leads before 25-02-2022 12:57:54 will be available after 24 hours from the Pull API Key generation time.',
      TOTAL_RECORDS: 0, RESPONSE: [],
    })).toEqual([]);
  });

  it('asks for a 5-minute back-off on the ordinary 429 advisory', () => {
    try {
      parsePullEnvelope({
        CODE: 429, STATUS: 'FAILURE',
        MESSAGE: 'It is advised to hit this API once in every 5 minutes,but it seems that you have crossed this limit. Please try again after 5 minutes.',
        TOTAL_RECORDS: 0, RESPONSE: [],
      });
      throw new Error('expected a throw');
    } catch (e) {
      const err = e as IndiamartApiError;
      expect(err.code).toBe(429);
      expect(err.transient).toBe(true);
      expect(err.retryAfterMs).toBe(INDIAMART_MIN_HIT_INTERVAL_MS);
    }
  });

  it('asks for the 15-minute cooldown when the key has been blocked', () => {
    try {
      parsePullEnvelope({ CODE: 429, MESSAGE: 'Too Many  Requests', APP_AUTH_FAILURE_CODE: 429, unique_id: '' });
      throw new Error('expected a throw');
    } catch (e) {
      const err = e as IndiamartApiError;
      expect(err.retryAfterMs).toBe(INDIAMART_BLOCK_COOLDOWN_MS);
      expect(err.transient).toBe(true);
    }
  });

  it('marks a bad or expired key as permanent so an admin is told', () => {
    try {
      parsePullEnvelope({
        CODE: 401, STATUS: 'FAILURE',
        MESSAGE: 'Pull API Key that you are using has expired as it was no longer in use.',
        TOTAL_RECORDS: 0, RESPONSE: [],
      });
      throw new Error('expected a throw');
    } catch (e) {
      const err = e as IndiamartApiError;
      expect(err.code).toBe(401);
      expect(err.transient).toBe(false);
    }
  });

  it('marks a bad window as permanent, and a 500 as retryable', () => {
    expect(() => parsePullEnvelope({ CODE: 400, MESSAGE: 'Please enter both the date parameters start date and end date' }))
      .toThrow(IndiamartApiError);
    try {
      parsePullEnvelope({ CODE: 500, STATUS: 'FAILURE', MESSAGE: 'Some Error Occured' });
      throw new Error('expected a throw');
    } catch (e) {
      expect((e as IndiamartApiError).transient).toBe(true);
    }
  });
});
