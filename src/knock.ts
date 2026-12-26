// A short triple knock, made in the browser so there is no sound file to load.
let audio: AudioContext | undefined;

// Browsers only allow sound after a tap, so get ready on each one.
addEventListener('pointerdown', () => {
  try { audio ??= new AudioContext(); void audio.resume(); } catch { /* no sound available */ }
});

export function playKnock() {
  try { navigator.vibrate?.([80, 120, 80]); } catch { /* not allowed */ }
  if (audio?.state !== 'running') return;
  for (const delay of [0, 0.2, 0.4]) {
    const start = audio.currentTime + delay, tone = audio.createOscillator(), volume = audio.createGain();
    tone.type = 'triangle';
    tone.frequency.setValueAtTime(220, start);
    tone.frequency.exponentialRampToValueAtTime(70, start + 0.08);
    volume.gain.setValueAtTime(0.9, start);
    volume.gain.exponentialRampToValueAtTime(0.001, start + 0.14);
    tone.connect(volume).connect(audio.destination);
    tone.start(start);
    tone.stop(start + 0.15);
  }
}
