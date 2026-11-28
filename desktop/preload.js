// גשר קטן בין אפליקציית התזכורות לבין תוכנת Windows.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('TZDesktop', {
  platform: 'windows',
  show: () => ipcRenderer.send('tz-show')
});

// האפליקציה מודיעה כשחלון תזכורת נפתח או נסגר
document.addEventListener('tz:alarm', () => ipcRenderer.send('tz-alarm'));
document.addEventListener('tz:alarm-close', () => ipcRenderer.send('tz-alarm-close'));
