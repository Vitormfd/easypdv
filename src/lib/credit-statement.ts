// src/lib/credit-statement.ts
/**
 * Crediário: faturas mensais do fiado, com vencimento, multa e juros.
 *
 * Regras:
 * - Tudo que o cliente compra no fiado num mês forma a fatura daquele mês, que
 *   vence no "dia de vencimento" do mês seguinte.
 * - Cada pagamento quita primeiro a fatura mais antiga: primeiro a multa e os
 *   juros dela, depois o valor das compras. Sobrando, passa para a próxima.
 *   Pagamento maior que a dívida vira crédito para as próximas compras.
 * - Multa: percentual cobrado uma vez sobre o que estava em aberto no dia do
 *   vencimento.
 * - Juros: percentual ao mês, proporcional aos dias de atraso, sobre o valor
 *   das compras ainda em aberto (sem juros sobre juros nem sobre multa).
 * - Multa e juros só valem para faturas que vencem a partir de `startDate`,
 *   para não cobrar retroativamente dívidas antigas quando a regra é ligada.
 *
 * Tudo é calculado a partir das compras e dos pagamentos, então o resultado é
 * o mesmo em qualquer computador que tenha os mesmos dados.
 */

export interface CreditRules {
  /** Dia do mês em que a fatura vence (1 a 28). */
  dueDay: number;
  /** Multa por atraso, em % (0 = sem multa). */
  lateFeePercent: number;
  /** Juros por atraso, em % ao mês (0 = sem juros). */
  monthlyInterestPercent: number;
  /** AAAA-MM-DD. Multa e juros só para faturas que vencem a partir desta data. */
  startDate?: string;
}

export interface CreditEntry {
  /** Data e hora (ISO). */
  date: string;
  amount: number;
}

export type StatementStatus = 'paid' | 'open' | 'overdue';

export interface CreditStatement {
  /** Mês das compras, AAAA-MM. */
  month: string;
  /** Vencimento, AAAA-MM-DD. */
  dueDate: string;
  /** Total comprado no fiado no mês. */
  charged: number;
  /** Multa aplicada. */
  lateFee: number;
  /** Juros acumulados até hoje (ou até a quitação). */
  interest: number;
  /** Total pago nesta fatura (compras + encargos). */
  paid: number;
  /** Valor das compras ainda em aberto. */
  principalOpen: number;
  /** Multa e juros ainda em aberto. */
  chargesOpen: number;
  /** principalOpen + chargesOpen. */
  open: number;
  status: StatementStatus;
  /** Dias de atraso (0 se não venceu ou já foi paga). */
  daysLate: number;
}

export interface CreditSummary {
  /** Da mais antiga para a mais recente. */
  statements: CreditStatement[];
  /** Multa + juros gerados desde o início (pagos ou não). */
  accruedCharges: number;
  principalOpen: number;
  chargesOpen: number;
  /** Total a pagar hoje. */
  totalDue: number;
  /** Pago a mais, que abate as próximas compras. */
  credit: number;
  /** Soma do que está em aberto nas faturas vencidas. */
  overdueAmount: number;
  /** Maior atraso entre as faturas vencidas. */
  maxDaysLate: number;
  /** Próxima fatura em aberto que ainda não venceu. */
  nextDue: { dueDate: string; amount: number } | null;
}

export const DEFAULT_CREDIT_RULES: CreditRules = {
  dueDay: 10,
  lateFeePercent: 0,
  monthlyInterestPercent: 0,
};

/** Limite da multa de mora em dívidas de consumo (Código de Defesa do Consumidor, art. 52). */
export const MAX_LATE_FEE_PERCENT = 2;

const EPS = 0.005;
const MS_PER_DAY = 86_400_000;

const round2 = (value: number) => Math.round(value * 100) / 100;
const pad = (n: number) => String(n).padStart(2, '0');

/** Número do dia (data local), para contar dias sem problema de fuso ou horário de verão. */
function dayNumber(date: Date): number {
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / MS_PER_DAY);
}

function dayNumberFromKey(key: string): number {
  const [y, m, d] = key.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / MS_PER_DAY);
}

function keyFromDayNumber(day: number): string {
  const date = new Date(day * MS_PER_DAY);
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

export function clampDueDay(day: number | undefined, fallback = DEFAULT_CREDIT_RULES.dueDay): number {
  const value = Math.round(Number(day));
  if (!Number.isFinite(value) || value < 1) return fallback;
  return Math.min(28, value);
}

/** Vencimento da fatura do mês `month` (AAAA-MM): dia `dueDay` do mês seguinte. */
export function statementDueDate(month: string, dueDay: number): string {
  const [y, m] = month.split('-').map(Number);
  const next = new Date(Date.UTC(y, m, 1)); // m já é o mês seguinte (base 0)
  const daysInMonth = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  const day = Math.min(clampDueDay(dueDay), daysInMonth);
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(day)}`;
}

function monthKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
}

interface WorkingStatement {
  month: string;
  dueDay: number;
  chargeable: boolean;
  charged: number;
  principalOpen: number;
  lateFee: number;
  interest: number;
  chargesPaid: number;
  paid: number;
  feeApplied: boolean;
  accruedTo: number;
}

export function buildCreditStatement(
  charges: CreditEntry[],
  payments: CreditEntry[],
  rules: CreditRules,
  today: Date = new Date(),
): CreditSummary {
  const dueDay = clampDueDay(rules.dueDay);
  const feeRate = Math.max(0, rules.lateFeePercent || 0) / 100;
  const dailyRate = Math.max(0, rules.monthlyInterestPercent || 0) / 100 / 30;
  const startDay = rules.startDate ? dayNumberFromKey(rules.startDate) : -Infinity;
  const todayNumber = dayNumber(today);

  type Event = { time: number; day: number; kind: 'charge' | 'payment'; amount: number; month: string };
  const events: Event[] = [];
  for (const entry of charges) {
    const date = new Date(entry.date);
    if (!Number.isFinite(date.getTime()) || !(entry.amount > EPS)) continue;
    events.push({ time: date.getTime(), day: dayNumber(date), kind: 'charge', amount: entry.amount, month: monthKey(date) });
  }
  for (const entry of payments) {
    const date = new Date(entry.date);
    if (!Number.isFinite(date.getTime()) || !(entry.amount > EPS)) continue;
    events.push({ time: date.getTime(), day: dayNumber(date), kind: 'payment', amount: entry.amount, month: monthKey(date) });
  }
  events.sort((a, b) => a.time - b.time || (a.kind === b.kind ? 0 : a.kind === 'charge' ? -1 : 1));

  const statements: WorkingStatement[] = [];
  const byMonth = new Map<string, WorkingStatement>();
  let credit = 0;

  const statementFor = (month: string) => {
    let statement = byMonth.get(month);
    if (!statement) {
      const due = dayNumberFromKey(statementDueDate(month, dueDay));
      statement = {
        month, dueDay: due, chargeable: due >= startDay,
        charged: 0, principalOpen: 0, lateFee: 0, interest: 0, chargesPaid: 0, paid: 0,
        feeApplied: false, accruedTo: due,
      };
      byMonth.set(month, statement);
      statements.push(statement);
      statements.sort((a, b) => a.month.localeCompare(b.month));
    }
    return statement;
  };

  /** Aplica multa e juros até o dia `day` (inclusive). */
  const accrue = (day: number) => {
    for (const s of statements) {
      if (!s.chargeable || day <= s.dueDay) continue;
      if (!s.feeApplied) {
        s.feeApplied = true;
        if (s.principalOpen > EPS) s.lateFee += s.principalOpen * feeRate;
      }
      if (day > s.accruedTo) {
        if (s.principalOpen > EPS) s.interest += s.principalOpen * dailyRate * (day - s.accruedTo);
        s.accruedTo = day;
      }
    }
  };

  for (const event of events) {
    accrue(event.day);
    if (event.kind === 'charge') {
      const s = statementFor(event.month);
      const fromCredit = Math.min(credit, event.amount);
      credit -= fromCredit;
      s.charged += event.amount;
      s.paid += fromCredit;
      s.principalOpen += event.amount - fromCredit;
      continue;
    }

    let remaining = event.amount;
    for (const s of statements) {
      if (remaining <= EPS) break;
      const chargesOpen = s.lateFee + s.interest - s.chargesPaid;
      if (chargesOpen > EPS) {
        const part = Math.min(remaining, chargesOpen);
        s.chargesPaid += part;
        s.paid += part;
        remaining -= part;
      }
      if (remaining > EPS && s.principalOpen > EPS) {
        const part = Math.min(remaining, s.principalOpen);
        s.principalOpen -= part;
        s.paid += part;
        remaining -= part;
      }
    }
    if (remaining > EPS) credit += remaining;
  }
  accrue(todayNumber);

  let accruedCharges = 0;
  let principalOpen = 0;
  let chargesOpen = 0;
  let overdueAmount = 0;
  let maxDaysLate = 0;
  let nextDue: CreditSummary['nextDue'] = null;

  const result: CreditStatement[] = statements.map(s => {
    const sPrincipal = s.principalOpen > EPS ? s.principalOpen : 0;
    const sChargesRaw = s.lateFee + s.interest - s.chargesPaid;
    const sCharges = sChargesRaw > EPS ? sChargesRaw : 0;
    const open = round2(sPrincipal + sCharges);
    const overdue = open > 0 && todayNumber > s.dueDay;
    const status: StatementStatus = open <= 0 ? 'paid' : overdue ? 'overdue' : 'open';
    const daysLate = overdue ? todayNumber - s.dueDay : 0;

    accruedCharges += s.lateFee + s.interest;
    principalOpen += sPrincipal;
    chargesOpen += sCharges;
    if (overdue) {
      overdueAmount += open;
      maxDaysLate = Math.max(maxDaysLate, daysLate);
    } else if (status === 'open' && !nextDue) {
      nextDue = { dueDate: keyFromDayNumber(s.dueDay), amount: open };
    }

    return {
      month: s.month,
      dueDate: keyFromDayNumber(s.dueDay),
      charged: round2(s.charged),
      lateFee: round2(s.lateFee),
      interest: round2(s.interest),
      paid: round2(s.paid),
      principalOpen: round2(sPrincipal),
      chargesOpen: round2(sCharges),
      open,
      status,
      daysLate,
    };
  });

  return {
    statements: result,
    accruedCharges: round2(accruedCharges),
    principalOpen: round2(principalOpen),
    chargesOpen: round2(chargesOpen),
    totalDue: round2(principalOpen + chargesOpen),
    credit: round2(credit),
    overdueAmount: round2(overdueAmount),
    maxDaysLate,
    nextDue,
  };
}

/** Faixas de atraso para o relatório de inadimplência. */
export const LATE_BUCKETS = [
  { key: '1-30', label: '1 a 30 dias', min: 1, max: 30 },
  { key: '31-60', label: '31 a 60 dias', min: 31, max: 60 },
  { key: '61-90', label: '61 a 90 dias', min: 61, max: 90 },
  { key: '90+', label: 'Mais de 90 dias', min: 91, max: Infinity },
] as const;

export function lateBucketKey(daysLate: number): (typeof LATE_BUCKETS)[number]['key'] | null {
  if (daysLate < 1) return null;
  return LATE_BUCKETS.find(b => daysLate >= b.min && daysLate <= b.max)?.key ?? null;
}

export function formatDueDate(dueDate: string): string {
  const [y, m, d] = dueDate.split('-');
  return `${d}/${m}/${y}`;
}

export function formatMonthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number);
  const label = new Date(y, m - 1, 1).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
  return label.charAt(0).toUpperCase() + label.slice(1);
}
