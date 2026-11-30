# AirPresent

Write on your Android tablet with the S Pen. It shows up live on your Mac, in a browser window or inside a PowerPoint slide.
Everything runs on your local network. Nothing needs to be installed: it's plain Node.js with **zero npm dependencies**.

```
airpresent/
├── server.js    HTTP + WebSocket server, IP detection, QR codes, board storage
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
| `F` | Fullscreen |
| `←` `→` / `PageUp` `PageDown` | Previous or next page (presentation clickers work) |

The controls hide after 2.5 seconds without mouse movement. **Save PNG** exports the current page. **New board** clears all pages.
The board is saved to `data/board.json`, so it survives a restart. Run `node server.js --reset` to start empty.

URL options: `/host?clean=1` shows only the canvas, with no QR card or badges. `/host?bg=white` uses white bars instead of black.

## Embed in PowerPoint for Mac (Web Viewer add-in)

The Web Viewer add-in only loads **HTTPS** pages. AirPresent can serve one locally, which takes one extra step that you only do once:

1. Make a local certificate and trust it:

   ```bash
   node server.js --make-cert
   ```

   Then run the `security add-trusted-cert …` command it prints. macOS asks for your password once.

2. Restart the server:

   ```bash
   node server.js
   ```

   The banner now also shows: `PowerPoint URL  https://localhost:3443/host?clean=1`

3. In PowerPoint: **Insert → Add-ins → Get Add-ins**, search for **Web Viewer**, then click **Add**.

4. On your slide, Web Viewer opens a panel. Enter `https://localhost:3443/host?clean=1` and confirm. Size the frame to fill the slide.

5. Start the slideshow. The slide now shows your tablet ink live.

If Web Viewer won't load the page, keep the Presenter View in its own Chrome window: press `F` for fullscreen and switch to it with ⌘-Tab during the talk.

## Command reference

```bash
node server.js                 # start on port 3000 and open the Presenter View
node server.js --port 3001     # use another port
node server.js --no-open       # don't open a browser
node server.js --reset         # start with an empty board
node server.js --make-cert     # create the HTTPS certificate for PowerPoint
```
