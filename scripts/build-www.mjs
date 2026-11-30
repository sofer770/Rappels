// מעתיק את קבצי האפליקציה לתיקייה www עבור אפליקציית האנדרואיד, ומוסיף את Capacitor ו-native.js.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const out = path.join(root, 'www');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out);
const files = ['index.html', 'styles.css', 'app.js', 'schedule.js', 'store.js', 'sync.js', 'sounds.js', 'holidays.js', 'config.js', 'native.js', 'voice-note.js', 'track.js', 'manifest.json', 'logo.png', 'icon-192.png', 'badge.png', 'apple-touch-icon.png', 'icon-maskable-512.png'];
for (const f of files) fs.copyFileSync(path.join(root, f), path.join(out, f));
fs.copyFileSync(path.join(root, 'node_modules/@capacitor/core/dist/capacitor.js'), path.join(out, 'capacitor.js'));
let html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
if (!html.includes('<script src="config.js"></script>')) throw new Error('index.html: config.js script tag not found');
html = html.replace('<script src="config.js"></script>', '<script src="capacitor.js"></script>\n<script src="config.js"></script>');
if (!html.includes('<script src="app.js"></script>')) throw new Error('index.html: app.js script tag not found');
html = html.replace('<script src="app.js"></script>', '<script src="native.js"></script>\n<script src="app.js"></script>');
// בלי manifest של אתר בתוך האפליקציה
html = html.replace(/<link rel="manifest"[^>]*>\s*/, '');
fs.writeFileSync(path.join(out, 'index.html'), html);
// מספר הגרסה וטביעת אצבע של החלק ה"מקומי" (Java, תוספים). אם היא לא השתנתה, האפליקציה יכולה להתעדכן לבד
// מקובץ zip של קבצי האתר בלבד, בלי התקנה מחדש. אם היא השתנתה, צריך קובץ APK חדש.
function nativeHash() {
  const h = crypto.createHash('sha256');
  const files = execSync('git ls-files android capacitor.config.json scripts/patch-alarms.cjs', { cwd: root }).toString().split('\n')
    .filter((f) => f && !f.startsWith('android/app/src/main/assets/')).sort();
  for (const f of files) { h.update(f + '\0'); h.update(fs.readFileSync(path.join(root, f))); }
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')).packages || {};
  for (const k of Object.keys(lock).filter((k) => /^node_modules\/@(capacitor|capgo|capacitor-community)\//.test(k)).sort()) h.update(k + '@' + lock[k].version + '\0');
  return h.digest('hex').slice(0, 16);
}
const build = Number(process.env.GITHUB_RUN_NUMBER || 0);
fs.writeFileSync(path.join(out, 'build.json'), JSON.stringify({ version: '2.0.' + build, build, nativeHash: nativeHash() }) + '\n');
console.log('www ready:', fs.readdirSync(out).length, 'files');
