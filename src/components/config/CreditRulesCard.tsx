import { useState } from 'react';
import { toast } from 'sonner';
import { getCreditRules, setCreditRules } from '@/lib/store';
import { formatDueDate, MAX_LATE_FEE_PERCENT } from '@/lib/credit-statement';

function todayKey() {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Configuração do crediário: dia de vencimento padrão, multa e juros. */
export function CreditRulesCard() {
  const initial = getCreditRules();
  const [dueDay, setDueDay] = useState(String(initial.dueDay));
  const [lateFee, setLateFee] = useState(String(initial.lateFeePercent));
  const [interest, setInterest] = useState(String(initial.monthlyInterestPercent));
  const [startDate, setStartDate] = useState(initial.startDate ?? '');

  const feeValue = parseFloat(lateFee.replace(',', '.')) || 0;
  const interestValue = parseFloat(interest.replace(',', '.')) || 0;
  const chargesOn = feeValue > 0 || interestValue > 0;

  const handleSave = () => {
    const day = parseInt(dueDay, 10);
    if (!Number.isFinite(day) || day < 1 || day > 28) {
      toast.error('O dia de vencimento precisa ser de 1 a 28');
      return;
    }
    if (feeValue < 0 || feeValue > MAX_LATE_FEE_PERCENT) {
      toast.error(`A multa pode ser de no máximo ${MAX_LATE_FEE_PERCENT}% (Código de Defesa do Consumidor)`);
      return;
    }
    if (interestValue < 0 || interestValue > 100) {
      toast.error('Informe os juros em % ao mês');
      return;
    }
    // Ao ligar multa ou juros, eles valem a partir de hoje: dívidas antigas não
    // são cobradas retroativamente, a não ser que a data seja mudada.
    const start = chargesOn ? (startDate || todayKey()) : startDate;
    setCreditRules({
      dueDay: day,
      lateFeePercent: feeValue,
      monthlyInterestPercent: interestValue,
      ...(start ? { startDate: start } : {}),
    });
    setStartDate(start);
    toast.success('Regras do crediário salvas');
  };

  return (
    <div className="card-pdv p-5 space-y-4">
      <div>
        <p className="font-semibold">📅 Crediário (fiado com vencimento)</p>
        <p className="text-sm text-muted-foreground">
          As compras de cada mês formam uma fatura que vence no dia escolhido do mês seguinte.
          Cada cliente pode ter um dia próprio no cadastro.
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <label htmlFor="credit-due-day" className="text-sm font-medium mb-1 block">Dia de vencimento padrão</label>
          <input id="credit-due-day" type="number" min={1} max={28} step={1} className="input-pdv"
            value={dueDay} onChange={e => setDueDay(e.target.value)} />
        </div>
        <div>
          <label htmlFor="credit-late-fee" className="text-sm font-medium mb-1 block">Multa por atraso (%)</label>
          <input id="credit-late-fee" type="number" min={0} max={MAX_LATE_FEE_PERCENT} step={0.1} className="input-pdv"
            value={lateFee} onChange={e => setLateFee(e.target.value)} />
          <p className="text-xs text-muted-foreground mt-1">Cobrada uma vez. Máximo {MAX_LATE_FEE_PERCENT}% (Código de Defesa do Consumidor).</p>
        </div>
        <div>
          <label htmlFor="credit-interest" className="text-sm font-medium mb-1 block">Juros por atraso (% ao mês)</label>
          <input id="credit-interest" type="number" min={0} step={0.1} className="input-pdv"
            value={interest} onChange={e => setInterest(e.target.value)} />
          <p className="text-xs text-muted-foreground mt-1">Proporcional aos dias de atraso. O usual é 1% ao mês.</p>
        </div>
      </div>

      {chargesOn && (
        <div>
          <label htmlFor="credit-start" className="text-sm font-medium mb-1 block">Cobrar multa e juros das faturas que vencem a partir de</label>
          <input id="credit-start" type="date" className="input-pdv sm:!w-56"
            value={startDate || todayKey()} onChange={e => setStartDate(e.target.value)} />
          <p className="text-xs text-muted-foreground mt-1">
            Faturas que venceram antes {startDate ? `de ${formatDueDate(startDate)}` : 'de hoje'} continuam aparecendo como vencidas, mas sem multa e juros.
          </p>
        </div>
      )}

      <p className="text-xs text-muted-foreground">
        Cada pagamento quita primeiro a fatura mais antiga (multa e juros dela, depois as compras).
        Mudar as taxas recalcula os encargos que ainda não foram pagos.
      </p>

      <div className="flex justify-end">
        <button onClick={handleSave} className="btn-pdv-primary !py-2 !px-5">Salvar crediário</button>
      </div>
    </div>
  );
}
