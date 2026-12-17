/**
 * Pure parsing of a telephony call report into call-tracking metrics.
 *
 * Input is either a CallerDesk Call Report webhook body or a call_list_v2 pull
 * row; both are flattened to one alias-tolerant shape. No I/O here so it is
 * unit-testable. The webhook field names beyond sourcenumber / callrecordingurl /
 * callduration / talkduration / status are NOT yet verified against a real
 * CallerDesk payload — aliases below are best guesses and must be checked once a
 * sample is captured (see tests/callMetrics.test.ts).
 */

export type CallStatus = 'answered' | 'missed' | 'failed' | 'unknown';
export type CallDirection = 'incoming' | 'outgoing';

export interface CallMetrics {
  call_direction: CallDirection | null;
  call_status: CallStatus;
  started_at: string | null;      // ISO
  answered_at: string | null;     // ISO
  answer_delay_sec: number | null;
  duration_sec: number | null;
  talk_sec: number | null;
  customer_number: string | null;
  agent_number: string | null;
  did_number: string | null;
}

const IST_OFFSET = '+05:30'; // CallerDesk dates carry no tz suffix and are IST

const CUSTOMER = ['sourcenumber', 'SourceNumber', 'caller_num', 'CallFrom', 'From', 'from', 'caller_id', 'customer_number'];
const AGENT = ['member_num', 'destinationnumber', 'DestinationNumber', 'agent_number', 'agentnumber', 'CallTo', 'To'];
const DID = ['deskphone', 'did', 'DID', 'virtual_number', 'called_number', 'dialednumber'];
const STATUS = ['callstatus', 'CallStatus', 'call_status', 'status', 'Status', 'callresult', 'DialCallStatus'];
const TOTAL = ['total_duration', 'callduration', 'CallDuration', 'duration', 'Duration'];
const TALK = ['talk_duration', 'talkduration', 'TalkDuration', 'ConversationDuration'];
const DATE = ['call_date', 'calldate', 'StartTime', 'start_time', 'start_stamp', 'timestamp'];
const FLOW = ['Flow_type', 'flow_type', 'Direction', 'direction', 'calltype', 'call_type'];

function pick(body: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = body[k];
    if (v != null && typeof v !== 'object' && String(v).trim() !== '') return String(v).trim();
  }
  return '';
}

function secs(s: string): number | null {
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/** "YYYY-MM-DD HH:mm:ss" (IST, no suffix) or any ISO string → ISO UTC, else null. */
export function parseCallDate(raw: string): string | null {
  if (!raw) return null;
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(raw);
  const t = Date.parse(hasZone ? raw : `${raw.replace(' ', 'T')}${IST_OFFSET}`);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Flow type → direction. CallerDesk: WEBOBD / OBD / C2C = outgoing, IVR / IBD = incoming. */
export function classifyDirection(flow: string): CallDirection | null {
  const f = flow.toLowerCase();
  if (!f) return null;
  if (/(obd|outgoing|outbound|click|c2c|dial)/.test(f)) return 'outgoing';
  if (/(ivr|incoming|inbound|ibd|missed)/.test(f)) return 'incoming';
  return null;
}

/** Status text → outcome. Talk time > 0 always wins: a connected call is answered. */
export function classifyStatus(status: string, talk: number | null): CallStatus {
  if (talk != null && talk > 0) return 'answered';
  const s = status.toLowerCase();
  if (/(miss|no.?answer|unanswer|not.?answer|abandon|busy|cancel)/.test(s)) return 'missed';
  if (/(fail|error|invalid|reject|congest)/.test(s)) return 'failed';
  if (/(answer|complet|success|connected)/.test(s)) return 'answered';
  return 'unknown';
}

export function parseCallReport(body: Record<string, unknown>): CallMetrics {
  const total = secs(pick(body, TOTAL));
  const talk = secs(pick(body, TALK));
  const status = classifyStatus(pick(body, STATUS), talk);
  const started = parseCallDate(pick(body, DATE));

  // Ring + IVR time before pickup. Only meaningful for an answered call.
  const delay = status === 'answered' && total != null && talk != null ? Math.max(0, total - talk) : null;
  const answered = status === 'answered' && started && delay != null
    ? new Date(Date.parse(started) + delay * 1000).toISOString() : null;

  const digits = (s: string) => s.replace(/[^\d+]/g, '') || null;
  return {
    call_direction: classifyDirection(pick(body, FLOW)),
    call_status: status,
    started_at: started,
    answered_at: answered,
    answer_delay_sec: delay,
    duration_sec: total,
    talk_sec: talk,
    customer_number: digits(pick(body, CUSTOMER)),
    agent_number: digits(pick(body, AGENT)),
    did_number: digits(pick(body, DID)),
  };
}
