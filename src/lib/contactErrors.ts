import { AppError } from '../utils';

/**
 * Map a Postgres unique-constraint violation on crm_contacts to a clear, client-agnostic 409 so every
 * client (web, iOS, Android) shows "A contact with this email already exists" instead of the raw
 * "duplicate key value violates unique constraint ux_crm_contacts_org_email". Non-duplicate errors pass
 * through unchanged (returned as-is for the caller to rethrow).
 */
export function friendlyContactDuplicate(err: unknown): unknown {
  const msg = String((err as { message?: string })?.message ?? '').toLowerCase();
  if (!msg.includes('duplicate') && !msg.includes('unique constraint')) return err;
  if (msg.includes('ux_crm_contacts_org_email') || msg.includes('email')) {
    return new AppError(409, 'A contact with this email already exists in your organisation. Search for them instead, or use a different email.', 'DUPLICATE_CONTACT');
  }
  if (msg.includes('ux_crm_contacts_org_phone') || msg.includes('ux_crm_contacts_org_mobile') || msg.includes('phone') || msg.includes('mobile')) {
    return new AppError(409, 'A contact with this primary mobile already exists in your organisation. Search for them instead, or use a different number.', 'DUPLICATE_CONTACT');
  }
  return new AppError(409, 'This contact already exists in your organisation.', 'DUPLICATE_CONTACT');
}
