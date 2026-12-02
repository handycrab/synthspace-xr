SynthSpace XR 0.1 — prototype

Host index.html and app.js together on any HTTPS static web host. For example, create a GitHub repository, upload both files to its root, then Settings > Pages > Deploy from a branch > main / (root). Open the resulting Pages URL on Quest Browser. No build required. Three.js loads from jsDelivr, so internet access is needed.

1. Connect RockJam via USB; disconnect Bluetooth to avoid audio routing problems.
2. Enable audio + MIDI, grant permission, select keyboard if needed.
3. Play in the 2D interface first. MIDI routing cycles A, B, Layer, Split.
4. Enter mixed reality. If the first click fails due to browser activation timing, click again.
5. Point controller at a slider and hold trigger. Grab panel header to move/rotate; +/- resize. Use Quest controls to exit.

This is a native Web Audio prototype, not FM-1 firmware. FM has two operators; analog has two oscillators and a low-pass filter. ADSR changes affect newly played notes (release applies at note-off). 16 active/releasing voices per instrument. No hand tracking, preset storage, meters, effects, dynamic instrument addition or MIDI CC mapping yet. XR and audio behavior require headset testing. MIDI should be enabled before entering XR.
