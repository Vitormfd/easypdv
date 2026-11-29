import { useState } from 'react';
import { X } from 'lucide-react';
import type { Product } from '@/types/pdv';
import { registerStockMovement, type StockMovementKind } from '@/lib/store';
import { unitLabels } from '@/lib/format';
import { toast } from 'sonner';

const KINDS: { key: StockMovementKind; label: string; hint: string }[] = [
  { key: 'entrada', label: 'Entrada', hint: 'Mercadoria que chegou (compra, reposição).' },
  { key: 'saida', label: 'Saída', hint: 'Perda, quebra, vencimento, consumo próprio.' },
  { key: 'inventario', label: 'Inventário', hint: 'Contagem física: o estoque passa a ser o valor contado.' },
];

const SAIDA_REASONS = ['Perda', 'Quebra', 'Vencido', 'Consumo próprio', 'Devolução ao fornecedor'];

interface Props {
  product: Product;
  onClose: () => void;
  onDone: () => void;
}

/** Entrada, saída ou inventário de um produto. Toda alteração fica registrada no histórico. */
export default function StockMovementDialog({ product, onClose, onDone }: Props) {
  const [kind, setKind] = useState<StockMovementKind>('entrada');
  const [quantity, setQuantity] = useState<number>(kind === 'inventario' ? product.stock : 0);
  const [reason, setReason] = useState('');

  const needsReason = kind !== 'entrada';
  const step = product.unit === 'un' ? 1 : 0.001;
  const valid = kind === 'inventario' ? quantity >= 0 : quantity > 0;
  const canConfirm = valid && (!needsReason || reason.trim().length >= 3);

  const preview = kind === 'entrada'
    ? product.stock + quantity
    : kind === 'saida'
      ? product.stock - quantity
      : quantity;

  const changeKind = (next: StockMovementKind) => {
    setKind(next);
    setQuantity(next === 'inventario' ? product.stock : 0);
    setReason(next === 'inventario' ? 'Contagem de estoque' : '');
  };

  const confirm = () => {
    if (!canConfirm) return;
    const movement = registerStockMovement({
      productId: product.id,
      kind,
      quantity,
      reason: reason.trim() || undefined,
    });
    if (!movement) {
      toast.error('Não foi possível registrar a movimentação.');
      return;
    }
    const unit = unitLabels[product.unit];
    toast.success(
      kind === 'entrada' ? `${quantity} ${unit} adicionado(s)`
        : kind === 'saida' ? `${quantity} ${unit} retirado(s)`
          : `Estoque ajustado para ${quantity} ${unit}`
    );
    onDone();
    onClose();
  };

  return (
    <div className="fixed inset-0 bg-foreground/30 z-50 flex items-center justify-center p-4 animate-fade-in" onClick={onClose}>
      <div className="card-pdv p-6 w-full max-w-sm space-y-4 animate-fade-in-up" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-bold">Movimentar estoque</h3>
          <button onClick={onClose} className="w-8 h-8 rounded-lg flex items-center justify-center hover:bg-muted" aria-label="Fechar">
            <X className="w-4 h-4" />
          </button>
        </div>
        <p className="text-sm text-muted-foreground">
          {product.name} — Atual: <span className={`font-semibold ${product.stock < 0 ? 'text-destructive' : 'text-foreground'}`}>{product.stock} {product.unit}</span>
        </p>

        <div className="grid grid-cols-3 gap-1 p-1 bg-muted rounded-xl" role="tablist">
          {KINDS.map(option => (
            <button
              key={option.key}
              role="tab"
              aria-selected={kind === option.key}
              onClick={() => changeKind(option.key)}
              className={`py-1.5 rounded-lg text-sm font-medium transition-all ${kind === option.key ? 'bg-card shadow-sm text-foreground' : 'text-muted-foreground'}`}
            >
              {option.label}
            </button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">{KINDS.find(k => k.key === kind)?.hint}</p>

        <div>
          <label htmlFor="movement-qty" className="text-sm font-medium mb-1 block">
            {kind === 'inventario' ? 'Quantidade contada' : kind === 'saida' ? 'Quantidade a retirar' : 'Quantidade a adicionar'}
          </label>
          <input
            id="movement-qty"
            className="input-pdv"
            type="number"
            step={step}
            min="0"
            value={Number.isFinite(quantity) && (quantity !== 0 || kind === 'inventario') ? quantity : ''}
            onChange={e => setQuantity(parseFloat(e.target.value) || 0)}
            onKeyDown={e => { if (e.key === 'Enter') confirm(); }}
            autoFocus
          />
        </div>

        {needsReason && (
          <div className="space-y-2">
            <label htmlFor="movement-reason" className="text-sm font-medium block">Motivo *</label>
            {kind === 'saida' && (
              <div className="flex flex-wrap gap-1.5">
                {SAIDA_REASONS.map(option => (
                  <button
                    key={option}
                    type="button"
                    onClick={() => setReason(option)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-medium ${reason === option ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:text-foreground'}`}
                  >
                    {option}
                  </button>
                ))}
              </div>
            )}
            <input
              id="movement-reason"
              className="input-pdv"
              value={reason}
              maxLength={120}
              onChange={e => setReason(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') confirm(); }}
              placeholder="Ex.: produto vencido"
            />
          </div>
        )}

        <p className="text-sm">
          Estoque depois: <span className={`font-bold tabular-nums ${preview < 0 ? 'text-destructive' : ''}`}>{+preview.toFixed(3)} {product.unit}</span>
        </p>

        <button onClick={confirm} disabled={!canConfirm} className="btn-pdv-primary w-full disabled:opacity-50">
          Confirmar
        </button>
      </div>
    </div>
  );
}
