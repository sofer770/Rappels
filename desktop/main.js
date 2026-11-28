// תזכורות למחשב Windows.
// התוכנה פותחת את אפליקציית התזכורות (אותה אפליקציה כמו באתר), נשארת ברקע כשסוגרים את החלון,
// נפתחת לבד עם הדלקת המחשב, ובזמן תזכורת מקפיצה את החלון הגדול מעל כל החלונות.
const { app, BrowserWindow, Tray, Menu, ipcMain, shell, session, nativeImage } = require('electron');
const path = require('path');

const APP_URL = 'https://tz.el-habriut.co.il/';
const APP_HOST = new URL(APP_URL).host;
const startHidden = process.argv.includes('--hidden');

app.setAppUserModelId('il.co.elhabriut.tizkorot');
// צליל התזכורת צריך לנגן גם בלי שמישהו לחץ קודם על החלון
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let win = null, tray = null, quitting = false, toldAboutTray = false, alarmActive = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(start);
}

function iconImage(size) {
  const img = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
  return size ? img.resize({ width: size, height: size }) : img;
}

function start() {
  // פתיחה אוטומטית עם הדלקת המחשב (ברקע, בלי חלון)
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] });

  // התראות ומיקרופון (להקלטת הערה קולית) מאושרים מראש
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(['notifications', 'media', 'clipboard-sanitized-write'].includes(perm)));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => ['notifications', 'media', 'clipboard-sanitized-write'].includes(perm));

  win = new BrowserWindow({
    width: 480, height: 820, minWidth: 360, minHeight: 500,
    show: false, icon: iconImage(), autoHideMenuBar: true, backgroundColor: '#ffffff',
    title: 'תזכורות',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      // השעון של התזכורות חייב להמשיך לרוץ גם כשהחלון מוסתר
      backgroundThrottling: false
    }
  });
  win.setMenu(null);
  win.loadURL(APP_URL);
  win.once('ready-to-show', () => { if (!startHidden) win.show(); });

  // אין אינטרנט בהפעלה הראשונה: מנסים שוב כל חצי דקה
  win.webContents.on('did-fail-load', (e, code, desc, url, isMain) => {
    if (isMain && code !== -3) setTimeout(() => win && !win.isDestroyed() && win.loadURL(APP_URL), 30000);
  });

  // קישורים חיצוניים (אתר, וואטסאפ, טלפון) נפתחים בדפדפן הרגיל
  win.webContents.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    try { if (new URL(url).host === APP_HOST) return; } catch (x) {}
    e.preventDefault(); openOutside(url);
  });

  // סגירת החלון רק מסתירה אותו. התוכנה ממשיכה לרוץ ולהקפיץ תזכורות.
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!toldAboutTray && tray) {
      toldAboutTray = true;
      try { tray.displayBalloon({ iconType: 'info', title: 'תזכורות ממשיכה לפעול', content: 'התזכורות יקפצו בזמן גם כשהחלון סגור. לפתיחה: לחיצה על הפעמון ליד השעון.' }); } catch (x) {}
    }
  });

  tray = new Tray(iconImage(32));
  tray.setToolTip('תזכורות');
  tray.on('click', () => showWindow());
  tray.on('double-click', () => showWindow());
  buildMenu();
}

function buildMenu() {
  const auto = app.getLoginItemSettings().openAtLogin;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'פתיחת תזכורות', click: () => showWindow() },
    { label: 'הפעלה עם הדלקת המחשב', type: 'checkbox', checked: auto, click: (item) => { app.setLoginItemSettings({ openAtLogin: item.checked, args: ['--hidden'] }); } },
    { type: 'separator' },
    { label: 'יציאה (התזכורות לא יקפצו)', click: () => { quitting = true; app.quit(); } }
  ]));
}

function openOutside(url) {
  if (/^(https?|mailto|tel|whatsapp):/i.test(url)) shell.openExternal(url);
}

function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// חלון התזכורת נפתח: מקפיצים את החלון מעל הכל
ipcMain.on('tz-alarm', () => {
  if (!win || win.isDestroyed()) return;
  alarmActive = true;
  win.setAlwaysOnTop(true, 'screen-saver');
  showWindow();
  win.moveTop();
  win.flashFrame(true);
});

// חלון התזכורת נסגר: החלון חוזר להיות חלון רגיל (אם אין תזכורת נוספת בתור)
ipcMain.on('tz-alarm-close', () => {
  alarmActive = false;
  setTimeout(() => {
    if (alarmActive || !win || win.isDestroyed()) return;
    win.setAlwaysOnTop(false);
    win.flashFrame(false);
  }, 800);
});

ipcMain.on('tz-show', () => showWindow());

app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', (e) => { /* נשארים ברקע */ });
