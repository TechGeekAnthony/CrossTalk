// Updates for the installed app, from CrossTalk's releases on GitHub (no server of our own). With "Check for updates
// automatically" on (the default), the app checks a little after it starts and every 4 hours, downloads a new version
// in the background, and a small notice next to Feedback (and Settings' "Check for updates" button) offers to update now.
// CrossTalk never restarts by itself: a downloaded update installs only when the user clicks Update, or else quietly
// when they next quit CrossTalk (Quit, or Windows shutting down), and the next start is the new version. With it off, nothing is checked until the user clicks that button, which then downloads the update the
// same way. Updating installs quietly and opens CrossTalk again. The choice is saved in ~/.crosstalk/settings.json.

import { app } from "electron";
import fs from "node:fs";
import path from "node:path";
import updater from "electron-updater";

const { autoUpdater } = updater;
const FOUR_HOURS = 4 * 60 * 60 * 1000;

export function createUpdates({ home, onChange }) {
  const file = path.join(home, "settings.json");
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  const auto = () => settings.autoUpdate !== false;
  // (only an installed copy can update itself, and only once the installer was built with a GitHub repo to check)
  const configured = app.isPackaged && fs.existsSync(path.join(process.resourcesPath, "app-update.yml"));
  const state = { status: "idle", newVersion: null, progress: 0, error: null, checkedAt: null };
  let timer = null;

  const set = (changes) => {
    Object.assign(state, changes);
    onChange();
  };
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = null;
  autoUpdater.on("checking-for-update", () => set({ status: "checking", error: null }));
  autoUpdater.on("update-not-available", () => set({ status: "up-to-date", checkedAt: Date.now() }));
  autoUpdater.on("update-available", (info) => set({ status: "downloading", newVersion: info.version, progress: 0, checkedAt: Date.now() }));
  autoUpdater.on("download-progress", (p) => set({ progress: Math.round(p.percent) }));
  autoUpdater.on("update-downloaded", (info) => set({ status: "ready", newVersion: info.version, progress: 100 }));
  autoUpdater.on("error", (err) => set({ status: "error", error: `Couldn't check for updates: ${String(err?.message ?? err).split("\n")[0]}` }));

  function check() {
    if (!configured || state.status === "checking" || state.status === "downloading" || state.status === "ready") return;
    autoUpdater.checkForUpdates().catch(() => {}); // (errors arrive through the "error" event)
  }
  function schedule() {
    clearInterval(timer);
    timer = auto() && configured ? setInterval(check, FOUR_HOURS) : null;
  }

  return {
    state: () => ({ available: configured, auto: auto(), ...state }),
    startup() {
      schedule();
      if (auto()) setTimeout(check, 15_000);
    },
    check,
    setAuto(on) {
      settings.autoUpdate = Boolean(on);
      // (the chat's own settings share this file: read it again and change only this one)
      let saved = {};
      try {
        saved = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {}
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ ...saved, autoUpdate: settings.autoUpdate }, null, 1));
      schedule();
      onChange();
    },
    install() {
      // (quietly, with no installer windows, and CrossTalk opens again once the new version is in)
      if (state.status === "ready") setImmediate(() => autoUpdater.quitAndInstall(true, true));
    },
  };
}
