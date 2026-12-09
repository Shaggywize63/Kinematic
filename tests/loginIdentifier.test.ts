import { normalizeLoginIdentifier } from '../src/utils/loginIdentifier';

describe('normalizeLoginIdentifier', () => {
  it('removes the space a phone keyboard adds after the full stop', () => {
    // the exact string a KOF rep sent on 09 Dec 2026, which GoTrue rejected
    expect(normalizeLoginIdentifier('basavarajuan71@gmail. com'))
      .toBe('basavarajuan71@gmail.com');
  });

  it('trims leading and trailing spaces', () => {
    expect(normalizeLoginIdentifier('  javarappajavarappa70@gmail.com '))
      .toBe('javarappajavarappa70@gmail.com');
  });

  it('removes a space anywhere in the address', () => {
    expect(normalizeLoginIdentifier('sharath kumar bskof@gmail.com'))
      .toBe('sharathkumarbskof@gmail.com');
  });

  it('lower-cases, matching how GoTrue stores an email', () => {
    expect(normalizeLoginIdentifier('Harsh.AsstProf@Gmail.COM'))
      .toBe('harsh.asstprof@gmail.com');
  });

  it('strips non-breaking and zero-width spaces a paste can carry', () => {
    expect(normalizeLoginIdentifier('mail @​kof.coop')).toBe('mail@kof.coop');
    expect(normalizeLoginIdentifier('﻿md@kof.coop')).toBe('md@kof.coop');
  });

  it('leaves a clean address untouched', () => {
    expect(normalizeLoginIdentifier('kof@kinematicapp.com')).toBe('kof@kinematicapp.com');
  });

  it('cleans a mobile number typed with spaces, and keeps the digits', () => {
    expect(normalizeLoginIdentifier(' 98 8675 4321 ')).toBe('9886754321');
    expect(normalizeLoginIdentifier('9886754321@kinematic.app')).toBe('9886754321@kinematic.app');
  });

  it('is safe on empty and nullish input', () => {
    expect(normalizeLoginIdentifier('')).toBe('');
    expect(normalizeLoginIdentifier(undefined as unknown as string)).toBe('');
  });
});
