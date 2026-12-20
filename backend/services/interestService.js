const {
  toPaise,
  fromPaise,
  roundMoney,
  addMoney,
  subtractMoney,
  getTodayIST,
  addDaysToISODate,
  addMonthsToISODate,
} = require('../utils/money');

function getPeriodsAndStep(durationMonths, frequency) {
  const months = Math.max(1, Number(durationMonths) || 1);
  switch (frequency) {
    case 'weekly':
      return { count: Math.max(1, Math.round((months * 30) / 7)), stepType: 'days', stepValue: 7, periodsPerMonth: 4.3333 };
    case 'biweekly':
      return { count: Math.max(1, Math.round((months * 30) / 14)), stepType: 'days', stepValue: 14, periodsPerMonth: 2.1667 };
    case 'quarterly':
      return { count: Math.max(1, Math.ceil(months / 3)), stepType: 'months', stepValue: 3, periodsPerMonth: 1 / 3 };
    case 'lump_sum':
      return { count: 1, stepType: 'months', stepValue: months, periodsPerMonth: 1 / months };
    case 'monthly':
    default:
      return { count: months, stepType: 'months', stepValue: 1, periodsPerMonth: 1 };
  }
}

function advanceDueDate(startDate, index, stepType, stepValue) {
  if (stepType === 'days') {
    return addDaysToISODate(startDate, index * stepValue);
  }
  return addMonthsToISODate(startDate, index * stepValue);
}

/**
 * Decimal-safe dynamic interest & repayment schedule calculator.
 *
 * Supported interestMethod:
 *  - simple_monthly: interestRate is % per month on principal
 *  - simple_annual:  interestRate is % per year on principal
 *  - periodic:       interestRate is % per payment period on principal
 *  - installment_emi: reducing-balance EMI where interestRate is % per month (or converted if > 5% assumed annual? Wait: explicit monthly rate by default, or annual if method is simple_annual; for installment_emi we treat interestRate as monthly % unless ratePeriod === 'annual')
 */
function calculateLoanSchedule({
  principal,
  interestRate,
  interestMethod = 'simple_monthly',
  durationMonths = 12,
  paymentFrequency = 'monthly',
  startDate = getTodayIST(),
  principalPaidSoFar = 0,
  interestPaidSoFar = 0,
}) {
  const P = roundMoney(principal);
  const rate = Number(interestRate || 0);
  const months = Math.max(1, parseInt(durationMonths, 10) || 1);
  const { count, stepType, stepValue, periodsPerMonth } = getPeriodsAndStep(months, paymentFrequency);
  const today = getTodayIST();

  let totalInterest = 0;
  const schedule = [];

  if (interestMethod === 'installment_emi' && count > 1) {
    // Convert monthly rate to per-period rate
    const monthlyRateDec = rate / 100;
    const periodRate = monthlyRateDec / periodsPerMonth;

    if (periodRate === 0) {
      const basePrincipalPaise = Math.floor(toPaise(P) / count);
      let remPaise = toPaise(P);
      for (let i = 1; i <= count; i += 1) {
        const pDuePaise = i === count ? remPaise : basePrincipalPaise;
        remPaise -= pDuePaise;
        const pDue = fromPaise(pDuePaise);
        const dueDate = advanceDueDate(startDate, i, stepType, stepValue);
        schedule.push({
          installment_number: i,
          payment_type: 'installment',
          due_date: dueDate,
          principal_due: pDue,
          interest_due: 0,
          total_due: pDue,
          remaining_due: pDue,
          status: dueDate < today ? 'Overdue' : dueDate === today ? 'Due Today' : 'Upcoming',
        });
      }
    } else {
      const pow = Math.pow(1 + periodRate, count);
      const emiRaw = (P * periodRate * pow) / (pow - 1);
      const emiPaise = Math.round(emiRaw * 100);
      let balancePaise = toPaise(P);

      for (let i = 1; i <= count; i += 1) {
        const interestPaise = Math.round(balancePaise * periodRate);
        let principalPaise = i === count ? balancePaise : emiPaise - interestPaise;
        if (principalPaise > balancePaise) principalPaise = balancePaise;
        balancePaise -= principalPaise;

        const pDue = fromPaise(principalPaise);
        const iDue = fromPaise(interestPaise);
        const tDue = addMoney(pDue, iDue);
        totalInterest = addMoney(totalInterest, iDue);
        const dueDate = advanceDueDate(startDate, i, stepType, stepValue);

        schedule.push({
          installment_number: i,
          payment_type: 'installment',
          due_date: dueDate,
          principal_due: pDue,
          interest_due: iDue,
          total_due: tDue,
          remaining_due: tDue,
          status: dueDate < today ? 'Overdue' : dueDate === today ? 'Due Today' : 'Upcoming',
        });
      }
    }
  } else {
    // Simple interest family: simple_monthly, simple_annual, periodic, or lump_sum
    let totalInterestCalc = 0;
    if (interestMethod === 'simple_monthly') {
      // Exact example: 1,00,000 * 2 / 100 = 2,000 per month
      totalInterestCalc = roundMoney(P * (rate / 100) * months);
    } else if (interestMethod === 'simple_annual') {
      totalInterestCalc = roundMoney(P * (rate / 100) * (months / 12));
    } else if (interestMethod === 'periodic') {
      totalInterestCalc = roundMoney(P * (rate / 100) * count);
    } else {
      // installment_emi with count === 1 (lump_sum)
      totalInterestCalc = roundMoney(P * (rate / 100) * months);
    }

    const totalIntPaise = toPaise(totalInterestCalc);
    const baseIntPaise = Math.floor(totalIntPaise / count);
    let remIntPaise = totalIntPaise;

    for (let i = 1; i <= count; i += 1) {
      const iPaise = i === count ? remIntPaise : baseIntPaise;
      remIntPaise -= iPaise;
      const iDue = fromPaise(iPaise);
      const isLast = i === count;
      const pDue = isLast ? P : 0;
      const tDue = addMoney(pDue, iDue);
      const paymentType = isLast && count > 1 ? 'settlement' : (isLast ? 'settlement' : 'interest');
      const dueDate = advanceDueDate(startDate, i, stepType, stepValue);

      totalInterest = addMoney(totalInterest, iDue);
      schedule.push({
        installment_number: i,
        payment_type: paymentType,
        due_date: dueDate,
        principal_due: pDue,
        interest_due: iDue,
        total_due: tDue,
        remaining_due: tDue,
        status: dueDate < today ? 'Overdue' : dueDate === today ? 'Due Today' : 'Upcoming',
      });
    }
  }

  const totalPayable = addMoney(P, totalInterest);
  const totalReceived = addMoney(principalPaidSoFar, interestPaidSoFar);
  const principalOutstanding = Math.max(0, subtractMoney(P, principalPaidSoFar));
  const interestOutstanding = Math.max(0, subtractMoney(totalInterest, interestPaidSoFar));
  const remainingAmount = addMoney(principalOutstanding, interestOutstanding);
  const maturityDate = schedule.length > 0 ? schedule[schedule.length - 1].due_date : addMonthsToISODate(startDate, months);

  // Per-period summary (e.g., monthly interest for display)
  const monthlyInterest =
    interestMethod === 'simple_annual'
      ? roundMoney((P * (rate / 100)) / 12)
      : roundMoney(P * (rate / 100));

  return {
    principal: P,
    interestRate: rate,
    interestMethod,
    durationMonths: months,
    paymentFrequency,
    startDate,
    maturityDate,
    monthlyInterest,
    interestPayable: totalInterest,
    totalPayable,
    principalOutstanding,
    interestOutstanding,
    totalReceived,
    remainingAmount,
    installmentCount: schedule.length,
    averageInstallment: schedule.length > 0 ? roundMoney(totalPayable / schedule.length) : totalPayable,
    schedule,
  };
}

module.exports = {
  calculateLoanSchedule,
};
