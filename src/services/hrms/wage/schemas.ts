import { z } from 'zod';

// Request validation for the Wage access API (phase 17). zod checks TYPES / ranges only; the plain-sentence rules
// whose words the dashboard already has ("Enter a share from 1 to 100.", "The smallest request is ₹500.", "Use
// multiples of ₹100.", "₹6,000 is more than the ₹4,300 available now.", "Give the person a reason, in a few words.",
// "Only a waiting request can be approved.") are applied in the service, so the reason the screen shows is the
// dashboard's own, unprefixed.
//
// NOTE what is NOT in a body here: how much is available, and the month. Both are worked out on the server from the
// core payslip, attendance, loan and pay-run rows at the moment of the call — an approval that took the available
// figure from the request would be an approval the requester had decided.

const uuid = z.string().uuid('Must be an id');
const employmentType = z.enum(['permanent', 'fixed_term', 'contract', 'intern', 'daily_wage']);

export const savePolicy = z.object({
  max_share_pct: z.number(),
  monthly_request_limit: z.number(),
  fee: z.number(),
  min_tenure_months: z.number(),
  eligible_types: z.array(employmentType),
  min_amount: z.number(),
});

export const submitRequest = z.object({
  employee_id: uuid,
  amount: z.number(),
  note: z.string().max(1000, 'Too long').optional(),
});

export const declineRequest = z.object({ reason: z.string().max(1000, 'Too long') });

export const approveRequest = z.object({ remark: z.string().max(1000, 'Too long').optional() });
