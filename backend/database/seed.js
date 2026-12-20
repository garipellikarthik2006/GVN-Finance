const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const { query, withTransaction } = require('../config/database');
const { ensureSingleAdmin } = require('./setupAdmin');

function formatDateOffset(offsetDays) {
  const now = new Date();
  // Shift to IST
  const ist = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  ist.setDate(ist.getDate() + offsetDays);
  const y = ist.getFullYear();
  const m = String(ist.getMonth() + 1).padStart(2, '0');
  const d = String(ist.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function seedDatabase() {
  const admin = await ensureSingleAdmin();
  const existingBorrowers = await query('SELECT COUNT(*) AS cnt FROM borrowers');
  if (Number(existingBorrowers[0].cnt) > 0) {
    console.log('Seed skipped: borrowers table already populated.');
    return;
  }

  const borrowerPassHash = await bcrypt.hash('Borrower@123', 12);

  await withTransaction(async (conn) => {
    // 1. Borrowers
    const borrowersData = [
      [
        'BRW-1001', 'Ramu Naidu', '1988-05-14', '+919848011111', 'ramu.naidu@example.com',
        borrowerPassHash, '14-2-88 MG Road, Vijayawada, AP', 'Retail Electronics Merchant',
        65000.00, 'aadhaar', 'XXXX-XXXX-4412', 'Lakshmi Naidu', '+919848011112', 'Spouse', 'active',
      ],
      [
        'BRW-1002', 'Kalyan Reddy', '1984-09-22', '+919848022222', 'kalyan.reddy@example.com',
        borrowerPassHash, 'Plot 42 Jubilee Hills, Hyderabad, TS', 'Civil Contractor',
        140000.00, 'pan', 'ABCPK4821D', 'Prakash Reddy', '+919848022223', 'Brother', 'active',
      ],
      [
        'BRW-1003', 'Suresh Verma', '1991-11-03', '+919848033333', 'suresh.verma@example.com',
        borrowerPassHash, '22 Indiranagar 2nd Stage, Bengaluru, KA', 'Logistics Fleet Owner',
        95000.00, 'aadhaar', 'XXXX-XXXX-8931', 'Anitha Verma', '+919848033334', 'Spouse', 'active',
      ],
      [
        'BRW-1004', 'Meena Kumari', '1993-02-19', '+919848044444', 'meena.kumari@example.com',
        borrowerPassHash, '78 Anna Nagar West, Chennai, TN', 'Boutique Owner',
        55000.00, 'aadhaar', 'XXXX-XXXX-7704', 'Ramesh Kumar', '+919848044445', 'Father', 'active',
      ],
    ];

    const borrowerIds = [];
    for (const b of borrowersData) {
      const [res] = await conn.execute(
        `INSERT INTO borrowers (
          borrower_code, full_name, dob, mobile, email, password_hash,
          residential_address, occupation, monthly_income, id_type, id_number,
          emergency_contact_name, emergency_contact_phone, emergency_contact_relation, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        b
      );
      borrowerIds.push(res.insertId);
    }

    const [ramuId, kalyanId, sureshId, meenaId] = borrowerIds;

    // 2. Loan Applications
    const [app1] = await conn.execute(
      `INSERT INTO loan_applications (
        application_code, borrower_id, requested_amount, loan_purpose,
        preferred_duration_months, proposed_interest_rate, interest_method,
        preferred_repayment_frequency, collateral_category, status, reviewed_at, reviewed_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?)`,
      ['APP-2026-1001', ramuId, 150000.00, 'Inventory Expansion', 12, 2.000, 'simple_monthly', 'monthly', 'gold', 'Approved', admin.id]
    );
    const [app2] = await conn.execute(
      `INSERT INTO loan_applications (
        application_code, borrower_id, requested_amount, loan_purpose,
        preferred_duration_months, proposed_interest_rate, interest_method,
        preferred_repayment_frequency, collateral_category, status, reviewed_at, reviewed_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?)`,
      ['APP-2026-1002', kalyanId, 200000.00, 'Construction Working Capital', 6, 2.000, 'simple_monthly', 'monthly', 'property', 'Approved', admin.id]
    );
    const [app3] = await conn.execute(
      `INSERT INTO loan_applications (
        application_code, borrower_id, requested_amount, loan_purpose,
        preferred_duration_months, proposed_interest_rate, interest_method,
        preferred_repayment_frequency, collateral_category, status, reviewed_at, reviewed_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?)`,
      ['APP-2026-1003', sureshId, 80000.00, 'Vehicle Maintenance & Fleet Ops', 12, 1.800, 'installment_emi', 'monthly', 'vehicle', 'Approved', admin.id]
    );
    const [app4] = await conn.execute(
      `INSERT INTO loan_applications (
        application_code, borrower_id, requested_amount, loan_purpose,
        preferred_duration_months, proposed_interest_rate, interest_method,
        preferred_repayment_frequency, collateral_category, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['APP-2026-1004', meenaId, 120000.00, 'Boutique Equipment Purchase', 10, 2.000, 'simple_monthly', 'monthly', 'gold', 'Pending']
    );

    // 3. Loans (Approved & Active)
    const today = formatDateOffset(0);
    const yesterday = formatDateOffset(-1);
    const tomorrow = formatDateOffset(1);
    const in3Days = formatDateOffset(3);
    const start60DaysAgo = formatDateOffset(-60);
    const start30DaysAgo = formatDateOffset(-30);
    const mat10Months = formatDateOffset(300);
    const mat4Months = formatDateOffset(120);

    const [loan1] = await conn.execute(
      `INSERT INTO loans (
        loan_code, application_id, borrower_id, principal_amount, interest_rate,
        interest_method, duration_months, repayment_frequency, total_interest_expected,
        total_payable, principal_paid, interest_paid, total_paid,
        principal_outstanding, interest_outstanding, start_date, maturity_date,
        next_due_date, agreement_accepted, agreement_accepted_at, disbursed_at, status, approved_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW(), NOW(), 'Active', ?)`,
      ['LN-2026-0001', app1.insertId, ramuId, 150000.00, 2.000, 'simple_monthly', 12, 'monthly',
       36000.00, 186000.00, 0.00, 3000.00, 3000.00, 150000.00, 33000.00,
       start60DaysAgo, mat10Months, today, admin.id]
    );

    const [loan2] = await conn.execute(
      `INSERT INTO loans (
        loan_code, application_id, borrower_id, principal_amount, interest_rate,
        interest_method, duration_months, repayment_frequency, total_interest_expected,
        total_payable, principal_paid, interest_paid, total_paid,
        principal_outstanding, interest_outstanding, start_date, maturity_date,
        next_due_date, agreement_accepted, agreement_accepted_at, disbursed_at, status, approved_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW(), NOW(), 'Overdue', ?)`,
      ['LN-2026-0002', app2.insertId, kalyanId, 200000.00, 2.000, 'simple_monthly', 6, 'monthly',
       24000.00, 224000.00, 50000.00, 4000.00, 54000.00, 150000.00, 20000.00,
       start60DaysAgo, mat4Months, yesterday, admin.id]
    );

    const [loan3] = await conn.execute(
      `INSERT INTO loans (
        loan_code, application_id, borrower_id, principal_amount, interest_rate,
        interest_method, duration_months, repayment_frequency, total_interest_expected,
        total_payable, principal_paid, interest_paid, total_paid,
        principal_outstanding, interest_outstanding, start_date, maturity_date,
        next_due_date, agreement_accepted, agreement_accepted_at, disbursed_at, status, approved_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW(), NOW(), 'Active', ?)`,
      ['LN-2026-0003', app3.insertId, sureshId, 80000.00, 1.800, 'installment_emi', 12, 'monthly',
       16000.00, 96000.00, 6560.00, 1440.00, 8000.00, 73440.00, 14560.00,
       start30DaysAgo, mat10Months, in3Days, admin.id]
    );

    // 4. Collaterals
    await conn.execute(
      `INSERT INTO collaterals (
        borrower_id, application_id, loan_id, collateral_type, title,
        estimated_value, appraised_value, gold_type, gold_weight_grams, gold_purity,
        ownership_evidence_notes, inspection_status, valuation_notes, inspected_by, inspected_at
      ) VALUES (?, ?, ?, 'gold', ?, ?, ?, ?, ?, ?, ?, 'Verified', ?, ?, NOW())`,
      [ramuId, app1.insertId, loan1.insertId, '22K Gold Necklace & Bangles (38g)', 245000.00, 235000.00,
       'Necklace & Bangles', 38.500, '22K (916)', 'Original jeweller purchase invoice verified',
       'Appraised via certified gold tester; physical custody locked in vault.', admin.id]
    );

    await conn.execute(
      `INSERT INTO collaterals (
        borrower_id, application_id, loan_id, collateral_type, title,
        estimated_value, appraised_value, property_type, property_location, property_description,
        ownership_evidence_notes, inspection_status, valuation_notes, inspected_by, inspected_at
      ) VALUES (?, ?, ?, 'property', ?, ?, ?, ?, ?, ?, ?, 'Verified', ?, ?, NOW())`,
      [kalyanId, app2.insertId, loan2.insertId, 'Residential Plot - Jubilee Hills Ext', 1800000.00, 1650000.00,
       'Residential Plot', 'Survey 112, Jubilee Hills Ext, Hyderabad', '240 Sq Yards open residential plot with clear title',
       'Registered Sale Deed No. 4819/2021 verified', 'Title deed & EC checked.', admin.id]
    );

    await conn.execute(
      `INSERT INTO collaterals (
        borrower_id, application_id, loan_id, collateral_type, title,
        estimated_value, appraised_value, vehicle_category, vehicle_reg_number,
        vehicle_manufacturer, vehicle_model, vehicle_rc_details, vehicle_insurance_info,
        ownership_evidence_notes, inspection_status, valuation_notes, inspected_by, inspected_at
      ) VALUES (?, ?, ?, 'vehicle', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Verified', ?, ?, NOW())`,
      [sureshId, app3.insertId, loan3.insertId, '2023 Tata Ace Gold CX', 420000.00, 380000.00,
       'Light Commercial Vehicle', 'KA-03-MN-4829', 'Tata Motors', 'Ace Gold CX',
       'RC Smart Card active till 2038', 'Comprehensive Policy #ICICI-99218 valid till Dec 2027',
       'Hypothecation endorsement noted', 'Physical odometer & chassis verification complete.', admin.id]
    );

    await conn.execute(
      `INSERT INTO collaterals (
        borrower_id, application_id, loan_id, collateral_type, title,
        estimated_value, gold_type, gold_weight_grams, gold_purity,
        ownership_evidence_notes, inspection_status
      ) VALUES (?, ?, NULL, 'gold', ?, ?, ?, ?, ?, ?, 'Pending')`,
      [meenaId, app4.insertId, '22K Gold Chain & Coins (26g)', 175000.00,
       'Gold Chain & 2x 8g Coins', 26.000, '22K (916)', 'Jeweller receipt uploaded; awaiting physical vault inspection']
    );

    // 5. Payment Schedules (Matching Ramu ₹3,000 today, Kalyan ₹50,000 overdue/yesterday, Suresh ₹8,000 upcoming)
    const [sch1Paid] = await conn.execute(
      `INSERT INTO payment_schedules (
        loan_id, borrower_id, installment_number, payment_type, due_date,
        principal_due, interest_due, total_due, amount_paid, remaining_due, status, paid_at
      ) VALUES (?, ?, 1, 'interest', ?, 0.00, 3000.00, 3000.00, 3000.00, 0.00, 'Paid', NOW())`,
      [loan1.insertId, ramuId, start30DaysAgo]
    );

    await conn.execute(
      `INSERT INTO payment_schedules (
        loan_id, borrower_id, installment_number, payment_type, due_date,
        principal_due, interest_due, total_due, amount_paid, remaining_due, status
      ) VALUES (?, ?, 2, 'interest', ?, 0.00, 3000.00, 3000.00, 0.00, 3000.00, 'Due Today')`,
      [loan1.insertId, ramuId, today]
    );

    await conn.execute(
      `INSERT INTO payment_schedules (
        loan_id, borrower_id, installment_number, payment_type, due_date,
        principal_due, interest_due, total_due, amount_paid, remaining_due, status
      ) VALUES (?, ?, 3, 'interest', ?, 0.00, 3000.00, 3000.00, 0.00, 3000.00, 'Upcoming')`,
      [loan1.insertId, ramuId, formatDateOffset(30)]
    );

    // Kalyan: 1 paid, 1 overdue principal repayment ₹50,000, 1 due tomorrow interest ₹3,000
    const [sch2Paid] = await conn.execute(
      `INSERT INTO payment_schedules (
        loan_id, borrower_id, installment_number, payment_type, due_date,
        principal_due, interest_due, total_due, amount_paid, remaining_due, status, paid_at
      ) VALUES (?, ?, 1, 'principal', ?, 50000.00, 4000.00, 54000.00, 54000.00, 0.00, 'Paid', NOW())`,
      [loan2.insertId, kalyanId, start30DaysAgo]
    );

    await conn.execute(
      `INSERT INTO payment_schedules (
        loan_id, borrower_id, installment_number, payment_type, due_date,
        principal_due, interest_due, total_due, amount_paid, remaining_due, status
      ) VALUES (?, ?, 2, 'principal', ?, 50000.00, 0.00, 50000.00, 0.00, 50000.00, 'Overdue')`,
      [loan2.insertId, kalyanId, yesterday]
    );

    await conn.execute(
      `INSERT INTO payment_schedules (
        loan_id, borrower_id, installment_number, payment_type, due_date,
        principal_due, interest_due, total_due, amount_paid, remaining_due, status
      ) VALUES (?, ?, 3, 'interest', ?, 0.00, 3000.00, 3000.00, 0.00, 3000.00, 'Upcoming')`,
      [loan2.insertId, kalyanId, tomorrow]
    );

    // Suresh: 1 paid, 1 due in 3 days (₹8,000 installment), 1 due today (₹8,000) so today's expected = ₹11,000 like prompt example!
    const [sch3Paid] = await conn.execute(
      `INSERT INTO payment_schedules (
        loan_id, borrower_id, installment_number, payment_type, due_date,
        principal_due, interest_due, total_due, amount_paid, remaining_due, status, paid_at
      ) VALUES (?, ?, 1, 'installment', ?, 6560.00, 1440.00, 8000.00, 8000.00, 0.00, 'Paid', NOW())`,
      [loan3.insertId, sureshId, start30DaysAgo]
    );

    await conn.execute(
      `INSERT INTO payment_schedules (
        loan_id, borrower_id, installment_number, payment_type, due_date,
        principal_due, interest_due, total_due, amount_paid, remaining_due, status
      ) VALUES (?, ?, 2, 'installment', ?, 6678.00, 1322.00, 8000.00, 0.00, 8000.00, 'Due Today')`,
      [loan3.insertId, sureshId, today]
    );

    await conn.execute(
      `INSERT INTO payment_schedules (
        loan_id, borrower_id, installment_number, payment_type, due_date,
        principal_due, interest_due, total_due, amount_paid, remaining_due, status
      ) VALUES (?, ?, 3, 'installment', ?, 6798.00, 1202.00, 8000.00, 0.00, 8000.00, 'Upcoming')`,
      [loan3.insertId, sureshId, in3Days]
    );

    // 6. Transactions (Disbursements + Collections)
    await conn.execute(
      `INSERT INTO transactions (
        transaction_code, borrower_id, loan_id, schedule_id, transaction_type,
        amount, principal_component, interest_component, transaction_date,
        payment_method, reference_number, description, recorded_by
      ) VALUES
      ('TXN-2026-0001', ?, ?, NULL, 'loan_disbursement', 150000.00, 150000.00, 0.00, DATE_SUB(NOW(), INTERVAL 60 DAY), 'bank_transfer', 'NEFT-882104', 'Principal disbursement for LN-2026-0001', ?),
      ('TXN-2026-0002', ?, ?, ?, 'interest_received', 3000.00, 0.00, 3000.00, DATE_SUB(NOW(), INTERVAL 30 DAY), 'upi', 'UPI-441092', 'Month 1 interest received from Ramu Naidu', ?),
      ('TXN-2026-0003', ?, ?, NULL, 'loan_disbursement', 200000.00, 200000.00, 0.00, DATE_SUB(NOW(), INTERVAL 60 DAY), 'bank_transfer', 'RTGS-991204', 'Principal disbursement for LN-2026-0002', ?),
      ('TXN-2026-0004', ?, ?, ?, 'principal_repayment', 54000.00, 50000.00, 4000.00, DATE_SUB(NOW(), INTERVAL 30 DAY), 'bank_transfer', 'IMPS-773120', 'Part principal + Month 1 interest from Kalyan Reddy', ?),
      ('TXN-2026-0005', ?, ?, NULL, 'loan_disbursement', 80000.00, 80000.00, 0.00, DATE_SUB(NOW(), INTERVAL 30 DAY), 'upi', 'UPI-551029', 'Principal disbursement for LN-2026-0003', ?),
      ('TXN-2026-0006', ?, ?, ?, 'interest_received', 8000.00, 6560.00, 1440.00, DATE_SUB(NOW(), INTERVAL 2 DAY), 'upi', 'UPI-663810', 'Installment #1 received from Suresh Verma', ?)`,
      [
        ramuId, loan1.insertId, admin.id,
        ramuId, loan1.insertId, sch1Paid.insertId, admin.id,
        kalyanId, loan2.insertId, admin.id,
        kalyanId, loan2.insertId, sch2Paid.insertId, admin.id,
        sureshId, loan3.insertId, admin.id,
        sureshId, loan3.insertId, sch3Paid.insertId, admin.id,
      ]
    );

    // 7. Notifications
    await conn.execute(
      `INSERT INTO notifications (
        recipient_role, recipient_id, loan_id, notification_type, title, message, dedup_key, is_read
      ) VALUES
      ('admin', ?, NULL, 'daily_summary', 'Daily Collection Reminder', 'Good Morning! Today, 2 borrowers have payments due. Expected collection: ₹11,000.', ?, 0),
      ('admin', ?, NULL, 'new_application', 'New Loan Application Received', 'Meena Kumari submitted APP-2026-1004 requesting ₹1,20,000 backed by Gold collateral.', ?, 0),
      ('borrower', ?, ?, 'payment_due_today', 'Payment Due Today', 'Reminder: Your interest payment of ₹3,000 for loan LN-2026-0001 is due today.', ?, 0),
      ('borrower', ?, ?, 'payment_overdue', 'Overdue Payment Alert', 'Your principal payment of ₹50,000 for loan LN-2026-0002 is overdue. Please settle immediately.', ?, 0)`,
      [
        admin.id, `seed-summary-${today}`,
        admin.id, `seed-app-${app4.insertId}`,
        ramuId, loan1.insertId, `seed-ramu-due-${today}`,
        kalyanId, loan2.insertId, `seed-kalyan-overdue-${yesterday}`,
      ]
    );

    // 8. Audit Log
    await conn.execute(
      `INSERT INTO audit_logs (actor_role, actor_id, action, entity_type, entity_id, details)
       VALUES ('system', NULL, 'SEED_DATABASE', 'system', NULL, ?)`,
      [JSON.stringify({ seededBorrowers: borrowerIds.length, timestamp: new Date().toISOString() })]
    );
  });

  console.log('Sample borrowers, loans, collaterals, schedules, transactions, and notifications seeded successfully.');
}

if (require.main === module) {
  seedDatabase()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Seed failed:', err.message);
      process.exit(1);
    });
}

module.exports = { seedDatabase };
