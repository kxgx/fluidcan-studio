import { currentHttpBase, currentMode, currentSerial, getDeviceConfig, httpPut } from "../core/transport.js";
import { patch } from "../core/store.js";
import { renderVisualConfig, validateConfigYaml } from "./config-editor.js";

const $ = (id) => document.getElementById(id);

// Only allow uploading a config that was actually read from the device in this
// session.  Without this guard the HTML placeholder text could be uploaded as
// YAML (serde_yaml accepts a bare scalar) and overwrite config.yaml.
let configLoaded = false;
let configLoadedFor = "";
let lastLoadedYaml = "";
let lastBackupYaml = "";
const BACKUP_KEY = "fluidcan.config.deviceBackup";

function saveBackup(yaml) {
  try {
    localStorage.setItem(BACKUP_KEY, JSON.stringify({
      yaml,
      savedAt: new Date().toISOString(),
      source: currentHttpBase() || currentSerial() || "unknown",
    }));
    return true;
  } catch {
    return false;
  }
}

function readBackup() {
  try {
    const raw = localStorage.getItem(BACKUP_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    return data && typeof data.yaml === "string" && data.yaml.trim() ? data : null;
  } catch {
    return null;
  }
}

function currentLinkKey() {
  const mode = currentMode();
  if (mode === "http") return "http:" + currentHttpBase();
  if (mode === "serial") return "serial:" + currentSerial();
  return "";
}

export function resetConfigState() {
  configLoaded = false;
  configLoadedFor = "";
  lastLoadedYaml = "";
  lastBackupYaml = "";
  const text = $("configText");
  if (text) text.value = "";
  renderVisualConfig("");
  const msg = $("cfgMsg");
  if (msg) msg.textContent = "--";
}

export async function loadConfig() {
  $("cfgMsg").textContent = "读取中...";
  configLoaded = false;
  const expectedLink = currentLinkKey();
  try {
    const j = await getDeviceConfig();
    const yaml = j && typeof j.yaml === "string" ? j.yaml : "";
    if (!yaml) throw new Error("设备返回的配置不是 YAML 文本");
    if (!expectedLink || currentLinkKey() !== expectedLink) {
      throw new Error("设备已切换，请重新读取配置");
    }
    $("configText").value = yaml;
    renderVisualConfig(yaml);
    configLoaded = true;
    configLoadedFor = expectedLink;
    lastLoadedYaml = yaml;
    lastBackupYaml = "";
    saveBackup(yaml);
    $("cfgMsg").textContent = `已读取 ${yaml.length} 字节`;
    return j;
  } catch (e) {
    $("cfgMsg").textContent = "读取失败";
    throw e;
  }
}

export function downloadConfig() {
  // Prefer the snapshot read from the device: after visual edits the textarea
  // contains the draft, while the overwrite confirmation asks the user to back
  // up the config that is currently on the device.
  const yaml = lastLoadedYaml || $("configText")?.value || "";
  if (!yaml.trim()) {
    $("cfgMsg").textContent = "没有可下载的配置";
    throw new Error("没有可下载的配置");
  }
  // Persist a copy before relying on the download anchor.  This also works on
  // desktop WebViews where anchor downloads may not reach the filesystem.
  if (!saveBackup(yaml)) {
    $("cfgMsg").textContent = "备份写入失败，已拒绝上传";
    throw new Error("备份写入失败");
  }
  const blob = new Blob([yaml], { type: "application/yaml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `config-device-${new Date().toISOString().replace(/[:.]/g, "-")}.yaml`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  lastBackupYaml = lastLoadedYaml || yaml;
  $("cfgMsg").textContent = "设备当前配置已下载备份（不含未上传修改）";
}

export function restoreConfigBackup() {
  if (!configLoaded || !configLoadedFor || currentLinkKey() !== configLoadedFor) {
    $("cfgMsg").textContent = "请先读取当前设备配置，再恢复备份";
    throw new Error("请先读取当前设备配置");
  }
  const backup = readBackup();
  if (!backup) {
    $("cfgMsg").textContent = "没有可恢复的备份";
    throw new Error("没有可恢复的备份");
  }
  $("configText").value = backup.yaml;
  renderVisualConfig(backup.yaml);
  $("cfgMsg").textContent = "已恢复会话备份到编辑器，未上传";
}

export async function restoreConfigFile(event) {
  if (!configLoaded || !configLoadedFor || currentLinkKey() !== configLoadedFor) {
    $("cfgMsg").textContent = "请先读取当前设备配置，再导入备份";
    throw new Error("请先读取当前设备配置");
  }
  const file = event?.target?.files?.[0];
  if (!file) return;
  const yaml = await file.text();
  if (!yaml.trim()) {
    $("cfgMsg").textContent = "备份文件为空";
    throw new Error("备份文件为空");
  }
  $("configText").value = yaml;
  renderVisualConfig(yaml);
  event.target.value = "";
  $("cfgMsg").textContent = "备份已导入编辑器，未上传；上传前请先下载当前设备配置";
}

export async function saveConfig() {
  if (!configLoaded || !configLoadedFor || currentLinkKey() !== configLoadedFor) {
    $("cfgMsg").textContent = "请先在当前设备读取配置";
    throw new Error("请先在当前设备读取配置");
  }
  if (currentMode() !== "http") {
    $("cfgMsg").textContent = "串口模式不支持上传配置，请用 WiFi 连接";
    throw new Error("串口模式不支持上传配置，请用 WiFi 连接");
  }
  const expectedBase = currentHttpBase();
  const yaml = $("configText").value;
  // Refuse to upload an empty/garbage editor state (e.g. "undefined" left by a
  // malformed read) so a bad response can never overwrite the device config.
  if (typeof yaml !== "string" || !yaml.trim() || yaml.trim() === "undefined") {
    $("cfgMsg").textContent = "未读取到有效配置，已拒绝上传";
    throw new Error("未读取到有效配置，已拒绝上传");
  }
  const validation = validateConfigYaml(yaml);
  if (!validation.ok) {
    const message = "配置校验失败：" + validation.errors.join("；");
    $("cfgMsg").textContent = message;
    throw new Error(message);
  }
  if (lastLoadedYaml && yaml !== lastLoadedYaml) {
    if (lastBackupYaml !== lastLoadedYaml) {
      const message = "配置已修改，请先点“下载备份”保存当前设备配置";
      $("cfgMsg").textContent = message;
      throw new Error(message);
    }
    if (!window.confirm("配置已修改并已下载设备配置备份。确认覆盖设备配置？")) {
      $("cfgMsg").textContent = "已取消上传";
      throw new Error("已取消上传");
    }
  }
  if (/write_microsteps:\s*true/i.test(yaml) && !window.confirm("配置包含 write_microsteps: true，会持久写入驱动器 NVRAM。确认上传？")) {
    $("cfgMsg").textContent = "已取消上传";
    throw new Error("已取消上传");
  }
  $("cfgMsg").textContent = "上传中...";
  try {
    const j = await httpPut("/config", { yaml, expected_base: expectedBase });
    // The uploaded YAML is not active until the controller restarts, and it may
    // have removed the lumen: section.  Invalidate the cached config gate so
    // G28 cannot be authorized from the previous config.
    patch({ driverLayout: null, lumenConfigured: false });
    configLoaded = false;
    configLoadedFor = "";
    lastLoadedYaml = yaml;
    lastBackupYaml = "";
    $("cfgMsg").textContent = "上传成功，请重启并重新读取配置后再执行 G28";
    return j;
  } catch (e) {
    $("cfgMsg").textContent = "上传失败";
    throw e;
  }
}
