import { useState } from 'react';
import { Palette, Settings2, ArrowLeft, Check, Printer } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { Link } from 'react-router-dom';
import { themes, getStoredThemeId, applyTheme } from '@/lib/themes';
import { isSoundEnabled, setSoundEnabled } from '@/lib/sounds';
import { CreditRulesCard } from '@/components/config/CreditRulesCard';
import ReleaseNotesDialog from '@/components/ReleaseNotesDialog';
import { LATEST_RELEASE, markReleaseSeen } from '@/lib/release-notes';
import { useAuth } from '@/hooks/useAuth';
import { getSystemName, setSystemName, isAutoPrintEnabled, setAutoPrintEnabled, isBackupOnCloseEnabled, setBackupOnCloseEnabled, isDashboardTabVisible, setDashboardTabVisible, getMaxDiscountPercent, setMaxDiscountPercent } from '@/lib/store';
export default function ConfiguracoesPage() {
  const [activeTheme, setActiveTheme] = useState(getStoredThemeId());
  const [soundOn, setSoundOn] = useState(isSoundEnabled());
  const [autoPrint, setAutoPrint] = useState(isAutoPrintEnabled());
  const [backupOnClose, setBackupOnClose] = useState(isBackupOnCloseEnabled());
  const [showDashboard, setShowDashboard] = useState(isDashboardTabVisible());
  const [storeName, setStoreName] = useState(getSystemName());
  const [maxDiscount, setMaxDiscount] = useState(() => String(getMaxDiscountPercent()));
  const [showRelease, setShowRelease] = useState(false);
  const { user } = useAuth();

  const handleMaxDiscount = (value: string) => {
    setMaxDiscount(value);
    const parsed = parseFloat(value);
    if (Number.isFinite(parsed)) setMaxDiscountPercent(parsed);
  };

  const handleNameChange = (name: string) => {
    setStoreName(name);
    setSystemName(name);
  };

  const handleTheme = (id: string) => {
    applyTheme(id);
    setActiveTheme(id);
  };

  const toggleSound = (checked: boolean) => {
    setSoundOn(checked);
    setSoundEnabled(checked);
  };

  const toggleAutoPrint = (checked: boolean) => {
    setAutoPrint(checked);
    setAutoPrintEnabled(checked);
  };

  const toggleBackupOnClose = (checked: boolean) => {
    setBackupOnClose(checked);
    setBackupOnCloseEnabled(checked);
  };

  const toggleDashboard = (checked: boolean) => {
    setShowDashboard(checked);
    setDashboardTabVisible(checked);
  };

  return (
    <div className="space-y-6 animate-fade-in max-w-2xl mx-auto">
      <div className="flex items-center gap-3">
        <Link to="/" className="w-9 h-9 rounded-lg flex items-center justify-center hover:bg-muted transition-all">
          <ArrowLeft className="w-5 h-5" />
        </Link>
        <div>
          <h2 className="text-2xl font-bold flex items-center gap-2">
            <Settings2 className="w-6 h-6 text-primary" /> Configurações
          </h2>
          <p className="text-sm text-muted-foreground">Personalize seu sistema</p>
        </div>
      </div>

      {/* Nome do sistema */}
      <div className="card-pdv p-5 space-y-3">
        <p className="font-semibold">🏪 Nome do Estabelecimento</p>
        <p className="text-sm text-muted-foreground">Aparece no topo do sistema e nos comprovantes</p>
        <input
          className="input-pdv"
          value={storeName}
          onChange={e => handleNameChange(e.target.value)}
          placeholder="Ex: EasyCleanPDV"
        />
      </div>

      {/* Limite de desconto */}
      <div className="card-pdv p-5 space-y-3">
        <div className="flex items-center justify-between gap-4">
          <div>
            <label htmlFor="max-discount" className="font-semibold">🏷️ Desconto máximo no caixa</label>
            <p className="text-sm text-muted-foreground">
              Vale para o desconto do item e para o da venda. 100% = sem limite.
            </p>
          </div>
          <div className="flex items-center gap-1">
            <input
              id="max-discount"
              type="number"
              min={0}
              max={100}
              step={1}
              className="input-pdv !w-24 text-right"
              value={maxDiscount}
              onChange={e => handleMaxDiscount(e.target.value)}
              onBlur={() => setMaxDiscount(String(getMaxDiscountPercent()))}
            />
            <span className="text-sm text-muted-foreground">%</span>
          </div>
        </div>
      </div>

      <CreditRulesCard />

      {LATEST_RELEASE && (
        <div className="card-pdv p-5">
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="font-semibold">✨ Novidades</p>
              <p className="text-sm text-muted-foreground">Veja o que mudou na última versão do sistema</p>
            </div>
            <button onClick={() => setShowRelease(true)} className="px-4 py-2 rounded-lg border border-border text-sm font-medium hover:bg-muted transition-colors">
              Ver novidades
            </button>
          </div>
          <ReleaseNotesDialog
            release={LATEST_RELEASE}
            open={showRelease}
            onConfirm={() => { markReleaseSeen(user?.id); setShowRelease(false); }}
            onLater={() => setShowRelease(false)}
          />
        </div>
      )}

      {/* Som */}
      <div className="card-pdv p-5">
        <div className="flex items-center justify-between">
          <div>
            <p className="font-semibold">🔊 Som ao finalizar venda</p>
            <p className="text-sm text-muted-foreground">Toca um bipe de confirmação</p>
          </div>
          <Switch checked={soundOn} onCheckedChange={toggleSound} />
        </div>
      </div>

      {/* Impressão automática */}
      <div className="card-pdv p-5">
        <div className="flex items-center justify-between">
          <div>
            <p className="font-semibold">🖨️ Imprimir automaticamente ao finalizar</p>
            <p className="text-sm text-muted-foreground">O comprovante será impresso sem precisar clicar no botão</p>
          </div>
          <Switch checked={autoPrint} onCheckedChange={toggleAutoPrint} />
        </div>
      </div>

      {/* Layout de Impressão */}
      <Link to="/impressao" className="card-pdv p-5 flex items-center justify-between hover:bg-muted/50 transition-colors">
        <div className="flex items-center gap-3">
          <Printer className="w-5 h-5 text-primary" />
          <div>
            <p className="font-semibold">Layout de Impressão</p>
            <p className="text-sm text-muted-foreground">Configure o comprovante da impressora térmica</p>
          </div>
        </div>
        <ArrowLeft className="w-4 h-4 rotate-180 text-muted-foreground" />
      </Link>

      {/* Aba Painel */}
      <div className="card-pdv p-5">
        <div className="flex items-center justify-between">
          <div>
            <p className="font-semibold">📋 Mostrar aba Painel</p>
            <p className="text-sm text-muted-foreground">Exibe o Painel do dia no menu do sistema</p>
          </div>
          <Switch checked={showDashboard} onCheckedChange={toggleDashboard} />
        </div>
      </div>

      {/* Backup ao fechar caixa */}
      <div className="card-pdv p-5">
        <div className="flex items-center justify-between">
          <div>
            <p className="font-semibold">📊 Backup ao fechar caixa</p>
            <p className="text-sm text-muted-foreground">Mostrar opção de salvar backup em Excel ao fechar o caixa</p>
          </div>
          <Switch checked={backupOnClose} onCheckedChange={toggleBackupOnClose} />
        </div>
      </div>

      {/* Temas */}
      <div className="card-pdv p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Palette className="w-5 h-5 text-primary" />
          <h3 className="text-lg font-bold">Temas</h3>
        </div>
        <p className="text-sm text-muted-foreground">Escolha a aparência do sistema</p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {themes.map(theme => {
            const isActive = activeTheme === theme.id;
            const bg = theme.colors.background;
            const primary = theme.colors.primary;
            const card = theme.colors.card;
            const fg = theme.colors.foreground;
            const muted = theme.colors.muted;

            return (
              <button
                key={theme.id}
                onClick={() => handleTheme(theme.id)}
                className={`relative text-left rounded-xl border-2 p-4 transition-all hover:scale-[1.02] ${
                  isActive ? 'border-primary ring-2 ring-primary/20' : 'border-border hover:border-muted-foreground/30'
                }`}
              >
                {isActive && (
                  <div className="absolute top-2 right-2 w-6 h-6 rounded-full bg-primary flex items-center justify-center">
                    <Check className="w-3.5 h-3.5 text-primary-foreground" />
                  </div>
                )}

                {/* Color preview */}
                <div className="flex gap-1.5 mb-3">
                  <div className="w-8 h-8 rounded-lg" style={{ background: `hsl(${bg})` }} />
                  <div className="w-8 h-8 rounded-lg" style={{ background: `hsl(${primary})` }} />
                  <div className="w-8 h-8 rounded-lg" style={{ background: `hsl(${card})` }} />
                  <div className="w-8 h-8 rounded-lg" style={{ background: `hsl(${fg})` }} />
                  <div className="w-8 h-8 rounded-lg" style={{ background: `hsl(${muted})` }} />
                </div>

                <p className="font-semibold text-sm">{theme.name}</p>
                <p className="text-xs text-muted-foreground">{theme.description}</p>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
