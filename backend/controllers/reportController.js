const PDFDocument = require('pdfkit');
const { query } = require('../config/database');
const { AppError, asyncHandler } = require('../middleware/errorMiddleware');
const reminderService = require('../services/reminderService');
const { getTodayIST, formatINR, roundMoney } = require('../utils/money');

// GET /api/reports/dashboard (Admin live dashboard)
const getLenderDashboard = asyncHandler(async (req, res) => {
  await reminderService.syncScheduleStatuses();
  const today = getTodayIST();

  const [
    borrowersCountRows,
    loansSummaryRows,
    pendingAppsRows,
    todayExpectedRows,
    overdueCountRows,
    monthlyTxRows,
    loanDistRows,
    repaymentPerfRows,
    recentApps,
    recentTx,
    reminderData,
    recentActivity,
  ] = await Promise.all([
    query("SELECT COUNT(*) AS total FROM borrowers WHERE status != 'blocked'"),
    query(
      `SELECT
         COUNT(CASE WHEN status IN ('Active','Overdue') THEN 1 END) AS active_loans,
         COALESCE(SUM(principal_amount), 0) AS total_principal_disbursed,
         COALESCE(SUM(total_paid), 0) AS total_amount_collected,
         COALESCE(SUM(CASE WHEN status IN ('Active','Overdue') THEN principal_outstanding ELSE 0 END), 0) AS outstanding_principal
       FROM loans`
    ),
    query("SELECT COUNT(*) AS cnt FROM loan_applications WHERE status IN ('Pending','Under Review','Additional Information Required')"),
    query(
      `SELECT COALESCE(SUM(ps.remaining_due), 0) AS expected_today
       FROM payment_schedules ps
       JOIN loans l ON l.id = ps.loan_id
       WHERE l.status IN ('Active','Overdue') AND ps.due_date = ? AND ps.remaining_due > 0 AND ps.status != 'Paid'`,
      [today]
    ),
    query(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(ps.remaining_due), 0) AS overdue_amount
       FROM payment_schedules ps
       JOIN loans l ON l.id = ps.loan_id
       WHERE l.status IN ('Active','Overdue') AND ps.status = 'Overdue' AND ps.remaining_due > 0`
    ),
    // Last 6 months monthly disbursements, interest, principal
    query(
      `SELECT
         DATE_FORMAT(transaction_date, '%Y-%m') AS ym,
         DATE_FORMAT(transaction_date, '%b %Y') AS label,
         COALESCE(SUM(CASE WHEN transaction_type = 'loan_disbursement' THEN amount ELSE 0 END), 0) AS disbursed,
         COALESCE(SUM(CASE WHEN transaction_type IN ('interest_received','principal_repayment','partial_payment','full_settlement','reversal') THEN interest_component ELSE 0 END), 0) AS interest_collected,
         COALESCE(SUM(CASE WHEN transaction_type IN ('interest_received','principal_repayment','partial_payment','full_settlement','reversal') THEN principal_component ELSE 0 END), 0) AS principal_collected
       FROM transactions
       WHERE transaction_date >= DATE_SUB(CURDATE(), INTERVAL 6 MONTH)
       GROUP BY ym, label
       ORDER BY ym ASC`
    ),
    // Outstanding loan distribution by status / collateral
    query(
      `SELECT l.status, COUNT(*) AS loan_count, COALESCE(SUM(l.principal_outstanding), 0) AS principal_outstanding
       FROM loans l
       GROUP BY l.status`
    ),
    // Borrower repayment performance (Paid vs Overdue vs Upcoming counts per top borrowers)
    query(
      `SELECT b.full_name,
              SUM(CASE WHEN ps.status = 'Paid' THEN 1 ELSE 0 END) AS paid_count,
              SUM(CASE WHEN ps.status = 'Overdue' THEN 1 ELSE 0 END) AS overdue_count,
              SUM(CASE WHEN ps.status IN ('Upcoming','Due Today','Partial') THEN 1 ELSE 0 END) AS pending_count
       FROM borrowers b
       JOIN payment_schedules ps ON ps.borrower_id = b.id
       GROUP BY b.id, b.full_name
       ORDER BY (paid_count + overdue_count) DESC
       LIMIT 6`
    ),
    // Recent applications
    query(
      `SELECT la.id, la.application_code, la.requested_amount, la.collateral_category, la.status, la.submitted_at,
              b.full_name AS borrower_name, b.borrower_code
       FROM loan_applications la
       JOIN borrowers b ON b.id = la.borrower_id
       ORDER BY la.submitted_at DESC LIMIT 6`
    ),
    // Recent transactions
    query(
      `SELECT t.id, t.transaction_code, t.transaction_type, t.amount, t.payment_method, t.transaction_date,
              l.loan_code, b.full_name AS borrower_name
       FROM transactions t
       JOIN loans l ON l.id = t.loan_id
       JOIN borrowers b ON b.id = t.borrower_id
       ORDER BY t.transaction_date DESC, t.id DESC LIMIT 6`
    ),
    reminderService.getReminderBuckets(),
    query(
      `SELECT al.id, al.actor_role, al.action, al.entity_type, al.details, al.created_at,
              b.full_name AS borrower_name
       FROM audit_logs al
       LEFT JOIN borrowers b ON al.actor_role = 'borrower' AND al.actor_id = b.id
       ORDER BY al.created_at DESC LIMIT 8`
    ),
  ]);

  const ls = loansSummaryRows[0] || {};
  const kpis = {
    total_borrowers: Number(borrowersCountRows[0]?.total || 0),
    active_loans: Number(ls.active_loans || 0),
    total_principal_disbursed: roundMoney(ls.total_principal_disbursed || 0),
    total_amount_collected: roundMoney(ls.total_amount_collected || 0),
    outstanding_principal: roundMoney(ls.outstanding_principal || 0),
    pending_applications: Number(pendingAppsRows[0]?.cnt || 0),
    todays_expected_collection: roundMoney(todayExpectedRows[0]?.expected_today || 0),
    overdue_payments_count: Number(overdueCountRows[0]?.cnt || 0),
    overdue_payments_amount: roundMoney(overdueCountRows[0]?.overdue_amount || 0),
  };

  res.json({
    success: true,
    today,
    kpis,
    charts: {
      monthly_series: monthlyTxRows,
      outstanding_distribution: loanDistRows,
      borrower_performance: repaymentPerfRows,
    },
    sections: {
      recent_applications: recentApps,
      recent_transactions: recentTx,
      todays_schedule: reminderData.buckets.today,
      upcoming_payments: reminderData.buckets.upcoming.slice(0, 8),
      overdue_payments: reminderData.buckets.overdue,
      recent_activity: recentActivity,
    },
  });
});

// GET /api/reports/borrower-dashboard (Borrower live dashboard)
const getBorrowerDashboard = asyncHandler(async (req, res) => {
  await reminderService.syncScheduleStatuses();
  const borrowerId = req.user.id;

  const [loans, applications, upcomingSchedules, recentTransactions, unreadNotifs, borrowerRows] = await Promise.all([
    query('SELECT * FROM loans WHERE borrower_id = ? ORDER BY created_at DESC', [borrowerId]),
    query('SELECT * FROM loan_applications WHERE borrower_id = ? ORDER BY submitted_at DESC', [borrowerId]),
    query(
      `SELECT ps.*, l.loan_code
       FROM payment_schedules ps
       JOIN loans l ON l.id = ps.loan_id
       WHERE ps.borrower_id = ? AND ps.status != 'Paid' AND ps.remaining_due > 0
       ORDER BY ps.due_date ASC LIMIT 10`,
      [borrowerId]
    ),
    query(
      `SELECT t.*, l.loan_code
       FROM transactions t
       JOIN loans l ON l.id = t.loan_id
       WHERE t.borrower_id = ?
       ORDER BY t.transaction_date DESC LIMIT 8`,
      [borrowerId]
    ),
    query(
      "SELECT COUNT(*) AS cnt FROM notifications WHERE recipient_role = 'borrower' AND recipient_id = ? AND is_read = 0",
      [borrowerId]
    ),
    query('SELECT face_scan_verified, bank_account_number FROM borrowers WHERE id = ? LIMIT 1', [borrowerId]),
  ]);

  const activeLoans = loans.filter((l) => ['Active', 'Overdue'].includes(l.status));
  const pendingActivationLoans = loans.filter((l) => l.status === 'Pending Activation');
  const principalOutstanding = activeLoans.reduce((s, l) => s + Number(l.principal_outstanding || 0), 0);
  const interestOutstanding = activeLoans.reduce((s, l) => s + Number(l.interest_outstanding || 0), 0);
  const totalPaid = loans.reduce((s, l) => s + Number(l.total_paid || 0), 0);

  res.json({
    success: true,
    kpis: {
      active_loans_count: activeLoans.length,
      pending_activation_count: pendingActivationLoans.length,
      principal_outstanding: roundMoney(principalOutstanding),
      interest_outstanding: roundMoney(interestOutstanding),
      total_outstanding: roundMoney(principalOutstanding + interestOutstanding),
      total_paid: roundMoney(totalPaid),
      next_due: upcomingSchedules[0] || null,
      unread_notifications: Number(unreadNotifs[0]?.cnt || 0),
      face_scan_verified: Boolean(borrowerRows[0]?.face_scan_verified),
      has_bank_details: Boolean(borrowerRows[0]?.bank_account_number),
    },
    applications,
    active_loans: activeLoans,
    pending_activation_loans: pendingActivationLoans,
    upcoming_schedules: upcomingSchedules,
    recent_transactions: recentTransactions,
  });
});

// Helper to query report datasets
async function buildReportData(reportType, { fromDate, toDate, borrowerId, status }) {
  const dateFilter = (col) => {
    const conds = [];
    const params = [];
    if (fromDate) {
      conds.push(`DATE(${col}) >= ?`);
      params.push(fromDate);
    }
    if (toDate) {
      conds.push(`DATE(${col}) <= ?`);
      params.push(toDate);
    }
    return { conds, params };
  };

  switch (reportType) {
    case 'borrower-loans': {
      const { conds, params } = dateFilter('l.start_date');
      if (borrowerId) { conds.push('b.id = ?'); params.push(borrowerId); }
      if (status) { conds.push('l.status = ?'); params.push(status); }
      const whereSql = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
      const rows = await query(
        `SELECT b.borrower_code, b.full_name AS borrower_name, b.mobile, l.loan_code, l.principal_amount,
                l.interest_rate, l.interest_method, l.principal_paid, l.interest_paid,
                l.principal_outstanding, l.interest_outstanding, l.status, l.start_date, l.maturity_date
         FROM loans l JOIN borrowers b ON b.id = l.borrower_id ${whereSql} ORDER BY l.created_at DESC`,
        params
      );
      return {
        title: 'Borrower-wise Loan Report',
        columns: ['borrower_code', 'borrower_name', 'mobile', 'loan_code', 'principal_amount', 'interest_rate', 'principal_paid', 'interest_paid', 'principal_outstanding', 'interest_outstanding', 'status'],
        rows,
      };
    }

    case 'disbursements': {
      const { conds, params } = dateFilter('t.transaction_date');
      conds.push("t.transaction_type = 'loan_disbursement'");
      if (borrowerId) { conds.push('t.borrower_id = ?'); params.push(borrowerId); }
      const rows = await query(
        `SELECT t.transaction_code, t.transaction_date, l.loan_code, b.full_name AS borrower_name,
                t.amount, t.payment_method, t.reference_number
         FROM transactions t
         JOIN loans l ON l.id = t.loan_id
         JOIN borrowers b ON b.id = t.borrower_id
         WHERE ${conds.join(' AND ')} ORDER BY t.transaction_date DESC`,
        params
      );
      return {
        title: 'Total Disbursement Report',
        columns: ['transaction_code', 'transaction_date', 'loan_code', 'borrower_name', 'amount', 'payment_method', 'reference_number'],
        rows,
      };
    }

    case 'interest-collection': {
      const { conds, params } = dateFilter('t.transaction_date');
      conds.push("t.transaction_type IN ('interest_received','principal_repayment','partial_payment','full_settlement','reversal')");
      conds.push('t.interest_component != 0');
      if (borrowerId) { conds.push('t.borrower_id = ?'); params.push(borrowerId); }
      const rows = await query(
        `SELECT DATE_FORMAT(t.transaction_date, '%Y-%m') AS month, t.transaction_code, t.transaction_date,
                l.loan_code, b.full_name AS borrower_name, t.interest_component AS interest_collected, t.payment_method
         FROM transactions t
         JOIN loans l ON l.id = t.loan_id
         JOIN borrowers b ON b.id = t.borrower_id
         WHERE ${conds.join(' AND ')} ORDER BY t.transaction_date DESC`,
        params
      );
      return {
        title: 'Monthly Interest Collection Report',
        columns: ['month', 'transaction_code', 'transaction_date', 'loan_code', 'borrower_name', 'interest_collected', 'payment_method'],
        rows,
      };
    }

    case 'principal-repayment': {
      const { conds, params } = dateFilter('t.transaction_date');
      conds.push("t.transaction_type IN ('interest_received','principal_repayment','partial_payment','full_settlement','reversal')");
      conds.push('t.principal_component != 0');
      if (borrowerId) { conds.push('t.borrower_id = ?'); params.push(borrowerId); }
      const rows = await query(
        `SELECT t.transaction_code, t.transaction_date, l.loan_code, b.full_name AS borrower_name,
                t.principal_component AS principal_repaid, t.payment_method, t.reference_number
         FROM transactions t
         JOIN loans l ON l.id = t.loan_id
         JOIN borrowers b ON b.id = t.borrower_id
         WHERE ${conds.join(' AND ')} ORDER BY t.transaction_date DESC`,
        params
      );
      return {
        title: 'Principal Repayment Report',
        columns: ['transaction_code', 'transaction_date', 'loan_code', 'borrower_name', 'principal_repaid', 'payment_method', 'reference_number'],
        rows,
      };
    }

    case 'outstanding-balance': {
      const { conds, params } = dateFilter('l.start_date');
      conds.push("l.status IN ('Active','Overdue')");
      if (borrowerId) { conds.push('l.borrower_id = ?'); params.push(borrowerId); }
      const rows = await query(
        `SELECT l.loan_code, b.borrower_code, b.full_name AS borrower_name, b.mobile,
                l.principal_amount, l.principal_outstanding, l.interest_outstanding,
                (l.principal_outstanding + l.interest_outstanding) AS total_outstanding, l.next_due_date, l.status
         FROM loans l JOIN borrowers b ON b.id = l.borrower_id
         WHERE ${conds.join(' AND ')} ORDER BY total_outstanding DESC`,
        params
      );
      return {
        title: 'Outstanding Balance Report',
        columns: ['loan_code', 'borrower_code', 'borrower_name', 'mobile', 'principal_amount', 'principal_outstanding', 'interest_outstanding', 'total_outstanding', 'next_due_date', 'status'],
        rows,
      };
    }

    case 'overdue-payments': {
      await reminderService.syncScheduleStatuses();
      const { conds, params } = dateFilter('ps.due_date');
      conds.push("ps.status = 'Overdue'", 'ps.remaining_due > 0');
      if (borrowerId) { conds.push('ps.borrower_id = ?'); params.push(borrowerId); }
      const rows = await query(
        `SELECT l.loan_code, b.full_name AS borrower_name, b.mobile, ps.installment_number,
                ps.payment_type, ps.due_date, ps.total_due, ps.amount_paid, ps.remaining_due,
                DATEDIFF(CURDATE(), ps.due_date) AS days_overdue
         FROM payment_schedules ps
         JOIN loans l ON l.id = ps.loan_id
         JOIN borrowers b ON b.id = ps.borrower_id
         WHERE ${conds.join(' AND ')} ORDER BY ps.due_date ASC`,
        params
      );
      return {
        title: 'Overdue Payment Report',
        columns: ['loan_code', 'borrower_name', 'mobile', 'installment_number', 'payment_type', 'due_date', 'total_due', 'amount_paid', 'remaining_due', 'days_overdue'],
        rows,
      };
    }

    case 'collateral': {
      const { conds, params } = dateFilter('c.created_at');
      if (borrowerId) { conds.push('c.borrower_id = ?'); params.push(borrowerId); }
      if (status) { conds.push('c.inspection_status = ?'); params.push(status); }
      const whereSql = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
      const rows = await query(
        `SELECT b.full_name AS borrower_name, l.loan_code, c.collateral_type, c.title,
                c.estimated_value, c.appraised_value, c.inspection_status, c.valuation_notes
         FROM collaterals c
         JOIN borrowers b ON b.id = c.borrower_id
         LEFT JOIN loans l ON l.id = c.loan_id
         ${whereSql} ORDER BY c.created_at DESC`,
        params
      );
      return {
        title: 'Collateral Valuation & Custody Report',
        columns: ['borrower_name', 'loan_code', 'collateral_type', 'title', 'estimated_value', 'appraised_value', 'inspection_status', 'valuation_notes'],
        rows,
      };
    }

    case 'transactions': {
      const { conds, params } = dateFilter('t.transaction_date');
      if (borrowerId) { conds.push('t.borrower_id = ?'); params.push(borrowerId); }
      const whereSql = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
      const rows = await query(
        `SELECT t.transaction_code, t.transaction_date, l.loan_code, b.full_name AS borrower_name,
                t.transaction_type, t.amount, t.principal_component, t.interest_component,
                t.payment_method, t.reference_number
         FROM transactions t
         JOIN loans l ON l.id = t.loan_id
         JOIN borrowers b ON b.id = t.borrower_id
         ${whereSql} ORDER BY t.transaction_date DESC`,
        params
      );
      return {
        title: 'Financial Transactions Ledger Report',
        columns: ['transaction_code', 'transaction_date', 'loan_code', 'borrower_name', 'transaction_type', 'amount', 'principal_component', 'interest_component', 'payment_method', 'reference_number'],
        rows,
      };
    }

    case 'monthly-summary': {
      const { conds, params } = dateFilter('t.transaction_date');
      const whereSql = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
      const rows = await query(
        `SELECT DATE_FORMAT(t.transaction_date, '%Y-%m') AS month,
                COUNT(DISTINCT CASE WHEN t.transaction_type = 'loan_disbursement' THEN t.loan_id END) AS loans_disbursed,
                COALESCE(SUM(CASE WHEN t.transaction_type = 'loan_disbursement' THEN t.amount ELSE 0 END), 0) AS total_disbursed,
                COALESCE(SUM(CASE WHEN t.transaction_type != 'loan_disbursement' THEN t.principal_component ELSE 0 END), 0) AS principal_collected,
                COALESCE(SUM(CASE WHEN t.transaction_type != 'loan_disbursement' THEN t.interest_component ELSE 0 END), 0) AS interest_collected,
                COALESCE(SUM(CASE WHEN t.transaction_type != 'loan_disbursement' THEN t.amount ELSE 0 END), 0) AS total_collected
         FROM transactions t
         ${whereSql}
         GROUP BY month ORDER BY month DESC`,
        params
      );
      return {
        title: 'Monthly Financial Summary Report',
        columns: ['month', 'loans_disbursed', 'total_disbursed', 'principal_collected', 'interest_collected', 'total_collected'],
        rows,
      };
    }

    default:
      throw new AppError(`Unknown report type "${reportType}".`, 400);
  }
}

function escapeCSV(val) {
  if (val === null || val === undefined) return '';
  let str = String(val);
  // Neutralize CSV formula injection (Excel / Google Sheets DDE payloads)
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

// GET /api/reports/:reportType
const getReportHandler = asyncHandler(async (req, res) => {
  const { reportType } = req.params;
  const { format = 'json', from_date = '', to_date = '', borrower_id = '', status = '' } = req.query;

  const report = await buildReportData(reportType, {
    fromDate: from_date,
    toDate: to_date,
    borrowerId: borrower_id ? Number(borrower_id) : null,
    status,
  });

  if (format === 'csv') {
    const header = report.columns.join(',');
    const lines = report.rows.map((r) => report.columns.map((c) => escapeCSV(r[c])).join(','));
    const csv = [header, ...lines].join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="GVN-Finance-${reportType}-${getTodayIST()}.csv"`);
    return res.send(csv);
  }

  if (format === 'pdf') {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="GVN-Finance-${reportType}-${getTodayIST()}.pdf"`);

    const doc = new PDFDocument({ margin: 36, size: 'A4', layout: 'landscape' });
    doc.pipe(res);

    doc.rect(0, 0, doc.page.width, 64).fill('#101828');
    doc.fillColor('#FFFFFF').fontSize(16).font('Helvetica-Bold').text(`GVN Finance — ${report.title}`, 36, 22);
    doc.fontSize(9).font('Helvetica').fillColor('#CBD5E1').text(`Generated: ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} | Total Records: ${report.rows.length}`, 36, 44);

    let y = 84;
    const usableWidth = doc.page.width - 72;
    const colWidth = usableWidth / Math.max(1, report.columns.length);

    // Header row
    doc.rect(36, y, usableWidth, 22).fill('#EEF2FF');
    doc.fillColor('#101828').fontSize(7.5).font('Helvetica-Bold');
    report.columns.forEach((col, idx) => {
      doc.text(col.replace(/_/g, ' ').toUpperCase(), 40 + idx * colWidth, y + 7, { width: colWidth - 6, ellipsis: true });
    });
    y += 26;

    doc.font('Helvetica').fontSize(7.5).fillColor('#344054');
    for (const row of report.rows.slice(0, 250)) {
      if (y > doc.page.height - 54) {
        doc.addPage({ margin: 36, size: 'A4', layout: 'landscape' });
        y = 36;
      }
      report.columns.forEach((col, idx) => {
        const val = row[col] !== null && row[col] !== undefined ? String(row[col]) : '-';
        doc.text(val, 40 + idx * colWidth, y, { width: colWidth - 6, ellipsis: true });
      });
      y += 18;
      doc.moveTo(36, y - 3).lineTo(36 + usableWidth, y - 3).strokeColor('#F1F5F9').stroke();
    }

    doc.end();
    return undefined;
  }

  return res.json({ success: true, ...report });
});

// GET /api/reports/audit-logs
const getAuditLogsHandler = asyncHandler(async (req, res) => {
  const {
    actor_role = '',
    entity_type = '',
    action = '',
    from_date = '',
    to_date = '',
    search = '',
    limit = 50,
    offset = 0,
    format = 'json',
  } = req.query;

  const where = [];
  const params = [];

  if (actor_role && ['admin', 'borrower', 'system'].includes(actor_role)) {
    where.push('al.actor_role = ?');
    params.push(actor_role);
  }
  if (entity_type) {
    where.push('al.entity_type = ?');
    params.push(entity_type);
  }
  if (action) {
    where.push('al.action = ?');
    params.push(action);
  }
  if (from_date) {
    where.push('DATE(al.created_at) >= ?');
    params.push(from_date);
  }
  if (to_date) {
    where.push('DATE(al.created_at) <= ?');
    params.push(to_date);
  }
  if (search && search.trim()) {
    const like = `%${search.trim()}%`;
    where.push(
      `(al.action LIKE ? OR al.entity_type LIKE ? OR COALESCE(al.ip_address, '') LIKE ? OR CAST(COALESCE(al.entity_id, '') AS CHAR) LIKE ? OR CAST(COALESCE(al.details, '') AS CHAR) LIKE ? OR COALESCE(a.full_name, '') LIKE ? OR COALESCE(a.email, '') LIKE ? OR COALESCE(b.full_name, '') LIKE ? OR COALESCE(b.email, '') LIKE ? OR COALESCE(b.borrower_code, '') LIKE ?)`
    );
    params.push(like, like, like, like, like, like, like, like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const baseJoins = `
    FROM audit_logs al
    LEFT JOIN admins a ON al.actor_role = 'admin' AND al.actor_id = a.id
    LEFT JOIN borrowers b ON al.actor_role = 'borrower' AND al.actor_id = b.id
  `;

  if (format === 'csv') {
    const exportRows = await query(
      `SELECT al.id, al.created_at, al.actor_role, al.actor_id,
              COALESCE(a.full_name, b.full_name, 'System') AS actor_name,
              COALESCE(a.email, b.email, '') AS actor_email,
              al.action, al.entity_type, al.entity_id, al.ip_address, al.details
       ${baseJoins}
       ${whereSql}
       ORDER BY al.created_at DESC, al.id DESC
       LIMIT 1000`,
      params
    );
    const cols = ['id', 'created_at', 'actor_role', 'actor_id', 'actor_name', 'actor_email', 'action', 'entity_type', 'entity_id', 'ip_address', 'details'];
    const header = cols.join(',');
    const lines = exportRows.map((r) =>
      cols.map((c) => {
        const val = c === 'details' && r.details && typeof r.details === 'object' ? JSON.stringify(r.details) : r[c];
        return escapeCSV(val);
      }).join(',')
    );
    const csv = [header, ...lines].join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="GVN-Finance-audit-logs-${getTodayIST()}.csv"`);
    return res.send(csv);
  }

  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const safeOffset = Math.max(Number(offset) || 0, 0);

  const [rows, countRows, summaryRows, actionFacetRows, entityFacetRows] = await Promise.all([
    query(
      `SELECT al.*,
              COALESCE(a.full_name, b.full_name) AS actor_name,
              COALESCE(a.email, b.email) AS actor_email,
              b.borrower_code AS actor_code
       ${baseJoins}
       ${whereSql}
       ORDER BY al.created_at DESC, al.id DESC
       LIMIT ${safeLimit} OFFSET ${safeOffset}`,
      params
    ),
    query(`SELECT COUNT(*) AS total ${baseJoins} ${whereSql}`, params),
    query(
      `SELECT
         COUNT(*) AS total_events,
         SUM(CASE WHEN actor_role = 'admin' THEN 1 ELSE 0 END) AS admin_events,
         SUM(CASE WHEN actor_role = 'borrower' THEN 1 ELSE 0 END) AS borrower_events,
         SUM(CASE WHEN actor_role = 'system' THEN 1 ELSE 0 END) AS system_events
       FROM audit_logs`
    ),
    query('SELECT DISTINCT action FROM audit_logs ORDER BY action ASC'),
    query('SELECT DISTINCT entity_type FROM audit_logs ORDER BY entity_type ASC'),
  ]);

  const s = summaryRows[0] || {};
  return res.json({
    success: true,
    rows,
    total: Number(countRows[0]?.total || 0),
    limit: safeLimit,
    offset: safeOffset,
    summary: {
      total_events: Number(s.total_events || 0),
      admin_events: Number(s.admin_events || 0),
      borrower_events: Number(s.borrower_events || 0),
      system_events: Number(s.system_events || 0),
    },
    filters: {
      actions: actionFacetRows.map((r) => r.action),
      entity_types: entityFacetRows.map((r) => r.entity_type),
    },
  });
});

module.exports = {
  getLenderDashboard,
  getBorrowerDashboard,
  getReportHandler,
  getAuditLogsHandler,
  buildReportData,
};
