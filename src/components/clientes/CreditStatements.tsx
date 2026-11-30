import { CalendarClock } from 'lucide-react';
import type { CreditStatement, CreditSummary } from '@/lib/credit-statement';
import { formatDueDate, formatMonthLabel, LATE_BUCKETS, lateBucketKey } from '@/lib/credit-statement';
import { formatCurrency } from '@/lib/format';

const statusLabel = (s: CreditStatement) => {
  if (s.status === 'paid') return { text: 'Paga', cls: 'bg-success/10 text-success' };
  if (s.status === 'overdue') return { text: `Vencida há ${s.daysLate} ${s.daysLate === 1 ? 'dia' : 'dias'}`, cls: 'bg-destructive/10 text-destructive' };
  return { text: 'A vencer', cls: 'bg-warning/10 text-warning' };
};

/** Faturas do crediário de um cliente: em aberto primeiro, depois as últimas pagas. */
export function CreditStatements({ credit, mask }: { credit: CreditSummary; mask: (value: string) => string }) {
  const open = credit.statements.filter(s => s.status !== 'paid');
  const paid = credit.statements.filter(s => s.status === 'paid').slice(-3).reverse();
  const list = [...open, ...paid];

  return (
    <div>
      <h4 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-2 flex items-center gap-1.5">
        <CalendarClock className="w-4 h-4" /> Faturas
      </h4>
      {list.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nenhuma compra fiado</p>
      ) : (
        <div className="space-y-1.5 max-h-56 overflow-y-auto">
          {list.map(s => {
            const status = statusLabel(s);
            const charges = s.lateFee + s.interest;
            return (
              <div key={s.month} className="p-2.5 rounded-lg bg-muted/30 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">{formatMonthLabel(s.month)}</span>
                  <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${status.cls}`}>{status.text}</span>
                </div>
                <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground mt-1">
                  <span>Vence {formatDueDate(s.dueDate)} • Compras {mask(formatCurrency(s.charged))}</span>
                  {s.status !== 'paid' && (
                    <span className="font-bold text-foreground tabular-nums">Em aberto {mask(formatCurrency(s.open))}</span>
                  )}
                </div>
                {charges > 0 && (
                  <p className="text-xs text-destructive mt-0.5">
                    Multa {mask(formatCurrency(s.lateFee))} + juros {mask(formatCurrency(s.interest))}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Inadimplência por faixa de atraso: cada fatura vencida entra na faixa do seu atraso. */
export function OverdueBuckets({ customers, mask }: { customers: Array<{ id: string; credit: CreditSummary }>; mask: (value: string) => string }) {
  const buckets = LATE_BUCKETS.map(b => {
    const ids = new Set<string>();
    let total = 0;
    for (const c of customers) {
      for (const s of c.credit.statements) {
        if (s.status !== 'overdue' || lateBucketKey(s.daysLate) !== b.key) continue;
        total += s.open;
        ids.add(c.id);
      }
    }
    return { ...b, count: ids.size, total };
  });
  return (
    <div className="card-pdv p-4 border-destructive/30 space-y-3">
      <h3 className="text-sm font-bold text-destructive uppercase tracking-wide flex items-center gap-2">
        <CalendarClock className="w-5 h-5" /> Inadimplência por atraso
      </h3>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        {buckets.map(b => (
          <div key={b.key} className="p-3 rounded-lg bg-destructive/5 text-center">
            <p className="text-xs text-muted-foreground">{b.label}</p>
            <p className="text-lg font-extrabold tabular-nums text-destructive">{mask(formatCurrency(b.total))}</p>
            <p className="text-xs text-muted-foreground">{b.count} {b.count === 1 ? 'cliente' : 'clientes'}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
