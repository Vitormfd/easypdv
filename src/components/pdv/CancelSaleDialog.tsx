import { useEffect, useRef, useState } from 'react';
import { X, Ban } from 'lucide-react';
import type { Sale } from '@/types/pdv';
import { cancelSale, getEffectiveSaleTotal } from '@/lib/store';
import { formatCurrency, formatDateTime } from '@/lib/format';
import { toast } from 'sonner';

const QUICK_REASONS = [
  'Erro do operador',
  'Cliente desistiu',
  'Venda duplicada',
  'Pagamento não aprovado',
  'Troca / devolução',
];

interface Props {
  sale: Sale;
  /** Recebimento de fiado (cancela o pagamento em vez da venda). */
  isDebtPayment?: boolean;
  onClose: () => void;
  onCancelled: () => void;
}

/** Cancela a venda com motivo obrigatório. A venda continua no histórico, marcada como cancelada. */
export default function CancelSaleDialog({ sale, isDebtPayment, onClose, onCancelled }: Props) {
  const [reason, setReason] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const trimmed = reason.trim();
  const canConfirm = trimmed.length >= 3;

  useEffect(() => { inputRef.current?.focus(); }, []);

  const confirm = () => {
    if (!canConfirm) return;
    if (!cancelSale(sale.id, trimmed)) {
      toast.error(isDebtPayment ? 'Não foi possível cancelar o recebimento.' : 'Não foi possível cancelar a venda.');
      return;
    }
    toast.success(isDebtPayment ? 'Recebimento cancelado.' : 'Venda cancelada. O estoque foi devolvido.');
    onCancelled();
    onClose();
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div
        className="bg-card rounded-2xl shadow-xl w-full max-w-md animate-fade-in-up"
        onClick={e => e.stopPropagation()}
        onKeyDown={e => { if (e.key === 'Escape') onClose(); }}
      >
        <div className="flex items-center justify-between p-4 border-b border-border">
          <h3 className="font-bold text-lg flex items-center gap-2">
            <Ban className="w-5 h-5 text-destructive" />
            {isDebtPayment ? 'Cancelar recebimento' : 'Cancelar venda'}
          </h3>
          <button onClick={onClose} className="w-8 h-8 rounded-lg flex items-center justify-center hover:bg-muted" aria-label="Fechar">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-4 space-y-4">
          <div className="rounded-xl bg-muted/50 px-3 py-2 text-sm flex items-center justify-between gap-3">
            <span className="text-muted-foreground">
              {formatDateTime(sale.createdAt)}
              {sale.customerName && <span className="text-foreground font-medium"> • {sale.customerName}</span>}
            </span>
            <span className="font-bold tabular-nums">{formatCurrency(getEffectiveSaleTotal(sale))}</span>
          </div>
          <p className="text-sm text-muted-foreground">
            {isDebtPayment
              ? 'O valor volta a ficar na dívida do cliente. O recebimento continua no histórico, marcado como cancelado.'
              : 'Os produtos voltam para o estoque. A venda continua no histórico, marcada como cancelada, com o motivo.'}
          </p>
          <div className="space-y-2">
            <label htmlFor="cancel-reason" className="text-sm font-medium block">Motivo *</label>
            <div className="flex flex-wrap gap-1.5">
              {QUICK_REASONS.map(option => (
                <button
                  key={option}
                  type="button"
                  onClick={() => setReason(option)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-all ${reason === option ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:text-foreground'}`}
                >
                  {option}
                </button>
              ))}
            </div>
            <textarea
              id="cancel-reason"
              ref={inputRef}
              className="input-pdv min-h-[72px] resize-none"
              placeholder="Explique o motivo do cancelamento"
              value={reason}
              maxLength={200}
              onChange={e => setReason(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); confirm(); } }}
            />
          </div>
          <div className="flex gap-2 justify-end">
            <button onClick={onClose} className="px-4 py-2 rounded-xl border border-border text-sm hover:bg-muted transition-colors">
              Voltar
            </button>
            <button
              onClick={confirm}
              disabled={!canConfirm}
              className="px-4 py-2 rounded-xl bg-destructive text-destructive-foreground text-sm font-semibold disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Confirmar cancelamento
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
