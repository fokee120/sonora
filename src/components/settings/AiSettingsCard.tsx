import { useEffect, useState, type FormEvent } from 'react';
import { ExternalLink, KeyRound, Sparkles } from 'lucide-react';
import { aiProviders, updateAiSettings, useAiSettings, type AiProvider } from '../../lib/aiSettings.js';
import { LOCAL_ONLY } from '../../lib/localOnly.js';

export function AiSettingsCard() {
  const settings = useAiSettings();
  const [provider, setProvider] = useState(settings.provider);
  const [model, setModel] = useState(settings.model);
  const [key, setKey] = useState(settings.key);
  const [status, setStatus] = useState('');
  useEffect(() => {
    setProvider(settings.provider); setModel(settings.model); setKey(settings.key);
  }, [settings.provider, settings.model, settings.key]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const saved = updateAiSettings({ provider, model: model.trim(), key: key.trim() });
    setStatus(!saved ? 'Sonora couldn’t save your AI settings on this device.'
      : key.trim() && model.trim() ? 'AI settings saved.' : 'Saved. Add a model ID and API key to start chatting.');
  };
  return <section className="settings-card ai-settings">
    <div className="section-heading"><div><h2><Sparkles size={18}/> Sonora AI</h2><p>Ask about music and make changes to your playlists, playback, and queue from chat.</p></div>
      <button className="setting-switch" role="switch" aria-label="Enable Sonora AI" aria-checked={settings.enabled}
        onClick={() => updateAiSettings({ enabled: !settings.enabled })}><span/></button>
    </div>
    {settings.enabled && <form className="section-stack" onSubmit={submit}>
      {!LOCAL_ONLY && <div className="section-heading"><div><h2>Iris 💘</h2><p>Let Iris, your Muse agent, answer Sonora chat herself — same music actions, no API key needed. Replies can take a minute; if she doesn’t answer, Sonora falls back to the model below when one is saved.</p></div>
        <button type="button" className="setting-switch" role="switch" aria-label="Answer with Iris" aria-checked={settings.iris}
          onClick={() => updateAiSettings({ iris: !settings.iris })}><span/></button>
      </div>}
      <p>Sonora sends your messages and relevant library context to the provider you choose. Your API key stays saved on this device for your Sonora account.</p>
      <label>Provider<select className="settings-input" value={provider} onChange={event => {
        setProvider(event.target.value as AiProvider); setKey(''); setModel(''); setStatus('');
      }}><option value="openrouter">OpenRouter</option><option value="nvidia">NVIDIA NIM</option></select></label>
      <div className="flex flex-wrap gap-3">
        <a className="text-button" target="_blank" rel="noreferrer" href={aiProviders.openrouter.website}>OpenRouter <ExternalLink size={13}/></a>
        <a className="text-button" target="_blank" rel="noreferrer" href={aiProviders.nvidia.website}>NVIDIA NIM <ExternalLink size={13}/></a>
        <a className="text-button" target="_blank" rel="noreferrer" href={aiProviders[provider].keys}>Get an API key <ExternalLink size={13}/></a>
      </div>
      <label>Model ID<input className="settings-input" value={model} maxLength={160} autoCapitalize="none" autoComplete="off" placeholder="provider/model-name"
        onChange={event => { setModel(event.target.value); setStatus(''); }}/></label>
      <label>API key<input className="settings-input" type="password" autoComplete="off" value={key} maxLength={512}
        onChange={event => { setKey(event.target.value); setStatus(''); }}/></label>
      <div className="flex flex-wrap gap-3"><button className="action-button"><KeyRound size={16}/>Save AI settings</button>
        {settings.key && <button type="button" className="text-button" onClick={() => {
          setStatus(updateAiSettings({ key: '' }) ? 'API key removed from this device.' : 'Sonora couldn’t remove the saved key.');
        }}>Forget key</button>}
      </div>
      {status && <p role="status">{status}</p>}
    </form>}
  </section>;
}
