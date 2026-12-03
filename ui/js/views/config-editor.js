// Visual editor for the common FluidNC/LumenPnP config.yaml fields.
//
// The raw YAML textarea remains the source of truth.  This module only patches
// scalar lines by path, so comments, ordering and unknown/future fields are
// preserved.  Derived values (steps/mm, motor RPM, homing suggestions) are
// display-only; the firmware remains the authority that derives them.

import { parseConfigMap } from "../core/yconfig.js";

const $ = (id) => document.getElementById(id);
const AXIS_ORDER = ["x", "y", "z", "a", "b", "c"];
const ROTARY = new Set(["a", "b", "c"]);
const AXIS_LABELS = { x: "X 轴", y: "Y 轴", z: "Z 轴", a: "A 轴", b: "B 轴", c: "C 轴" };

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function getPath(node, path) {
  let value = node;
  for (const part of String(path).split(".")) {
    if (!value || typeof value !== "object" || !(part in value)) return undefined;
    value = value[part];
  }
  return value;
}

function splitComment(tail) {
  const text = String(tail ?? "");
  const hash = text.indexOf("#");
  if (hash < 0) return { value: text.trim(), comment: "" };
  return { value: text.slice(0, hash).trim(), comment: text.slice(hash).trim() };
}

/**
 * Build path -> line metadata for the map-only YAML used by FluidNC.
 * Comments and blank lines are deliberately ignored by the index but are
 * untouched by setYamlValue().
 */
export function indexYaml(yaml) {
  const lines = String(yaml ?? "").split(/\r?\n/);
  const entries = new Map();
  const stack = [];
  for (let line = 0; line < lines.length; line += 1) {
    const raw = lines[line];
    if (!raw.trim() || /^\s*#/.test(raw) || /^\s*---/.test(raw)) continue;
    const match = raw.match(/^(\s*)([A-Za-z0-9_]+):(?:\s*(.*))?$/);
    if (!match) continue;
    const indent = match[1].length;
    const key = match[2];
    const tail = match[3] == null ? "" : match[3].trim();
    const { value: tailValue, comment } = splitComment(tail);
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const path = stack.length ? `${stack[stack.length - 1].path}.${key}` : key;
    const flowParent = tailValue === "{}" || tailValue === "[]";
    const isParent = tailValue === "" || flowParent;
    entries.set(path, { line, indent, key, path, tail, value: tailValue, comment, isParent, flowParent });
    if (isParent) {
      stack.push({ indent, path });
    }
  }
  return { lines, entries };
}

function yamlScalar(value) {
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

/**
 * Set one scalar by dotted path.  Existing lines keep their inline comment.
 * Missing keys are inserted at the end of the parent block; unknown parents
 * are refused instead of fabricating a structurally wrong section.
 */
export function setYamlValue(yaml, path, value) {
  const text = String(yaml ?? "");
  if (value == null || String(value).trim() === "") return text;
  const { lines, entries } = indexYaml(text);
  const entry = entries.get(path);
  if (entry) {
    const raw = lines[entry.line];
    const colon = raw.indexOf(":");
    const oldTail = raw.slice(colon + 1);
    const { comment } = splitComment(oldTail);
    const prefix = raw.slice(0, colon + 1);
    const scalar = yamlScalar(value);
    lines[entry.line] = `${prefix} ${scalar}${comment ? ` ${comment}` : ""}`;
    return lines.join("\n");
  }

  const parts = String(path).split(".");
  if (parts.length < 2) return text;
  const parentPath = parts.slice(0, -1).join(".");
  const parent = entries.get(parentPath);
  if (!parent || !parent.isParent) return text;

  // A flow map such as `can: {}` cannot have indented children.  Convert it
  // to a block parent before inserting the first child.
  if (parent.flowParent) {
    lines[parent.line] = `${" ".repeat(parent.indent)}${parent.key}:${parent.comment ? ` ${parent.comment}` : ""}`;
  }

  let childIndent = parent.indent + 2;
  for (const [key, candidate] of entries) {
    if (!key.startsWith(`${parentPath}.`)) continue;
    if (key.slice(parentPath.length + 1).includes(".")) continue;
    childIndent = candidate.indent;
    break;
  }

  let insertAt = parent.line + 1;
  for (let line = parent.line + 1; line < lines.length; line += 1) {
    const raw = lines[line];
    if (!raw.trim()) continue;
    const match = raw.match(/^(\s*)/);
    if (match[1].length <= parent.indent) break;
    insertAt = line + 1;
  }
  lines.splice(insertAt, 0, `${" ".repeat(childIndent)}${parts[parts.length - 1]}: ${yamlScalar(value)}`);
  return lines.join("\n");
}

export function deriveAxis(axisNode, axisKey = "") {
  const node = axisNode && typeof axisNode === "object" ? axisNode : {};
  const full = num(node.full_steps_per_rev);
  const micro = num(node.microsteps);
  const rotary = ROTARY.has(String(axisKey).toLowerCase());
  // Axis.cpp treats distance_per_rev=0 as "not supplied"; rotary axes
  // then default to 360 degrees/rev.
  const distanceRaw = num(node.distance_per_rev);
  const distance = distanceRaw > 0 ? distanceRaw : (rotary ? 360 : null);
  const speedKey = rotary ? "max_speed_deg_per_min" : "max_speed_mm_per_min";
  const accelKey = rotary ? "acceleration_deg_per_sec2" : "acceleration_mm_per_sec2";
  let speed = num(node[speedKey]);
  if (!(speed > 0)) speed = num(node.max_rate_mm_per_min);
  const explicitSteps = num(node.steps_per_mm);
  const mechanicsComplete = full > 0 && micro > 0 && distance > 0;
  const stepsPerUnit = mechanicsComplete ? (full * micro) / distance : explicitSteps;
  const rpm = speed != null && distance > 0 ? speed / distance : null;
  return {
    rotary,
    distance,
    stepsPerMm: stepsPerUnit,
    stepsPerMmOverride: explicitSteps,
    rpm,
    speed,
    accel: num(node[accelKey]),
    suggestedSeek: speed,
    suggestedFeed: speed != null ? speed * 0.25 : null,
    mechanicsComplete,
  };
}

function fmt(value, digits = 3) {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  return Number(value).toFixed(digits).replace(/\.?0+$/, "");
}

function el(tag, className = "", text = "", attrs = {}) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  for (const [name, value] of Object.entries(attrs)) {
    if (name === "dataset") {
      Object.assign(node.dataset, value);
    } else {
      node.setAttribute(name, value);
    }
  }
  return node;
}

function inputFor(path, value, kind = "number", extra = {}) {
  let input;
  if (kind === "select") {
    input = el("select");
    for (const option of extra.options || []) {
      const node = el("option", "", option.label || option.value);
      node.value = option.value;
      input.appendChild(node);
    }
    input.value = value == null ? "" : String(value);
  } else {
    input = el("input");
    if (kind === "checkbox") {
      input.type = "checkbox";
      input.checked = Boolean(value);
    } else {
      input.type = kind === "text" ? "text" : "number";
      if (kind !== "text") input.step = extra.step || "any";
      input.value = value == null ? "" : String(value);
    }
  }
  input.dataset.path = path;
  input.dataset.kind = kind;
  if (extra.min != null) input.min = String(extra.min);
  if (extra.max != null) input.max = String(extra.max);
  if (extra.step != null) input.step = String(extra.step);
  if (extra.placeholder) input.placeholder = extra.placeholder;
  if (extra.width) input.style.width = extra.width;
  return input;
}

function field(label, path, value, kind = "number", extra = {}) {
  const wrap = el("label", "cfg-field");
  wrap.appendChild(el("span", "cfg-field-label", label));
  const input = kind === "select" ? inputFor(path, value, "select", extra) : inputFor(path, value, kind, extra);
  wrap.appendChild(input);
  if (extra.unit) wrap.appendChild(el("span", "cfg-unit", extra.unit));
  return wrap;
}

function axesFromDoc(doc) {
  const axes = doc && doc.axes && typeof doc.axes === "object" ? doc.axes : {};
  return Object.keys(axes).filter((key) => {
    if (["homing_runs", "shared_stepper_disable_pin", "shared_stepper_reset_pin"].includes(key)) return false;
    const node = axes[key];
    return node && typeof node === "object";
  });
}

function motorIndexes(axisNode) {
  const indexes = [];
  for (let index = 0; index < 8; index += 1) {
    if (axisNode && axisNode[`motor${index}`] && typeof axisNode[`motor${index}`] === "object") indexes.push(index);
  }
  return indexes;
}

function summaryText(axisNode, axisKey) {
  const derived = deriveAxis(axisNode, axisKey);
  const steps = derived.stepsPerMm != null ? `${fmt(derived.stepsPerMm)} 步/单位` : "步/单位 自动";
  const rpm = derived.rpm != null ? `${fmt(derived.rpm)} RPM` : "RPM 自动";
  return `${steps} · ${rpm}`;
}

function updateSummary(axisEl, yaml, axisKey) {
  const doc = parseConfigMap(yaml);
  const axisNode = doc.axes ? doc.axes[axisKey] : null;
  const chip = axisEl.querySelector("[data-summary]");
  if (chip) chip.textContent = summaryText(axisNode, axisKey);
}

function renderCan(body, doc, yaml) {
  const can = doc.can && typeof doc.can === "object" ? doc.can : {};
  const card = el("section", "cfg-axis");
  const title = el("div", "cfg-axis-title");
  title.appendChild(el("b", "", "CAN 总线"));
  title.appendChild(el("span", "cfg-chip", "驱动 / 引脚 / 波特率"));
  card.appendChild(title);
  const grid = el("div", "cfg-grid");
  grid.appendChild(field("驱动", "can.driver", can.driver, "select", {
    options: ["zdt", "pd42s1", "canopen"].map((value) => ({ value, label: value })),
  }));
  grid.appendChild(field("波特率", "can.baud", can.baud, "select", {
    options: [125000, 250000, 500000, 1000000].map((value) => ({ value, label: `${value / 1000}k` })),
  }));
  grid.appendChild(field("RX 引脚", "can.rx_pin", can.rx_pin, "text", { placeholder: "gpio.15" }));
  grid.appendChild(field("TX 引脚", "can.tx_pin", can.tx_pin, "text", { placeholder: "gpio.16" }));
  card.appendChild(grid);
  body.appendChild(card);
}

function motorProtocol(motor) {
  for (const name of ["zdt", "pd42s1", "canopen"]) {
    if (motor && motor[name] && typeof motor[name] === "object") return { name, node: motor[name] };
  }
  return null;
}

function calcRow(axisKey, rotary) {
  const row = el("div", "cfg-calc");
  row.appendChild(el("span", "cfg-calc-title", "换算"));
  if (!rotary) {
    const pitch = el("input"); pitch.type = "number"; pitch.step = "any"; pitch.placeholder = "同步带节距 mm";
    pitch.dataset.calc = "pitch"; pitch.dataset.calcAxis = axisKey;
    const teeth = el("input"); teeth.type = "number"; teeth.step = "1"; teeth.placeholder = "同步轮齿数";
    teeth.dataset.calc = "teeth"; teeth.dataset.calcAxis = axisKey;
    const apply = el("button", "", "换算每圈行程");
    apply.type = "button"; apply.dataset.calc = "belt"; apply.dataset.calcAxis = axisKey;
    row.appendChild(pitch); row.appendChild(teeth); row.appendChild(apply);
  } else {
    const pinion = el("input"); pinion.type = "number"; pinion.step = "1"; pinion.placeholder = "主动齿轮齿数";
    pinion.dataset.calc = "pinion"; pinion.dataset.calcAxis = axisKey;
    const wheel = el("input"); wheel.type = "number"; wheel.step = "1"; wheel.placeholder = "从动齿轮齿数";
    wheel.dataset.calc = "wheel"; wheel.dataset.calcAxis = axisKey;
    const apply = el("button", "", "换算传动比/每圈角度");
    apply.type = "button"; apply.dataset.calc = "gear"; apply.dataset.calcAxis = axisKey;
    row.appendChild(pinion); row.appendChild(wheel); row.appendChild(apply);
    const result = el("span", "cfg-calc-result", "减速比 —");
    result.dataset.gearResult = axisKey;
    row.appendChild(result);
  }
  const rpm = el("input"); rpm.type = "number"; rpm.step = "any"; rpm.placeholder = "电机 RPM";
  rpm.dataset.calc = "rpm"; rpm.dataset.calcAxis = axisKey;
  const rpmApply = el("button", "", "换算最高速度");
  rpmApply.type = "button"; rpmApply.dataset.calc = "rpmApply"; rpmApply.dataset.calcAxis = axisKey;
  row.appendChild(rpm); row.appendChild(rpmApply);
  return row;
}

function renderAxis(body, doc, yaml, axisKey) {
  const axes = doc.axes || {};
  const node = axes[axisKey] || {};
  const rotary = ROTARY.has(axisKey);
  const card = el("section", "cfg-axis");
  const title = el("div", "cfg-axis-title");
  title.appendChild(el("b", "", AXIS_LABELS[axisKey] || `${axisKey.toUpperCase()} 轴`));
  title.appendChild(el("span", "cfg-chip", rotary ? "旋转轴" : "直线轴"));
  const summary = el("span", "cfg-chip", summaryText(node, axisKey));
  summary.dataset.summary = "1";
  title.appendChild(summary);
  card.appendChild(title);
  const derived = deriveAxis(node, axisKey);
  const hasAnyMechanics = num(node.full_steps_per_rev) > 0 || num(node.microsteps) > 0 || num(node.distance_per_rev) > 0;
  if (hasAnyMechanics && !derived.mechanicsComplete) {
    card.appendChild(el("div", "cfg-warn", "机械参数不完整：整步/圈、细分、每圈行程必须同时配置，或显式配置 steps_per_mm。"));
  }

  const grid = el("div", "cfg-grid");
  grid.appendChild(field("整步/圈", `axes.${axisKey}.full_steps_per_rev`, node.full_steps_per_rev, "number", { min: 0, max: 10000, step: 1 }));
  grid.appendChild(field("细分", `axes.${axisKey}.microsteps`, node.microsteps, "number", { min: 0, max: 256, step: 1 }));
  grid.appendChild(field(rotary ? "每圈角度" : "每圈行程", `axes.${axisKey}.distance_per_rev`, node.distance_per_rev, "number", { unit: rotary ? "°" : "mm", min: 0, max: 1000000, step: "any" }));
  const speedKey = rotary
    ? (num(node.max_speed_deg_per_min) > 0 ? "max_speed_deg_per_min" : "max_rate_mm_per_min")
    : (num(node.max_speed_mm_per_min) > 0 ? "max_speed_mm_per_min" : "max_rate_mm_per_min");
  grid.appendChild(field("最高速度", `axes.${axisKey}.${speedKey}`, node[speedKey], "number", { unit: rotary ? "°/min" : "mm/min", min: speedKey === "max_rate_mm_per_min" ? 0.001 : 0, max: 250000, step: "any" }));
  grid.appendChild(field("加速度", `axes.${axisKey}.${rotary ? "acceleration_deg_per_sec2" : "acceleration_mm_per_sec2"}`, node[rotary ? "acceleration_deg_per_sec2" : "acceleration_mm_per_sec2"], "number", { unit: rotary ? "°/s²" : "mm/s²", min: rotary ? 0 : 0.001, max: 100000, step: "any" }));
  grid.appendChild(field("最大行程", `axes.${axisKey}.max_travel_mm`, node.max_travel_mm, "number", { unit: rotary ? "°" : "mm", min: 0.1, max: 10000000, step: "any" }));
  grid.appendChild(field("启用软限位", `axes.${axisKey}.soft_limits`, node.soft_limits, "checkbox"));
  grid.appendChild(field("使用范围", `axes.${axisKey}.use_soft_limit_range`, node.use_soft_limit_range, "checkbox"));
  grid.appendChild(field("软限位下限", `axes.${axisKey}.soft_limit_min_mm`, node.soft_limit_min_mm, "number", { unit: "mm", min: -10000000, max: 10000000 }));
  grid.appendChild(field("软限位上限", `axes.${axisKey}.soft_limit_max_mm`, node.soft_limit_max_mm, "number", { unit: "mm", min: -10000000, max: 10000000 }));
  card.appendChild(grid);
  card.appendChild(calcRow(axisKey, rotary));

  if (node.homing && typeof node.homing === "object") {
    const homing = el("details", "cfg-subblock");
    homing.appendChild(el("summary", "cfg-subtitle", "回零参数"));
    const hgrid = el("div", "cfg-grid");
    hgrid.appendChild(field("回零顺序", `axes.${axisKey}.homing.cycle`, node.homing.cycle, "number", { min: -1, max: 9, step: 1 }));
    hgrid.appendChild(field("正方向回零", `axes.${axisKey}.homing.positive_direction`, node.homing.positive_direction, "checkbox"));
    hgrid.appendChild(field("慢速 feed", `axes.${axisKey}.homing.feed_mm_per_min`, node.homing.feed_mm_per_min, "number", { unit: "mm/min", min: 1, max: 100000 }));
    hgrid.appendChild(field("快速 seek", `axes.${axisKey}.homing.seek_mm_per_min`, node.homing.seek_mm_per_min, "number", { unit: "mm/min", min: 1, max: 100000 }));
    hgrid.appendChild(field("稳定时间", `axes.${axisKey}.homing.settle_ms`, node.homing.settle_ms, "number", { unit: "ms", min: 0, max: 1000, step: 1 }));
    homing.appendChild(hgrid);
    card.appendChild(homing);
  }

  for (const index of motorIndexes(node)) {
    const motor = node[`motor${index}`] || {};
    const block = el("details", "cfg-subblock");
    block.appendChild(el("summary", "cfg-subtitle", `电机 ${index} / 限位 / 协议`));
    const mgrid = el("div", "cfg-grid");
    mgrid.appendChild(field("限位负", `axes.${axisKey}.motor${index}.limit_neg_pin`, motor.limit_neg_pin, "text", { placeholder: "NO_PIN" }));
    mgrid.appendChild(field("限位正", `axes.${axisKey}.motor${index}.limit_pos_pin`, motor.limit_pos_pin, "text", { placeholder: "NO_PIN" }));
    mgrid.appendChild(field("限位全部", `axes.${axisKey}.motor${index}.limit_all_pin`, motor.limit_all_pin, "text", { placeholder: "NO_PIN" }));
    mgrid.appendChild(field("回零脱离", `axes.${axisKey}.motor${index}.pulloff_mm`, motor.pulloff_mm, "number", { unit: "mm", min: 0.1, max: 100000 }));
    const protocol = motorProtocol(motor);
    if (protocol) {
      const prefix = `axes.${axisKey}.motor${index}.${protocol.name}`;
      mgrid.appendChild(field("CAN 地址", `${prefix}.address`, protocol.node.address, "number", { min: 1, max: 16, step: 1 }));
      mgrid.appendChild(field("方向反转", `${prefix}.invert_direction`, protocol.node.invert_direction, "checkbox"));
      if (protocol.name === "zdt") {
        mgrid.appendChild(field("写驱动细分", `${prefix}.write_microsteps`, protocol.node.write_microsteps, "checkbox"));
        if (protocol.node.write_microsteps === true) {
          block.appendChild(el("div", "cfg-warn", "注意：write_microsteps 会把细分持久写入驱动器 NVRAM。"));
        }
      }
    }
    block.appendChild(mgrid);
    card.appendChild(block);
  }

  card.querySelectorAll("input, select").forEach((input) => {
    input.dataset.axis = axisKey;
  });
  body.appendChild(card);
}

export function validateConfigYaml(yaml) {
  const text = String(yaml ?? "");
  const errors = [];
  if (!text.trim()) errors.push("配置为空");
  if (!/^\s*board\s*:/m.test(text)) errors.push("缺少 board:");
  if (!/^\s*axes\s*:/m.test(text)) errors.push("缺少 axes:");
  let doc = {};
  try {
    doc = parseConfigMap(text);
  } catch {
    errors.push("YAML 解析失败");
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    errors.push("YAML 根节点不是映射");
  } else {
    if (!doc.board) errors.push("board 未配置");
    if (!doc.axes || typeof doc.axes !== "object") errors.push("axes 未配置");
    else {
      const keys = Object.keys(doc.axes).filter((key) => doc.axes[key] && typeof doc.axes[key] === "object");
      if (!keys.length) errors.push("axes 下没有轴");
      if (doc.axes.homing_runs != null && (num(doc.axes.homing_runs) == null || num(doc.axes.homing_runs) < 1 || num(doc.axes.homing_runs) > 5)) errors.push("axes.homing_runs 必须在 1..5");
      for (const key of keys) {
        const axis = doc.axes[key] || {};
        const rotary = ROTARY.has(key.toLowerCase());
        const full = num(axis.full_steps_per_rev);
        const micro = num(axis.microsteps);
        const distance = num(axis.distance_per_rev);
        const explicitSteps = num(axis.steps_per_mm);
        // Axis.cpp treats 0 as "not supplied": anyMechanics is value-based.
        const hasMechanics = full > 0 || micro > 0 || distance > 0;
        const allMechanics = full > 0 && micro > 0 && (distance > 0 || rotary);
        if (hasMechanics && !allMechanics) {
          errors.push(`${key} 轴机械参数不完整（整步/圈、细分、每圈行程）`);
        }
        if (micro != null && (!Number.isInteger(micro) || micro < 0 || micro > 256)) errors.push(`${key}.microsteps 必须在 0..256`);
        if (full != null && (full < 0 || full > 10000)) errors.push(`${key}.full_steps_per_rev 超出范围`);
        if (distance != null && (distance < 0 || distance > 1000000)) errors.push(`${key}.distance_per_rev 超出范围`);
        let stepsPerUnit = explicitSteps;
        if (allMechanics) {
          stepsPerUnit = (full * micro) / (distance > 0 ? distance : 360);
          if (stepsPerUnit < 0.001 || stepsPerUnit > 100000) errors.push(`${key} 派生 steps/mm 超出范围`);
        }
        if (explicitSteps != null && (explicitSteps < 0.001 || explicitSteps > 100000)) errors.push(`${key}.steps_per_mm 超出范围`);
        const numericFields = ["full_steps_per_rev","microsteps","distance_per_rev","steps_per_mm","max_speed_mm_per_min","max_speed_deg_per_min","acceleration_mm_per_sec2","acceleration_deg_per_sec2","max_rate_mm_per_min","max_travel_mm","soft_limit_min_mm","soft_limit_max_mm"];
        for (const field of numericFields) {
          if (axis[field] != null && num(axis[field]) == null) errors.push(`${key}.${field} 不是数字`);
        }
        if (num(axis.acceleration_mm_per_sec2) > 0 && num(axis.acceleration_mm_per_sec2) < 0.001) errors.push(`${key}.acceleration_mm_per_sec2 过小`);
        if (num(axis.acceleration_deg_per_sec2) > 0 && num(axis.acceleration_deg_per_sec2) < 0.001) errors.push(`${key}.acceleration_deg_per_sec2 过小`);
        if (axis.max_travel_mm != null && (num(axis.max_travel_mm) < 0.1 || num(axis.max_travel_mm) > 10000000)) errors.push(`${key}.max_travel_mm 超出范围`);
        if (axis.steps_per_mm != null && (num(axis.steps_per_mm) < 0.001 || num(axis.steps_per_mm) > 100000)) errors.push(`${key}.steps_per_mm 超出范围`);
        let speed = num(axis[rotary ? "max_speed_deg_per_min" : "max_speed_mm_per_min"]);
        if (!(speed > 0)) speed = num(axis.max_rate_mm_per_min);
        if (speed != null && speed > 0 && (speed < 0.001 || speed > 250000)) errors.push(`${key} 最高速度超出范围`);
        if (rotary) {
          const accel = num(axis.acceleration_deg_per_sec2);
          if (accel != null && (accel < 0 || accel > 100000)) errors.push(`${key} 加速度超出范围`);
        } else {
          const accel = num(axis.acceleration_mm_per_sec2);
          if (accel != null && (accel < 0.001 || accel > 100000)) errors.push(`${key} 加速度超出范围`);
        }
        if (axis.max_rate_mm_per_min != null && num(axis.max_rate_mm_per_min) != null && (num(axis.max_rate_mm_per_min) < 0.001 || num(axis.max_rate_mm_per_min) > 250000)) errors.push(`${key}.max_rate_mm_per_min 超出范围`);
        // Axis.cpp rejects the opposite unit family on each axis type.
        if (rotary && axis.max_speed_mm_per_min != null && num(axis.max_speed_mm_per_min) > 0) errors.push(`${key} 旋转轴不能使用 max_speed_mm_per_min`);
        if (!rotary && (num(axis.max_speed_deg_per_min) > 0 || num(axis.acceleration_deg_per_sec2) > 0)) errors.push(`${key} 直线轴不能使用旋转速度/加速度字段`);
        if (axis.homing && typeof axis.homing === "object") {
          for (const field of ["seek_scaler", "feed_scaler"]) {
            const value = num(axis.homing[field]);
            if (value != null && (value < 1 || value > 100)) errors.push(`${key}.homing.${field} 必须在 1..100`);
          }
        }
        const axisMaxRate = (num(axis.max_speed_deg_per_min) > 0 || num(axis.max_speed_mm_per_min) > 0)
          ? (rotary ? num(axis.max_speed_deg_per_min) : num(axis.max_speed_mm_per_min))
          : num(axis.max_rate_mm_per_min);
        for (let motorIndex = 0; motorIndex < 16; motorIndex += 1) {
          const motor = axis[`motor${motorIndex}`];
          if (!motor || typeof motor !== "object") continue;
          const zdt = motor.zdt && typeof motor.zdt === "object" ? motor.zdt : null;
          if (!zdt) continue;
          const zprefix = `${key}.motor${motorIndex}.zdt`;
          for (const field of ["counts_per_step","counts_per_rev","speed_rpm","speed_margin_pct","accel","update_ms"]) {
            if (zdt[field] != null && num(zdt[field]) == null) errors.push(`${zprefix}.${field} 不是数字`);
          }
          const countsPerStep = num(zdt.counts_per_step) ?? 1;
          if (zdt.counts_per_step != null && (countsPerStep < 0.000001 || countsPerStep > 1000000)) errors.push(`${zprefix}.counts_per_step 超出范围`);
          let countsPerRev = num(zdt.counts_per_rev) || 0;
          const derivedCounts = full > 0 && micro > 0 ? full * micro : 0;
          if (countsPerRev !== 0 && (countsPerRev < 1 || countsPerRev > 1000000)) errors.push(`${zprefix}.counts_per_rev 超出范围`);
          if (countsPerRev === 0) {
            if (!derivedCounts) errors.push(`${zprefix} 需要 counts_per_rev 或完整机械参数`);
            else {
              countsPerRev = derivedCounts;
              if (countsPerStep !== 1) errors.push(`${zprefix} 派生 counts_per_rev 时 counts_per_step 必须为 1`);
            }
          } else if (derivedCounts) {
            if (countsPerRev !== derivedCounts) errors.push(`${zprefix}.counts_per_rev 与机械参数不一致`);
            if (countsPerStep !== 1) errors.push(`${zprefix} 使用机械参数时 counts_per_step 必须为 1`);
          }
          if (num(zdt.speed_margin_pct) != null && (num(zdt.speed_margin_pct) < 0 || num(zdt.speed_margin_pct) > 100)) errors.push(`${zprefix}.speed_margin_pct 必须在 0..100`);
          const firmware = String(zdt.firmware || "Emm").toLowerCase();
          const checksum = String(zdt.checksum || "6B").toUpperCase();
          const speedSource = String(zdt.speed_source || "fixed").toLowerCase();
          const mode = String(zdt.mode || "position_stream").toLowerCase();
          const positionMode = String(zdt.position_mode || "relative_previous").toLowerCase();
          if (!["emm", "x"].includes(firmware)) errors.push(`${zprefix}.firmware 必须为 Emm 或 X`);
          if (!["6B", "XOR", "CRC8"].includes(checksum)) errors.push(`${zprefix}.checksum 必须为 6B/XOR/CRC8`);
          if (!["fixed", "planner"].includes(speedSource)) errors.push(`${zprefix}.speed_source 必须为 fixed/planner`);
          if (speedSource === "planner" && firmware !== "emm") errors.push(`${zprefix} speed_source=planner 需要 firmware Emm`);
          if (mode !== "position_stream") errors.push(`${zprefix}.mode 必须为 position_stream`);
          if (positionMode !== "relative_previous") errors.push(`${zprefix}.position_mode 必须为 relative_previous`);
          const updateMs = num(zdt.update_ms);
          if (updateMs != null && (updateMs < 2 || updateMs > 1000)) errors.push(`${zprefix}.update_ms 超出范围`);
          const zdtAccel = num(zdt.accel);
          if (zdtAccel != null && (zdtAccel < -1 || zdtAccel > 65535)) errors.push(`${zprefix}.accel 超出范围`);
          if (zdtAccel != null && zdtAccel >= 0) {
            if (firmware === "emm" && zdtAccel > 255) errors.push(`${zprefix}.accel Emm 必须在 0..255`);
            if (firmware === "x" && zdtAccel < 1) errors.push(`${zprefix}.accel X 必须在 1..65535`);
          }
          if (countsPerRev > 0 && axisMaxRate > 0 && stepsPerUnit > 0) {
            const requiredRpm = axisMaxRate * stepsPerUnit * countsPerStep / countsPerRev;
            const speedRpm = num(zdt.speed_rpm) ?? 0;
            const planner = speedSource === "planner";
            const margin = num(zdt.speed_margin_pct) ?? 25;
            if (speedRpm === 0) {
              const autoRpm = requiredRpm * (planner ? (100 + margin) / 100 : 1.10);
              if (autoRpm > 3000) errors.push(`${zprefix} 自动 speed_rpm 需要 >3000 RPM`);
            } else {
              if (speedRpm > 3000) errors.push(`${zprefix}.speed_rpm 超过 3000`);
              if (speedRpm < requiredRpm) errors.push(`${zprefix}.speed_rpm 低于轴最高速度需求`);
              if (planner && requiredRpm * (100 + margin) / 100 > speedRpm) errors.push(`${zprefix}.speed_rpm 未覆盖 planner margin`);
            }
          }
        }
        if (axis.homing && typeof axis.homing === "object") {
          for (const field of ["cycle","feed_mm_per_min","seek_mm_per_min","settle_ms","seek_scaler","feed_scaler"]) {
            if (axis.homing[field] != null && num(axis.homing[field]) == null) errors.push(`${key}.homing.${field} 不是数字`);
          }
          const cycle = num(axis.homing.cycle);
          if (cycle != null && (!Number.isInteger(cycle) || cycle < -1 || cycle > 9)) errors.push(`${key}.homing.cycle 必须为整数`);
          for (const field of ["feed_mm_per_min", "seek_mm_per_min"]) {
            const value = num(axis.homing[field]);
            if (value != null && (value < 1 || value > 100000)) errors.push(`${key}.homing.${field} 超出范围`);
          }
          const settle = num(axis.homing.settle_ms);
          if (settle != null && (!Number.isInteger(settle) || settle < 0 || settle > 1000)) errors.push(`${key}.homing.settle_ms 必须为 0..1000 整数`);
        }
        for (const field of ["soft_limit_min_mm", "soft_limit_max_mm"]) {
          const value = num(axis[field]);
          if (value != null && (value < -10000000 || value > 10000000)) errors.push(`${key}.${field} 超出范围`);
        }
        for (let index = 0; index < 16; index += 1) {
          const motor = axis[`motor${index}`];
          if (!motor || typeof motor !== "object") continue;
          const protocol = ["zdt", "pd42s1", "canopen"].map((name) => motor[name]).find((node) => node && typeof node === "object");
          const address = protocol && protocol.address;
          if (address != null && (!Number.isInteger(Number(address)) || Number(address) < 1 || Number(address) > 16)) {
            errors.push(`${key}.motor${index} CAN 地址必须在 1..16`);
          }
          if (motor.pulloff_mm != null && (num(motor.pulloff_mm) < 0.1 || num(motor.pulloff_mm) > 100000)) errors.push(`${key}.motor${index}.pulloff_mm 超出范围`);
          const pd = motor.pd42s1;
          if (pd && typeof pd === "object") {
            const fields = { sync_group: [0,255], counts_per_step: [0.000001,1000000], speed_rpm: [1,6000], accel: [0,200], update_ms: [2,1000], status_poll_ms: [0,60000], max_torque_ma: [-1,3000], position_pid_p: [-1,1000000], position_pid_i: [-1,1000000], position_pid_d: [-1,1000000] };
            for (const [field, [min, max]] of Object.entries(fields)) {
              if (pd[field] == null) continue;
              const value = num(pd[field]);
              if (value == null || value < min || value > max) errors.push(`${key}.motor${index}.pd42s1.${field} 超出范围`);
            }
            if (pd.block_targets === true) errors.push(`${key}.motor${index}.pd42s1.block_targets 必须关闭`);
          }
          const co = motor.canopen;
          if (co && typeof co === "object") {
            const fields = { node_id: [0,16], counts_per_step: [0.000001,1000000], counts_per_rev: [1,1000000], update_ms: [2,1000], status_poll_ms: [0,60000], speed_rpm: [0,6000], controlword_index: [0,65535], statusword_index: [0,65535], mode_index: [0,65535], target_position_index: [0,65535], actual_position_index: [0,65535], sdo_request_cobid: [0,2047], sdo_response_cobid: [0,2047] };
            for (const [field, [min, max]] of Object.entries(fields)) {
              if (co[field] == null) continue;
              const value = num(co[field]);
              if (value == null || value < min || value > max) errors.push(`${key}.motor${index}.canopen.${field} 超出范围`);
            }
            const address = num(co.address) ?? 1;
            const nodeId = num(co.node_id);
            if (nodeId != null && nodeId !== 0 && nodeId !== address) errors.push(`${key}.motor${index}.canopen.node_id 必须为 0 或等于 address`);
          }
        }
      }
    }
    const canAxes = doc.axes && typeof doc.axes === "object" ? Object.values(doc.axes) : [];
    const hasCanMotor = canAxes.some((axis) => {
      if (!axis || typeof axis !== "object") return false;
      return Array.from({ length: 16 }, (_, index) => index).some((index) => {
        const motor = axis[`motor${index}`];
        return motor && [motor.zdt, motor.pd42s1, motor.canopen].some((node) => node && typeof node === "object");
      });
    });
    if (hasCanMotor && (!doc.can || typeof doc.can !== "object")) errors.push("CAN 电机需要 can: 段");
    if (doc.can && typeof doc.can === "object") {
      const allowedBaud = [125000, 250000, 500000, 1000000];
      const allowedDrivers = ["zdt", "pd42s1", "canopen"];
      if (doc.can.baud != null && !allowedBaud.includes(Number(doc.can.baud))) errors.push("can.baud 必须为 125k/250k/500k/1M");
      if (hasCanMotor && (doc.can.driver == null || !allowedDrivers.includes(String(doc.can.driver)))) errors.push("can.driver 未注册");
      const tx = doc.can.tx_pin == null ? "" : String(doc.can.tx_pin).toUpperCase();
      const rx = doc.can.rx_pin == null ? "" : String(doc.can.rx_pin).toUpperCase();
      if (hasCanMotor) {
        if (!tx || tx === "NO_PIN") errors.push("can.tx_pin 未定义");
        if (!rx || rx === "NO_PIN") errors.push("can.rx_pin 未定义");
        if (tx && rx && tx !== "NO_PIN" && rx !== "NO_PIN" && tx === rx) errors.push("can.tx_pin/rx_pin 不能相同");
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

export function renderVisualConfig(yaml) {
  const body = $("cfgVisualBody");
  if (!body) return;
  const text = String(yaml ?? "");
  body.replaceChildren();
  if (!text.trim()) {
    body.appendChild(el("span", "muted", "先读取设备配置，再使用可视化编辑。"));
    const msg = $("cfgVisualMsg");
    if (msg) msg.textContent = "--";
    return;
  }
  let doc;
  try {
    doc = parseConfigMap(text);
  } catch {
    body.appendChild(el("span", "muted", "YAML 解析失败，请检查原始配置。"));
    return;
  }
  if (doc.can && typeof doc.can === "object") {
    renderCan(body, doc, text);
  } else {
    body.appendChild(el("span", "muted", "配置中没有 can: 段。"));
  }
  const axes = axesFromDoc(doc);
  if (!axes.length) {
    body.appendChild(el("span", "muted", "配置中没有可编辑的轴。"));
  }
  for (const axisKey of AXIS_ORDER.concat(axes.filter((key) => !AXIS_ORDER.includes(key)))) {
    if (!axes.includes(axisKey)) continue;
    renderAxis(body, doc, text, axisKey);
  }
  const msg = $("cfgVisualMsg");
  if (msg) msg.textContent = `已加载 ${axes.length} 轴，可视化修改会自动同步 YAML`;
}

export function refreshConfigEditor() {
  const text = $("configText")?.value || "";
  renderVisualConfig(text);
  const msg = $("cfgVisualMsg");
  if (msg) msg.textContent = "已从当前 YAML 刷新可视化";
}

function handleCalcClick(event) {
  const button = event.target && event.target.closest ? event.target.closest("[data-calc]") : null;
  if (!button || button.tagName === "INPUT") return;
  const kind = button.dataset.calc;
  if (kind !== "belt" && kind !== "gear" && kind !== "rpmApply") return;
  const axisKey = button.dataset.calcAxis;
  const card = button.closest(".cfg-axis");
  if (!card || !axisKey) return;
  const textarea = $("configText");
  if (!textarea) return;
  const doc = parseConfigMap(textarea.value);
  const node = doc.axes && doc.axes[axisKey] ? doc.axes[axisKey] : {};
  const rotary = ROTARY.has(String(axisKey).toLowerCase());
  const distanceInput = card.querySelector(`[data-path="axes.${axisKey}.distance_per_rev"]`);
  const speedInput = card.querySelector(`[data-path^="axes.${axisKey}.max_speed"], [data-path^="axes.${axisKey}.max_rate"]`);
  let distance = Number(distanceInput && distanceInput.value);
  if (!(distance > 0)) distance = deriveAxis(node, axisKey).distance;
  if (kind === "belt") {
    const pitch = Number(card.querySelector('[data-calc="pitch"]')?.value);
    const teeth = Number(card.querySelector('[data-calc="teeth"]')?.value);
    if (!(pitch > 0 && teeth > 0)) {
      $("cfgVisualMsg").textContent = "请填写同步带节距和齿数";
      return;
    }
    distance = pitch * teeth;
    textarea.value = setYamlValue(textarea.value, `axes.${axisKey}.distance_per_rev`, distance);
    if (distanceInput) distanceInput.value = String(distance);
  } else if (kind === "gear") {
    const pinion = Number(card.querySelector('[data-calc="pinion"]')?.value);
    const wheel = Number(card.querySelector('[data-calc="wheel"]')?.value);
    if (!(pinion > 0 && wheel > 0)) {
      $("cfgVisualMsg").textContent = "请填写主动/从动齿轮齿数";
      return;
    }
    distance = 360 * pinion / wheel;
    const ratio = wheel / pinion;
    textarea.value = setYamlValue(textarea.value, `axes.${axisKey}.distance_per_rev`, distance);
    if (distanceInput) distanceInput.value = String(distance);
    const result = card.querySelector(`[data-gear-result="${axisKey}"]`);
    if (result) result.textContent = `减速比 ${ratio.toFixed(3)}:1 · 每圈角度 ${distance.toFixed(3)}°`;
  } else {
    const rpm = Number(card.querySelector('[data-calc="rpm"]')?.value);
    if (!(rpm > 0 && distance > 0)) {
      $("cfgVisualMsg").textContent = "请先填写 RPM 和每圈行程";
      return;
    }
    const value = rpm * distance;
    const target = speedInput && speedInput.dataset.path ? speedInput.dataset.path : `axes.${axisKey}.${rotary ? "max_speed_deg_per_min" : "max_speed_mm_per_min"}`;
    textarea.value = setYamlValue(textarea.value, target, value);
    if (speedInput) speedInput.value = String(value);
  }
  const summary = card.querySelector("[data-summary]");
  if (summary) summary.textContent = summaryText(parseConfigMap(textarea.value).axes?.[axisKey], axisKey);
  $("cfgVisualMsg").textContent = "换算已写入 YAML，待上传配置";
}

function handleVisualInput(event) {
  const input = event.target;
  if (!input || !input.dataset || !input.dataset.path) return;
  const path = input.dataset.path;
  if (input.checkValidity && !input.checkValidity()) {
    const msg = $("cfgVisualMsg");
    if (msg) msg.textContent = "输入超出允许范围，未写入 YAML";
    return;
  }
  const value = input.dataset.kind === "checkbox" ? input.checked : input.value.trim();
  if (value === "") {
    const msg = $("cfgVisualMsg");
    if (msg) msg.textContent = "空值未写入；如需删除请直接编辑 YAML";
    return;
  }
  const textarea = $("configText");
  if (!textarea) return;
  textarea.value = setYamlValue(textarea.value, path, value);
  const axisEl = input.closest(".cfg-axis");
  const axisKey = input.dataset.axis;
  if (axisEl && axisKey) updateSummary(axisEl, textarea.value, axisKey);
  const msg = $("cfgVisualMsg");
  if (msg) {
    const check = validateConfigYaml(textarea.value);
    msg.textContent = check.ok ? "已修改，待上传配置" : `已修改，但上传将失败：${check.errors[0]}`;
  }
}

export function initConfigEditor() {
  const body = $("cfgVisualBody");
  if (body && body.dataset.bound !== "1") {
    body.dataset.bound = "1";
    body.addEventListener("input", handleVisualInput);
    body.addEventListener("change", handleVisualInput);
    body.addEventListener("click", handleCalcClick);
  }
  const textarea = $("configText");
  if (textarea && textarea.dataset.visualBound !== "1") {
    textarea.dataset.visualBound = "1";
    textarea.addEventListener("input", () => {
      const msg = $("cfgVisualMsg");
      if (msg) msg.textContent = "YAML 已手改，可点“从 YAML 刷新可视化”";
    });
  }
}
