// CrossTalk as a desktop app: starts the chat inside this app (the same code `npm start` runs) and shows it in its own
// window instead of a browser tab. The chat is still saved in ~/.crosstalk, so the app and `npm start` share it, but
// only one can run at a time.
//
// The window only ever shows CrossTalk's own page. Links leave for the browser, the microphone is allowed for
// CrossTalk's page only (for dictation), and every other permission is refused.

import { app, BrowserWindow, dialog, Menu, session, shell } from "electron";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/app.mjs";
import { detectAgents } from "../src/agents.mjs";
import { createUpdates } from "./updates.mjs";

const home = process.env.CROSSTALK_HOME || path.join(os.homedir(), ".crosstalk");
const PORT = Number(process.env.CROSSTALK_PORT) || 4777;

// (a test copy run from the project folder can keep its own app data, so it runs next to the installed app)
if (process.env.CROSSTALK_USER_DATA) app.setPath("userData", process.env.CROSSTALK_USER_DATA);
if (!app.requestSingleInstanceLock()) app.quit(); // (opening it again brings the open window forward instead)

let win = null;
let crosstalk = null;
let origin = "";

// Is something already answering on this port, and is it CrossTalk (started with `npm start`)?
async function crosstalkAt(port) {
  try {
    const page = await (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) })).text();
    return page.includes('name="crosstalk-secret"');
  } catch {
    return false;
  }
}

async function start() {
  Menu.setApplicationMenu(null);
  const updates = createUpdates({ home, onChange: () => crosstalk?.refresh() });
  const agents = await detectAgents();
  crosstalk = createApp({
    home,
    agents,
    updates,
    version: app.getVersion(),
    // (the PC's own folder picker, in front of CrossTalk's window)
    pickFolder: async () => {
      const r = await dialog.showOpenDialog(win, { title: "Choose a folder", properties: ["openDirectory"] });
      return r.canceled ? null : r.filePaths[0];
    },
  });
  let port;
  try {
    port = await crosstalk.listen(PORT);
  } catch (err) {
    if (err.code !== "EADDRINUSE") throw err;
    if (await crosstalkAt(PORT)) {
      dialog.showErrorBox("CrossTalk is already running", "CrossTalk is already running from a terminal (npm start). Close that one first, then open the app again.");
      return app.quit();
    }
    port = await crosstalk.listen(0); // (something else has 4777: any free port)
  }
  origin = `http://127.0.0.1:${port}`;

  const ses = session.defaultSession;
  // (Electron gives the page's origin with a slash at the end, "http://127.0.0.1:4777/": compared as origins, or the
  // microphones' names stay hidden and only Windows' default can be picked. The camera stays refused.)
  const ours = (url) => {
    try {
      return new URL(url).origin === origin;
    } catch {
      return false;
    }
  };
  ses.setPermissionRequestHandler((wc, permission, done, details) => done(permission === "media" && ours(details.requestingUrl) && !details.mediaTypes?.includes("video")));
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => permission === "media" && details?.mediaType !== "video" && ours(requestingOrigin));

  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 760,
    minHeight: 520,
    title: "CrossTalk",
    backgroundColor: "#0f1115",
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.once("ready-to-show", () => win.show());
  // Pictures and files from the chat (and any other link) open in the browser; the window stays on CrossTalk.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith(origin)) e.preventDefault();
  });
  win.on("closed", () => (win = null));
  await win.loadURL(origin);
  // (test copies only: which microphones the page can see)
  if (process.env.CROSSTALK_DEBUG_PERMISSIONS) {
    const mics = await win.webContents.executeJavaScript("navigator.mediaDevices.enumerateDevices().then((d) => d.filter((x) => x.kind === 'audioinput').map((x) => [x.deviceId.slice(0, 8), x.label]))");
    console.log("microphones the page sees:", JSON.stringify(mics));
  }
  updates.startup();
}

app.on("second-instance", () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});
app.on("window-all-closed", () => app.quit());
let closing = false;
app.on("before-quit", (e) => {
  if (closing || !crosstalk) return;
  e.preventDefault(); // (stop any AI that's still thinking, then quit)
  closing = true;
  crosstalk.close().finally(() => app.quit());
});

app.whenReady().then(start).catch((err) => {
  dialog.showErrorBox("CrossTalk couldn't start", String(err?.stack ?? err));
  app.quit();
});
