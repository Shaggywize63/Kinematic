/**
 * Indian mobile numbers, as the CRM stores them: exactly ten digits, no country code.
 *
 * THE BUG THIS FIXES. A business card prints "+91 98765 43210". The scan returned that string verbatim, and
 * every client then kept the FIRST ten digits of it — `9198765432` — which is a different number with the last
 * two digits lost. The subscriber number is the LAST ten digits, after the prefixes a card may carry:
 *
 *   +91 98765 43210   →  919876543210  →  9876543210
 *   0091-9876543210   →  00919876543210 →  9876543210
 *   098765 43210      →  09876543210   →  9876543210
 *   +91 022 2654 3210 →  9102226543210 →  2226543210   (a landline, STD trunk zero dropped)
 *
 * What trails a number matters too. "9876543210 ext 22" carries no prefix to strip, so keeping the last ten
 * would return 7654321022 — a number that looks perfectly valid and is wrong. When the digits already START
 * with a whole mobile, that is the number.
 *
 * A ten-digit number is never touched, so a real number beginning 91 (9123456789) is safe — the country code
 * is only ever stripped from something already too long to be a national number.
 *
 * Returns null when nothing here produces a plausible Indian subscriber number, which leaves the caller free
 * to keep whatever the card printed. A toll-free 1800 / 1860 number is eleven digits by design and is left
 * alone for that reason: there is no ten-digit form of it to find.
 */
// Ten digits not starting with a trunk zero. The leading digit can be 1: Delhi's STD code is 011, so its
// national form is 11xxxxxxxx. Toll-free 1800 / 1860 is excluded above, before any stripping.
const plausible = (ten: string): boolean => /^[1-9]\d{9}$/.test(ten);

export function normalizeIndianMobile(raw: unknown): string | null {
  let d = (typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '').replace(/\D/g, '');
  if (!d) return null;
  if (/^1(800|860)/.test(d)) return null;              // toll-free: not a ten-digit number at all

  // In the order they appear in front of a number: IDD, country code, STD trunk zero.
  if (d.length > 10 && d.startsWith('00')) d = d.slice(2);
  if (d.length > 10 && d.startsWith('91')) d = d.slice(2);
  while (d.length > 10 && d.startsWith('0')) d = d.slice(1);

  if (d.length === 10) return plausible(d) ? d : null;
  if (d.length > 10) {
    // A complete mobile with something after it (an extension, a second number): the number comes first.
    const head = d.slice(0, 10);
    if (/^[6-9]/.test(head)) return head;
    const tail = d.slice(-10);
    return plausible(tail) ? tail : null;
  }
  return null;
}

/** True for a number that can actually receive a call or a WhatsApp message: an Indian mobile starts 6-9. */
export const isIndianMobile = (ten: string | null): boolean => !!ten && /^[6-9]\d{9}$/.test(ten);
