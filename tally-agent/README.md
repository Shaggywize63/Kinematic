# Kinematic Tally Connector

Bridge that runs on the PC where **Tally Prime** is open. It talks to Tally over its
local HTTP/XML port and to Kinematic over HTTPS (outbound only, nothing to open on the
firewall). It pushes invoices / payments / returns to Tally, reports a readiness
checklist, and pulls stock items and dealer ledgers for review in the dashboard.

## Install (about 3 minutes, Windows)

1. In the dashboard open **Distribution → Integrations**, create or open the Tally
   connection and click **Connect Tally PC**. You get a **Download** button and a
   6-character **pairing code** (e.g. `K7F-29X`, valid 24 h, single use).
2. On the Tally PC download `kinematic-tally-agent.exe`.
3. **Double-click the file.** (If Windows shows "Windows protected your PC", choose *More info → Run anyway*; allow the
   permission prompt.) A window asks for the pairing code, pairs, and stays open until you press Enter.
   Command-line alternative, from an administrator Command Prompt:

   ```
   kinematic-tally-agent.exe pair K7F-29X
   ```

   Either way this saves the config to `C:\ProgramData\Kinematic\TallyConnector`, registers a
   startup task so it runs at boot, starts it, and reports to the dashboard.
4. In Tally: **F1 → Settings → Connectivity → Client/Server**, set *TallyPrime acts as*
   = **Both**, port **9000**, and keep the company open.
5. Back in the dashboard the **checklist** turns green. Anything missing is explained,
   and missing ledgers can be created from there.

Other commands: `check` (print what the connector sees in Tally), `run --once`,
`uninstall` (remove the startup task). Logs: `agent.log` next to `config.json`.

## Running from source instead of the .exe

Node 18+ is required: `node index.js pair K7F-29X`, then `node index.js run`
(`install` registers the Task Scheduler entry).

## Building the .exe

`.github/workflows/tally-agent-build.yml` (manual run, or push a tag `tally-agent-v*`)
tests and builds `kinematic-tally-agent.exe`. Host the file somewhere HTTPS-reachable
and set `TALLY_AGENT_DOWNLOAD_URL` on the API; the dashboard button goes through
`GET /api/v1/integrations/tally/agent/download`. Locally: `npm test`, `npm run build:exe`.
The .exe is unsigned, so Windows SmartScreen shows "unknown publisher" until it is
code-signed.

## Troubleshooting

**Cannot connect to Tally** - Tally is closed or its HTTP port is off (step 4).
**Pairing code invalid or expired** - generate a new one in the dashboard.
**`LINEERROR : Ledger '...' does not exist`** - use *Create missing ledgers* in the
checklist, or fix the ledger name in the integration settings (spaces and case matter).
**Dashboard says the connector was last seen long ago** - the PC is off or offline, or
the task stopped: `schtasks /Run /TN "Kinematic Tally Connector"`.

## What gets pushed to Tally

Kinematic is the source for dealers, products and sales documents; Tally receives them and the
result (Tally voucher number, present / cancelled, error) comes back to Kinematic's **Sync log**.

| Kinematic record | Tally object | Notes |
|---|---|---|
| Dealer *(opt-in: `auto_create_ledgers`, or **Send all dealers & products**)* | Sundry Debtor ledger | GSTIN, PAN (or taken from the GSTIN), state, address, mobile, email, credit limit and period; the dealer code is added as an alias. Edits are pushed as an Alter. |
| Product *(opt-in: `auto_create_stock_items`, or **Send all dealers & products**)* | Stock item (+ unit, + stock group) | SKU code as part number and alias, stock group = product category (created if missing), unit, HSN, GST rates (CGST/SGST/IGST/cess; 0% products marked Exempt), selling rate from the active price list. Edits are pushed as an Alter. |
| Order *(opt-in: `sync_orders`)* | Sales Order | Sent when **approved** (default) or as soon as **placed** (`order_sync_trigger`). List rate, item + scheme discount %, free goods (zero-value lines), GST ledgers, round-off, grand total. An edit to an open order is pushed as an Alter; a cancelled order cancels the Tally voucher. Products created by Kinematic count as linked, so no manual pull is needed. |
| Invoice (status=issued) | Sales voucher | GST as separate ledger entries; round-off included; IRN, e-way bill and reverse charge noted. Totals are validated before posting. **Item invoice** when every line is linked to a Tally stock item and the lines add up; otherwise ledger-only. A cancelled invoice cancels the voucher. |
| Payment (status=cleared) | Receipt voucher | Bill allocations against invoices (Agst Ref), remainder On Account. Cash debits Cash, other modes (UPI / cheque / NEFT…) the Bank ledger, with the UTR / cheque number in the narration. A bounced or cancelled payment cancels the voucher. |
| Return (credited / approved) | Credit Note | Sales-returns ledger and GST debited, party credited against the original invoice. A rejected return cancels the credit note. |

**Send all dealers & products** (Set up & sync) queues every active dealer and product that is not
in Tally yet, so Tally is complete before orders start flowing. Records already linked through
*Pull from Tally* are skipped; failed pushes are retried.

Masters are never duplicated: Tally's "already exists" counts as done, and the Kinematic code is the
alias. From connector 0.5.0 a push only counts as done when every error is an "already exists" one,
and cancellations are recognised directly (older connectors are handled on the server).
The ledgers named in the integration must exist in the Tally company; the dashboard checklist finds
missing ones and can create them with one click.

## What comes back from Tally

The bridge is two-way. Besides the result of each push, the connector can be asked to read
from Tally — always on a command from Kinematic, never on its own schedule:

| Pull | What it reads | Why |
|---|---|---|
| **Pull from Tally** (masters) | Sundry Debtor ledgers and stock items, with GSTIN, address, credit limit / period and the opening & closing balance | Links a Tally party to a Kinematic dealer and carries the dealer's balance forward, so a client that has traded in Tally for years does not start at zero. |
| **Pull order status** (vouchers) | Only the vouchers Kinematic pushed (`REMOTEID` "KIN-…"): voucher number, master id, cancelled or present | Two-way order status: Kinematic shows the Tally voucher number and notices a voucher cancelled in Tally. |
| **Pull invoices** *(connector 0.5.4)* | Sales vouchers raised **in Tally itself**, for a date window: party, voucher number and date, amount, stock lines | Most clients bill from Tally, not Kinematic. The bill is matched to the dealer and shown to that dealer's Marketing Executive, and it counts towards the dealer's dues and their account statement. |

**Pull invoices never sends back an invoice Kinematic pushed.** A voucher whose `REMOTEID`
starts with `KIN-` is filtered out on this PC, so a bill can never round-trip into a duplicate.
Receipts, optional vouchers and voucher types that do not look like a sales bill are left out
too; the pattern that decides what counts as a sales bill is configured in Kinematic, so a
company whose voucher type is "GST Sales" or "Tax Invoice" needs no new connector build.

## Privacy

The connector talks only to the Kinematic API (the URLs in `config.json`) and to your
local Tally. No telemetry. `config.json` holds the agent secret; the installer restricts
the folder to SYSTEM and Administrators.

## Several companies on one PC

Each Kinematic company (e.g. Gomant Traders LLP, Royal Spirits North, Royal Spirits South) has its own
Tally connection with its own pairing code. Run the connector again and enter the next code: it is
**added** to `config.json` beside the existing ones, and the one background task polls all of them,
each posting vouchers to the Tally company named on its connection. Pairing a code for a connection
that is already there replaces it. (Older single-connection `config.json` files keep working.)
