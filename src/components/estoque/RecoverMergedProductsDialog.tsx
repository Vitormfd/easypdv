import { useEffect, useMemo, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Checkbox } from '@/components/ui/checkbox';
import { findMergedProducts, recoverMergedProducts, type MergedProductCandidate } from '@/lib/store';
import { formatCurrency } from '@/lib/format';
import { toast } from 'sonner';

interface Props {
  open: boolean;
  onClose: () => void;
}

const formatDay = (iso: string) => (iso ? new Date(iso).toLocaleDateString('pt-BR') : '');

export default function RecoverMergedProductsDialog({ open, onClose }: Props) {
  const [candidates, setCandidates] = useState<MergedProductCandidate[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');

  useEffect(() => {
    if (!open) return;
    const list = findMergedProducts();
    setCandidates(list);
    // Nome parecido com o do produto atual pode ser o mesmo produto renomeado: começa desmarcado.
    setSelected(new Set(list.filter(c => !c.similar).map(c => c.key)));
    setSearch('');
  }, [open]);

  const visible = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return candidates;
    return candidates.filter(c => c.name.toLowerCase().includes(term) || c.mergedIntoName.toLowerCase().includes(term));
  }, [candidates, search]);

  const toggle = (key: string, checked: boolean) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const setAllVisible = (checked: boolean) => {
    setSelected(prev => {
      const next = new Set(prev);
      for (const c of visible) {
        if (checked) next.add(c.key);
        else next.delete(c.key);
      }
      return next;
    });
  };

  const handleRecover = () => {
    if (selected.size === 0) return;
    const ok = window.confirm(
      `Recriar ${selected.size} produto(s)? Eles voltam com código novo, estoque zero e o último preço de venda. `
      + 'Depois confira o estoque e o custo de cada um.'
    );
    if (!ok) return;
    const count = recoverMergedProducts([...selected]);
    toast.success(`${count} produto(s) recriado(s). Confira estoque e custo no Estoque.`);
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={value => { if (!value) onClose(); }}>
      <DialogContent className="max-w-2xl max-h-[90vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>Recuperar produtos juntados por engano</DialogTitle>
          <DialogDescription>
            No envio dos registros antigos, alguns produtos que tinham o mesmo código de outro foram juntados a ele e
            saíram da lista. Eles ainda aparecem nas vendas. Os marcados voltam com código novo, estoque zero e o último
            preço de venda, e as vendas deste computador voltam a apontar para eles.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col sm:flex-row gap-2 sm:items-center">
          <input
            className="input-pdv flex-1"
            placeholder="Buscar produto..."
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
          <div className="flex gap-2 text-xs">
            <button onClick={() => setAllVisible(true)} className="px-3 py-2 rounded-lg border border-border hover:bg-muted">Marcar todos</button>
            <button onClick={() => setAllVisible(false)} className="px-3 py-2 rounded-lg border border-border hover:bg-muted">Desmarcar todos</button>
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto rounded-lg border border-border divide-y divide-border">
          {visible.length === 0 && (
            <p className="p-4 text-sm text-muted-foreground text-center">Nenhum produto encontrado.</p>
          )}
          {visible.map(c => (
            <label key={c.key} className="flex items-start gap-3 p-3 cursor-pointer hover:bg-muted/50">
              <Checkbox
                className="mt-0.5"
                checked={selected.has(c.key)}
                onCheckedChange={value => toggle(c.key, value === true)}
              />
              <div className="flex-1 min-w-0">
                <div className="flex items-baseline justify-between gap-2">
                  <p className="font-medium truncate">{c.name}</p>
                  <p className="text-sm font-semibold whitespace-nowrap">
                    {formatCurrency(c.price)}{c.unit === 'kg' ? '/kg' : ''}
                  </p>
                </div>
                <p className="text-xs text-muted-foreground">
                  Estava junto com “{c.mergedIntoName}” (cód. {c.mergedIntoCode}) · {c.sales} venda(s) · última em {formatDay(c.lastSaleAt)}
                </p>
                {c.similar && (
                  <p className="text-xs text-warning">Nome parecido: pode ser o mesmo produto com outro nome.</p>
                )}
              </div>
            </label>
          ))}
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          <button onClick={onClose} className="px-4 py-2 rounded-lg border border-border text-sm font-medium hover:bg-muted">
            Agora não
          </button>
          <button onClick={handleRecover} disabled={selected.size === 0} className="btn-pdv-primary !py-2 !text-sm disabled:opacity-50">
            Recriar {selected.size} produto(s)
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
