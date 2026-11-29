import { state, subscribe } from "../core/store.js";
import { maxFeedForAxes } from "../core/drivers.js";
import {
  clampFeed,
  directionLabel,
  directionToJog,
  gamepadButtonDirection,
  gamepadStickDirection,
  isTypingTarget,
  keyboardDirection,
  makeDirectionStabilizer,
  normalizePlane,
  planeAxes,
  stickDirection,
  gamepadDigitalVector,
  gamepadStickVector,
  mergeGamepadVector,
  keyboardVector,
  mergeVector,
  stickVector,
  vectorIsZero,
  vectorLabel,
  vectorToJog,
  zeroVector,
} from "../core/direction.js";
import { getStatus, httpGet, httpPost, jogStart, jogStop, jogStopBeacon } from "../core/transport.js";
import { nativeGamepads, startNativeGamepadSource } from "../core/gamepad-source.js";

const GAMEPAD_POLL_MS = 80;

const $ = (id) => document.getElementById(id);

let initialized = false;
let enabled = false;
let active = null; // { vector, source, feed, token }
let pendingStart = null; // latest input rejected while a stop was confirming
let inputRevision = 0; // increments on every requested input change
let jogToken = 0;
let rearmTimer = null;
let stopPending = false;
let stopRequested = false;
let stopRetryTimer = null;
let feedRestartTimer = null;
let commandLock = Promise.resolve();
let lastLayout = null;
let rawMaxFeed = null;

function serialized(fn) {
  const next = commandLock.then(fn, fn);
  commandLock = next.catch(() => {});
  return next;
}
let gamepadTimer = null;
let lastGamepadButton = null;
let gamepadArmed = true;
let analogGamepadDirection = null;
let analogStickDirection = null;
let virtualVector = zeroVector();
const virtualPressed = new Map();
let virtualStickPart = zeroVector();
let virtualStickPointer = null;
const heldKeys = new Map();
const gamepadStabilizer = makeDirectionStabilizer(2);
const stickStabilizer = makeDirectionStabilizer(2);

function status(text, kind = "") {
  const el = $("dpadStatus");
  if (!el) return;
  el.textContent = text;
  el.className = "pill" + (kind ? ` ${kind}` : "");
}

function configMaxFeed() {
  // One speed slider feeds combined X/Y/Z motion; use the most restrictive of
  // the three axes.  The value comes from the device's config.yaml.  The
  // 1000 fallback is used only before the layout has been loaded.
  // Axis.h defaults _maxRate to 1000 mm/min when config omits max_rate.
  // maxFeedForAxes skips axes that do not exist in the loaded layout, so this
  // fallback only applies to axes that exist but omit an explicit limit.
  const max = maxFeedForAxes(state.driverLayout, ["X", "Y", "Z"], 1000);
  return Number.isFinite(max) && max > 0 ? max : 1000;
}

// rawMaxFeed is the operator's saved ceiling; currentMaxFeed is what the
// current plane/config allows.  Keeping them separate means a low-cap plane
// (e.g. XZ with Z=600) does not permanently overwrite a 5000 setting when the
// user returns to XY or after a restart.
function setRawMaxFeed(value) {
  const raw = Number(value);
  if (Number.isFinite(raw) && raw > 0) rawMaxFeed = Math.max(1, raw);
}

function rawCeiling() {
  // Until the operator explicitly sets a ceiling, use the firmware config's
  // axis limit instead of a hard-coded 3000.
  return Number.isFinite(rawMaxFeed) && rawMaxFeed > 0 ? rawMaxFeed : configMaxFeed();
}

function currentMaxFeed() {
  return clampFeed(Math.min(rawCeiling(), configMaxFeed()), configMaxFeed());
}

function syncFeedInputs() {
  const cap = configMaxFeed();
  const input = $("dpadMaxFeed");
  const slider = $("dpadFeed");
  if (input) {
    input.max = String(cap);
    input.value = String(currentMaxFeed());
  }
  if (slider) {
    slider.max = String(cap);
    slider.value = String(clampFeed(slider.value, cap));
  }
  updateFeedLabel();
}

function currentFeed() {
  return clampFeed($("dpadFeed")?.value, currentMaxFeed());
}

function updateFeedLabel() {
  const value = $("dpadFeedValue");
  if (value) value.textContent = `${Math.round(currentFeed())} mm/min`;
  const slider = $("dpadFeed");
  if (slider) slider.max = String(currentMaxFeed());
}

function applyFeedLimit() {
  const input = $("dpadMaxFeed");
  const slider = $("dpadFeed");
  if (input) setRawMaxFeed(input.value);
  const max = currentMaxFeed();
  if (input) {
    input.max = String(configMaxFeed());
    input.value = String(max);
  }
  if (slider) {
    slider.max = String(max);
    slider.value = String(clampFeed(slider.value, max));
  }
  updateFeedLabel();
  try {
    localStorage.setItem("fluidcan.jogMaxFeed", String(rawCeiling()));
  } catch {
    /* storage unavailable */
  }
  void httpPost("/settings", { jog_max_feed: rawCeiling() }).catch(() => {});
  if (canRestartForFeed()) void startContinuous(active.vector, active.source, currentFeed());
}

function layoutHasAxes(vector) {
  const layout = state.driverLayout;
  if (!layout || !Array.isArray(layout.axes) || !layout.axes.length) return false;
  return ["X", "Y", "Z"].every((axis) => !vector[axis] || layout.axes.includes(axis));
}


// Software no longer imposes position limits.  The firmware is the single
// authority for soft limits and endstops; send one relative jog for the travel
// span and stop it with a realtime JogCancel.
function continuousStep(vector, feed) {
  const filtered = zeroVector();
  let maxTravel = 0;
  for (const axis of ["X", "Y", "Z"]) {
    const sign = vector[axis];
    if (!sign) continue;
    filtered[axis] = sign;
    const travel = Number(state.driverLayout?.axisTravel?.[axis]);
    if (Number.isFinite(travel) && travel > maxTravel) maxTravel = travel;
  }
  if (vectorIsZero(filtered)) return { command: "" };
  // Follow the FluidNC WebUI model: send one long relative jog and let a
  // single JogCancel stop it.  The firmware soft limits clamp the target.
  const distance = Math.max(1, maxTravel || 25);
  return { command: vectorToJog(filtered, Number(distance.toFixed(3)), feed) };
}


function clearRearm() {
  if (rearmTimer) {
    clearTimeout(rearmTimer);
    rearmTimer = null;
  }
}

function clearFeedRestart() {
  if (feedRestartTimer) {
    clearTimeout(feedRestartTimer);
    feedRestartTimer = null;
  }
}

function canRestartForFeed() {
  return Boolean(active) && !stopRequested && !stopPending;
}

function scheduleStopRetry() {
  if (stopRetryTimer) return;
  stopRetryTimer = setTimeout(() => {
    stopRetryTimer = null;
    if (stopPending) void stopContinuous("重试停止", null, false);
  }, 1000);
}

function clearStopRetry() {
  if (stopRetryTimer) {
    clearTimeout(stopRetryTimer);
    stopRetryTimer = null;
  }
}

function canMove() {
  if (!enabled) {
    status("未启用", "warn2");
    return false;
  }
  if (!state.connected) {
    status("未连接", "bad");
    return false;
  }
  return true;
}

function statusIsReady(text) {
  return /^<Idle/.test(String(text || "").trim());
}

async function machineSnapshot() {
  try {
    const snapshot = await getStatus();
    return { ready: statusIsReady(snapshot.state) };
  } catch {
    return { ready: false, mpos: "--" };
  }
}

async function confirmIdle(timeoutMs = 600) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const snapshot = await getStatus();
      if (statusIsReady(snapshot.state)) return true;
      if (Date.now() >= deadline) return false;
    } catch {
      if (Date.now() >= deadline) return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function doStartContinuous(vector, source, feed) {
  if (!canMove() || vectorIsZero(vector)) return;
  if (!(feed > 0)) {
    status("速度无效", "bad");
    return;
  }
  if (!layoutHasAxes(vector)) {
    status("缺少轴配置", "bad");
    return;
  }
  const revision = inputRevision;
  if (active) {
    // Standard jogging: cancel the active jog and start the new direction
    // immediately.  Do not wait for Idle and do not queue a second segment.
    active = null;
    ++jogToken;
    clearRearm();
    clearFeedRestart();
    try {
      await jogStop();
    } catch {
      status("停止失败", "bad");
      return;
    }
    if (revision !== inputRevision) return;
  }
  const step = continuousStep(vector, feed);
  if (!step.command) {
    status("无可用轴", "warn2");
    return;
  }
  if (stopRequested) {
    stopRequested = false;
    return;
  }
  const token = ++jogToken;
  active = { vector: { ...vector }, source, feed, token };
  stopPending = false;
  status(`移动中 ${vectorLabel(vector)}`, "ok");
  try {
    await jogStart(step.command);
    if (jogToken !== token || !active || active.token !== token) {
      await jogStop().catch(() => {});
      return;
    }
    // A release that happened while /jog/start was in flight must cancel
    // immediately, even though the queued stop will follow.
    if (stopRequested) {
      active = null;
      await jogStop().catch(() => {});
      return;
    }
  } catch {
    if (active?.token === token) active = null;
    await jogStop().catch(() => {});
    status("点动失败", "bad");
  }
}

async function doStopContinuous(reason = "松开", owner = null) {
  if (owner && active?.source !== owner) return true;
  if (!active) {
    stopRequested = false;
    return true;
  }
  active = null;
  ++jogToken;
  clearRearm();
  clearFeedRestart();
  stopPending = false;
  const token = jogToken;
  try {
    await jogStop();
    stopRequested = false;
    status("已停止", "ok");
    // 0x85 is fire-and-forget.  Repeat it once if no new direction started;
    // harmless when the machine is already Idle.
    setTimeout(() => {
      if (jogToken === token && !active) void jogStop().catch(() => {});
    }, 300);
    return true;
  } catch {
    stopRequested = false;
    status("停止失败", "bad");
    setTimeout(() => {
      if (jogToken === token && !active) void jogStop().catch(() => {});
    }, 300);
    return false;
  }
}

function startContinuous(vector, source, feed = currentFeed()) {
  inputRevision += 1;
  stopRequested = false;
  clearStopRetry();
  return serialized(() => doStartContinuous(vector, source, feed));
}

function clearPendingStart(source = null) {
  if (!pendingStart) return;
  if (!source || pendingStart.source === source) pendingStart = null;
}

function stopContinuous(reason = "松开", owner = null, bumpRevision = true) {
  if (bumpRevision) inputRevision += 1;
  if (!owner || active?.source === owner) stopRequested = true;
  return serialized(() => doStopContinuous(reason, owner));
}

export async function stopDirectionJog() {
  heldKeys.clear();
  virtualPressed.clear(); virtualStickPart = zeroVector(); virtualVector = zeroVector();
  virtualStickPointer = null;
  analogStickDirection = null;
  pendingStart = null;
  resetGamepadHold();
  await stopContinuous("离开控制页");
}

function setEnabled(next) {
  enabled = Boolean(next);
  const fieldset = $("dpadFieldset");
  if (fieldset) fieldset.disabled = !enabled;
  const checkbox = $("dpadEnable");
  if (checkbox) checkbox.checked = enabled;
  if (!enabled) {
    clearFeedRestart();
    heldKeys.clear();
    lastGamepadButton = null;
    analogGamepadDirection = null;
    analogStickDirection = null;
    gamepadStabilizer(null);
    stickStabilizer(null);
    virtualStickPointer = null;
    virtualPressed.clear(); virtualStickPart = zeroVector(); virtualVector = zeroVector();
    stopGamepadPoll();
    resetStickVisual();
    pendingStart = null;
    void stopContinuous("禁用");
    status("未启用", "warn2");
  } else {
    startGamepadPoll();
    status(state.connected ? "方向键已启用" : "等待连接设备", state.connected ? "ok" : "warn2");
  }
}

function heldKeyboardVector() {
  const vector = zeroVector();
  for (const part of heldKeys.values()) mergeVector(vector, part);
  return vector;
}

function keyboardHandler(event) {
  if (!enabled || !state.connected) return;
  const view = $("view-control");
  if (!view || !view.classList.contains("active")) return;
  if (event.ctrlKey || event.altKey || event.metaKey) return;
  if (isTypingTarget(event.target)) return;
  const wasd = Boolean($("dpadWasd")?.checked);
  const keyId = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const part = keyboardVector(keyId, { wasd });
  if (!part) return;
  event.preventDefault();
  if (event.repeat || heldKeys.has(keyId)) return;
  heldKeys.set(keyId, part);
  void startContinuous(heldKeyboardVector(), "键盘");
}

function keyboardRelease(event) {
  const keyId = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (!heldKeys.has(keyId)) return;
  heldKeys.delete(keyId);
  const vector = heldKeyboardVector();
  if (vectorIsZero(vector)) {
    clearPendingStart("键盘");
    void stopContinuous("键盘松开", "键盘");
    return;
  }
  void startContinuous(vector, "键盘");
}

function virtualPart(target) {
  const dir = target.closest?.("[data-dir]")?.dataset.dir;
  if (dir === "left") return { X: -1 };
  if (dir === "right") return { X: 1 };
  if (dir === "up") return { Y: 1 };
  if (dir === "down") return { Y: -1 };
  const z = target.closest?.("[data-z]")?.dataset.z;
  if (z === "+") return { Z: 1 };
  if (z === "-") return { Z: -1 };
  return null;
}

function virtualVectorNow() {
  const vector = zeroVector();
  for (const part of virtualPressed.values()) mergeVector(vector, part);
  mergeVector(vector, virtualStickPart);
  return vector;
}

function applyVirtualPresses() {
  const vector = virtualVectorNow();
  virtualVector = vector;
  if (vectorIsZero(vector)) {
    // No owner: a start from this virtual source may still be queued in the
    // serialized command lock.  The unconditional stop sets stopRequested so
    // that queued start aborts instead of running after the finger is released.
    clearPendingStart("虚拟");
    clearPendingStart("虚拟手柄");
    void stopContinuous("虚拟松开", "虚拟");
    if (virtualStickPointer === null) void stopContinuous("虚拟手柄松开", "虚拟手柄");
    return;
  }
  const source = virtualStickPointer ? "虚拟手柄" : "虚拟";
  // The analog stick emits on every pointermove; only restart when the
  // quantized axis vector or source actually changed.
  if (active && active.source === source && vectorLabel(active.vector) === vectorLabel(vector)) return;
  void startContinuous(vector, source);
}

function bindVirtualButtons() {
  const pad = $("dpadPad");
  const zBox = $("dpadZ");
  if (!pad && !zBox) return;
  const onDown = (event) => {
    if (!enabled || !state.connected) return;
    if (event.button != null && event.button !== 0) return;
    const part = virtualPart(event.target);
    if (!part) return;
    event.preventDefault();
    virtualPressed.set(event.pointerId, part);
    event.target.setPointerCapture?.(event.pointerId);
    applyVirtualPresses();
  };
  const onUp = (event) => {
    if (!virtualPressed.has(event.pointerId)) return;
    virtualPressed.delete(event.pointerId);
    applyVirtualPresses();
  };
  for (const root of [pad, zBox].filter(Boolean)) {
    root.addEventListener("pointerdown", onDown);
    root.addEventListener("pointerup", onUp);
    root.addEventListener("pointercancel", onUp);
    root.addEventListener("pointerleave", onUp);
    root.addEventListener("contextmenu", (event) => event.preventDefault());
  }
}

function gamepadStatus(text, kind = "") {
  const el = $("gamepadStatus");
  if (!el) return;
  el.textContent = text;
  el.className = "sub" + (kind ? ` ${kind}` : "");
}

function browserGamepads() {
  if (typeof navigator === "undefined" || typeof navigator.getGamepads !== "function") return [];
  return Array.from(navigator.getGamepads()).filter(Boolean);
}

function gamepads() {
  const native = nativeGamepads();
  if (native === null) return browserGamepads();
  // Prefer the normalized native device.  If gilrs cannot see a particular
  // controller, still let the WebView Gamepad API try it.
  if (native.length) return native;
  const browser = browserGamepads();
  return browser.length ? browser : native;
}

function resetGamepadHold() {
  lastGamepadButton = null;
  analogGamepadDirection = null;
  gamepadArmed = false;
  gamepadStabilizer(null);
}

function pollGamepad() {
  if (!enabled || !state.connected) return;
  if (document.hidden || !document.hasFocus()) {
    resetGamepadHold();
    void stopContinuous("窗口失焦", "手柄");
    return;
  }
  const view = $("view-control");
  if (!view || !view.classList.contains("active")) {
    void stopContinuous("离开控制页", "手柄");
    return;
  }
  const pads = gamepads();
  if (!pads.length) {
    resetGamepadHold();
    void stopContinuous("手柄断开", "手柄");
    gamepadStatus("手柄：未连接");
    return;
  }
  const pad = pads[0];
  const standard = pad.mapping == null || pad.mapping === "standard";
  if (!standard) {
    resetGamepadHold();
    void stopContinuous("手柄非标准映射", "手柄");
    gamepadStatus("手柄：非 standard 映射，已忽略");
    return;
  }
  gamepadStatus(`手柄：${pad.id || "已连接"}`, "ok");
  const digital = gamepadDigitalVector(pad);
  const stick = gamepadStickVector(pad);
  const vector = mergeGamepadVector(digital, stick);
  if (!gamepadArmed) {
    // Require a neutral sample after focus loss/reconnect so a held stick
    // cannot resume motion without a fresh user action.
    if (!vector) gamepadArmed = true;
    return;
  }
  if (!vector) {
    analogGamepadDirection = null;
    lastGamepadButton = null;
    clearPendingStart("手柄");
    if (active?.source === "手柄") void stopContinuous("摇杆回中", "手柄");
    return;
  }
  if (active && active.source !== "手柄") return;
  const key = vectorLabel(vector);
  if (key !== lastGamepadButton || !active) {
    lastGamepadButton = key;
    analogGamepadDirection = key;
    void startContinuous(vector, "手柄");
  }
}

function startGamepadPoll() {
  if (gamepadTimer) return;
  gamepadTimer = setInterval(pollGamepad, GAMEPAD_POLL_MS);
  pollGamepad();
}

function stopGamepadPoll() {
  if (gamepadTimer) {
    clearInterval(gamepadTimer);
    gamepadTimer = null;
  }
}

function virtualStickVector(event, element) {
  const rect = element.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const radius = Math.max(1, Math.min(rect.width, rect.height) / 2);
  const dx = Math.max(-1, Math.min(1, (event.clientX - cx) / radius));
  const dy = Math.max(-1, Math.min(1, (event.clientY - cy) / radius));
  return { dx, dy };
}

function updateStickVisual(dx, dy) {
  const knob = $("stickKnob");
  if (!knob) return;
  knob.style.transform = `translate(${dx * 26}px, ${dy * 26}px)`;
}

function resetStickVisual() {
  updateStickVisual(0, 0);
}

function bindVirtualStick() {
  const stick = $("virtualStick");
  if (!stick) return;
  const move = (event) => {
    if (!virtualStickPointer || event.pointerId !== virtualStickPointer) return;
    event.preventDefault();
    const { dx, dy } = virtualStickVector(event, stick);
    updateStickVisual(dx, dy);
    virtualStickPart = stickVector(dx, dy) || zeroVector();
    applyVirtualPresses();
  };
  const end = (event) => {
    if (!virtualStickPointer || event.pointerId !== virtualStickPointer) return;
    virtualStickPointer = null;
    virtualStickPart = zeroVector();
    resetStickVisual();
    applyVirtualPresses();
    if (stick.hasPointerCapture?.(event.pointerId)) {
      try {
        stick.releasePointerCapture(event.pointerId);
      } catch {
        /* ignore */
      }
    }
  };
  stick.addEventListener("pointerdown", (event) => {
    if (!enabled || !state.connected) return;
    if (event.button != null && event.button !== 0) return;
    event.preventDefault();
    virtualStickPointer = event.pointerId;
    stick.setPointerCapture?.(event.pointerId);
    const { dx, dy } = virtualStickVector(event, stick);
    updateStickVisual(dx, dy);
    virtualStickPart = stickVector(dx, dy) || zeroVector();
    applyVirtualPresses();
  });
  stick.addEventListener("pointermove", move);
  stick.addEventListener("pointerup", end);
  stick.addEventListener("pointercancel", end);
  stick.addEventListener("lostpointercapture", () => {
    const had = virtualStickPointer;
    virtualStickPointer = null;
    virtualStickPart = zeroVector();
    resetStickVisual();
    if (had) applyVirtualPresses();
  });
}

export function initDirectionControls() {
  if (initialized) return;
  initialized = true;
  startNativeGamepadSource();
  const enable = $("dpadEnable");
  if (!enable) return;
  enable.addEventListener("change", () => setEnabled(enable.checked));
  $("dpadFeed")?.addEventListener("input", () => {
    updateFeedLabel();
    // Re-arm the current segment with the new F after a short quiet period.
    // This is the safe live-speed path for the existing short-segment jog.
    if (canRestartForFeed()) {
      clearTimeout(feedRestartTimer);
      feedRestartTimer = setTimeout(() => {
        feedRestartTimer = null;
        if (canRestartForFeed()) void startContinuous(active.vector, active.source, currentFeed());
      }, 140);
    }
  });
  $("dpadFeed")?.addEventListener("change", () => {
    clearFeedRestart();
    updateFeedLabel();
    if (canRestartForFeed()) void startContinuous(active.vector, active.source, currentFeed());
  });
  $("dpadMaxFeed")?.addEventListener("change", applyFeedLimit);
  $("dpadMaxFeed")?.addEventListener("input", () => {
    if (($("dpadMaxFeed")?.value || "").length >= 3) applyFeedLimit();
  });
  bindVirtualButtons();
  bindVirtualStick();
  window.addEventListener("keydown", keyboardHandler);
  window.addEventListener("keyup", keyboardRelease);
  window.addEventListener("blur", () => {
    pendingStart = null;
    heldKeys.clear();
    virtualPressed.clear(); virtualStickPart = zeroVector(); virtualVector = zeroVector();
    virtualStickPointer = null;
    analogStickDirection = null;
    resetGamepadHold();
    void stopContinuous("窗口失焦");
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      pendingStart = null;
      heldKeys.clear();
        virtualPressed.clear(); virtualStickPart = zeroVector(); virtualVector = zeroVector();
      virtualStickPointer = null;
      analogStickDirection = null;
      resetGamepadHold();
      void stopContinuous("页面隐藏");
    }
  });
  window.addEventListener("pagehide", () => {
    pendingStart = null;
    jogStopBeacon();
    void stopContinuous("页面关闭");
  });
  window.addEventListener("gamepadconnected", () => {
    if (enabled) gamepadStatus(`手柄：${gamepads()[0]?.id || "已连接"}`, "ok");
  });
  window.addEventListener("gamepaddisconnected", () => {
    pendingStart = null;
    resetGamepadHold();
    void stopContinuous("手柄断开", "手柄");
    gamepadStatus("手柄：未连接");
  });
  subscribe(() => {
    if (state.driverLayout !== lastLayout) {
      lastLayout = state.driverLayout;
      syncFeedInputs();
    }
    if (!state.connected) {
      pendingStart = null;
      lastGamepadButton = null;
      analogGamepadDirection = null;
      analogStickDirection = null;
      // No live link means no stop acknowledgement is possible; drop the
      // retry timer instead of keeping a 1 Hz background retry forever.
      clearStopRetry();
      stopPending = false;
      stopRequested = false;
      active = null;
      if (enabled) status("未连接", "bad");
    } else if (enabled) {
      status("方向键已启用", "ok");
    }
  });
  try {
    const savedMax = Number(localStorage.getItem("fluidcan.jogMaxFeed"));
    if (Number.isFinite(savedMax) && savedMax > 0) setRawMaxFeed(savedMax);
  } catch {
    /* storage unavailable */
  }
  // Persisted backend value works in the desktop GUI too, where every launch
  // has a new random loopback origin and localStorage would be empty.
  void httpGet("/settings")
    .then((settings) => {
      const value = Number(settings.jog_max_feed);
      if (Number.isFinite(value) && value > 0) {
        setRawMaxFeed(value);
        syncFeedInputs();
      }
    })
    .catch(() => {});
  syncFeedInputs();
  setEnabled(false);
}
