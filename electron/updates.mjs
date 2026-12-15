// Updates for the installed app, from Crosstalk's releases on GitHub (no server of our own). With "Check for updates
// automatically" on (the default), the app checks a little after it starts and every 6 hours, downloads a new version
// in the background, and offers to restart into it (it also installs when the app is next closed). With it off,
// nothing is checked until the user clicks "Check now". The choice is saved in ~/.crosstalk/settings.json.

import { app } from "electron";
import fs from "node:fs";
import path from "node:path";
import updater from "electron-updater";

const { autoUpdater } = updater;
const SIX_HOURS = 6 * 60 * 60 * 1000;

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
    timer = auto() && configured ? setInterval(check, SIX_HOURS) : null;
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
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(settings, null, 1));
      autoUpdater.autoInstallOnAppQuit = settings.autoUpdate;
      schedule();
      onChange();
    },
    install() {
      if (state.status === "ready") setImmediate(() => autoUpdater.quitAndInstall());
    },
  };
}
