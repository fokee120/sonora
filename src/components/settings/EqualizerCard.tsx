import React, { useSyncExternalStore } from 'react';
import {
  equalizerBands, equalizerPresets, getEqualizerSettings, setEqualizerSettings, subscribeEqualizer, supportsEqualizer,
} from '../../lib/audio/equalizer.js';

const gainLabel = (gain: number) => (gain > 0 ? '+' : '') + gain + ' dB';

export function EqualizerCard() {
  const settings = useSyncExternalStore(subscribeEqualizer, getEqualizerSettings);
  const supported = supportsEqualizer();
  const activePreset = equalizerPresets.find(preset => preset.gains.every((gain, index) => gain === settings.gains[index]));
  return <section className="settings-card equalizer-card">
    <div className="section-heading">
      <div><h2>Equalizer</h2><p>{supported ? 'Fine-tune music on this device.' : 'This browser does not support the equalizer.'}</p></div>
      <button type="button" className="setting-switch" role="switch" aria-label="Equalizer" aria-checked={settings.enabled && supported}
        disabled={!supported} onClick={() => setEqualizerSettings({ enabled: !settings.enabled })}><span /></button>
    </div>
    <fieldset disabled={!settings.enabled || !supported} className="equalizer-controls">
      <legend className="sr-only">Equalizer controls</legend>
      <div className="equalizer-presets" role="group" aria-label="Equalizer presets">
        {equalizerPresets.map(preset => <button key={preset.name} type="button" className="action-button"
          aria-pressed={activePreset === preset} onClick={() => setEqualizerSettings({ gains: preset.gains })}>{preset.name}</button>)}
      </div>
      <div className="equalizer-bands">
        {equalizerBands.map((band, index) => <label key={band.frequency} className="equalizer-band">
          <span>{band.label}</span>
          <input type="range" min="-12" max="12" step="1" value={settings.gains[index]} aria-label={band.label}
            aria-valuetext={gainLabel(settings.gains[index])} onChange={event => {
              const gains = [...settings.gains];
              gains[index] = Number(event.target.value);
              setEqualizerSettings({ gains });
            }} />
          <output>{gainLabel(settings.gains[index])}</output>
        </label>)}
      </div>
      <div className="equalizer-preamp">
        <label><span>Preamp</span><input type="range" min="-12" max="0" step="1" value={settings.preamp}
          aria-label="Preamp" aria-valuetext={gainLabel(settings.preamp)}
          onChange={event => setEqualizerSettings({ preamp: Number(event.target.value) })} /><output>{gainLabel(settings.preamp)}</output></label>
        <button type="button" className="text-button"
          onClick={() => setEqualizerSettings({ gains: equalizerPresets[0].gains, preamp: 0 })}>Reset</button>
      </div>
    </fieldset>
  </section>;
}
