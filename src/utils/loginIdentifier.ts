/**
 * Normalises the identifier typed into the "Mobile or email" box before it is
 * used to authenticate.
 *
 * A phone keyboard makes two mistakes constantly, and both reach us verbatim:
 *
 *   - a space after a full stop, so "name@gmail.com" arrives as
 *     "name@gmail. com" (seen in production: a rep could not sign in for
 *     45 minutes because of exactly this);
 *   - a leading or trailing space from a long-press, a paste, or autocomplete.
 *
 * Either one is passed straight to GoTrue, which answers "Invalid login
 * credentials" — indistinguishable, to the person holding the phone, from a
 * wrong password. They retype the password again and again while the address
 * is what is wrong.
 *
 * An email address cannot contain an unquoted space, and a mobile number
 * cannot contain one either, so stripping every space is always safe and never
 * changes a valid identifier. Lower-casing matches how GoTrue stores an email;
 * it is a no-op for a number.
 *
 * This does NOT touch the password: whitespace there may well be deliberate.
 */
export function normalizeLoginIdentifier(raw: string): string {
  return String(raw ?? '')
    // every space-like character, anywhere in the string: ASCII whitespace,
    // non-breaking space, the zero-width family, and the BOM
    .replace(/[\s ᠎​-‍⁠﻿]+/g, '')
    .toLowerCase();
}
