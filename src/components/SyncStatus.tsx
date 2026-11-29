import { useCallback, useEffect, useState } from 'react';
import { Cloud, CloudOff, RefreshCw, AlertTriangle, CheckCircle2, Loader2, Trash2 } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  discardEntry,
  flushOutbox,
  getOutboxStatus,
  getPendingEntries,
  subscribeOutbox,
  type OutboxEntry,
  type OutboxStatus,
} from '@/lib/outbox';
import { getSyncState } from '@/lib/sync-state';
import { isSyncRunning, syncWithSupabase } from '@/lib/supabase/sync';
import { isServerUnreachable } from '@/lib/supabase/client';
import { discardLocalOnlyRecords, getLocalOnlySummary, sendLocalOnlyRecords, type LocalOnlySummary } from '@/lib/store';
import { formatCurrency } from '@/lib/format';
import { toast } from 'sonner';

const STOCK_LABELS: Record<string, string> = {
  inicial: 'Estoque inicial',
  entrada: 'Entrada de estoque',
  saida: 'Saída de estoque',
  inventario: 'Inventário',
};

function describeEntry(entry: OutboxEntry): string {
  const op = entry.op;
  switch (op.type) {
    case 'sale.finalize':
      return op.sale.isDebtPayment
        ? `Recebimento de fiado ${formatCurrency(op.sale.total)}`
        : `Venda ${formatCurrency(op.sale.total)}`;
    case 'sale.cancel': return 'Cancelamento de venda';
    case 'sale.adjust': return 'Edição de venda';
    case 'stock.movement': return STOCK_LABELS[op.movement.origin] ?? 'Movimentação de estoque';
    case 'product.create': return `Novo produto: ${op.product.name}`;
    case 'product.update': return 'Alteração de produto';
    case 'product.delete': return 'Exclusão de produto';
    case 'customer.create': return `Novo cliente: ${op.customer.name}`;
    case 'customer.update': return 'Alteração de cliente';
    case 'debt_payment.create': return `Pagamento de fiado ${formatCurrency(op.payment.amount)}`;
    case 'cash.open': return 'Abertura de caixa';
    case 'cash.close': return 'Fechamento de caixa';
  }
}

function formatTime(iso: string | number | undefined) {
  if (!iso) return '';
  return new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function useOnline() {
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  return online;
}

export default function SyncStatus() {
  const online = useOnline();
  const [status, setStatus] = useState<OutboxStatus>(getOutboxStatus);
  const [entries, setEntries] = useState<OutboxEntry[]>(getPendingEntries);
  const [localOnly, setLocalOnly] = useState<LocalOnlySummary>(getLocalOnlySummary);
  const [downloadError, setDownloadError] = useState<string | null | undefined>(() => getSyncState().lastDownloadError);
  const [lastDownloadAt, setLastDownloadAt] = useState<number | undefined>(() => getSyncState().lastDownloadAt);
  const [syncing, setSyncing] = useState(isSyncRunning);
  const [unreachable, setUnreachable] = useState(isServerUnreachable);
  const [open, setOpen] = useState(false);

  const refresh = useCallback(() => {
    setStatus(getOutboxStatus());
    setEntries(getPendingEntries());
    const state = getSyncState();
    setDownloadError(state.lastDownloadError);
    setLastDownloadAt(state.lastDownloadAt);
    setLocalOnly(getLocalOnlySummary());
  }, []);

  useEffect(() => {
    const unsubscribe = subscribeOutbox(() => refresh());
    const onData = (event: Event) => {
      const key = (event as CustomEvent<{ key?: string }>).detail?.key;
      if (key === 'pdv_sync_state' || key === 'pdv_outbox') refresh();
    };
    const onActivity = (event: Event) => {
      const detail = (event as CustomEvent<{ syncing?: boolean; unreachable?: boolean }>).detail;
      setSyncing(!!detail?.syncing);
      setUnreachable(!!detail?.unreachable);
    };
    window.addEventListener('pdv:data-updated', onData);
    window.addEventListener('pdv:sync-activity', onActivity);
    refresh();
    return () => {
      unsubscribe();
      window.removeEventListener('pdv:data-updated', onData);
      window.removeEventListener('pdv:sync-activity', onActivity);
    };
  }, [refresh]);

  const pending = entries.length;
  const failing = entries.filter(e => e.lastError);

  const noConnection = !online || unreachable || status.state === 'offline';

  let tone: 'ok' | 'pending' | 'offline' | 'error' = 'ok';
  let label = 'Sincronizado';
  if (noConnection) {
    tone = 'offline';
    label = pending ? `Sem conexão · ${pending} pendente(s)` : 'Sem conexão';
  } else if (status.state === 'migration') {
    tone = 'error';
    label = 'Banco desatualizado';
  } else if (failing.length > 0) {
    tone = 'error';
    label = `${pending} pendente(s) · erro`;
  } else if (pending > 0) {
    tone = 'pending';
    label = `Enviando ${pending}…`;
  } else if (syncing) {
    tone = 'pending';
    label = 'Sincronizando…';
  } else if (localOnly.total > 0) {
    tone = 'error';
    label = 'Revisar pendências';
  } else if (downloadError) {
    tone = 'error';
    label = 'Erro ao baixar';
  }

  const toneClass = {
    ok: 'text-success bg-success/10',
    pending: 'text-warning bg-warning/10',
    offline: 'text-muted-foreground bg-muted',
    error: 'text-destructive bg-destructive/10',
  }[tone];

  const Icon = noConnection ? CloudOff
    : tone === 'error' ? AlertTriangle
    : tone === 'pending' ? Loader2
    : CheckCircle2;

  const sendNow = async () => {
    await flushOutbox({ force: true });
    void syncWithSupabase({ force: true });
    refresh();
  };

  const handleDiscardEntry = (entry: OutboxEntry) => {
    const ok = window.confirm(
      `Descartar "${describeEntry(entry)}"? Ela não será enviada ao servidor e só ficará registrada neste computador.`
    );
    if (!ok) return;
    discardEntry(entry.id);
    refresh();
  };

  const handleSendLocalOnly = () => {
    sendLocalOnlyRecords();
    toast.success('Registros adicionados à fila de envio');
    refresh();
  };

  const handleDiscardLocalOnly = () => {
    const ok = window.confirm(
      'Remover estes registros deste computador? Eles não existem no servidor e não poderão ser recuperados.'
    );
    if (!ok) return;
    discardLocalOnlyRecords();
    toast.success('Registros removidos deste computador');
    refresh();
  };

  return (
    <Popover open={open} onOpenChange={(next) => { setOpen(next); if (next) refresh(); }}>
      <PopoverTrigger asChild>
        <button
          className={`flex items-center gap-1.5 px-2.5 h-9 rounded-lg text-xs font-semibold transition-all ${toneClass}`}
          title="Sincronização com o servidor"
          aria-label={`Sincronização: ${label}`}
        >
          <Icon className={`w-4 h-4 ${tone === 'pending' ? 'animate-spin' : ''}`} />
          <span className="hidden lg:inline whitespace-nowrap">{label}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[min(92vw,380px)] p-0">
        <div className="p-4 border-b border-border space-y-1">
          <div className="flex items-center gap-2 font-semibold">
            {noConnection ? <CloudOff className="w-4 h-4" /> : <Cloud className="w-4 h-4" />}
            {label}
          </div>
          <p className="text-xs text-muted-foreground">
            {noConnection
              ? 'Sem conexão com o servidor. As vendas continuam funcionando. Tudo fica guardado neste computador e é enviado quando a internet voltar.'
              : status.state === 'migration'
                ? 'O banco de dados precisa da atualização da Fase 1. Rode o SQL no Supabase; nada se perde enquanto isso.'
                : pending > 0
                  ? 'Operações guardadas neste computador esperando confirmação do servidor.'
                  : 'Tudo o que foi feito neste computador já está no servidor.'}
          </p>
          {lastDownloadAt && (
            <p className="text-xs text-muted-foreground">Última atualização: {formatTime(lastDownloadAt)}</p>
          )}
          {downloadError && !noConnection && (
            <p className="text-xs text-destructive">Erro ao baixar dados: {downloadError}</p>
          )}
        </div>

        {pending > 0 && (
          <div className="max-h-56 overflow-y-auto divide-y divide-border">
            {entries.slice(0, 50).map(entry => (
              <div key={entry.id} className="px-4 py-2 text-xs flex items-start gap-2">
                <div className="flex-1 min-w-0">
                  <p className="font-medium text-foreground truncate">{describeEntry(entry)}</p>
                  <p className="text-muted-foreground">{formatTime(entry.createdAt)}</p>
                  {entry.lastError && <p className="text-destructive break-words">{entry.lastError}</p>}
                </div>
                {entry.lastError && (
                  <button
                    onClick={() => handleDiscardEntry(entry)}
                    className="w-7 h-7 rounded-md flex items-center justify-center text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                    title="Descartar esta operação"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            ))}
            {pending > 50 && <p className="px-4 py-2 text-xs text-muted-foreground">e mais {pending - 50}…</p>}
          </div>
        )}

        {localOnly.total > 0 && (
          <div className="p-4 border-t border-border space-y-2 bg-warning/5">
            <p className="text-sm font-semibold">Registros só neste computador</p>
            <p className="text-xs text-muted-foreground">
              Encontrados na versão anterior do sistema e que não estão no servidor. Podem ser vendas que falharam ao
              enviar, ou registros excluídos em outro computador.
            </p>
            <ul className="text-xs space-y-0.5">
              {localOnly.sales.length > 0 && (
                <li>
                  {localOnly.sales.length} venda(s) · {formatCurrency(localOnly.sales.reduce((a, s) => a + s.total, 0))}
                  {' '}({formatTime(localOnly.sales[0].createdAt)} a {formatTime(localOnly.sales[localOnly.sales.length - 1].createdAt)})
                </li>
              )}
              {localOnly.debtPayments.length > 0 && <li>{localOnly.debtPayments.length} recebimento(s) de fiado</li>}
              {localOnly.adjustments.length > 0 && <li>{localOnly.adjustments.length} edição(ões) de venda</li>}
              {localOnly.products.length > 0 && <li>{localOnly.products.length} produto(s)</li>}
              {localOnly.customers.length > 0 && <li>{localOnly.customers.length} cliente(s)</li>}
            </ul>
            <div className="flex gap-2 pt-1">
              <button onClick={handleSendLocalOnly} className="btn-pdv-primary !py-1.5 !text-xs flex-1">
                Enviar para o servidor
              </button>
              <button
                onClick={handleDiscardLocalOnly}
                className="px-3 py-1.5 rounded-xl border border-border text-xs hover:bg-muted"
              >
                Remover daqui
              </button>
            </div>
          </div>
        )}

        <div className="p-3 border-t border-border">
          <button
            onClick={sendNow}
            disabled={!online}
            className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl bg-muted text-sm font-medium hover:bg-muted/70 disabled:opacity-50"
          >
            <RefreshCw className="w-4 h-4" /> Sincronizar agora
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
