import { useState, useEffect, useMemo } from 'react';
import { Plus, Search, AlertTriangle, Edit2, Trash2, PackagePlus, X, Upload, Download, ToggleLeft, ToggleRight, History } from 'lucide-react';
import type { Product, ProductUnit } from '@/types/pdv';
import ImportProducts from '@/components/ImportProducts';
import { getProducts, saveProduct, updateProduct, deleteProduct, findProductConflict, findMergedProducts } from '@/lib/store';
import RecoverMergedProductsDialog from '@/components/estoque/RecoverMergedProductsDialog';
import StockMovementDialog from '@/components/StockMovementDialog';
import StockHistoryDialog from '@/components/StockHistoryDialog';
import { formatCurrency, unitLabels } from '@/lib/format';
import { exportProductsToExcel } from '@/lib/exportExcel';
import { toast } from 'sonner';
import { PromotionFields } from '@/components/estoque/PromotionFields';
import { emptyPromotionForm, formToPromotion, promotionToForm } from '@/components/estoque/promotion-form';
import { describePromotion, describePromotionPeriod, isPromotionActive, isPromotionExpired, isPromotionScheduled, validatePromotion } from '@/lib/promotions';

const emptyForm = { name: '', code: '', barcode: '', price: 0, cost: 0, stock: 0, unit: 'un' as ProductUnit, minStock: 5, expiryDate: '' };

export default function EstoquePage() {
  const [products, setProducts] = useState<Product[]>([]);
  const [search, setSearch] = useState('');
  const [stockFilter, setStockFilter] = useState<'all' | 'low' | 'ok' | 'promo'>('all');
  const [unitFilter, setUnitFilter] = useState<string>('all');
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [promoForm, setPromoForm] = useState(emptyPromotionForm);
  const [movementProduct, setMovementProduct] = useState<Product | null>(null);
  const [historyProduct, setHistoryProduct] = useState<Product | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [showRecover, setShowRecover] = useState(false);
  // Produtos juntados por engano no envio dos registros antigos (ver findMergedProducts).
  const [mergedCount, setMergedCount] = useState(0);
  useEffect(() => { setMergedCount(findMergedProducts().length); }, [products]);

  const reload = () => setProducts(getProducts());
  useEffect(() => { reload(); }, []);
  useEffect(() => {
    const handleDataUpdated = (event: Event) => {
      const customEvent = event as CustomEvent<{ key?: string }>;
      if (customEvent.detail?.key === 'pdv_products') {
        reload();
      }
    };

    window.addEventListener('pdv:data-updated', handleDataUpdated as EventListener);
    return () => window.removeEventListener('pdv:data-updated', handleDataUpdated as EventListener);
  }, []);

  const [visibleCount, setVisibleCount] = useState(50);

  const filtered = useMemo(() => products.filter(p => {
    const isActive = p.isActive !== false;
    const matchSearch = !search.trim() || p.name.toLowerCase().includes(search.toLowerCase()) ||
      p.code.toLowerCase().includes(search.toLowerCase()) ||
      (p.barcode && p.barcode.includes(search));
    const matchStock = stockFilter === 'all'
      || (stockFilter === 'promo' ? !!p.promotion && !isPromotionExpired(p.promotion)
        : stockFilter === 'low' ? isActive && p.stock <= p.minStock : isActive && p.stock > p.minStock);
    const matchUnit = unitFilter === 'all' || p.unit === unitFilter;
    return matchSearch && matchStock && matchUnit;
  }), [products, search, stockFilter, unitFilter]);

  const visibleProducts = filtered.slice(0, visibleCount);

  const handleSave = () => {
    if (!form.name || !form.code) { toast.error('Preencha nome e código'); return; }
    const conflict = findProductConflict({ code: form.code, barcode: form.barcode }, editingId ?? undefined);
    if (conflict) { toast.error(conflict); return; }
    const promotion = formToPromotion(promoForm);
    if (promotion) {
      const promoError = validatePromotion(promotion, form.price, form.unit);
      if (promoError) { toast.error(promoError); return; }
    }
    const data: any = { ...form, promotion };
    if (!data.barcode) delete data.barcode;
    if (!data.expiryDate) delete data.expiryDate;
    // Na edição, "sem promoção" precisa ir para o servidor para apagar a antiga.
    if (!promotion && !editingId) delete data.promotion;
    if (editingId) {
      // O estoque só muda por movimentação (entrada, saída ou inventário).
      delete data.stock;
      updateProduct(editingId, data);
      toast.success('Produto atualizado');
    } else {
      saveProduct(data);
      toast.success('Produto cadastrado');
    }
    setForm(emptyForm);
    setPromoForm(emptyPromotionForm);
    setShowForm(false);
    setEditingId(null);
    reload();
  };

  const handleEdit = (p: Product) => {
    setForm({
      name: p.name, code: p.code, barcode: p.barcode || '', price: p.price, cost: p.cost,
      stock: p.stock, unit: p.unit, minStock: p.minStock, expiryDate: p.expiryDate || ''
    });
    setPromoForm(promotionToForm(p.promotion));
    setEditingId(p.id);
    setShowForm(true);
  };

  const handleDelete = (id: string) => {
    if (confirm('Remover este produto?')) {
      deleteProduct(id);
      toast.success('Produto removido');
      reload();
    }
  };

  const handleToggleProductStatus = (p: Product) => {
    const nextIsActive = !(p.isActive !== false);
    updateProduct(p.id, { isActive: nextIsActive, status: nextIsActive ? 'active' : 'inactive' });
    toast.success(nextIsActive ? 'Produto reativado' : 'Produto inativado');
    reload();
  };

  const lowStockCount = products.filter(p => p.isActive !== false && p.stock <= p.minStock).length;
  const negativeStockCount = products.filter(p => p.isActive !== false && p.stock < 0).length;

  return (
    <div className="space-y-4 animate-fade-in">
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold">Estoque</h2>
          <p className="text-sm text-muted-foreground">{products.length} produtos cadastrados</p>
        </div>
        <div className="flex gap-2">
          <button onClick={() => exportProductsToExcel(products)} className="btn-pdv-primary !bg-success !text-base !py-3" title="Exportar Excel">
            <Download className="w-5 h-5" /> Exportar
          </button>
          <button onClick={() => setShowImport(true)} className="btn-pdv-primary !bg-accent !text-base !py-3">
            <Upload className="w-5 h-5" /> Importar
          </button>
          <button onClick={() => { setForm(emptyForm); setPromoForm(emptyPromotionForm); setEditingId(null); setShowForm(true); }} className="btn-pdv-primary !text-base !py-3">
            <Plus className="w-5 h-5" /> Novo Produto
          </button>
        </div>
      </div>

      {mergedCount > 0 && (
        <div className="flex flex-col sm:flex-row sm:items-center gap-3 bg-warning/10 rounded-xl px-4 py-3 border border-warning/20">
          <AlertTriangle className="w-5 h-5 flex-shrink-0 text-warning" />
          <span className="text-sm font-medium flex-1">
            {mergedCount} produto(s) vendidos aqui não estão mais na lista: foram juntados a outro produto de mesmo código.
          </span>
          <button onClick={() => setShowRecover(true)} className="btn-pdv-primary !py-2 !text-sm whitespace-nowrap">
            Revisar e recuperar
          </button>
        </div>
      )}
      <RecoverMergedProductsDialog open={showRecover} onClose={() => setShowRecover(false)} />

      {negativeStockCount > 0 && (
        <div className="flex items-center gap-3 bg-destructive/10 text-destructive rounded-xl px-4 py-3 border border-destructive/20">
          <AlertTriangle className="w-5 h-5 flex-shrink-0" />
          <span className="text-sm font-medium">
            {negativeStockCount} produto(s) com estoque negativo: foi vendido mais do que o registrado. Confira com uma entrada ou inventário.
          </span>
        </div>
      )}

      {lowStockCount > 0 && (
        <div className="flex items-center gap-3 bg-warning/10 text-warning rounded-xl px-4 py-3 border border-warning/20">
          <AlertTriangle className="w-5 h-5 flex-shrink-0" />
          <span className="text-sm font-medium">{lowStockCount} produto(s) com estoque baixo</span>
        </div>
      )}

      {/* Search & Filters */}
      <div className="space-y-3">
        <div className="relative">
          <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-5 text-muted-foreground" />
          <input type="text" placeholder="Buscar produto ou código de barras..." className="input-pdv pl-12" value={search} onChange={e => setSearch(e.target.value)} />
        </div>
        <div className="flex flex-wrap gap-2">
          {([['all', 'Todos'], ['low', '⚠ Estoque Baixo'], ['ok', '✓ Estoque OK'], ['promo', '🏷️ Em promoção']] as const).map(([key, label]) => (
            <button key={key} onClick={() => setStockFilter(key)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${stockFilter === key ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:text-foreground'}`}>
              {label}
            </button>
          ))}
          <span className="text-muted-foreground">|</span>
          {([['all', 'Todos'], ['un', 'Unidade'], ['kg', 'Kg'], ['lt', 'Litro']] as const).map(([key, label]) => (
            <button key={key} onClick={() => setUnitFilter(key)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${unitFilter === key ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:text-foreground'}`}>
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Product list */}
      <div className="card-pdv overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead>
              <tr className="bg-muted/50">
                <th className="px-4 py-3 text-xs font-semibold text-muted-foreground uppercase">Produto</th>
                <th className="px-4 py-3 text-xs font-semibold text-muted-foreground uppercase hidden sm:table-cell">Código</th>
                <th className="px-4 py-3 text-xs font-semibold text-muted-foreground uppercase text-right">Preço</th>
                <th className="px-4 py-3 text-xs font-semibold text-muted-foreground uppercase text-right">Estoque</th>
                <th className="px-4 py-3 text-xs font-semibold text-muted-foreground uppercase text-right">Ações</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {visibleProducts.map(p => (
                <tr key={p.id} className={`hover:bg-muted/30 transition-colors ${p.isActive === false ? 'opacity-60 bg-muted/20' : p.stock <= p.minStock ? 'bg-destructive/5' : ''}`}>
                  <td className="px-4 py-3">
                    <p className="font-medium flex items-center gap-2">
                      {p.name}
                      {p.isActive === false && (
                        <span className="text-[10px] bg-muted text-muted-foreground px-2 py-0.5 rounded-full font-medium">Inativo</span>
                      )}
                    </p>
                    <p className="text-xs text-muted-foreground sm:hidden">#{p.code}</p>
                    {p.barcode && <p className="text-xs text-muted-foreground">⊟ {p.barcode}</p>}
                    {p.promotion && !isPromotionExpired(p.promotion) && (
                      <p className={`text-xs font-semibold ${isPromotionActive(p.promotion) ? 'text-success' : 'text-muted-foreground'}`}>
                        🏷️ {describePromotion(p.promotion, p.unit)} • {isPromotionScheduled(p.promotion) ? 'começa ' : ''}{describePromotionPeriod(p.promotion)}
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-3 text-sm text-muted-foreground hidden sm:table-cell">#{p.code}</td>
                  <td className="px-4 py-3 text-sm font-semibold text-right tabular-nums">{formatCurrency(p.price)}</td>
                  <td className="px-4 py-3 text-right">
                    <span className={`inline-flex items-center gap-1 text-sm font-medium px-2 py-0.5 rounded-full ${
                      p.stock <= p.minStock ? 'bg-destructive/10 text-destructive' : 'bg-success/10 text-success'
                    }`}>
                      {p.stock} {p.unit}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right">
                    <div className="flex items-center justify-end gap-1">
                      <button onClick={() => setMovementProduct(p)} className="w-8 h-8 rounded-lg flex items-center justify-center text-accent hover:bg-accent/10 transition-all" title="Movimentar estoque">
                        <PackagePlus className="w-4 h-4" />
                      </button>
                      <button onClick={() => setHistoryProduct(p)} className="w-8 h-8 rounded-lg flex items-center justify-center text-muted-foreground hover:bg-muted transition-all" title="Histórico do estoque">
                        <History className="w-4 h-4" />
                      </button>
                      <button onClick={() => handleEdit(p)} className="w-8 h-8 rounded-lg flex items-center justify-center text-muted-foreground hover:bg-muted transition-all" title="Editar">
                        <Edit2 className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleToggleProductStatus(p)}
                        className={`w-8 h-8 rounded-lg flex items-center justify-center transition-all ${p.isActive === false ? 'text-success hover:bg-success/10' : 'text-warning hover:bg-warning/10'}`}
                        title={p.isActive === false ? 'Reativar produto' : 'Inativar produto'}
                      >
                        {p.isActive === false ? <ToggleRight className="w-4 h-4" /> : <ToggleLeft className="w-4 h-4" />}
                      </button>
                      <button onClick={() => handleDelete(p.id)} className="w-8 h-8 rounded-lg flex items-center justify-center text-destructive hover:bg-destructive/10 transition-all" title="Remover">
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
              {filtered.length === 0 && (
                <tr><td colSpan={5} className="px-4 py-12 text-center text-muted-foreground">Nenhum produto encontrado</td></tr>
              )}
            </tbody>
          </table>
        </div>
        {visibleCount < filtered.length && (
          <div className="p-3 text-center border-t border-border">
            <button onClick={() => setVisibleCount(c => c + 50)} className="text-sm text-primary font-medium hover:underline">
              Mostrar mais ({filtered.length - visibleCount} restantes)
            </button>
          </div>
        )}
      </div>

      {/* Product Form Modal */}
      {showForm && (
        <div className="fixed inset-0 bg-foreground/30 z-50 flex items-center justify-center p-4 animate-fade-in" onClick={() => setShowForm(false)}>
          <div className="card-pdv p-6 w-full max-w-md space-y-4 animate-fade-in-up max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold">{editingId ? 'Editar Produto' : 'Novo Produto'}</h3>
              <button onClick={() => setShowForm(false)} className="w-8 h-8 rounded-lg flex items-center justify-center hover:bg-muted"><X className="w-4 h-4" /></button>
            </div>
            <div className="space-y-3">
              <div>
                <label className="text-sm font-medium mb-1 block">Nome *</label>
                <input className="input-pdv" value={form.name} onChange={e => setForm({...form, name: e.target.value})} placeholder="Ex: Arroz 5kg" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-sm font-medium mb-1 block">Código *</label>
                  <input className="input-pdv" value={form.code} onChange={e => setForm({...form, code: e.target.value})} placeholder="Ex: 001" />
                </div>
                <div>
                  <label className="text-sm font-medium mb-1 block">Cód. Barras</label>
                  <input className="input-pdv" value={form.barcode} onChange={e => setForm({...form, barcode: e.target.value})} placeholder="Bipe ou digite" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-sm font-medium mb-1 block">Unidade</label>
                  <select className="input-pdv" value={form.unit} onChange={e => setForm({...form, unit: e.target.value as ProductUnit})}>
                    <option value="un">Unidade</option>
                    <option value="kg">Kg</option>
                    <option value="lt">Litro</option>
                  </select>
                </div>
                <div>
                  <label className="text-sm font-medium mb-1 block">Validade</label>
                  <input className="input-pdv" type="date" value={form.expiryDate} onChange={e => setForm({...form, expiryDate: e.target.value})} />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-sm font-medium mb-1 block">Preço Venda (R$)</label>
                  <input className="input-pdv" type="number" step="0.01" min="0" value={form.price || ''} onChange={e => setForm({...form, price: parseFloat(e.target.value) || 0})} />
                </div>
                <div>
                  <label className="text-sm font-medium mb-1 block">Custo (R$)</label>
                  <input className="input-pdv" type="number" step="0.01" min="0" value={form.cost || ''} onChange={e => setForm({...form, cost: parseFloat(e.target.value) || 0})} />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                {editingId ? (
                  <div>
                    <label className="text-sm font-medium mb-1 block">Estoque atual</label>
                    <p className="input-pdv bg-muted/50 text-muted-foreground tabular-nums">{form.stock} {form.unit}</p>
                    <p className="text-[11px] text-muted-foreground mt-1">Para alterar, use Movimentar estoque.</p>
                  </div>
                ) : (
                  <div>
                    <label className="text-sm font-medium mb-1 block">Qtd. Inicial</label>
                    <input className="input-pdv" type="number" step={form.unit === 'un' ? 1 : 0.1} min="0" value={form.stock || ''} onChange={e => setForm({...form, stock: parseFloat(e.target.value) || 0})} />
                  </div>
                )}
                <div>
                  <label className="text-sm font-medium mb-1 block">Estoque Mínimo</label>
                  <input className="input-pdv" type="number" step="1" min="0" value={form.minStock || ''} onChange={e => setForm({...form, minStock: parseFloat(e.target.value) || 0})} />
                </div>
              </div>
              <PromotionFields value={promoForm} onChange={setPromoForm} regularPrice={form.price} cost={form.cost} unit={form.unit} />
            </div>
            <button onClick={handleSave} className="btn-pdv-primary w-full">
              {editingId ? 'Salvar Alterações' : 'Cadastrar Produto'}
            </button>
          </div>
        </div>
      )}

      {movementProduct && (
        <StockMovementDialog
          product={movementProduct}
          onClose={() => setMovementProduct(null)}
          onDone={reload}
        />
      )}

      {historyProduct && (
        <StockHistoryDialog product={historyProduct} onClose={() => setHistoryProduct(null)} />
      )}

      {/* Import Modal */}
      {showImport && (
        <div className="fixed inset-0 bg-foreground/30 z-50 flex items-center justify-center p-4 animate-fade-in" onClick={() => setShowImport(false)}>
          <div className="card-pdv p-6 w-full max-w-2xl animate-fade-in-up max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-bold">Importar Produtos</h3>
              <button onClick={() => setShowImport(false)} className="w-8 h-8 rounded-lg flex items-center justify-center hover:bg-muted"><X className="w-4 h-4" /></button>
            </div>
            <ImportProducts onDone={() => { setShowImport(false); reload(); }} />
          </div>
        </div>
      )}
    </div>
  );
}
