const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, Menu, dialog, ipcMain, session, shell, systemPreferences } = require('electron');
const { startServer } = require('./desktop/server');

// `npm start` keeps using the Python server on 8080. The installed app has no
// Python or repo, so it serves its own bundled files. GHOST_EMBEDDED=1 tests that path.
const useEmbeddedServer = app.isPackaged || process.env.GHOST_EMBEDDED === '1';
let appOrigin = 'http://localhost:8080';

// Enforce single instance lock to prevent duplicate HUD windows
const gotTheLock = app.requestSingleInstanceLock();

let hudWindow = null;

// The Python server reads the repo's .env; the installed app keeps its own.
const envFilePath = () => path.join(useEmbeddedServer ? app.getPath('userData') : __dirname, '.env');

const ENV_TEMPLATE = `# Ghost HUD API keys. Save this file when done. The installed app picks changes up at once.
# Deepgram: live transcription. Gemini: advice on each statement.
DEEPGRAM_API_KEY=your_deepgram_key_here
GEMINI_API_KEY=your_gemini_key_here
`;

function editApiKeys() {
  const file = envFilePath();
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, ENV_TEMPLATE, { mode: 0o600 });
  }
  // TextEdit by name: macOS has no default app for dotfiles.
  require('child_process').execFile('/usr/bin/open', ['-a', 'TextEdit', file], (error) => {
    if (error) shell.showItemInFolder(file);
  });
}

function buildMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Edit API Keys…', accelerator: 'Cmd+,', click: editApiKeys },
        { type: 'separator' },
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'close' }] },
    { role: 'help', submenu: [{ label: 'Ghost on GitHub', click: () => shell.openExternal('https://github.com/idklevi/ghost') }] },
  ]));
}

function configurePermissions() {
  // Only the app's own page may use the microphone. Everything else is refused.
  session.defaultSession.setPermissionRequestHandler(async (contents, permission, callback) => {
    const own = contents.getURL().startsWith(appOrigin + '/');
    if (!own || permission !== 'media') return callback(false);
    callback(process.platform === 'darwin' ? await systemPreferences.askForMediaAccess('microphone') : true);
  });
}

function createWindow() {
  if (hudWindow && !hudWindow.isDestroyed()) {
    if (hudWindow.isMinimized()) hudWindow.restore();
    hudWindow.focus();
    return hudWindow;
  }

  hudWindow = new BrowserWindow({
    width: 420,
    height: 640,
    resizable: false,
    frame: false,
    transparent: true, // the page draws the 16px rounded frame from the design
    alwaysOnTop: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  // Web links open in the browser, never inside the HUD.
  hudWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  hudWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(appOrigin + '/')) event.preventDefault();
  });

  // Ensure window stays pinned above full-screen Zoom/Teams/Meet windows on macOS
  hudWindow.setAlwaysOnTop(true, 'screen-saver');
  if (hudWindow.setVisibleOnAllWorkspaces) {
    hudWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    // macOS drops the Dock icon and menu bar for full-screen overlays; bring them back.
    if (app.dock) app.dock.show();
  }

  // Load application with retry in case backend server is initializing
  const loadApp = () => {
    if (!hudWindow || hudWindow.isDestroyed()) return;
    hudWindow.loadURL(appOrigin + '/index.html').catch(() => {
      setTimeout(loadApp, 250);
    });
  };
  loadApp();

  hudWindow.on('closed', () => {
    hudWindow = null;
    app.quit();
  });

  return hudWindow;
}

if (!gotTheLock) {
  // If another instance is running, exit immediately
  app.quit();
} else {
  app.on('second-instance', () => {
    // Focus the existing singleton window
    if (hudWindow && !hudWindow.isDestroyed()) {
      if (hudWindow.isMinimized()) hudWindow.restore();
      hudWindow.focus();
    }
  });

  // IPC listeners for HUD controls
  ipcMain.on('minimize-hud', () => {
    if (hudWindow && !hudWindow.isDestroyed()) {
      hudWindow.minimize();
    }
  });

  ipcMain.on('close-hud', () => {
    if (hudWindow && !hudWindow.isDestroyed()) {
      hudWindow.close();
    }
  });

  ipcMain.on('edit-api-keys', editApiKeys);

  app.whenReady().then(async () => {
    if (useEmbeddedServer) {
      try {
        appOrigin = (await startServer({ root: __dirname, envPath: envFilePath() })).origin;
      } catch (error) {
        dialog.showErrorBox('Ghost HUD could not start', error.message);
        return app.quit();
      }
      fs.watchFile(envFilePath(), { interval: 1000 }, () => {
        if (hudWindow && !hudWindow.isDestroyed()) hudWindow.webContents.send('api-keys-changed');
      });
    }
    buildMenu();
    configurePermissions();
    // Escape closes the HUD from index.html, only while the HUD has focus.
    // A global shortcut would take Escape away from every other app.
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
