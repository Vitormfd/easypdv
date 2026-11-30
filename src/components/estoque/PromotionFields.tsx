import type { ProductUnit, PromotionType } from '@/types/pdv';
import { formatCurrency } from '@/lib/format';
import { describePromotion, lowestUnitPrice, PROMOTION_TYPE_LABELS, validatePromotion } from '@/lib/promotions';
import { formToPromotion, type PromotionForm } from './promotion-form';

interface Props {
  value: PromotionForm;
  onChange: (value: PromotionForm) => void;
  regularPrice: number;
  cost: number;
  unit: ProductUnit;
}

/** Campos da promoção no cadastro do produto. */
export function PromotionFields({ value, onChange, regularPrice, cost, unit }: Props) {
  const set = (patch: Partial<PromotionForm>) => onChange({ ...value, ...patch });
  const promotion = formToPromotion(value);
  const error = promotion ? validatePromotion(promotion, regularPrice, unit) : null;
  const lowest = promotion && !error ? lowestUnitPrice(promotion, regularPrice) : null;
  const belowCost = lowest !== null && cost > 0 && lowest < cost;

  const types: Array<['' | PromotionType, string]> = [
    ['', 'Sem promoção'],
    ['price', PROMOTION_TYPE_LABELS.price],
    ['wholesale', PROMOTION_TYPE_LABELS.wholesale],
    ...(unit === 'un' ? [['buy_pay', PROMOTION_TYPE_LABELS.buy_pay] as ['buy_pay', string]] : []),
  ];

  return (
    <div className="border-t border-border pt-3 space-y-3">
      <h4 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">🏷️ Promoção</h4>
      <div className="flex flex-wrap gap-2">
        {types.map(([key, label]) => (
          <button key={key || 'none'} type="button" onClick={() => set({ type: key })}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${value.type === key ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:text-foreground'}`}>
            {label}
          </button>
        ))}
      </div>

      {value.type === 'price' && (
        <div>
          <label htmlFor="promo-price" className="text-sm font-medium mb-1 block">Preço promocional (R${unit === 'kg' ? '/kg' : ''})</label>
          <input id="promo-price" className="input-pdv" type="number" step="0.01" min="0" value={value.price} onChange={e => set({ price: e.target.value })} />
        </div>
      )}

      {value.type === 'wholesale' && (
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="promo-min" className="text-sm font-medium mb-1 block">A partir de ({unit})</label>
            <input id="promo-min" className="input-pdv" type="number" step={unit === 'un' ? 1 : 0.1} min="0" value={value.minQuantity} onChange={e => set({ minQuantity: e.target.value })} />
          </div>
          <div>
            <label htmlFor="promo-wholesale-price" className="text-sm font-medium mb-1 block">Preço de cada (R$)</label>
            <input id="promo-wholesale-price" className="input-pdv" type="number" step="0.01" min="0" value={value.price} onChange={e => set({ price: e.target.value })} />
          </div>
        </div>
      )}

      {value.type === 'buy_pay' && (
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="promo-buy" className="text-sm font-medium mb-1 block">Leve</label>
            <input id="promo-buy" className="input-pdv" type="number" step="1" min="2" value={value.buyQuantity} onChange={e => set({ buyQuantity: e.target.value })} />
          </div>
          <div>
            <label htmlFor="promo-pay" className="text-sm font-medium mb-1 block">Pague</label>
            <input id="promo-pay" className="input-pdv" type="number" step="1" min="1" value={value.payQuantity} onChange={e => set({ payQuantity: e.target.value })} />
          </div>
        </div>
      )}

      {value.type && (
        <>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="promo-start" className="text-sm font-medium mb-1 block">Começa em</label>
              <input id="promo-start" className="input-pdv" type="date" value={value.startsOn} onChange={e => set({ startsOn: e.target.value })} />
            </div>
            <div>
              <label htmlFor="promo-end" className="text-sm font-medium mb-1 block">Termina em</label>
              <input id="promo-end" className="input-pdv" type="date" value={value.endsOn} onChange={e => set({ endsOn: e.target.value })} />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">Sem datas, a promoção vale até ser retirada. Depois da data de fim, o preço volta ao normal sozinho.</p>
          {error ? (
            <p className="text-xs font-medium text-destructive">{error}</p>
          ) : promotion ? (
            <p className="text-xs font-medium text-success">{describePromotion(promotion, unit)}</p>
          ) : null}
          {belowCost && lowest !== null && (
            <p className="text-xs font-medium text-warning">
              Atenção: com a promoção, cada {unit} sai por {formatCurrency(lowest)}, abaixo do custo ({formatCurrency(cost)}).
            </p>
          )}
        </>
      )}
    </div>
  );
}
