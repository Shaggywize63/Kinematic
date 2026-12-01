import { friendlyContactDuplicate } from '../src/lib/contactErrors';
import { AppError } from '../src/utils';

/**
 * Creating/updating a contact whose email or primary mobile already exists must surface a clear 409
 * for every client, not the raw "duplicate key value violates unique constraint ux_crm_contacts_org_email".
 */
describe('friendlyContactDuplicate', () => {
  it('maps the unique-email constraint to a friendly 409', () => {
    const out = friendlyContactDuplicate(new Error('duplicate key value violates unique constraint "ux_crm_contacts_org_email"'));
    expect(out).toBeInstanceOf(AppError);
    expect((out as AppError).statusCode).toBe(409);
    expect((out as AppError).message).toMatch(/A contact with this email already exists/i);
    expect((out as AppError).message).not.toMatch(/ux_crm_contacts_org_email|duplicate key/i);
  });

  it('maps the primary-mobile constraint', () => {
    const out = friendlyContactDuplicate(new Error('duplicate key value violates unique constraint "ux_crm_contacts_org_phone"')) as AppError;
    expect(out.statusCode).toBe(409);
    expect(out.message).toMatch(/primary mobile already exists/i);
  });

  it('passes a non-duplicate error through unchanged', () => {
    const e = new Error('some other failure');
    expect(friendlyContactDuplicate(e)).toBe(e);
  });
});
