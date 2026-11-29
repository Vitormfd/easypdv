import { useEffect, useState } from 'react';
import { X, Loader2 } from 'lucide-react';
import type { Product, StockMovement, StockMovementOrigin } from '@/types/pdv';
import { getPendingStockMovements } from '@/lib/store';
import { fetchStockMovements } from '@/lib/supabase/services/remote-ops';
import { describeError } from '@/lib/outbox';

const ORIGIN_LABELS: Record<StockMovementOrigin, string> = {
  inicial: 'Estoque inicial',
  entrada: 'Entrada',
  saida: 'Saída',
  inventario: 'Inventário',
  venda: 'Venda',
  cancelamento: 'Venda cancelada',
  edicao_venda: 'Edição de venda',
};

interface Props {
  product: Product;
  onClose: () => void;
}

/** Histórico de movimentações do produto (kardex). */
export default function StockHistoryDialog({ product, onClose }: Props) {
  const [movements, setMovements] = useState<StockMovement[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = getPendingStockMovements(product.id);

  useEffect(() => {
    let active = true;
    fetchStockMovements(product.id)
      .then(list => { if (active) setMovements(list); })
      .catch(err => { if (active) { setError(describeError(err)); setMovements([]); } });
    return () => { active = false; };
  }, [product.id]);

  const formatQty = (m: StockMovement) => {
    if (m.mode === 'set') return `= ${m.quantity}`;
    return `${m.quantity > 0 ? '+' : ''}${+m.quantity.toFixed(3)}`;
  };

  return (
    <div className="fixed inset-0 bg-foreground/30 z-50 flex items-center justify-center p-4 animate-fade-in" onClick={onClose}>
      <div className="card-pdv w-full max-w-lg max-h-[85vh] flex flex-col animate-fade-in-up" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between p-4 border-b border-border">
          <div>
            <h3 className="text-lg font-bold">Histórico do estoque</h3>
            <p className="text-sm text-muted-foreground">{product.name} — Atual: {product.stock} {product.unit}</p>
          </div>
          <button onClick={onClose} className="w-8 h-8 rounded-lg flex items-center justify-center hover:bg-muted" aria-label="Fechar">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="overflow-y-auto">
          {pending.length > 0 && (
            <div className="px-4 py-2 text-xs bg-warning/10 text-warning font-medium">
              {pending.length} movimentação(ões) ainda não enviada(s) ao servidor
            </div>
          )}
          {movements === null ? (
            <div className="py-10 flex justify-center text-muted-foreground"><Loader2 className="w-5 h-5 animate-spin" /></div>
          ) : (
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-muted/80">
                <tr>
                  <th className="text-left px-4 py-2 text-xs font-semibold text-muted-foreground">Data</th>
                  <th className="text-left px-2 py-2 text-xs font-semibold text-muted-foreground">Tipo</th>
                  <th className="text-right px-2 py-2 text-xs font-semibold text-muted-foreground">Qtd.</th>
                  <th className="text-right px-4 py-2 text-xs font-semibold text-muted-foreground">Saldo</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {[...pending.slice().reverse(), ...movements].map(m => {
                  const isPending = pending.includes(m);
                  return (
                    <tr key={m.id} className={isPending ? 'bg-warning/5' : ''}>
                      <td className="px-4 py-2 tabular-nums text-muted-foreground whitespace-nowrap">
                        {new Date(m.createdAt).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' })}
                      </td>
                      <td className="px-2 py-2">
                        <span className="font-medium">{ORIGIN_LABELS[m.origin] ?? m.origin}</span>
                        {m.reason && <span className="block text-xs text-muted-foreground">{m.reason}</span>}
                        {isPending && <span className="block text-[10px] text-warning font-semibold">Não enviada</span>}
                      </td>
                      <td className={`px-2 py-2 text-right tabular-nums font-semibold ${m.mode === 'delta' && m.quantity < 0 ? 'text-destructive' : 'text-success'}`}>
                        {formatQty(m)}
                      </td>
                      <td className="px-4 py-2 text-right tabular-nums">
                        {m.balanceAfter != null ? +m.balanceAfter.toFixed(3) : '—'}
                      </td>
                    </tr>
                  );
                })}
                {movements.length === 0 && pending.length === 0 && (
                  <tr>
                    <td colSpan={4} className="px-4 py-8 text-center text-muted-foreground">
                      {error ? `Não foi possível carregar: ${error}` : 'Nenhuma movimentação registrada ainda.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
