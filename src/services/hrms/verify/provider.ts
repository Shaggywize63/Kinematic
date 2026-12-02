// HRMS phase 18: the VERIFICATION PROVIDER seam.
//
// Why this file exists. Verified onboarding has two halves that are easy to confuse:
//
//   1. THE RECORD — cases, steps, the consent a joiner gave, the evidence a check returned, who accepted a mismatch
//      and why, the audit trail, and the rule that decides whether a person may be cleared to join. All of that is
//      real, lives in the database, and is what an auditor or a court would be shown.
//
//   2. THE CHECK ITSELF — asking the income-tax department about a PAN, UIDAI about an Aadhaar, a bank for a
//      penny-drop, EPFO about a UAN, a university about a degree, a past employer about service dates. Every one of
//      those needs a contracted verification vendor. We do not have one.
//
// So the check is SIMULATED, and this interface is the only place that is true. A simulated result is recorded as
// `provider: 'simulation'` on its step row, the API says so on the way out, and it stays that way for the life of the
// row. Nothing anywhere "promotes" a simulated result to a verified one, and nothing reads the absence of a provider
// as a real check.
//
// WIRING A REAL VENDOR, when there is one:
//   - add a module that implements `VerifyProvider` with its own `id` (a stable slug — it is written to every row it
//     produces and is how an auditor tells a vendor-checked case from a simulated one),
//   - return `provider_ref` from the vendor's own request id, so their record and ours can be reconciled,
//   - register it in `PROVIDERS` and select it in `resolveProvider`, per org if different tenants use different
//     vendors,
//   - CHANGE NOTHING ELSE. The record, the consents, the readiness rule and the audit trail are already the real
//     ones. That is the whole point of the seam.
//
// What a real provider must still honour, because the record promises it: the full Aadhaar number is used for the
// one request and never persisted (only `aadhaarLast4` comes back), and a name near-miss is returned as `mismatch`
// with both sides in `compare` for a person to decide — never silently accepted.

import { runCheck, type RunRequest, type RunResult } from './engine';

export interface VerifyProvider {
  /** Stable slug, written to every step row this provider produces. */
  id: string;
  /** Shown next to a result so nobody mistakes where it came from. */
  label: string;
  /** False for the simulation; true only for a contracted vendor that really calls the registry. */
  live: boolean;
  run(req: RunRequest): Promise<RunResult & { providerRef?: string }>;
}

/**
 * The only provider there is today. It answers from the canned books in engine.ts; the format checks it applies
 * (PAN shape, Aadhaar checksum, IFSC, account number, UAN) are real, everything after them is made up.
 */
export const simulationProvider: VerifyProvider = {
  id: 'simulation',
  label: 'Simulated — no external registry was contacted',
  live: false,
  run: async (req) => runCheck(req),
};

const PROVIDERS: Record<string, VerifyProvider> = { [simulationProvider.id]: simulationProvider };

/**
 * Which provider runs a check. One provider today; the signature takes the org so a per-tenant vendor can be
 * selected later without touching a call site.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function resolveProvider(_orgId: string): VerifyProvider {
  return simulationProvider;
}

export const providerById = (id: string): VerifyProvider | undefined => PROVIDERS[id];

/** True when a result on a step row came from a contracted vendor rather than the simulation. */
export const isLiveProvider = (id?: string | null): boolean => !!id && (providerById(id)?.live ?? false);
