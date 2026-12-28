// CrossTalk as a desktop app: starts the chat inside this app (the same code `npm start` runs) and shows it in its own
// window instead of a browser tab. The chat is still saved in ~/.crosstalk, so the app and `npm start` share it, but
// only one can run at a time.
//
// The window only ever shows CrossTalk's own page. Links leave for the browser, the microphone is allowed for
// CrossTalk's page only (for dictation), notifications too (usage alerts), and every other permission is refused.

import { app, BrowserWindow, dialog, Menu, session, shell } from "electron";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/app.mjs";
import { detectAgents } from "../src/agents.mjs";
import { createUpdates } from "./updates.mjs";

const home = process.env.CROSSTALK_HOME || path.join(os.homedir(), ".crosstalk");
const PORT = Number(process.env.CROSSTALK_PORT) || 4777;

// (a test copy run from the project folder can keep its own app data, so it runs next to the installed app)
if (process.env.CROSSTALK_USER_DATA) app.setPath("userData", process.env.CROSSTALK_USER_DATA);
// (opening it again brings the open window forward instead: this second copy quits without starting anything, so it
// can't find the first one's port taken and show a wrong message)
const first = app.requestSingleInstanceLock();
if (!first) app.quit();

// Start-up and closing settings (~/.crosstalk/desktop.json): start with Windows (on unless turned off) and, when
// Windows starts it, start minimized (off), otherwise the window opens maximized; and the close button minimizes
// CrossTalk instead of quitting it (on). Quit CrossTalk in Settings always quits.
const desktopFile = path.join(home, "desktop.json");
const AT_LOGIN = "--at-login";
const DESKTOP_DEFAULTS = { startWithWindows: true, startMinimized: false, closeMinimizes: true };
function loadDesktop() {
  try {
    return { ...DESKTOP_DEFAULTS, ...JSON.parse(fs.readFileSync(desktopFile, "utf8")) };
  } catch {
    return { ...DESKTOP_DEFAULTS, firstRun: true };
  }
}
let desktopSettings = loadDesktop();
function saveDesktop() {
  fs.mkdirSync(home, { recursive: true });
  const { firstRun, ...keep } = desktopSettings;
  fs.writeFileSync(desktopFile, JSON.stringify(keep, null, 1));
}
// (only the installed app signs itself up to start with Windows: a copy run from the project folder would sign up
// Electron itself, and a test copy with its own app data would take the installed app's place)
// The entry in Windows' start-up list always has the same name. (Without a name, Electron names it after the app id
// of the moment, which changes once the window is made, so turning it off missed an entry made under the old name.)
const LOGIN_NAME = "CrossTalk";
const OLD_LOGIN_NAMES = ["electron.app.CrossTalk", "app.crosstalk.desktop"];
function applyLoginItem() {
  if (!app.isPackaged || process.env.CROSSTALK_USER_DATA) return;
  for (const name of OLD_LOGIN_NAMES) app.setLoginItemSettings({ openAtLogin: false, name });
  app.setLoginItemSettings({ openAtLogin: Boolean(desktopSettings.startWithWindows), args: [AT_LOGIN], name: LOGIN_NAME });
}
const desktop = {
  state: () => ({
    startWithWindows: Boolean(desktopSettings.startWithWindows),
    startMinimized: Boolean(desktopSettings.startMinimized),
    closeMinimizes: Boolean(desktopSettings.closeMinimizes),
    installed: app.isPackaged && !process.env.CROSSTALK_USER_DATA,
  }),
  set(change) {
    if (typeof change.startWithWindows === "boolean") desktopSettings.startWithWindows = change.startWithWindows;
    if (typeof change.startMinimized === "boolean") desktopSettings.startMinimized = change.startMinimized;
    if (typeof change.closeMinimizes === "boolean") desktopSettings.closeMinimizes = change.closeMinimizes;
    saveDesktop();
    applyLoginItem();
  },
  // (a notification about a new answer was clicked)
  show: () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  },
  quit: () => setImmediate(() => app.quit()), // (after the page has its answer)
};

let win = null;
let quitting = false; // (set once CrossTalk is really quitting, so the close button stops minimizing it)
let crosstalk = null;
let origin = "";
const windowKey = randomBytes(24).toString("hex"); // (only this window gets the chats: see app.mjs)

// Is something already answering on this port, and is it CrossTalk (started with `npm start`)?
async function crosstalkAt(port) {
  try {
    const page = await (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) })).text();
    return page.includes('name="crosstalk-secret"') || page.startsWith("Open CrossTalk with the link");
  } catch {
    return false;
  }
}

async function start() {
  Menu.setApplicationMenu(null);
  const updates = createUpdates({ home, onChange: () => crosstalk?.refresh() });
  const agents = await detectAgents();
  if (desktopSettings.firstRun) saveDesktop(); // (on by default: the first time the app runs, it signs up to start with Windows)
  applyLoginItem(); // (each start, so Windows' list matches the setting, also after an update moved the app)
  crosstalk = createApp({
    home,
    agents,
    updates,
    desktop,
    windowKey,
    version: app.getVersion(),
    // (the PC's own folder picker, in front of CrossTalk's window)
    pickFolder: async () => {
      const r = await dialog.showOpenDialog(win, { title: "Choose a folder", properties: ["openDirectory"] });
      return r.canceled ? null : r.filePaths[0];
    },
    // (a file link in the chat: picked out in File Explorer; only the owner's own folders are opened themselves)
    showInFolder: async (p, open) => {
      const problem = open ? await shell.openPath(p) : shell.showItemInFolder(p);
      if (problem) throw new Error(problem);
    },
  });
  let port;
  try {
    port = await crosstalk.listen(PORT);
  } catch (err) {
    if (!["EADDRINUSE", "EACCES"].includes(err.code)) throw err; // (EACCES: Windows keeps that port for itself)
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
  // (the microphone, for dictation, and notifications, for new answers and usage alerts; never the camera or anything else.
  // A 3D page can hold the mouse to look around, until Esc)
  ses.setPermissionRequestHandler((wc, permission, done, details) => done(ours(details.requestingUrl) && (permission === "notifications" || permission === "pointerLock" || (permission === "media" && !details.mediaTypes?.includes("video")))));
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => ours(requestingOrigin) && (permission === "notifications" || (permission === "media" && details?.mediaType !== "video")));

  // (never for the address of a web page an AI made)
  ses.webRequest.onBeforeSendHeaders({ urls: [`${origin}/*`] }, ({ url, requestHeaders }, done) => {
    if (!new URL(url).pathname.startsWith("/page/")) requestHeaders["X-Crosstalk-Window"] = windowKey;
    done({ requestHeaders });
  });

  // (a web page an AI made can't reach the internet: its rules stop everything but calls between browsers (WebRTC), which
  // ignore them. The window only ever needs CrossTalk itself, so anything else is sent to a proxy that isn't there)
  await ses.setProxy({ mode: "fixed_servers", proxyRules: "socks5://127.0.0.1:9", proxyBypassRules: "127.0.0.1" });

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
  win.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp"); // (with the proxy above: no WebRTC at all)
  if (process.platform === "win32") app.setAppUserModelId("app.crosstalk.desktop"); // (the installer's app id: so its notifications say CrossTalk)
  // (maximized, unless Windows started it and it's set to start minimized)
  const minimized = process.argv.includes(AT_LOGIN) && desktopSettings.startMinimized;
  win.once("ready-to-show", () => {
    if (minimized) win.showInactive(), win.minimize();
    else win.maximize(), win.show();
  });
  // Pictures and files from the chat (and any other link) open in the browser; the window stays on CrossTalk.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?:\/\/|mailto:)/i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    const to = new URL(url);
    if (to.origin !== origin || to.pathname !== "/") e.preventDefault(); // (a file from the chat never takes the window's place)
  });
  // The window's own process can crash (a graphics driver, too little memory). CrossTalk itself runs on, so the window
  // opens again. If it keeps crashing, it's left alone, and the close button closes it for good.
  let crashes = [];
  let broken = false;
  win.webContents.on("render-process-gone", (e, { reason }) => {
    if (quitting || reason === "clean-exit") return;
    crashes = [...crashes.filter((t) => Date.now() - t < 60_000), Date.now()];
    broken = crashes.length > 3;
    if (!broken) setTimeout(() => win?.loadURL(origin).catch(() => {}), 500);
  });
  // (the close button minimizes it when that's on, unless CrossTalk is quitting: Quit CrossTalk, an update
  // restarting it, or Windows shutting down)
  win.on("close", (e) => {
    if (quitting || broken || !desktopSettings.closeMinimizes) return;
    e.preventDefault();
    win.minimize();
  });
  win.on("query-session-end", () => (quitting = true));
  win.on("session-end", () => (quitting = true));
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
  quitting = true;
  if (closing || !crosstalk) return;
  e.preventDefault(); // (stop any AI that's still thinking, then quit)
  closing = true;
  // (if stopping takes too long, quit anyway: a CrossTalk left running with no window would keep the app from opening)
  const force = setTimeout(() => app.exit(0), 4000);
  crosstalk.close().finally(() => (clearTimeout(force), app.quit()));
});

app.whenReady().then(() => first && start()).catch((err) => {
  if (quitting) return app.exit(0); // (closed while it was still starting, as when Windows shuts down)
  dialog.showErrorBox("CrossTalk couldn't start", String(err?.stack ?? err));
  app.quit();
});
