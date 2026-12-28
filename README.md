# SyncMySaves

PWA per trasferire manualmente i salvataggi RetroArch tra Windows e Android tramite Google Drive.
Non richiede MAUI né un SDK Android: si installa dal browser. Serve un hosting HTTPS e un OAuth
Client ID Google.

## Avvio in sviluppo

```powershell
npm ci
npm run dev
```

Vite mostra l'indirizzo locale; usare `http://localhost:5173` sul PC. Per provare da Android
serve un URL HTTPS, perché i browser limitano l'accesso ai file e l'installazione PWA ai
contesti sicuri.

## Configurazione Google Drive

1. Crea un progetto in Google Cloud Console e abilita la **Google Drive API**.
2. Configura la schermata di consenso OAuth. Se l'app resta in modalità di test, aggiungi il tuo
   account Google tra gli utenti di test.
3. Crea un OAuth Client ID di tipo **Web application**.
4. Aggiungi come origini JavaScript autorizzate `https://criscard90.github.io` e
   `http://localhost:5173` (solo origini, senza percorso).
5. Incolla il Client ID nella configurazione dell'app.

L'app usa Google Identity Services e richiede solo lo scope `drive.appdata`. I salvataggi sono
archiviati in `appDataFolder`, una cartella nascosta accessibile solo a questa app e non visibile
nell'interfaccia normale di Drive. Non viene richiesto né salvato un client secret. Il token di
accesso resta solo in memoria durante la sessione; i salvataggi non sono cifrati lato client.
Poiché la cartella è nascosta, non potrai sfogliare i salvataggi dall'interfaccia Drive; rimuovere
i dati dell'app dalle impostazioni Google può cancellarli.

## Uso e limiti

- Chiudi RetroArch, scegli la cartella `saves` locale e premi **Sincronizza ora**.
- Su Windows, i browser Chromium possono concedere accesso alla cartella e ricevere i file
  mancanti. L'autorizzazione alla cartella resta nel browser.
- Su Android la scelta di cartelle dipende dal browser e dalle restrizioni di Android. Se non è
  supportata, seleziona i file tramite il selettore del browser; i download vanno in Download e
  potrebbero dover essere spostati manualmente nella cartella RetroArch.
- I file locali mancanti nel cloud vengono caricati; quelli presenti solo nel cloud vengono
  scaricati. Se lo stesso percorso contiene contenuti diversi, l'app chiede una scelta esplicita:
  sostituire la copia Drive con quella locale, oppure scaricare una copia di conflitto senza
  toccare il file locale. Non sincronizza cancellazioni.
- I percorsi si impostano scegliendo la cartella, evitando percorsi Android/Windows presunti che
  cambiano in base al pacchetto RetroArch e alla configurazione dell'utente.

Eseguire `npm test` e `npm run build` per verificare il progetto.

## GitHub Pages

Il deploy viene eseguito da GitHub Actions a ogni push su `main`; l'app sarà disponibile su
`https://criscard90.github.io/syncmysaves/`. Per Google OAuth va autorizzata l'origine
`https://criscard90.github.io` nella registrazione del client web.
