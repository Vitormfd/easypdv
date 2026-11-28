import { createRoot } from "react-dom/client";
import "./index.css";
import { initStorage } from "./lib/persist";

// Carrega os dados locais (IndexedDB) antes de importar o app: o store e o
// sync leem os dados assim que seus módulos são carregados.
initStorage().finally(async () => {
  const { default: App } = await import("./App.tsx");
  createRoot(document.getElementById("root")!).render(<App />);
});
