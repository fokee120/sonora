import { useEffect, useState } from 'react';
import { ArchiveRestore, Download, Share2 } from 'lucide-react';
import type { Track } from '../../types/index.js';
import { backupFilename, backupShareLimit, createDownloadBackup, restoreDownloadBackups } from '../../lib/offline/downloadBackup.js';

type Backup = Awaited<ReturnType<typeof createDownloadBackup>>;

function BackupFileActions({ backup, disabled, onShare }: {
  backup: Backup;
  disabled: boolean;
  onShare: (file: File) => void;
}) {
  const [objectUrl, setObjectUrl] = useState('');
  const { file } = backup;
  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setObjectUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const canShare = file && file.size <= backupShareLimit
    && typeof navigator.share === 'function' && navigator.canShare?.({files: [file]}) === true;
  const url = backup.url || objectUrl;
  const megabytes = backup.size / (1024 * 1024);
  const size = new Intl.NumberFormat(undefined, {maximumFractionDigits: 1, style: 'unit',
    unit: megabytes >= 1024 ? 'gigabyte' : 'megabyte'}).format(megabytes >= 1024 ? megabytes / 1024 : Math.max(.1, megabytes));
  return <div className="grid gap-2">
    <div className="flex flex-wrap items-center gap-3">
      <span>{size}</span>
      {file && canShare && <button type="button" className="primary-button" disabled={disabled} onClick={() => onShare(file)}>
        <Share2 size={16}/>Save to Files
      </button>}
      {url && <a className={canShare ? 'action-button' : 'primary-button'} href={url} download={file ? backupFilename : undefined}>
        <Download size={16}/>Download file
      </a>}
    </div>
    {canShare && <p>In the share sheet, choose Save to Files and pick a folder.</p>}
  </div>;
}

export function DownloadBackupCard({ tracks, onRestored }: { tracks: Track[]; onRestored: () => Promise<void> }) {
  const [progress, setProgress] = useState('');
  const [backup, setBackup] = useState<Backup>();
  const [sharing, setSharing] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const busy = !!progress || sharing;
  const start = () => { setStatus(''); setError(''); setProgress('Preparing…'); };

  const shareBackup = async (file: File) => {
    setError('');
    setSharing(true);
    try {
      // The share sheet must be opened from the same tap that selects the prepared file.
      await navigator.share({files: [file]});
    } catch (reason) {
      if (!(reason instanceof Error) || reason.name !== 'AbortError') {
        setError('Couldn’t open the share sheet. Try Download file.');
      }
    } finally { setSharing(false); }
  };

  return <section className="settings-card">
    <div className="section-heading"><div><h2>Move downloads to another Sonora URL</h2><p>Save a backup from this installation before switching URLs. Restore it from Files on the new installation to reuse the saved audio.</p></div><ArchiveRestore size={23}/></div>
    <div className="flex flex-wrap gap-3">
      <button type="button" className="action-button" disabled={busy || !tracks.length} onClick={async () => {
        start();
        setBackup(undefined);
        try {
          const result = await createDownloadBackup(tracks, (done, total) => setProgress('Preparing ' + done + ' of ' + total + ' downloads…'));
          setBackup(result);
          const item = result.count === 1 ? 'download' : 'downloads';
          setStatus(`${result.count} ${item} ready to save.${result.skipped ? ` ${result.skipped} could not be included.` : ''}`);
        } catch (error) { setError(error instanceof Error ? error.message : 'Couldn’t create a backup.'); }
        finally { setProgress(''); }
      }}>Prepare backup</button>
      <label className="action-button cursor-pointer">
        Restore backup
        <input className="sr-only" type="file" aria-label="Restore backup" multiple
          disabled={busy} onChange={async event => {
            const input = event.currentTarget as HTMLInputElement;
            const files = Array.from(input.files ?? []);
            input.value = '';
            if (!files.length) return;
            start();
            try {
              const result = await restoreDownloadBackups(files, (done, total, part) => {
                const prefix = files.length > 1 ? `Part ${part} of ${files.length} · ` : '';
                setProgress(`${prefix}Restoring ${done} of ${total} downloads…`);
              });
              setStatus(result.restored + ' restored · ' + result.skipped + ' already saved or in progress');
              if (result.errors.length) setError('Couldn’t restore ' + result.errors.length + ' downloads. First affected item: ' + result.errors[0]);
            } catch (error) { setError(error instanceof Error ? error.message : 'Couldn’t restore this backup.'); }
            finally { await onRestored().catch(() => {}); setProgress(''); }
          }}/>
      </label>
    </div>
    {backup && <BackupFileActions backup={backup} disabled={busy} onShare={shareBackup}/>}
    {(progress || status) && <p role="status">{progress || status}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
