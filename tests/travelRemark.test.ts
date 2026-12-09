/**
 * The rep's own written account of the day, as the Daily Travel Report reads it.
 *
 * The pure halves of travelRemark.service: which form a client treats as its travel remark
 * (a settings list, a single id, or neither → the title fallback), and how one stored answer
 * becomes a printable string. The DB read itself is covered by the controller's own wiring.
 */
import { remarkAnswerValue } from '../src/services/travelRemark.service';

describe('remarkAnswerValue', () => {
  it('prefers text, then number, then a yes/no', () => {
    expect(remarkAnswerValue({ value_text: 'Collected from Hubli dealer' })).toBe('Collected from Hubli dealer');
    expect(remarkAnswerValue({ value_text: '  ', value_number: 42 })).toBe('42');
    expect(remarkAnswerValue({ value_bool: true })).toBe('Yes');
    expect(remarkAnswerValue({ value_bool: false })).toBe('No');
  });

  it('trims text and treats a blank answer as unanswered', () => {
    expect(remarkAnswerValue({ value_text: '  Hubli  ' })).toBe('Hubli');
    expect(remarkAnswerValue({})).toBe('');
    expect(remarkAnswerValue({ value_text: '   ' })).toBe('');
  });

  it('keeps a zero and ignores a non-finite number', () => {
    // 0 km travelled is an answer, not a blank.
    expect(remarkAnswerValue({ value_number: 0 })).toBe('0');
    expect(remarkAnswerValue({ value_number: Number.NaN })).toBe('');
    expect(remarkAnswerValue({ value_number: Number.POSITIVE_INFINITY })).toBe('');
  });

  it('ignores values of the wrong type instead of printing them', () => {
    expect(remarkAnswerValue({ value_text: 5 as unknown as string })).toBe('');
    expect(remarkAnswerValue({ value_number: '7' as unknown as number })).toBe('');
    expect(remarkAnswerValue({ value_bool: 'yes' as unknown as boolean })).toBe('');
  });
});
