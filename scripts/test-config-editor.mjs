import assert from "node:assert/strict";
import { deriveAxis, indexYaml, setYamlValue, validateConfigYaml } from "../ui/js/views/config-editor.js";
import { parseConfigMap } from "../ui/js/core/yconfig.js";

const yaml = [
  "can:",
  "  driver: zdt",
  "  baud: 500000 # keep this comment",
  "axes:",
  "  homing_runs: 2",
  "  x:",
  "    full_steps_per_rev: 200",
  "    microsteps: 256",
  "    distance_per_rev: 40",
  "    max_speed_mm_per_min: 6000",
  "    max_travel_mm: 428",
  "    unknown_future_key: keep-me",
  "    motor0:",
  "      limit_all_pin: gpio.17:pu:low",
  "      zdt:",
  "        address: 1",
  "        invert_direction: true",
].join("\n");

const index = indexYaml(yaml);
assert.equal(index.entries.get("axes.x.full_steps_per_rev").line, 6);
assert.equal(index.entries.get("axes.x.motor0.zdt.address").line, 15);

const changed = setYamlValue(yaml, "axes.x.max_speed_mm_per_min", 4500);
assert.match(changed, /max_speed_mm_per_min: 4500/);
assert.match(changed, /baud: 500000 # keep this comment/);
assert.match(changed, /unknown_future_key: keep-me/);
assert.match(changed, /address: 1/);

const inserted = setYamlValue(yaml, "axes.x.acceleration_mm_per_sec2", 800);
assert.match(inserted, /    acceleration_mm_per_sec2: 800/);
assert.match(inserted, /unknown_future_key: keep-me/);

const bool = setYamlValue(yaml, "axes.x.soft_limits", true);
assert.match(bool, /soft_limits: true/);

assert.equal(setYamlValue(yaml, "missing.parent.value", 1), yaml);

const derived = deriveAxis({ full_steps_per_rev: 200, microsteps: 256, distance_per_rev: 40, max_speed_mm_per_min: 6000 }, "x");
assert.equal(derived.stepsPerMm, 1280);
assert.equal(derived.rpm, 150);
assert.equal(derived.suggestedFeed, 1500);
assert.equal(derived.mechanicsComplete, true);

const rotary = deriveAxis({ full_steps_per_rev: 200, microsteps: 256, distance_per_rev: 200, max_speed_deg_per_min: 30000 }, "a");
assert.equal(rotary.rotary, true);
assert.equal(rotary.rpm, 150);
assert.equal(rotary.stepsPerMm, 256);

const partial = deriveAxis({ full_steps_per_rev: 200, microsteps: 256 }, "z");
assert.equal(partial.mechanicsComplete, false);
assert.equal(partial.stepsPerMm, null);

// Inline comments are not part of scalar values.
const commented = parseConfigMap("can:\n  baud: 500000 # keep\n");
assert.equal(commented.can.baud, 500000);

// Empty flow map and comment-only parents must accept a first child.
const flow = setYamlValue("can: {}\naxes:\n  x: {}\n", "can.driver", "zdt");
assert.match(flow, /^can:\n  driver: zdt/m);
assert.equal(parseConfigMap(flow).can.driver, "zdt");
const commentParent = setYamlValue("axes: # all axes\n  x:\n", "axes.x.soft_limits", true);
assert.match(commentParent, /^axes: # all axes\n  x:\n    soft_limits: true/m);
assert.equal(parseConfigMap(commentParent).axes.x.soft_limits, true);

// Rotary firmware default distance_per_rev=360 and explicit steps_per_mm.
const rotaryDefault = deriveAxis({ full_steps_per_rev: 200, microsteps: 256, max_speed_deg_per_min: 30000 }, "a");
assert.equal(rotaryDefault.distance, 360);
assert.equal(rotaryDefault.mechanicsComplete, true);
assert.ok(Math.abs(rotaryDefault.stepsPerMm - 142.222) < 0.01);
const explicit = deriveAxis({ steps_per_mm: 320 }, "z");
assert.equal(explicit.stepsPerMm, 320);
assert.equal(explicit.mechanicsComplete, false);

// Upload validation catches a malformed root and accepts the real structure.
assert.equal(validateConfigYaml("").ok, false);
assert.equal(validateConfigYaml("board: x\n").ok, false);
assert.equal(validateConfigYaml("board: x\naxes: 1\n").ok, false);
assert.equal(validateConfigYaml("board: x\naxes:\n  x:\n    full_steps_per_rev: 200\n").ok, false);

// Range and incomplete-mechanics validation.
const good = "board: x\naxes:\n  x:\n    full_steps_per_rev: 200\n    microsteps: 256\n    distance_per_rev: 40\n    max_speed_mm_per_min: 6000\n    acceleration_mm_per_sec2: 1000\n    max_travel_mm: 428\n    motor0:\n      pulloff_mm: 5\n";
assert.equal(validateConfigYaml(good).ok, true);
assert.equal(validateConfigYaml(good.replace("distance_per_rev: 40", "distance_per_rev: 0")).ok, false);
assert.equal(validateConfigYaml(good.replace("max_speed_mm_per_min: 6000", "max_speed_mm_per_min: 0")).ok, true);
assert.equal(validateConfigYaml(good.replace("microsteps: 256", "microsteps: 257")).ok, false);
assert.equal(validateConfigYaml(good.replace("pulloff_mm: 5", "pulloff_mm: 0")).ok, false);
const partialMechanics = "board: x\naxes:\n  x:\n    full_steps_per_rev: 200\n    microsteps: 256\n";
assert.equal(validateConfigYaml(partialMechanics).ok, false);
// A/B may omit distance_per_rev; firmware defaults a rotary axis to 360.
assert.equal(validateConfigYaml("board: x\naxes:\n  a:\n    full_steps_per_rev: 200\n    microsteps: 256\n").ok, true);

// Legacy max_rate and pd42s1 wiring must be accepted.
const legacy = "board: x\ncan:\n  driver: pd42s1\n  baud: 500000\n  rx_pin: gpio.15\n  tx_pin: gpio.16\naxes:\n  x:\n    steps_per_mm: 320\n    max_rate_mm_per_min: 800\n    acceleration_mm_per_sec2: 2000\n    max_travel_mm: 428\n    homing:\n      cycle: 1\n      feed_mm_per_min: 150\n      seek_mm_per_min: 500\n      settle_ms: 0\n    motor0:\n      pulloff_mm: 5\n      pd42s1:\n        address: 1\n        invert_direction: false\n";
assert.equal(validateConfigYaml(legacy).ok, true);
assert.equal(validateConfigYaml(legacy.replace("address: 1", "address: 0")).ok, false);
assert.equal(validateConfigYaml(legacy.replace("feed_mm_per_min: 150", "feed_mm_per_min: 0.5")).ok, false);
assert.equal(validateConfigYaml(legacy.replace("acceleration_mm_per_sec2: 2000", "acceleration_mm_per_sec2: 100001")).ok, false);
assert.equal(validateConfigYaml(legacy.replace("driver: pd42s1", "driver: bogus")).ok, false);
const legacySpeed = deriveAxis({ steps_per_mm: 320, max_rate_mm_per_min: 800 }, "x");
assert.equal(legacySpeed.speed, 800);

// A supplied steps_per_mm must not hide partial human mechanics.
const explicitPartial = "board: x\naxes:\n  x:\n    steps_per_mm: 320\n    microsteps: 256\n    max_rate_mm_per_min: 800\n    max_travel_mm: 428\n    motor0:\n      pulloff_mm: 5\n      pd42s1:\n        address: 1\n";
assert.equal(validateConfigYaml(explicitPartial).ok, false);
// Firmware range edges.
const edge = "board: x\ncan:\n  driver: pd42s1\n  baud: 500000\n  rx_pin: gpio.15\n  tx_pin: gpio.16\naxes:\n  x:\n    steps_per_mm: 320\n    max_rate_mm_per_min: 800\n    max_travel_mm: 428\n    homing:\n      cycle: 1\n      feed_mm_per_min: 150\n      seek_mm_per_min: 500\n      settle_ms: 0\n    soft_limit_max_mm: 0\n    motor0:\n      pulloff_mm: 5\n      pd42s1:\n        address: 1\n";
assert.equal(validateConfigYaml(edge).ok, true);
assert.equal(validateConfigYaml(edge.replace("cycle: 1", "cycle: 10")).ok, false);
assert.equal(validateConfigYaml(edge.replace("soft_limit_max_mm: 0", "soft_limit_max_mm: 99999999999")).ok, false);
assert.equal(validateConfigYaml(edge.replace("  tx_pin: gpio.16\n", "")).ok, false);
assert.equal(validateConfigYaml(edge.replace("  tx_pin: gpio.16", "  tx_pin: gpio.15")).ok, false);

// ZDT cross-field speed limit, axis-type exclusivity, and value-based zero semantics.
const zdt = "board: x\ncan:\n  driver: zdt\n  baud: 500000\n  rx_pin: gpio.15\n  tx_pin: gpio.16\naxes:\n  x:\n    full_steps_per_rev: 200\n    microsteps: 256\n    distance_per_rev: 40\n    max_speed_mm_per_min: 3000\n    acceleration_mm_per_sec2: 1000\n    max_travel_mm: 428\n    homing:\n      cycle: 1\n    motor0:\n      pulloff_mm: 5\n      zdt:\n        address: 1\n        speed_rpm: 80\n";
assert.equal(validateConfigYaml(zdt).ok, true);
assert.equal(validateConfigYaml(zdt.replace("max_speed_mm_per_min: 3000", "max_speed_mm_per_min: 4000")).ok, false);
assert.equal(validateConfigYaml(zdt.replace("distance_per_rev: 40", "distance_per_rev: 1")).ok, false);
assert.equal(validateConfigYaml(zdt.replace("    max_speed_mm_per_min: 3000\n", "    max_speed_deg_per_min: 3000\n")).ok, false);
assert.equal(validateConfigYaml(zdt.replace("speed_rpm: 80", "speed_rpm: 40")).ok, false);
// 0 means not supplied for human mechanics and max_speed.
assert.equal(validateConfigYaml(zdt.replace("max_speed_mm_per_min: 3000", "max_speed_mm_per_min: 0\n    max_rate_mm_per_min: 800")).ok, true);
const rotaryZero = "board: x\naxes:\n  a:\n    full_steps_per_rev: 200\n    microsteps: 256\n    distance_per_rev: 0\n";
assert.equal(validateConfigYaml(rotaryZero).ok, true);
assert.equal(validateConfigYaml(rotaryZero.replace("  a:", "  x:")).ok, false);
assert.equal(validateConfigYaml(zdt.replace("max_travel_mm: 428", "max_travel_mm: abc")).ok, false);
assert.equal(validateConfigYaml(zdt.replace("  baud: 500000", "  driver: bogus\n  baud: 500000")).ok, false);
assert.equal(validateConfigYaml(zdt.replace("    homing:\n      cycle: 1", "    homing:\n      cycle: 10")).ok, false);

// ZDT enum/counts validation and can-section requirements.
const zdtFull = "board: x\ncan:\n  driver: zdt\n  baud: 500000\n  rx_pin: gpio.15\n  tx_pin: gpio.16\naxes:\n  x:\n    full_steps_per_rev: 200\n    microsteps: 256\n    distance_per_rev: 40\n    max_speed_mm_per_min: 3000\n    acceleration_mm_per_sec2: 1000\n    max_travel_mm: 428\n    homing:\n      cycle: 1\n    motor0:\n      pulloff_mm: 5\n      zdt:\n        address: 1\n        speed_rpm: 80\n";
assert.equal(validateConfigYaml(zdtFull).ok, true);
assert.equal(validateConfigYaml(zdtFull.replace("        speed_rpm: 80", "        speed_rpm: 80\n        counts_per_step: 2")).ok, false);
assert.equal(validateConfigYaml(zdtFull.replace("        speed_rpm: 80", "        speed_rpm: 80\n        counts_per_rev: 2000000")).ok, false);
assert.equal(validateConfigYaml(zdtFull.replace("        speed_rpm: 80", "        speed_rpm: 80\n        speed_margin_pct: 200")).ok, false);
assert.equal(validateConfigYaml(zdtFull.replace("        speed_rpm: 80", "        speed_rpm: 80\n        speed_source: bogus")).ok, false);
assert.equal(validateConfigYaml(zdtFull.replace("        speed_rpm: 80", "        speed_rpm: 80\n        firmware: bogus")).ok, false);
assert.equal(validateConfigYaml(zdtFull.replace("        speed_rpm: 80", "        speed_rpm: 80\n        mode: bogus")).ok, false);
assert.equal(validateConfigYaml(zdtFull.replace("        speed_rpm: 80", "        speed_rpm: 80\n        checksum: bogus")).ok, false);
assert.equal(validateConfigYaml(zdtFull.replace("can:\n  driver: zdt\n  baud: 500000\n  rx_pin: gpio.15\n  tx_pin: gpio.16\n", "")).ok, false);
// A rotary acceleration of 0 means "not supplied" and is legal.
assert.equal(validateConfigYaml("board: x\naxes:\n  a:\n    full_steps_per_rev: 200\n    microsteps: 256\n    acceleration_deg_per_sec2: 0\n").ok, true);
// A can section without CAN motors does not require pins.
assert.equal(validateConfigYaml("board: x\ncan: {}\naxes:\n  x:\n    steps_per_mm: 320\n").ok, true);

// Firmware min=0 means "not supplied" for these mechanics/speed fields.
const zeroFields = "board: x\naxes:\n  x:\n    full_steps_per_rev: 0\n    microsteps: 0\n    distance_per_rev: 0\n    max_speed_mm_per_min: 0\n    steps_per_mm: 320\n";
assert.equal(validateConfigYaml(zeroFields).ok, true);
// PD42S1 raw ranges are validated even though the visual form only edits address/direction.
const pdBase = "board: x\ncan:\n  driver: pd42s1\n  baud: 500000\n  rx_pin: gpio.15\n  tx_pin: gpio.16\naxes:\n  x:\n    steps_per_mm: 320\n    max_rate_mm_per_min: 800\n    max_travel_mm: 428\n    motor0:\n      pulloff_mm: 5\n      pd42s1:\n        address: 1\n        speed_rpm: 20\n        accel: 50\n        update_ms: 10\n        status_poll_ms: 1000\n        sync_group: 0\n";
assert.equal(validateConfigYaml(pdBase).ok, true);
assert.equal(validateConfigYaml(pdBase.replace("speed_rpm: 20", "speed_rpm: 0")).ok, false);
assert.equal(validateConfigYaml(pdBase.replace("accel: 50", "accel: 201")).ok, false);
assert.equal(validateConfigYaml(pdBase.replace("sync_group: 0", "sync_group: 256")).ok, false);
assert.equal(validateConfigYaml(pdBase.replace("status_poll_ms: 1000", "status_poll_ms: 60001")).ok, false);

// C is a rotary axis; explicit 0 distance means default 360.
const cAxis = "board: x\naxes:\n  c:\n    full_steps_per_rev: 200\n    microsteps: 256\n    max_speed_deg_per_min: 30000\n";
assert.equal(validateConfigYaml(cAxis).ok, true);
const cDerived = deriveAxis({ full_steps_per_rev: 200, microsteps: 256, distance_per_rev: 0, max_speed_deg_per_min: 30000 }, "c");
assert.equal(cDerived.rotary, true);
assert.equal(cDerived.distance, 360);
assert.equal(cDerived.mechanicsComplete, true);
const zeroSpeed = deriveAxis({ steps_per_mm: 320, max_speed_mm_per_min: 0, max_rate_mm_per_min: 800 }, "x");
assert.equal(zeroSpeed.speed, 800);
// CANopen node_id must be 0 or equal address.
const co = "board: x\ncan:\n  driver: canopen\n  baud: 500000\n  rx_pin: gpio.15\n  tx_pin: gpio.16\naxes:\n  x:\n    steps_per_mm: 320\n    max_rate_mm_per_min: 800\n    max_travel_mm: 428\n    motor0:\n      pulloff_mm: 5\n      canopen:\n        address: 1\n        node_id: 1\n";
assert.equal(validateConfigYaml(co).ok, true);
assert.equal(validateConfigYaml(co.replace("node_id: 1", "node_id: 5")).ok, false);

console.log("config editor tests: PASS");
