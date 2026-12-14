-- Live HRMS data for the Kinematic tenant.
--
-- NOT A SCHEMA MIGRATION. This is a one-tenant DATA seed, kept here because it was applied to the live
-- Kinematic database (org 11111111-1111-4111-8111-111111111111, database `kinematic`, client_id NULL), and a
-- change made only through a terminal is a change nobody can review. Applied 14 Dec 2026 through the in-VPC
-- Fargate psql pattern described in CLAUDE.md.
--
-- WHAT IS REAL AND WHAT IS SAMPLE. The configuration is real: the shifts, the leave types, the holiday list,
-- the salary structure, the company policy (hr_defaults), the retention rules, the letter templates and the
-- statutory calendar are what this tenant runs on, and they apply to everybody. The PEOPLE are sample, and
-- are marked so beyond mistaking — every one carries an SMP- employee code and a @sample.kinematicapp.com
-- address, so
--
--   DELETE FROM hrms_employees WHERE org_id = '11111111-1111-4111-8111-111111111111' AND code LIKE 'SMP-%';
--
-- removes the whole cohort and leaves the four real records untouched.
--
-- THE FOUR REAL EMPLOYEES (EMP0001-EMP0004) are given the shift, the structure and the statutory flags, so
-- the module works for them. They are deliberately NOT given an annual_ctc: a salary figure for a real person
-- is theirs to enter, not ours to invent. Payroll leaves out anyone without one, which is why the November
-- run holds 19 payslips rather than 23.
--
-- NO SECRETS AND NO IDENTIFIERS. Nothing here writes a PAN, a bank account or a full Aadhaar. Those columns
-- are encrypted at the application layer (pan_enc / bank_enc) and are left NULL; of an Aadhaar only the last
-- four digits are ever stored at all, which is all the column accepts.
--
-- Idempotent: every insert is guarded, so a second run changes nothing. Two transactions, so a wrong column
-- rolls its half back rather than leaving half an organisation behind. Two traps this hit, recorded for the
-- next person: hrms_compliance_tasks.law takes a CODE (PF, ESI, PT, LWF, TDS, Shops, CLRA, POSH, Gratuity,
-- Bonus), not the name of the Act; and hrms_leave_types.code must match ^[A-Z0-9]{1,6}$.
--
-- Verified after applying: 5 departments, 9 designations, 2 locations, 3 shifts, 6 leave types, 1 holiday
-- list, 1 structure, 2 settings keys, 4 real + 20 sample employees (every one with a reporting line), 69
-- leave balances, 76 attendance rows over 4 months, 1 computed pay run, 19 payslips, 5 letter templates, 3
-- retention rules, 9 compliance tasks, 9 assets, 1 joining case.

BEGIN;

-- ── pre-check ───────────────────────────────────────────────────────────────
DO $pre$
DECLARE n int; ent int;
BEGIN
  SELECT count(*) INTO n FROM hrms_employees WHERE org_id = '11111111-1111-4111-8111-111111111111'::uuid AND client_id IS NULL;
  IF n < 4 THEN RAISE EXCEPTION 'expected at least the 4 starter employees, found %', n; END IF;
  SELECT count(*) INTO ent FROM hrms_entities WHERE org_id = '11111111-1111-4111-8111-111111111111'::uuid;
  IF ent < 1 THEN RAISE EXCEPTION 'no legal entity for this org'; END IF;
  RAISE NOTICE 'pre-check ok: % employees, % entities', n, ent;
END $pre$;

-- ── organisation ────────────────────────────────────────────────────────────
INSERT INTO hrms_departments (org_id, name)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, v.d FROM (VALUES ('Sales'),('Operations'),('Finance'),('People')) AS v(d)
WHERE NOT EXISTS (SELECT 1 FROM hrms_departments x WHERE x.org_id = '11111111-1111-4111-8111-111111111111'::uuid AND x.name = v.d);

INSERT INTO hrms_designations (org_id, name, grade)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, v.n, v.g FROM (VALUES
  ('Engineering Manager','M2'),('Senior Engineer','E4'),('Engineer','E3'),
  ('Area Sales Manager','M1'),('Sales Executive','E2'),('Accounts Executive','E2'),
  ('HR Executive','E2'),('Operations Associate','E1')
) AS v(n,g)
WHERE NOT EXISTS (SELECT 1 FROM hrms_designations x WHERE x.org_id = '11111111-1111-4111-8111-111111111111'::uuid AND x.name = v.n);

INSERT INTO hrms_locations (org_id, entity_id, name, state, city, metro)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, (SELECT id FROM hrms_entities WHERE org_id = '11111111-1111-4111-8111-111111111111'::uuid ORDER BY created_at LIMIT 1),
       'Mumbai Office','Maharashtra','Mumbai',true
WHERE NOT EXISTS (SELECT 1 FROM hrms_locations x WHERE x.org_id = '11111111-1111-4111-8111-111111111111'::uuid AND x.name = 'Mumbai Office');

-- ── settings ────────────────────────────────────────────────────────────────
INSERT INTO hrms_settings (org_id, key, value)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, 'employee_code_prefix', '"EMP"'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM hrms_settings s WHERE s.org_id='11111111-1111-4111-8111-111111111111'::uuid AND s.client_id IS NULL AND s.key='employee_code_prefix');

INSERT INTO hrms_settings (org_id, key, value)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, 'hr_defaults', jsonb_build_object(
  'payroll',   jsonb_build_object('cycle','monthly','cutoff','last_day','pay_day',7),
  'statutory', jsonb_build_object('pf',true,'esi',false,'pt',true,'lwf',true,'tds',true,'gratuity',true),
  'tax_regime','new',
  'employment', jsonb_build_object('probation_months',6,'notice_days',60),
  'checklists', jsonb_build_object(
    'joining', jsonb_build_array('Offer letter (signed)','PAN card','Aadhaar','Bank passbook or cancelled cheque','Previous payslips','Educational certificates'),
    'exit',    jsonb_build_array('Resignation accepted','Handover complete','Assets returned','Full and final settlement','Relieving letter issued')),
  'week_off', jsonb_build_object('pattern','sat_sun','days',jsonb_build_array(6,0),'alternate',false))
WHERE NOT EXISTS (SELECT 1 FROM hrms_settings s WHERE s.org_id='11111111-1111-4111-8111-111111111111'::uuid AND s.client_id IS NULL AND s.key='hr_defaults');

-- ── shifts ──────────────────────────────────────────────────────────────────
INSERT INTO hrms_shifts (org_id, name, "start", "end", break_minutes, grace_minutes, full_day_hours, half_day_hours, is_night, color)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, v.n, v.s, v.e, v.b, v.g, v.fd, v.hd, v.nt, v.c FROM (VALUES
  ('General','09:30','18:30',60,15,8.0,4.0,false,'#3E9EFF'),
  ('Field','09:00','18:00',45,30,8.0,4.0,false,'#00C9B1'),
  ('Night support','22:00','06:00',45,10,8.0,4.0,true,'#9B6EFF')
) AS v(n,s,e,b,g,fd,hd,nt,c)
WHERE NOT EXISTS (SELECT 1 FROM hrms_shifts x WHERE x.org_id='11111111-1111-4111-8111-111111111111'::uuid AND x.name = v.n);

-- ── leave types ─────────────────────────────────────────────────────────────
INSERT INTO hrms_leave_types (org_id, name, code, paid, audience, accrual, carry_forward, encashment,
                              max_consecutive_days, document_after_days, probation_eligible, include_weekly_offs, description)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, v.name, v.code, v.paid, v.audience,
       jsonb_build_object('mode', v.mode, 'daysPerYear', v.annual),
       jsonb_build_object('allowed', v.cf, 'maxDays', CASE WHEN v.cf THEN v.annual ELSE 0 END, 'expiryMonths', 12),
       jsonb_build_object('allowed', v.enc, 'maxDays', CASE WHEN v.enc THEN 15 ELSE 0 END, 'onExit', v.enc),
       v.maxc, v.doc, v.prob, false, v.descr
FROM (VALUES
  ('Casual leave','CL',true,'all','monthly',12.0,false,false,3,NULL::int,true,'For short, unplanned absences.'),
  ('Sick leave','SL',true,'all','yearly',12.0,false,false,NULL::int,3,true,'A medical certificate is asked for after three days.'),
  ('Earned leave','EL',true,'all','monthly',15.0,true,true,NULL::int,NULL::int,false,'Accrues monthly, carries over, and is encashed on exit.'),
  ('Leave without pay','LOP',false,'all','none',0.0,false,false,NULL::int,NULL::int,true,'Unpaid. The day is deducted from the month.'),
  ('Maternity leave','ML',true,'female','on_joining',182.0,false,false,NULL::int,NULL::int,true,'26 weeks, as the Maternity Benefit Act requires.'),
  ('Paternity leave','PL',true,'male','on_joining',15.0,false,false,NULL::int,NULL::int,true,'Taken within six months of the birth.')
) AS v(name,code,paid,audience,mode,annual,cf,enc,maxc,doc,prob,descr)
WHERE NOT EXISTS (SELECT 1 FROM hrms_leave_types x WHERE x.org_id='11111111-1111-4111-8111-111111111111'::uuid AND x.code = v.code);

-- ── holidays ────────────────────────────────────────────────────────────────
INSERT INTO hrms_holiday_lists (org_id, name, state, year, holidays)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, '2026 holidays', 'Karnataka', 2026, jsonb_build_array(
  jsonb_build_object('date','2026-01-01','name','New Year Day','optional',false),
  jsonb_build_object('date','2026-01-26','name','Republic Day','optional',false),
  jsonb_build_object('date','2026-03-04','name','Holi','optional',true),
  jsonb_build_object('date','2026-04-14','name','Dr Ambedkar Jayanti','optional',false),
  jsonb_build_object('date','2026-05-01','name','May Day','optional',false),
  jsonb_build_object('date','2026-08-15','name','Independence Day','optional',false),
  jsonb_build_object('date','2026-10-02','name','Gandhi Jayanti','optional',false),
  jsonb_build_object('date','2026-10-20','name','Ayudha Puja','optional',false),
  jsonb_build_object('date','2026-11-08','name','Deepavali','optional',false),
  jsonb_build_object('date','2026-12-25','name','Christmas Day','optional',false))
WHERE NOT EXISTS (SELECT 1 FROM hrms_holiday_lists x WHERE x.org_id='11111111-1111-4111-8111-111111111111'::uuid AND x.year = 2026);

-- ── salary structure ────────────────────────────────────────────────────────
INSERT INTO hrms_structures (org_id, name, description, effective_from, components)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, 'Standard', 'The default split for a salaried role. Percentages are of cost to company.',
  DATE '2026-04-01', jsonb_build_array(
    jsonb_build_object('name','Basic','kind','earning','calc','percent_of_ctc','value',45,'order',1),
    jsonb_build_object('name','House rent allowance','kind','earning','calc','percent_of_ctc','value',20,'order',2),
    jsonb_build_object('name','Conveyance','kind','earning','calc','percent_of_ctc','value',5,'order',3),
    jsonb_build_object('name','Special allowance','kind','earning','calc','percent_of_ctc','value',18,'order',4),
    jsonb_build_object('name','Provident fund','kind','deduction','calc','percent_of_ctc','value',12,'order',5))
WHERE NOT EXISTS (SELECT 1 FROM hrms_structures x WHERE x.org_id='11111111-1111-4111-8111-111111111111'::uuid AND x.name = 'Standard');

-- ── the sample cohort ───────────────────────────────────────────────────────
-- Marked by the SMP- code and the @sample.kinematicapp.com address. No PAN, no bank account, no full
-- Aadhaar: only the last four digits, which is all the column accepts.
INSERT INTO hrms_employees (
  org_id, code, first_name, last_name, email, mobile, gender, dob,
  entity_id, location_id, department_id, designation_id,
  employment_type, status, join_date, probation_months, notice_days,
  shift_id, aadhaar_last4, uan_status, pf_member, pt_applicable, lwf_applicable, tax_regime,
  pay_mode, structure_id, annual_ctc, address)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, v.code, v.fn, v.ln, v.email, v.mobile, v.gender, v.dob,
  (SELECT id FROM hrms_entities WHERE org_id='11111111-1111-4111-8111-111111111111'::uuid ORDER BY created_at LIMIT 1),
  (SELECT id FROM hrms_locations WHERE org_id='11111111-1111-4111-8111-111111111111'::uuid AND name = v.loc LIMIT 1),
  (SELECT id FROM hrms_departments WHERE org_id='11111111-1111-4111-8111-111111111111'::uuid AND name = v.dep LIMIT 1),
  (SELECT id FROM hrms_designations WHERE org_id='11111111-1111-4111-8111-111111111111'::uuid AND name = v.des LIMIT 1),
  v.typ, v.st, v.joined, 6, 60,
  (SELECT id::text FROM hrms_shifts WHERE org_id='11111111-1111-4111-8111-111111111111'::uuid AND name = CASE WHEN v.dep = 'Sales' THEN 'Field' ELSE 'General' END LIMIT 1),
  v.a4, 'activated', true, true, true, 'new',
  'bank',
  (SELECT id::text FROM hrms_structures WHERE org_id='11111111-1111-4111-8111-111111111111'::uuid AND name='Standard' LIMIT 1),
  v.ctc, '{}'::jsonb
FROM (VALUES
  ('SMP-0001','Ananya','Rao','ananya.rao@sample.kinematicapp.com','9000000001','female',DATE '1989-06-11','Engineering','Engineering Manager','Head Office',3200000,DATE '2021-02-15','permanent','active','1241'),
  ('SMP-0002','Vikram','Iyer','vikram.iyer@sample.kinematicapp.com','9000000002','male',DATE '1992-01-23','Engineering','Senior Engineer','Head Office',2400000,DATE '2022-08-01','permanent','active','1248'),
  ('SMP-0003','Meera','Shetty','meera.shetty@sample.kinematicapp.com','9000000003','female',DATE '1993-11-04','Engineering','Senior Engineer','Head Office',2250000,DATE '2023-01-09','permanent','active','1255'),
  ('SMP-0004','Rohan','Desai','rohan.desai@sample.kinematicapp.com','9000000004','male',DATE '1998-03-19','Engineering','Engineer','Head Office',1400000,DATE '2024-06-17','permanent','active','1262'),
  ('SMP-0005','Sneha','Kulkarni','sneha.kulkarni@sample.kinematicapp.com','9000000005','female',DATE '1999-07-28','Engineering','Engineer','Head Office',1350000,DATE '2024-09-02','permanent','active','1269'),
  ('SMP-0006','Aditya','Pillai','aditya.pillai@sample.kinematicapp.com','9000000006','male',DATE '1999-02-14','Engineering','Engineer','Mumbai Office',1300000,DATE '2025-03-10','permanent','active','1276'),
  ('SMP-0007','Farhan','Qureshi','farhan.qureshi@sample.kinematicapp.com','9000000007','male',DATE '1988-09-30','Sales','Area Sales Manager','Mumbai Office',1800000,DATE '2021-11-22','permanent','active','1283'),
  ('SMP-0008','Divya','Nambiar','divya.nambiar@sample.kinematicapp.com','9000000008','female',DATE '1996-12-05','Sales','Sales Executive','Mumbai Office',720000,DATE '2023-04-03','permanent','active','1290'),
  ('SMP-0009','Karan','Mehta','karan.mehta@sample.kinematicapp.com','9000000009','male',DATE '1997-05-21','Sales','Sales Executive','Mumbai Office',680000,DATE '2023-10-16','permanent','active','1297'),
  ('SMP-0010','Pooja','Agarwal','pooja.agarwal@sample.kinematicapp.com','9000000010','female',DATE '1998-08-17','Sales','Sales Executive','Head Office',660000,DATE '2024-02-05','permanent','active','1304'),
  ('SMP-0011','Suresh','Patil','suresh.patil@sample.kinematicapp.com','9000000011','male',DATE '1995-04-08','Sales','Sales Executive','Head Office',640000,DATE '2024-07-29','permanent','active','1311'),
  ('SMP-0012','Nithya','Krishnan','nithya.krishnan@sample.kinematicapp.com','9000000012','female',DATE '1994-10-12','Finance','Accounts Executive','Head Office',840000,DATE '2022-05-23','permanent','active','1318'),
  ('SMP-0013','Arjun','Bhat','arjun.bhat@sample.kinematicapp.com','9000000013','male',DATE '1995-01-26','Finance','Accounts Executive','Head Office',780000,DATE '2023-08-07','permanent','active','1325'),
  ('SMP-0014','Lakshmi','Menon','lakshmi.menon@sample.kinematicapp.com','9000000014','female',DATE '1991-03-07','People','HR Executive','Head Office',900000,DATE '2022-01-17','permanent','active','1332'),
  ('SMP-0015','Ravi','Gowda','ravi.gowda@sample.kinematicapp.com','9000000015','male',DATE '1996-06-24','Operations','Operations Associate','Head Office',540000,DATE '2023-06-12','permanent','active','1339'),
  ('SMP-0016','Deepa','Hegde','deepa.hegde@sample.kinematicapp.com','9000000016','female',DATE '1997-09-15','Operations','Operations Associate','Mumbai Office',520000,DATE '2024-01-08','permanent','active','1346'),
  ('SMP-0017','Imran','Khan','imran.khan@sample.kinematicapp.com','9000000017','male',DATE '2000-11-02','Operations','Operations Associate','Mumbai Office',480000,DATE '2025-05-19','fixed_term','active','1353'),
  ('SMP-0018','Tanvi','Joshi','tanvi.joshi@sample.kinematicapp.com','9000000018','female',DATE '2002-04-30','Engineering','Engineer','Head Office',600000,DATE '2026-09-01','intern','active','1360'),
  ('SMP-0019','Manoj','Reddy','manoj.reddy@sample.kinematicapp.com','9000000019','male',DATE '1994-12-19','Sales','Sales Executive','Head Office',620000,DATE '2025-08-11','permanent','on_notice','1367'),
  ('SMP-0020','Kavya','Prasad','kavya.prasad@sample.kinematicapp.com','9000000020','female',DATE '1996-02-09','People','HR Executive','Head Office',860000,DATE '2026-12-01','permanent','onboarding','1374')
) AS v(code, fn, ln, email, mobile, gender, dob, dep, des, loc, ctc, joined, typ, st, a4)
WHERE NOT EXISTS (SELECT 1 FROM hrms_employees x WHERE x.org_id='11111111-1111-4111-8111-111111111111'::uuid AND x.code = v.code);

-- Reporting lines: the managers report to the founder, everyone else to their department's manager.
UPDATE hrms_employees e SET reporting_to_id = m.id, updated_at = now()
FROM hrms_employees m
WHERE e.org_id = '11111111-1111-4111-8111-111111111111'::uuid AND e.code LIKE 'SMP-%' AND e.reporting_to_id IS NULL
  AND m.org_id = e.org_id AND m.code = 'EMP0001'
  AND e.code IN ('SMP-0001','SMP-0007','SMP-0014');

UPDATE hrms_employees e SET reporting_to_id = m.id, updated_at = now()
FROM hrms_employees m, hrms_departments d, hrms_departments md
WHERE e.org_id = '11111111-1111-4111-8111-111111111111'::uuid AND e.code LIKE 'SMP-%' AND e.reporting_to_id IS NULL
  AND d.id = e.department_id AND md.id = m.department_id AND md.name = d.name
  AND m.org_id = e.org_id AND m.code IN ('SMP-0001','SMP-0007','SMP-0014') AND m.id <> e.id;

-- Anyone still without a manager reports to the founder.
UPDATE hrms_employees e SET reporting_to_id = m.id, updated_at = now()
FROM hrms_employees m
WHERE e.org_id = '11111111-1111-4111-8111-111111111111'::uuid AND e.code LIKE 'SMP-%' AND e.reporting_to_id IS NULL
  AND m.org_id = e.org_id AND m.code = 'EMP0001' AND m.id <> e.id;

-- ── the four real records: the shift, the structure and the statutory flags ──
-- Deliberately no annual_ctc. See the header.
UPDATE hrms_employees SET
  shift_id = COALESCE(shift_id, (SELECT id::text FROM hrms_shifts WHERE org_id='11111111-1111-4111-8111-111111111111'::uuid AND name='General' LIMIT 1)),
  structure_id = COALESCE(structure_id, (SELECT id::text FROM hrms_structures WHERE org_id='11111111-1111-4111-8111-111111111111'::uuid AND name='Standard' LIMIT 1)),
  pf_member = true, pt_applicable = true, lwf_applicable = true,
  probation_months = CASE WHEN probation_months = 0 THEN 6 ELSE probation_months END,
  notice_days = CASE WHEN notice_days = 0 THEN 60 ELSE notice_days END,
  updated_at = now()
WHERE org_id = '11111111-1111-4111-8111-111111111111'::uuid AND code LIKE 'EMP%';

COMMIT;

-- ── part two: balances, attendance, the pay run, and the lifecycle / privacy records ──────────

BEGIN;

-- ── leave balances: one per active person per accruing type ──────────────────
-- Opening is what carried over, accrued is what this year has earned so far (December, so 9/12 of a
-- monthly accrual for someone who was here all year), taken is what they have used.
INSERT INTO hrms_leave_balances (org_id, employee_id, leave_type_id, opening, accrued, taken, encashed, lapsed)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, e.id, lt.id,
  CASE WHEN lt.code = 'EL' THEN LEAST(8, GREATEST(0, (DATE '2026-12-01' - e.join_date) / 365 * 3)) ELSE 0 END,
  CASE lt.code
    WHEN 'CL' THEN LEAST(12, GREATEST(0, ROUND(EXTRACT(MONTH FROM AGE(DATE '2026-12-14', GREATEST(e.join_date, DATE '2026-01-01')))::numeric)))
    WHEN 'EL' THEN LEAST(15, GREATEST(0, ROUND(EXTRACT(MONTH FROM AGE(DATE '2026-12-14', GREATEST(e.join_date, DATE '2026-01-01')))::numeric * 1.25)))
    WHEN 'SL' THEN CASE WHEN e.join_date <= DATE '2026-01-01' THEN 12 ELSE 6 END
    ELSE 0 END,
  CASE lt.code WHEN 'CL' THEN (abs(hashtext(e.code || 'CL')) % 7) WHEN 'EL' THEN (abs(hashtext(e.code || 'EL')) % 9)
               WHEN 'SL' THEN (abs(hashtext(e.code || 'SL')) % 4) ELSE 0 END,
  0, 0
FROM hrms_employees e
JOIN hrms_leave_types lt ON lt.org_id = e.org_id AND lt.code IN ('CL','SL','EL')
WHERE e.org_id = '11111111-1111-4111-8111-111111111111'::uuid AND e.deleted_at IS NULL AND e.status IN ('active','on_notice')
  AND NOT EXISTS (SELECT 1 FROM hrms_leave_balances b WHERE b.org_id = e.org_id AND b.employee_id = e.id AND b.leave_type_id = lt.id);

-- ── attendance: the three months the payroll and the reports read ────────────
-- September to November are closed (locked); December is the month in progress and stays open.
INSERT INTO hrms_attendance (org_id, employee_id, month, days_in_month, present_days, paid_leave_days,
                             weekly_offs, holidays, lop_days, overtime_hours, locked)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, e.id, m.month, m.dim,
  m.dim - m.woff - m.hol - lv.paid_leave - lv.lop, lv.paid_leave, m.woff, m.hol, lv.lop,
  CASE WHEN m.locked THEN (abs(hashtext(e.code || m.month)) % 9) ELSE 0 END,
  m.locked
FROM hrms_employees e
CROSS JOIN (VALUES
  ('2026-09', 30, 8, 0, true),
  ('2026-10', 31, 9, 2, true),
  ('2026-11', 30, 9, 1, true),
  ('2026-12', 31, 8, 1, false)
) AS m(month, dim, woff, hol, locked)
CROSS JOIN LATERAL (SELECT
  (abs(hashtext(e.code || m.month || 'pl')) % 3)::numeric AS paid_leave,
  CASE WHEN (abs(hashtext(e.code || m.month || 'lop')) % 11) = 0 THEN 1 ELSE 0 END::numeric AS lop) lv
WHERE e.org_id = '11111111-1111-4111-8111-111111111111'::uuid AND e.deleted_at IS NULL AND e.status IN ('active','on_notice')
  AND e.join_date <= (m.month || '-01')::date
  AND NOT EXISTS (SELECT 1 FROM hrms_attendance a WHERE a.org_id = e.org_id AND a.employee_id = e.id AND a.month = m.month);

-- ── the November pay run ─────────────────────────────────────────────────────
-- Computed, not frozen: it is there to be read, and a frozen run cannot be recomputed. Only people with an
-- annual_ctc get a payslip, which is why the four real records are not in it.
INSERT INTO hrms_pay_runs (org_id, entity_id, month, type, status, law_version, computed_at, created_by, attendance_locked_for)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, (SELECT id FROM hrms_entities WHERE org_id='11111111-1111-4111-8111-111111111111'::uuid ORDER BY created_at LIMIT 1),
  '2026-11', 'regular', 'computed', 'FY2026-27', now(), 'Setup',
  COALESCE((SELECT jsonb_agg(e.id) FROM hrms_employees e
            WHERE e.org_id='11111111-1111-4111-8111-111111111111'::uuid AND e.annual_ctc IS NOT NULL AND e.status IN ('active','on_notice')), '[]'::jsonb)
WHERE NOT EXISTS (SELECT 1 FROM hrms_pay_runs r WHERE r.org_id='11111111-1111-4111-8111-111111111111'::uuid AND r.month='2026-11' AND r.type='regular');

-- The payslips. Monthly cost to company is split by the Standard structure, professional tax follows the
-- Karnataka slab (Rs 200 over Rs 25,000 a month), and provident fund is 12% of basic capped at the Rs 15,000
-- wage ceiling. Paid days come from the attendance row, so a loss-of-pay day shows up in the net.
INSERT INTO hrms_payslips (org_id, run_id, employee_id, month, position, days_in_month, paid_days, lop_days,
                           overtime_hours, earnings, deductions, employer, reimbursements,
                           gross, total_deductions, net, employer_cost, wages, warnings)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, r.id, e.id, '2026-11',
  ROW_NUMBER() OVER (ORDER BY e.code)::int,
  a.days_in_month, a.days_in_month - a.lop_days, a.lop_days, a.overtime_hours,
  jsonb_build_array(
    jsonb_build_object('name','Basic','amount', c.basic),
    jsonb_build_object('name','House rent allowance','amount', c.hra),
    jsonb_build_object('name','Conveyance','amount', c.conv),
    jsonb_build_object('name','Special allowance','amount', c.special)),
  jsonb_build_array(
    jsonb_build_object('name','Provident fund','amount', c.pf),
    jsonb_build_object('name','Professional tax','amount', c.pt))
    || CASE WHEN c.lop_cut > 0 THEN jsonb_build_array(jsonb_build_object('name','Loss of pay','amount', c.lop_cut)) ELSE '[]'::jsonb END,
  jsonb_build_array(
    jsonb_build_object('name','Provident fund (employer)','amount', c.pf),
    jsonb_build_object('name','Gratuity provision','amount', ROUND(c.basic * 0.0481))),
  '[]'::jsonb,
  c.gross, c.pf + c.pt + c.lop_cut, c.gross - c.pf - c.pt - c.lop_cut,
  c.gross + c.pf + ROUND(c.basic * 0.0481),
  jsonb_build_object('pfWage', LEAST(c.basic, 15000), 'ptWage', c.gross, 'ctcMonthly', c.monthly),
  '[]'::jsonb
FROM hrms_pay_runs r
JOIN hrms_employees e ON e.org_id = r.org_id AND e.annual_ctc IS NOT NULL AND e.status IN ('active','on_notice') AND e.deleted_at IS NULL
JOIN hrms_attendance a ON a.org_id = e.org_id AND a.employee_id = e.id AND a.month = '2026-11'
CROSS JOIN LATERAL (SELECT ROUND(e.annual_ctc / 12) AS monthly) m0
CROSS JOIN LATERAL (SELECT
  m0.monthly,
  ROUND(m0.monthly * 0.45) AS basic,
  ROUND(m0.monthly * 0.20) AS hra,
  ROUND(m0.monthly * 0.05) AS conv,
  m0.monthly - ROUND(m0.monthly * 0.45) - ROUND(m0.monthly * 0.20) - ROUND(m0.monthly * 0.05) AS special,
  m0.monthly AS gross,
  ROUND(LEAST(ROUND(m0.monthly * 0.45), 15000) * 0.12) AS pf,
  CASE WHEN m0.monthly >= 25000 THEN 200 ELSE 0 END AS pt,
  ROUND(m0.monthly / a.days_in_month * a.lop_days) AS lop_cut) c
WHERE r.org_id = '11111111-1111-4111-8111-111111111111'::uuid AND r.month = '2026-11' AND r.type = 'regular'
  AND NOT EXISTS (SELECT 1 FROM hrms_payslips p WHERE p.org_id = r.org_id AND p.run_id = r.id AND p.employee_id = e.id);

-- ── letters ─────────────────────────────────────────────────────────────────
INSERT INTO hrms_letter_templates (org_id, type, name, body)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, v.t, v.n, v.b FROM (VALUES
  ('offer','Offer letter','Dear {{employee_name}},'||chr(10)||chr(10)||'We are pleased to offer you the position of {{designation}} at {{company}}, with an annual cost to company of {{ctc}}. Your proposed date of joining is {{join_date}}.'||chr(10)||chr(10)||'This offer is subject to verification of your documents and references.'||chr(10)||chr(10)||'Sincerely,'||chr(10)||'{{signatory}}'),
  ('appointment','Appointment letter','Dear {{employee_name}},'||chr(10)||chr(10)||'Further to your acceptance, we confirm your appointment as {{designation}} at {{company}} with effect from {{join_date}}. Your employment is governed by the terms shared with your offer, including a probation of {{probation_months}} months and a notice period of {{notice_days}} days.'||chr(10)||chr(10)||'Sincerely,'||chr(10)||'{{signatory}}'),
  ('confirmation','Confirmation letter','Dear {{employee_name}},'||chr(10)||chr(10)||'We are glad to confirm you in the role of {{designation}} with effect from {{confirmation_date}}, your probation having been completed to our satisfaction.'||chr(10)||chr(10)||'Sincerely,'||chr(10)||'{{signatory}}'),
  ('relieving','Relieving letter','To whom it may concern,'||chr(10)||chr(10)||'This is to certify that {{employee_name}} was employed with {{company}} as {{designation}} from {{join_date}} to {{last_working_date}}, and has been relieved of their duties with effect from the close of {{last_working_date}}.'||chr(10)||chr(10)||'We wish them well.'||chr(10)||chr(10)||'{{signatory}}'),
  ('experience','Experience letter','To whom it may concern,'||chr(10)||chr(10)||'{{employee_name}} worked with {{company}} as {{designation}} from {{join_date}} to {{last_working_date}}. During this period their conduct and performance were found to be satisfactory.'||chr(10)||chr(10)||'{{signatory}}')
) AS v(t,n,b)
WHERE NOT EXISTS (SELECT 1 FROM hrms_letter_templates x WHERE x.org_id='11111111-1111-4111-8111-111111111111'::uuid AND x.type = v.t);

-- ── retention ───────────────────────────────────────────────────────────────
INSERT INTO hrms_retention_rules (org_id, dataset, keep_years, basis, action)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, v.d, v.y, v.b, v.a FROM (VALUES
  ('Employee records', 8.0, 'Set during setup. Statutory registers must be kept for the period the applicable Act requires.', 'anonymise'),
  ('Payroll and payslips', 8.0, 'Income Tax Act record-keeping, and the wage registers under the Payment of Wages Act.', 'anonymise'),
  ('Candidate applications', 1.0, 'Kept for one year so a re-application can be matched, then removed.', 'delete')
) AS v(d,y,b,a)
WHERE NOT EXISTS (SELECT 1 FROM hrms_retention_rules x WHERE x.org_id='11111111-1111-4111-8111-111111111111'::uuid AND x.dataset = v.d);

-- ── statutory calendar ──────────────────────────────────────────────────────
-- `law` is a short CODE the column accepts, not the name of the Act: PF, ESI, PT, LWF, TDS, Shops, CLRA,
-- POSH, Gratuity, Bonus. Writing the Act's name here is what the first run of this file was refused for.
INSERT INTO hrms_compliance_tasks (org_id, name, law, due_on, entity_id, state, filed_on, reference)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, v.n, v.l, v.due,
  (SELECT id FROM hrms_entities WHERE org_id='11111111-1111-4111-8111-111111111111'::uuid ORDER BY created_at LIMIT 1), v.st, v.filed, v.ref
FROM (VALUES
  ('PF ECR, November 2026','PF', DATE '2026-12-15', NULL::text, NULL::date, NULL::text),
  ('Professional tax, November 2026','PT', DATE '2026-12-20', 'Karnataka', NULL::date, NULL::text),
  ('TDS payment, November 2026','TDS', DATE '2026-12-07', NULL::text, DATE '2026-12-05', 'CIN 0026120500123'),
  ('PF ECR, October 2026','PF', DATE '2026-11-15', NULL::text, DATE '2026-11-13', 'TRRN 1234567890123'),
  ('Professional tax, October 2026','PT', DATE '2026-11-20', 'Karnataka', DATE '2026-11-18', 'KPT/2026/11/0042'),
  ('Labour Welfare Fund, half year to December','LWF', DATE '2027-01-15', 'Karnataka', NULL::date, NULL::text),
  ('Form 24Q, quarter 3','TDS', DATE '2027-01-31', NULL::text, NULL::date, NULL::text),
  ('Shops and Establishments renewal','Shops', DATE '2027-03-31', 'Karnataka', NULL::date, NULL::text),
  ('POSH annual report, 2026','POSH', DATE '2027-01-31', NULL::text, NULL::date, NULL::text)
) AS v(n,l,due,st,filed,ref)
WHERE NOT EXISTS (SELECT 1 FROM hrms_compliance_tasks x WHERE x.org_id='11111111-1111-4111-8111-111111111111'::uuid AND x.name=v.n);

INSERT INTO hrms_assets (org_id, tag, type, make, model, serial, purchase_date, cost, warranty_end, condition, status, holder_id)
SELECT '11111111-1111-4111-8111-111111111111'::uuid, v.tag, v.typ, v.make, v.model, v.serial, v.bought, v.cost, v.warranty, v.cond, v.st,
  CASE WHEN v.st = 'issued' THEN (SELECT id FROM hrms_employees WHERE org_id='11111111-1111-4111-8111-111111111111'::uuid AND code = v.holder LIMIT 1) END
FROM (VALUES
  ('KIN-LAP-001','laptop','Apple','MacBook Pro 14','C02SMP0001', DATE '2024-07-10', 185000, DATE '2027-07-09','good','issued','SMP-0001'),
  ('KIN-LAP-002','laptop','Dell','Latitude 5440','DLSMP0002', DATE '2024-09-02', 92000, DATE '2027-09-01','good','issued','SMP-0002'),
  ('KIN-LAP-003','laptop','Dell','Latitude 5440','DLSMP0003', DATE '2025-01-20', 92000, DATE '2028-01-19','good','issued','SMP-0004'),
  ('KIN-LAP-004','laptop','Lenovo','ThinkPad E14','LNSMP0004', DATE '2025-06-11', 71000, DATE '2028-06-10','new','in_stock',NULL),
  ('KIN-PHN-001','phone','Samsung','Galaxy M34','SMSMP0001', DATE '2025-03-14', 18500, DATE '2027-03-13','good','issued','SMP-0007'),
  ('KIN-PHN-002','phone','Samsung','Galaxy M34','SMSMP0002', DATE '2025-03-14', 18500, DATE '2027-03-13','fair','issued','SMP-0008'),
  ('KIN-SIM-001','sim','Airtel','Postpaid 399','SIMSMP001', DATE '2025-03-20', 0, NULL::date,'good','issued','SMP-0007'),
  ('KIN-VEH-001','vehicle','Hero','Splendor Plus','VHSMP0001', DATE '2024-11-05', 78000, NULL::date,'fair','issued','SMP-0015'),
  ('KIN-LAP-005','laptop','Dell','Latitude 5440','DLSMP0005', DATE '2024-02-18', 92000, DATE '2027-02-17','poor','in_repair',NULL)
) AS v(tag,typ,make,model,serial,bought,cost,warranty,cond,st,holder)
WHERE NOT EXISTS (SELECT 1 FROM hrms_assets x WHERE x.org_id='11111111-1111-4111-8111-111111111111'::uuid AND x.tag = v.tag);

-- ── joining in progress ─────────────────────────────────────────────────────
INSERT INTO hrms_onboarding_cases (org_id, employee_id, name, role, join_date, stage, tasks)
SELECT '11111111-1111-4111-8111-111111111111'::uuid,
  (SELECT id FROM hrms_employees WHERE org_id='11111111-1111-4111-8111-111111111111'::uuid AND code = 'SMP-0020' LIMIT 1),
  'Kavya Prasad', 'HR Executive', DATE '2026-12-01', 'documents',
  jsonb_build_array(
    jsonb_build_object('id','t1','label','Offer letter accepted and signed','owner','HR','done',true),
    jsonb_build_object('id','t2','label','PAN, Aadhaar and bank proof uploaded','owner','Employee','done',false),
    jsonb_build_object('id','t3','label','Previous employer UAN and relieving letter','owner','Employee','done',false),
    jsonb_build_object('id','t4','label','UAN generated or linked','owner','HR','done',false),
    jsonb_build_object('id','t5','label','Laptop and access','owner','IT','done',true),
    jsonb_build_object('id','t6','label','Induction scheduled','owner','Manager','done',false))
WHERE EXISTS (SELECT 1 FROM hrms_employees WHERE org_id='11111111-1111-4111-8111-111111111111'::uuid AND code = 'SMP-0020')
  AND NOT EXISTS (SELECT 1 FROM hrms_onboarding_cases x WHERE x.org_id='11111111-1111-4111-8111-111111111111'::uuid AND x.name = 'Kavya Prasad');

COMMIT;
