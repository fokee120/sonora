import { useState } from 'react';
import { LibraryBig } from 'lucide-react';
import { createLibraryBackup, importLibraryBackup, libraryBackupFilename } from '../../lib/libraryBackup.js';
import { LOCAL_ONLY } from '../../lib/localOnly.js';

/**
 * Library JSON export/import. Shown in both builds: export from the
 * web/PWA installation, import into the local-only iOS app.
 */
export function LibraryBackupCard() {
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const exportLibrary = async () => {
    setBusy(true); setError(''); setStatus('');
    try {
      const backup = await createLibraryBackup();
      const file = new File([JSON.stringify(backup)], libraryBackupFilename, { type: 'application/json' });
      if (typeof navigator.share === 'function' && navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file] });
        setStatus('Library backup shared. Save it to Files to import it in the Sonora app.');
      } else {
        const url = URL.createObjectURL(file);
        const link = document.createElement('a');
        link.href = url;
        link.download = libraryBackupFilename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
        setStatus('Library backup downloaded.');
      }
    } catch (reason) {
      if (!(reason instanceof Error) || reason.name !== 'AbortError') {
        setError('Couldn’t create the library backup.');
      }
    } finally { setBusy(false); }
  };

  const importLibrary = async (file: File) => {
    setBusy(true); setError(''); setStatus('');
    try {
      const result = await importLibraryBackup(JSON.parse(await file.text()));
      setStatus(`Imported ${result.playlists} playlists, ${result.favorites} favorites, `
        + `${result.tracks} tracks and ${result.history} history entries. Reload Sonora to see everything.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Couldn’t import that file.');
    } finally { setBusy(false); }
  };

  return <section className="settings-card">
    <div className="section-heading">
      <div>
        <h2>Library backup</h2>
        <p>{LOCAL_ONLY
          ? 'Import playlists, favorites, history and settings exported from another Sonora installation. Downloaded audio moves separately from Downloads.'
          : 'Export playlists, favorites, history and settings to move them into the Sonora iOS app. Downloaded audio moves separately from Downloads.'}</p>
      </div>
      <LibraryBig size={23} />
    </div>
    <div className="flex flex-wrap gap-3">
      <button type="button" className="action-button" disabled={busy} onClick={() => void exportLibrary()}>
        Export library
      </button>
      <label className="action-button cursor-pointer">
        Import library
        <input className="sr-only" type="file" aria-label="Import library backup" accept="application/json,.json"
          disabled={busy}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void importLibrary(file);
          }} />
      </label>
    </div>
    {status && <p role="status">{status}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
