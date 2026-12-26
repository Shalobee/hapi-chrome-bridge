// v0.9.79 STT bootstrap logic. MUST be an external file: MV3's default extension-page CSP
// (script-src 'self') blocks inline <script>, so the previous inline version never executed.
const msg = document.getElementById("msg");
const openBtn = document.getElementById("open");
const retry = document.getElementById("retry");
const id = chrome.runtime.id;
document.getElementById("extid").textContent = id;

const state = async () => { try { return (await navigator.permissions.query({ name: "microphone" })).state; } catch (_) { return "unknown"; } };

async function check() {
  const s = await state();
  if (s === "granted") {
    msg.className = "ok";
    msg.textContent = "✅ Microphone access granted. Close this tab and click 🎤 in the side panel.";
    return true;
  }
  msg.className = "";
  msg.textContent = "Not granted yet (state: " + s + "). Set Microphone = Allow on the page that opens, then this updates by itself.";
  return false;
}

openBtn.onclick = () => {
  const url = "chrome://settings/content/siteDetails?site=" + encodeURIComponent("chrome-extension://" + id + "/");
  chrome.tabs.create({ url }, () => { void chrome.runtime.lastError; });   // open-only; we never script the settings page
};
retry.onclick = check;

// Best case a direct getUserMedia still prompts and grants; try quietly, but the settings path is the reliable one.
try { navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => { s.getTracks().forEach((t) => t.stop()); check(); }).catch(() => {}); } catch (_) {}

check();
setInterval(check, 1500);   // flips to ✅ the moment the user sets Allow in the settings tab
