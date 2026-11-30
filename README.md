# AirPresent

Write on your Android tablet with the S Pen, or mirror the tablet's whole screen (Samsung Notes, PDFs, any app). It shows up live on your Mac, in a browser window, or inside a PowerPoint slide as an add-in.
Everything runs on your local network. It's plain Node.js with **zero npm dependencies**.

```
airpresent/
├── server.js    HTTP + WebSocket server, IP detection, QR codes, board storage, installer
├── mirror.js    tablet screen mirroring (adb + Android's built-in screen encoder)
├── ink.js       shared ink engine (renderer, page model, auto-reconnecting link)
├── draw.html    tablet canvas   →  http://<MAC_IP>:3000/draw
└── host.html    presenter view  →  http://localhost:3000/host
```

## Setup (macOS, under 2 minutes)

1. Install Node.js 18 or newer, if you don't already have it (`node -v` to check):

   ```bash
   brew install node
   ```

   (Or download the installer from nodejs.org.)

2. Start it:

   ```bash
   cd airpresent
   node server.js
   ```

3. The Presenter View opens on its own. **Scan the QR code** with the tablet's camera (or the one printed in Terminal), and start writing.

The first time it runs, macOS may ask: *"Do you want node to accept incoming network connections?"* Click **Allow**, or the tablet can't reach your Mac.

### Networks

- **Same Wi-Fi:** the Mac and the tablet join the same network.
- **Tablet hotspot:** turn on the hotspot on the tablet and join it from the Mac. The QR code updates within a few seconds; you don't need to restart.
- If the Mac has more than one network, the QR card shows a chip for each one. Tap a chip to switch.
- Guest or hotel Wi-Fi often blocks devices from seeing each other. If the tablet can't connect, use the hotspot.

## On the tablet

| Control | What it does |
|---|---|
| Pen | Width follows S Pen pressure. Black, red, blue, green or yellow, in 3 sizes |
| Highlighter | See-through ink that stays even across a stroke |
| Eraser | Tap it again for options: **Erase by stroke** or **Erase by area**, plus Clear page |
| Laser | A glowing pointer that fades and is never saved |
| Hold the S Pen button | Erases while you hold it, then goes back to your tool |
| Undo / Redo | Shared history, so it also undoes on the Mac |
| Clear page | Can be undone; the toast also has an **Undo** button |
| ‹ 1 / 3 › / + | Moves between pages; **+** adds a new blank page |
| ✋ | Draw with finger. Turns off by itself once an S Pen is seen (palm rejection) |
| ⋮⋮ | Moves the toolbar to the top or bottom |

**Palm rejection:** after an S Pen is seen, finger and palm touches are ignored. Touches right after the pen lifts are ignored, large contacts are ignored, and if your palm landed before the pen, that stroke is removed.

**Connection drops:** keep writing. Strokes queue on the tablet and sync once it reconnects, and each one arrives exactly once. A dot in the toolbar shows the connection status.

## In the Presenter View

| Key | Action |
|---|---|
| `Q` | Show or hide the QR card (it hides on its own when the tablet connects) |
| `M` | Switch between whiteboard and tablet screen |
| `F` | Fullscreen |
| `←` `→` / `PageUp` `PageDown` | Previous or next page (presentation clickers work) |

The controls hide after 2.5 seconds without mouse movement. **Save PNG** exports the current page. **New board** clears all pages.
The board is saved to `data/board.json`, so it survives a restart. Run `node server.js --reset` to start empty.

URL options: `/host?clean=1` shows only the canvas, with no QR card or badges. `/host?bg=white` uses white bars instead of black.

## Install as a Mac app + PowerPoint add-in

One command sets everything up:

```bash
node server.js --install
```

It does four things:

1. Copies AirPresent to `~/Library/Application Support/AirPresent`.
2. Creates a local HTTPS certificate and trusts it. macOS asks for your password once.
3. Registers the **AirPresent** PowerPoint add-in.
4. Starts AirPresent as a background service that also runs at login, so you never need Terminal again.

**One manual step on newer macOS:** macOS doesn't let any program write into PowerPoint's private folder. If the installer says so, it opens two Finder windows. Drag `airpresent.xml` into PowerPoint's `wef` folder (create a folder named `wef` if it's missing). You only do this once.

**Use it in PowerPoint:** quit and reopen PowerPoint, then go to **Insert → Add-ins → My Add-ins**. Under **Developer Add-ins**, pick **AirPresent**. Size the frame to fill the slide.

- While you edit, the frame shows the full presenter view with its controls.
- During the slideshow, it switches to just the ink or the tablet screen, live.

To remove everything:

```bash
node ~/Library/Application\ Support/AirPresent/server.js --uninstall
```

## Mirror the tablet screen (any app)

Use this to present from Samsung Notes or any other app. AirPresent streams the tablet's whole screen using Android's built-in screen encoder and `adb`. You need Android platform tools on the Mac (Android Studio, or `brew install --cask android-platform-tools`).

1. On the tablet, turn on Developer options once: **Settings → About tablet → Software information**, then tap **Build number** 7 times.
2. Connect the tablet. Either:
   - **Wireless:** go to **Developer options → Wireless debugging → Pair device with pairing code**. In the presenter view, click the 📱 button and enter the IP address, port and code shown on the tablet. After that it reconnects by itself.
   - **USB:** turn on **USB debugging**, plug the tablet in, and tap **Allow** on the tablet.
3. The presenter view switches to the tablet screen automatically when the stream is live. Press `M` to switch between the whiteboard and the tablet screen.

Latency is typically 100–200 ms. Android ends each screen recording after 3 minutes; AirPresent restarts it on its own, so you may see a brief pause every 3 minutes.

## Command reference

```bash
node server.js                 # start on port 3000 and open the Presenter View
node server.js --port 3001     # use another port
node server.js --no-open       # don't open a browser
node server.js --reset         # start with an empty board
node server.js --make-cert     # create the HTTPS certificate only
node server.js --install       # install as background app + PowerPoint add-in
node server.js --uninstall     # remove the background app and the add-in
```
