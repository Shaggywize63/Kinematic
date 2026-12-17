/** Missed-call WhatsApp: who gets a message, and who must not. */
import { shouldNotify, toWhatsappNumber, readConfig } from '../src/services/crm/ai/missedCallWhatsapp.service';
import { parseCallReport } from '../src/services/crm/ai/callMetrics';

const CFG = { enabled: true, template_id: 'tpl-1' };
const missedIn = () => parseCallReport({
  Flow_type: 'IVR', caller_num: '9876543210', callstatus: 'NOANSWER', total_duration: '20', talk_duration: '0',
  call_date: new Date().toISOString(),
});

describe('shouldNotify', () => {
  it('messages a guest whose incoming call was missed', () => {
    expect(shouldNotify(missedIn(), CFG).ok).toBe(true);
  });
  it('is off without enabled + template', () => {
    expect(shouldNotify(missedIn(), readConfig({ missed_call_whatsapp: { template_id: 'x' } }))).toEqual({ ok: false, reason: 'not enabled' });
    expect(readConfig({ missed_call_whatsapp: { enabled: true } })).toBeNull();
  });
  it('never messages for an answered call', () => {
    const m = parseCallReport({ Flow_type: 'IVR', caller_num: '9876543210', callstatus: 'Answered', total_duration: '40', talk_duration: '30' });
    expect(shouldNotify(m, CFG).ok).toBe(false);
  });
  it('never messages for a missed OUTGOING call', () => {
    const m = parseCallReport({ Flow_type: 'WEBOBD', caller_num: '9876543210', callstatus: 'NOANSWER', total_duration: '20', talk_duration: '0' });
    expect(shouldNotify(m, CFG)).toEqual({ ok: false, reason: 'direction is outgoing, not incoming' });
  });
  it('does not guess when the direction is unknown', () => {
    const m = parseCallReport({ caller_num: '9876543210', callstatus: 'NOANSWER', total_duration: '20', talk_duration: '0' });
    expect(shouldNotify(m, CFG).ok).toBe(false);
  });
  it('ignores old calls (a pull over a 48h window must not message guests about yesterday)', () => {
    const m = parseCallReport({ Flow_type: 'IVR', caller_num: '9876543210', callstatus: 'NOANSWER', total_duration: '20', talk_duration: '0', call_date: '2026-12-14T10:00:00Z' });
    expect(shouldNotify(m, CFG, Date.parse('2026-12-17T10:00:00Z'))).toEqual({ ok: false, reason: 'call too old' });
  });
});

describe('toWhatsappNumber', () => {
  it('adds 91 to a 10-digit Indian number, keeps full international digits, rejects junk', () => {
    expect(toWhatsappNumber('9876543210')).toBe('919876543210');
    expect(toWhatsappNumber('09876543210')).toBe('919876543210');
    expect(toWhatsappNumber('+91 98765 43210')).toBe('919876543210');
    expect(toWhatsappNumber('123')).toBeNull();
    expect(toWhatsappNumber(null)).toBeNull();
  });
});
