/** Tiny XML helpers shared by the Tally renderers. */
export const xmlEscape = (s: unknown): string =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** India Standard Time offset: a voucher dated in Kinematic is dated the same day in Tally. */
const IST_OFFSET_MS = 330 * 60_000;

/** Calendar parts of a timestamp in IST (an invoice issued at 00:30 IST is that day, not the previous UTC day). */
function istParts(iso: string | Date | null | undefined): { y: number; m: number; d: number } | null {
  if (!iso) return null;
  const t = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(t.getTime())) return null;
  // A bare date (YYYY-MM-DD) is already a calendar day: keep it as is.
  if (typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
  }
  const s = new Date(t.getTime() + IST_OFFSET_MS);
  return { y: s.getUTCFullYear(), m: s.getUTCMonth() + 1, d: s.getUTCDate() };
}

/** Tally prefers YYYYMMDD date strings (no separators), in IST. */
export const tallyDate = (iso: string | Date | null | undefined): string => {
  const p = istParts(iso);
  if (!p) return '';
  return `${p.y}${String(p.m).padStart(2, '0')}${String(p.d).padStart(2, '0')}`;
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** The d-Mon-yyyy form Tally expects in a VOUCHER's DATE attribute (alter / cancel by voucher number). */
export const tallyAttrDate = (iso: string | Date | null | undefined): string => {
  const p = istParts(iso);
  if (!p) return '';
  return `${p.d}-${MONTHS[p.m - 1]}-${p.y}`;
};

/** Tally amount format: 2 decimals, no thousand separators. */
export const amt = (n: unknown): string => Number(n ?? 0).toFixed(2);

/** Import envelope. `report` is "Vouchers" for transactions, "All Masters" for ledgers / stock items. */
export function envelope(companyName: string, inner: string, report: 'Vouchers' | 'All Masters' = 'Vouchers'): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>${report}</REPORTNAME>
        <STATICVARIABLES>
          <SVCURRENTCOMPANY>${xmlEscape(companyName)}</SVCURRENTCOMPANY>
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
        <TALLYMESSAGE xmlns:UDF="TallyUDF">
${inner}
        </TALLYMESSAGE>
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`;
}
