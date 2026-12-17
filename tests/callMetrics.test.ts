/**
 * parseCallReport — call-tracking metrics from a CallerDesk call report / pull row.
 * Field names beyond the documented webhook ones are unverified against a live
 * payload; update these fixtures from a real captured sample.
 */
import { parseCallReport, classifyStatus, classifyDirection, parseCallDate } from '../src/services/crm/ai/callMetrics';

describe('parseCallReport', () => {
  it('answered incoming call: answer delay = total - talk, answered_at offset from start (IST date)', () => {
    const m = parseCallReport({
      Flow_type: 'IVR', caller_num: '9876543210', member_num: '9000000001',
      callstatus: 'Answered', total_duration: '42', talk_duration: '30', call_date: '2026-12-17 10:00:00',
    });
    expect(m.call_direction).toBe('incoming');
    expect(m.call_status).toBe('answered');
    expect(m.answer_delay_sec).toBe(12);
    expect(m.started_at).toBe('2026-12-17T04:30:00.000Z');
    expect(m.answered_at).toBe('2026-12-17T04:30:12.000Z');
    expect(m.customer_number).toBe('9876543210');
  });

  it('missed call has no talk time, no answer delay, no answered_at', () => {
    const m = parseCallReport({ Flow_type: 'IVR', caller_num: '9876543210', callstatus: 'NOANSWER', total_duration: '25', talk_duration: '0' });
    expect(m.call_status).toBe('missed');
    expect(m.answer_delay_sec).toBeNull();
    expect(m.answered_at).toBeNull();
    expect(m.duration_sec).toBe(25);
  });

  it('webhook-shaped body (sourcenumber / callduration / talkduration / status)', () => {
    const m = parseCallReport({ sourcenumber: '+91 98765 43210', status: 'completed', callduration: '60', talkduration: '45' });
    expect(m.call_status).toBe('answered');
    expect(m.answer_delay_sec).toBe(15);
    expect(m.customer_number).toBe('+919876543210');
  });

  it('talk time wins over a misleading status', () => {
    expect(classifyStatus('busy', 10)).toBe('answered');
  });
});

describe('classifiers', () => {
  it('direction', () => {
    expect(classifyDirection('WEBOBD')).toBe('outgoing');
    expect(classifyDirection('IVR')).toBe('incoming');
    expect(classifyDirection('')).toBeNull();
  });
  it('dates with a zone are kept, bare dates are IST', () => {
    expect(parseCallDate('2026-12-17T04:30:00Z')).toBe('2026-12-17T04:30:00.000Z');
    expect(parseCallDate('not a date')).toBeNull();
  });
});
