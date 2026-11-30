// src/lib/release-notes.ts
/**
 * Novidades mostradas no popup depois do login.
 *
 * Para uma versão nova: acrescente um item NO COMEÇO da lista, com um `id`
 * novo. O popup aparece uma vez para cada conta, até ela clicar em "Entendi".
 * Ícones: nomes do lucide-react listados em `ReleaseIcon`.
 */

export type ReleaseIcon = 'tag' | 'calendar' | 'keyboard' | 'dashboard' | 'wifi-off' | 'chart' | 'sparkles';

export interface ReleaseNotes {
  /** Identificador único da versão (não mude depois de publicada). */
  id: string;
  label: string;
  title: string;
  items: Array<{ icon: ReleaseIcon; title: string; text: string }>;
  /** Aviso importante, mostrado em destaque abaixo da lista. */
  note?: string;
}

export const RELEASE_NOTES: ReleaseNotes[] = [
  {
    id: '2026-12',
    label: 'Versão de dezembro',
    title: 'O que há de novo no Easy PDV',
    items: [
      {
        icon: 'tag',
        title: 'Promoções',
        text: 'Leve 3 pague 2, preço de atacado e preço por período. O caixa aplica sozinho. Cadastre no produto, em Estoque.',
      },
      {
        icon: 'calendar',
        title: 'Fiado com vencimento',
        text: 'Faturas por mês, quem está atrasado e, se quiser, multa e juros. Configure em Configurações.',
      },
      {
        icon: 'keyboard',
        title: 'Caixa mais rápido',
        text: 'F5 dinheiro, F6 PIX, F7 débito, F8 crédito, F9 fiado. Troco em destaque.',
      },
      {
        icon: 'dashboard',
        title: 'Painel do dia',
        text: 'Vendas, lucro, fiado e estoque baixo numa tela só.',
      },
      {
        icon: 'wifi-off',
        title: 'Vende mesmo sem internet',
        text: 'As vendas ficam guardadas e são enviadas quando a internet volta.',
      },
    ],
    note: 'Os relatórios ficaram mais precisos: o faturamento não soma mais o recebimento de fiado. Por isso, alguns números podem ficar diferentes dos meses anteriores.',
  },
];

export const LATEST_RELEASE: ReleaseNotes | undefined = RELEASE_NOTES[0];

const seenKey = (userId: string) => `pdv_release_seen:${userId}`;

/** A conta ainda não confirmou as novidades da versão atual? */
export function hasUnseenRelease(userId: string | undefined | null): boolean {
  if (!userId || !LATEST_RELEASE) return false;
  try {
    return localStorage.getItem(seenKey(userId)) !== LATEST_RELEASE.id;
  } catch {
    return false;
  }
}

export function markReleaseSeen(userId: string | undefined | null) {
  if (!userId || !LATEST_RELEASE) return;
  try {
    localStorage.setItem(seenKey(userId), LATEST_RELEASE.id);
  } catch {
    // Sem armazenamento: o popup volta no próximo login, sem outro efeito.
  }
}
