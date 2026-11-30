import { BarChart3, CalendarClock, Keyboard, LayoutDashboard, Sparkles, Tag, WifiOff, type LucideIcon } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import type { ReleaseIcon, ReleaseNotes } from '@/lib/release-notes';

const ICONS: Record<ReleaseIcon, { icon: LucideIcon; cls: string }> = {
  tag: { icon: Tag, cls: 'bg-success/10 text-success' },
  calendar: { icon: CalendarClock, cls: 'bg-warning/10 text-warning' },
  keyboard: { icon: Keyboard, cls: 'bg-primary/10 text-primary' },
  dashboard: { icon: LayoutDashboard, cls: 'bg-muted text-muted-foreground' },
  'wifi-off': { icon: WifiOff, cls: 'bg-muted text-muted-foreground' },
  chart: { icon: BarChart3, cls: 'bg-muted text-muted-foreground' },
  sparkles: { icon: Sparkles, cls: 'bg-primary/10 text-primary' },
};

interface Props {
  release: ReleaseNotes;
  open: boolean;
  /** "Entendi": não mostra mais esta versão. */
  onConfirm: () => void;
  /** "Ver depois" ou fechar: mostra de novo no próximo login. */
  onLater: () => void;
}

export default function ReleaseNotesDialog({ release, open, onConfirm, onLater }: Props) {
  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onLater(); }}>
      <DialogContent className="max-w-md max-h-[90vh] overflow-y-auto">
        <div>
          <p className="text-xs font-medium text-primary">{release.label}</p>
          <DialogTitle className="text-lg font-bold mt-0.5">{release.title}</DialogTitle>
          <DialogDescription className="sr-only">Novidades desta versão do sistema</DialogDescription>
        </div>

        <ul className="space-y-3">
          {release.items.map(item => {
            const { icon: Icon, cls } = ICONS[item.icon] ?? ICONS.sparkles;
            return (
              <li key={item.title} className="flex gap-3">
                <span className={`w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 ${cls}`}>
                  <Icon className="w-5 h-5" aria-hidden="true" />
                </span>
                <div>
                  <p className="text-sm font-semibold">{item.title}</p>
                  <p className="text-sm text-muted-foreground leading-snug">{item.text}</p>
                </div>
              </li>
            );
          })}
        </ul>

        {release.note && (
          <p className="text-sm text-muted-foreground bg-muted/60 rounded-lg px-3 py-2.5 leading-snug">{release.note}</p>
        )}

        <div className="flex justify-end gap-2">
          <button onClick={onLater} className="px-4 py-2 rounded-lg border border-border text-sm font-medium hover:bg-muted transition-colors">
            Ver depois
          </button>
          <button onClick={onConfirm} className="btn-pdv-primary !py-2 !px-5 !text-sm">
            Entendi
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
