import { BlockPermutation, system, world } from "@minecraft/server";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const PISTON_ID = "custom:piston_block";
const ARM_BLOCK_ID = "custom:piston_arm_block";
const ARM_ENTITY_ID = "custom:piston_arm";

const FACING_STATE = "minecraft:facing_direction";
const EXTENDED_STATE = "custom:extended";
const STICKY_STATE = "custom:sticky";
const FACING_PROPERTY = "custom:facing";

// The piston block has a block entity (minecraft:block_entity with
// dynamic_properties in the block JSON). Its dynamic properties hold the state
// machine, so it survives world reloads and moves with the block.
const DATA_COMPONENT = "minecraft:dynamic_properties";

const PUSH_LIMIT = 12;

// Set to true to log power readings, state changes and checks (with the game
// tick they happened on) to the content log.
const DEBUG = true;

function debug(message) {
  if (DEBUG) console.warn(`[custom piston @${system.currentTick}] ${message}`);
}

// Notes: an extension/retraction takes 3 game ticks from signal to completion,
// including a 1 tick start delay. That leaves 2 ticks of movement, during which
// the arm entity is teleported once per tick (no client side animation).
const START_DELAY_TICKS = 1;
const MOVE_TICKS = 2;

// Changing the piston's own extended state resets its circuit component: on
// that tick getRedstonePower reads undefined even though the power is still
// applied (seen in the debug log). Normal power readings on the tick of that
// change and the SETTLE_TICKS after it are ignored, a fresh reading is taken
// when the movement finishes.
const SETTLE_TICKS = 1;

// A check runs this many game ticks after the piston enters RETRACTED or
// EXTENDED: it takes a fresh reading (outside the settle window), compares the
// state machine with the world and logs what it found.
const VERIFY_DELAY_TICKS = 2;

const AIR = "minecraft:air";

const DIRECTIONS = {
  down: { x: 0, y: -1, z: 0 },
  up: { x: 0, y: 1, z: 0 },
  north: { x: 0, y: 0, z: -1 },
  south: { x: 0, y: 0, z: 1 },
  west: { x: -1, y: 0, z: 0 },
  east: { x: 1, y: 0, z: 0 },
};
const DIRECTION_NAMES = Object.keys(DIRECTIONS);

const OPPOSITE = {
  down: "up",
  up: "down",
  north: "south",
  south: "north",
  west: "east",
  east: "west",
};

// Blocks a piston can never push or pull.
const IMMOVABLE = new Set([
  "minecraft:bedrock",
  "minecraft:obsidian",
  "minecraft:crying_obsidian",
  "minecraft:reinforced_deepslate",
  "minecraft:barrier",
  "minecraft:border_block",
  "minecraft:command_block",
  "minecraft:repeating_command_block",
  "minecraft:chain_command_block",
  "minecraft:structure_block",
  "minecraft:jigsaw",
  "minecraft:end_portal",
  "minecraft:end_portal_frame",
  "minecraft:end_gateway",
  "minecraft:portal",
  "minecraft:enchanting_table",
  "minecraft:ender_chest",
  "minecraft:respawn_anchor",
  "minecraft:beacon",
  "minecraft:mob_spawner",
  "minecraft:piston_arm_collision",
  "minecraft:sticky_piston_arm_collision",
]);

// Non-solid blocks that are destroyed (and drop their items) when a piston
// pushes into them, like air they end a push chain. Extend as needed.
const DESTROYED_WHEN_PUSHED = new Set([
  "minecraft:fire",
  "minecraft:soul_fire",
  "minecraft:snow_layer",
  "minecraft:short_grass",
  "minecraft:tallgrass",
  "minecraft:fern",
  "minecraft:deadbush",
  "minecraft:vine",
  "minecraft:redstone_wire",
  "minecraft:torch",
  "minecraft:redstone_torch",
  "minecraft:soul_torch",
]);

// Redstone consumers. Block.getRedstonePower reports the power a consumer
// *receives*, so a powered piston reads above 0 even though it never outputs
// any power. These blocks are skipped when scanning neighbors for power
// sources. Extend as needed.
const NON_SOURCES = new Set([
  PISTON_ID,
  ARM_BLOCK_ID,
  "minecraft:piston",
  "minecraft:sticky_piston",
  "minecraft:piston_arm_collision",
  "minecraft:sticky_piston_arm_collision",
  "minecraft:redstone_lamp",
  "minecraft:lit_redstone_lamp",
  "minecraft:dispenser",
  "minecraft:dropper",
  "minecraft:tnt",
  "minecraft:noteblock",
]);

// ---------------------------------------------------------------------------
// State machine
//
//   RETRACTED       idle, head in.
//                   wanted -> PENDING_EXTEND
//   PENDING_EXTEND  signal seen, nothing has moved yet.
//                   after 1 tick: plan the push; blocked -> BLOCKED,
//                   otherwise extended = true, push the blocks, start the
//                   animation -> EXTENDING
//   BLOCKED         the push is blocked. The piston stays put and re-plans
//                   every tick (and on neighbor updates) until the power
//                   changes (-> RETRACTED) or the way is free (push at once).
//   EXTENDING       blocks pushed, arm entity moving.
//                   +2: cached signal gone -> cancel, entity lost -> remember
//                   it (headless). +3: fresh reading, signal gone -> cancel,
//                   otherwise place the arm block -> EXTENDED (HEADLESS if the
//                   entity was lost)
//   EXTENDED        arm block placed. not wanted -> PENDING_RETRACT
//   HEADLESS        extended without a head (arm entity killed before it was
//                   placed). not wanted -> PENDING_RETRACT
//   PENDING_RETRACT after 1 tick: remove the arm block, extended = false, pull
//                   when sticky, start the animation (no entity when headless)
//                   -> RETRACTING
//   RETRACTING      arm entity moving back, then -> RETRACTED
//
// cancel (short pulse): the head never gets placed and the piston goes back to
// RETRACTED at once. Blocks that were pushed stay where they are (block
// spitting). A sticky piston that pushed nothing pulls the block behind the
// empty cell instead.
//
// Every state change bumps `gen`, timers carry the gen they were created with
// and are dropped when it changed. The state is written to the block entity.
// ---------------------------------------------------------------------------

const State = Object.freeze({
  RETRACTED: "retracted",
  PENDING_EXTEND: "pending_extend",
  BLOCKED: "blocked",
  EXTENDING: "extending",
  EXTENDED: "extended",
  HEADLESS: "headless",
  PENDING_RETRACT: "pending_retract",
  RETRACTING: "retracting",
});
const STATE_VALUES = new Set(Object.values(State));

function isBusy(rec) {
  return (
    rec.state === State.PENDING_EXTEND ||
    rec.state === State.EXTENDING ||
    rec.state === State.PENDING_RETRACT ||
    rec.state === State.RETRACTING
  );
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const scale = (v, n) => ({ x: v.x * n, y: v.y * n, z: v.z * n });

function guard(fn) {
  try {
    return fn();
  } catch (error) {
    console.warn(`[custom piston] ${error}`);
    return undefined;
  }
}

function isAlive(entity) {
  if (!entity) return false;
  try {
    return typeof entity.isValid === "function" ? entity.isValid() : Boolean(entity.isValid);
  } catch {
    return false;
  }
}

function removeEntity(entity) {
  if (isAlive(entity)) entity.remove();
}

/** Direction the arm block's head points: its facing state is the head direction (defaults to up). */
function facingOf(permutation) {
  const value = permutation.getState(FACING_STATE);
  const name = typeof value === "string" ? value.toLowerCase() : undefined;
  return name && name in DIRECTIONS ? name : "up";
}

/**
 * Direction the piston head points. The piston's facing state records the
 * direction the player was looking when placing it, and like Java the head
 * faces the player, so the head points the opposite way (defaults to up).
 */
function headOf(permutation) {
  const value = permutation.getState(FACING_STATE);
  const name = typeof value === "string" ? value.toLowerCase() : undefined;
  return name && name in OPPOSITE ? OPPOSITE[name] : "up";
}

function isExtended(block) {
  return Boolean(block.permutation.getState(EXTENDED_STATE));
}

function hasHead(block) {
  return block.offset(DIRECTIONS[headOf(block.permutation)])?.typeId === ARM_BLOCK_ID;
}

function keyOf(block) {
  const { x, y, z } = block.location;
  return `${block.dimension.id}|${x},${y},${z}`;
}

function pistonAt(dimension, location) {
  const block = dimension.getBlock(location);
  return block && block.typeId === PISTON_ID ? block : undefined;
}

function destroyBlock(block) {
  const { x, y, z } = block.location;
  block.dimension.runCommand(`setblock ${x} ${y} ${z} air destroy`);
}

function playPistonSound(block, extending) {
  const { x, y, z } = block.location;
  block.dimension.playSound(extending ? "tile.piston.out" : "tile.piston.in", {
    x: x + 0.5,
    y: y + 0.5,
    z: z + 0.5,
  });
}

// ---------------------------------------------------------------------------
// Per piston record
//
// Persisted in the block entity (see DATA_KEYS):
//   state:    the state machine state
//   pushed:   the current extension pushed at least one block
//   headless: the arm entity was lost during the extension
//   normal:   powered through redstone (front face ignored), polled with
//             getRedstonePower every game tick from onTick, plus on placement
//   quasi:    power at the block above, sampled with getRedstonePower from the
//             onTick poll, but only when a neighbor update arrived since the
//             last poll (BUD), and whenever normal power changes. Not read
//             when a piston is first registered (placement): it starts
//             without quasi power.
//   manual:   toggled by right clicking, handy for testing without redstone
//   gen:      bumped on every state change, timers of an older gen are dropped
//   armId:    id of the arm entity while one exists
//
// Runtime only: entity (cached arm entity), cancelled, settleUntil (last game
// tick on which normal power readings are ignored, see SETTLE_TICKS),
// neighborChanged (a neighbor update arrived, the next poll takes a quasi
// reading).
//
// The records are cached in memory and checked against the block entity's gen
// on every access, so a piston that was replaced at the same position is
// picked up from its own data.
// ---------------------------------------------------------------------------

const pistons = new Map();
let warnedNoBlockEntity = false;

function newRecord(block, key) {
  const { x, y, z } = block.location;
  return {
    key,
    dimension: block.dimension,
    location: { x, y, z },
    state: State.RETRACTED,
    pushed: false,
    headless: false,
    normal: false,
    quasi: false,
    manual: false,
    gen: 0,
    armId: "",
    entity: undefined,
    cancelled: false,
    settleUntil: 0,
    neighborChanged: false,
  };
}

function dataComponent(block) {
  try {
    return block.getComponent(DATA_COMPONENT);
  } catch {
    return undefined;
  }
}

/** { available: false } without a block entity, { available: true, data } otherwise (data is missing for a fresh block). */
function readData(block) {
  const p = dataComponent(block);
  if (!p) return { available: false };
  const state = p.get("state");
  if (typeof state !== "string" || !STATE_VALUES.has(state)) return { available: true };
  const flag = (key) => p.get(key) === true;
  const gen = p.get("gen");
  const armId = p.get("armId");
  return {
    available: true,
    data: {
      state,
      pushed: flag("pushed"),
      headless: flag("headless"),
      normal: flag("normal"),
      quasi: flag("quasi"),
      manual: flag("manual"),
      gen: typeof gen === "number" ? gen : 0,
      armId: typeof armId === "string" ? armId : "",
    },
  };
}

function writeData(block, rec) {
  const p = dataComponent(block);
  if (!p) return;
  p.set("state", rec.state);
  p.set("pushed", rec.pushed);
  p.set("headless", rec.headless);
  p.set("normal", rec.normal);
  p.set("quasi", rec.quasi);
  p.set("manual", rec.manual);
  p.set("gen", rec.gen);
  p.set("armId", rec.armId);
}

/** Resets the saved data. An empty state reads as a fresh block and gen -1 never matches a cached record. */
function clearData(block) {
  const p = dataComponent(block);
  if (!p) return;
  p.set("state", "");
  p.set("armId", "");
  p.set("gen", -1);
}

/** Writes the record to the block entity. Best effort: the in memory record stays authoritative. */
function persist(rec) {
  if (rec.cancelled) return;
  try {
    const block = pistonAt(rec.dimension, rec.location);
    if (block) writeData(block, rec);
  } catch (error) {
    debug(`${rec.key} could not save its data: ${error}`);
  }
}

/** A cached record is only valid while the block entity still carries its gen. */
function isCurrent(rec, block) {
  const p = dataComponent(block);
  if (!p) return true; // no block entity: memory only
  return p.get("gen") === rec.gen;
}

function initialState(block) {
  if (!isExtended(block)) return State.RETRACTED;
  return hasHead(block) ? State.EXTENDED : State.HEADLESS;
}

/**
 * The record of a piston, created on first access. `source` names the entry
 * point that asked, for the debug log. A new piston does not read quasi power,
 * whichever entry point sees it first (onPlace, onTick and neighbor updates
 * can arrive in any order on the placement tick): it starts without it, and a
 * neighbor update or a normal power change refreshes it later.
 */
function getPiston(block, source = "unknown") {
  const key = keyOf(block);
  const cached = pistons.get(key);
  if (cached) {
    if (isCurrent(cached, block)) return cached;
    dropPiston(cached); // another piston took this position
  }

  const rec = newRecord(block, key);
  pistons.set(key, rec);
  const stored = readData(block);
  if (stored.available && stored.data) {
    // Loaded from the block entity: no timers exist for it, so transient
    // states have to be resolved (this also covers a world reload).
    Object.assign(rec, stored.data);
    recover(rec, block);
    return rec;
  }
  if (!stored.available && !warnedNoBlockEntity) {
    warnedNoBlockEntity = true;
    console.warn(
      "[custom piston] this piston has no block entity, so its state is not saved. Place it again after adding minecraft:block_entity to the block."
    );
  }
  // Fresh piston: normal power is sampled instead of assuming "off", quasi
  // power is not (it stays false, see above).
  rec.normal = isNormallyPowered(block, headOf(block.permutation));
  debug(`${key} new piston record from ${source}: normal ${rec.normal}, quasi not read`);
  enter(rec, initialState(block));
  return rec;
}

function dropPiston(rec) {
  rec.cancelled = true;
  removeEntity(currentArm(rec));
  rec.entity = undefined;
  if (pistons.get(rec.key) === rec) pistons.delete(rec.key);
}

function cleanupPiston(block) {
  const rec = pistons.get(keyOf(block));
  if (rec) dropPiston(rec);
}

/**
 * A piston pushed or pulled by another piston leaves its data behind: it
 * re-initialises from the world. Bookkeeping only, and it must never throw:
 * call it after the blocks have moved so a failure here cannot leave half a
 * push behind (a piston left at its old position as well as the new one).
 */
function movePiston(source, destination) {
  try {
    cleanupPiston(source);
    cleanupPiston(destination);
    clearData(destination);
  } catch (error) {
    console.warn(`[custom piston] could not reset a moved piston's data: ${error}`);
  }
}

/** Call right after changing the piston block's own permutation. */
function markSettling(rec) {
  rec.settleUntil = system.currentTick + SETTLE_TICKS;
}

function setExtended(block, rec, extended) {
  block.setPermutation(block.permutation.withState(EXTENDED_STATE, extended));
  persist(rec); // a permutation change may reset the block entity, so write the data again
}

/** The arm entity: the cached reference, or the one named by the saved id. */
function currentArm(rec) {
  if (isAlive(rec.entity)) return rec.entity;
  if (rec.armId && typeof world.getEntity === "function") {
    try {
      const found = world.getEntity(rec.armId);
      if (isAlive(found)) {
        rec.entity = found;
        return found;
      }
    } catch {
      // the entity's chunk is not loaded
    }
  }
  return undefined;
}

function clearArm(rec) {
  removeEntity(currentArm(rec));
  rec.entity = undefined;
  rec.armId = "";
}

// ---------------------------------------------------------------------------
// Power detection (all readings use Block.getRedstonePower)
// ---------------------------------------------------------------------------

/**
 * Power a neighboring block feeds into the blocks around it. Air, blocks that
 * are not part of a circuit (undefined reading) and consumers such as pistons
 * (see NON_SOURCES) feed nothing.
 */
function emittedPower(neighbor) {
  if (!neighbor || neighbor.isAir || NON_SOURCES.has(neighbor.typeId)) return 0;
  return neighbor.getRedstonePower() ?? 0;
}

/**
 * Normal powering. getRedstonePower only reports the total power the piston
 * receives, so the front face is excluded heuristically: power is ignored when
 * the front neighbor is the only thing that feeds the piston.
 *
 * Plain blocks (the floor, walls, ...) read undefined, which must not count
 * as power: that used to make every piston with a solid neighbor ignore the
 * front face exclusion.
 */
function isNormallyPowered(block, front) {
  if ((block.getRedstonePower() ?? 0) <= 0) return false;
  // The front neighbor does not feed the piston, so the power comes from elsewhere.
  if (emittedPower(block.offset(DIRECTIONS[front])) <= 0) return true;
  // The front neighbor feeds the piston: only count it when another face does too.
  return DIRECTION_NAMES.some(
    (name) => name !== front && emittedPower(block.offset(DIRECTIONS[name])) > 0
  );
}

/**
 * Java quasi-connectivity: a piston is also powered if the block above it would
 * be powered. Like Java, only power entering that cell from its other five
 * neighbors counts (not the piston below, and not the block above acting as a
 * source itself, which would otherwise power a piston through its front face).
 * Consumers (powered pistons, ...) next to that cell are not power sources.
 */
function isQuasiPowered(block) {
  const above = block.above();
  if (!above) return false;
  if (above.isAir && (above.getRedstonePower() ?? 0) > 0) return true;
  return DIRECTION_NAMES.some((name) => {
    if (name === "down") return false;
    return emittedPower(above.offset(DIRECTIONS[name])) > 0;
  });
}

function wantsExtended(rec) {
  return rec.manual || rec.normal || rec.quasi;
}

/** Takes a fresh quasi reading. Returns true when it changed. */
function sampleQuasi(block, rec, reason) {
  const quasi = isQuasiPowered(block);
  if (quasi === rec.quasi) return false;
  debug(`${rec.key} quasi ${rec.quasi} -> ${quasi} (${reason})`);
  rec.quasi = quasi;
  persist(rec);
  return true;
}

/**
 * Takes a fresh normal reading. A change also refreshes the quasi reading,
 * unless `refreshQuasi` is false (placement).
 * `reason` is a string or a function returning one (only called on a change).
 * Returns true when it changed.
 */
function sampleNormal(block, rec, reason, refreshQuasi = true) {
  const normal = isNormallyPowered(block, headOf(block.permutation));
  if (normal === rec.normal) return false;
  if (DEBUG) {
    const text = typeof reason === "function" ? reason() : reason;
    debug(`${rec.key} normal ${rec.normal} -> ${normal} (${text})`);
  }
  rec.normal = normal;
  persist(rec);
  if (refreshQuasi) sampleQuasi(block, rec, "normal power changed");
  return true;
}

/** Normal power reading from onTick and onPlace. Skipped inside the settle window. */
function pollNormal(rec, block, source, refreshQuasi = true) {
  if (system.currentTick <= rec.settleUntil) {
    // Unreliable right after the piston changed its own state, keep the last value.
    if (DEBUG) {
      debug(
        `${rec.key} ignoring ${source} reading while settling (piston ${block.getRedstonePower()}), keeping normal ${rec.normal}`
      );
    }
    return;
  }
  sampleNormal(
    block,
    rec,
    () =>
      `${source}: piston ${block.getRedstonePower()}, ` +
      `front ${emittedPower(block.offset(DIRECTIONS[headOf(block.permutation)]))}, ` +
      `extended ${isExtended(block)}, state ${rec.state}`,
    refreshQuasi
  );
}

/**
 * Quasi power reading from onTick. Only takes a reading when a neighbor update
 * fired since the last poll (onNeighborChanged sets the flag), otherwise it
 * does nothing. The reading looks at the cell above and its neighbors, not at
 * the piston's own circuit component, so it does not need the settle window.
 */
function pollQuasi(rec, block) {
  if (!rec.neighborChanged) return;
  rec.neighborChanged = false;
  sampleQuasi(block, rec, "neighbor update");
}

// ---------------------------------------------------------------------------
// Push / pull logic
// ---------------------------------------------------------------------------

function isReplaceable(block) {
  return block.isAir || block.isLiquid || DESTROYED_WHEN_PUSHED.has(block.typeId);
}

function isPushable(block) {
  if (IMMOVABLE.has(block.typeId) || block.typeId === ARM_BLOCK_ID) return false;
  if (block.typeId === PISTON_ID && block.permutation.getState(EXTENDED_STATE)) return false;
  if (block.hasComponent("minecraft:inventory")) return false;
  return true;
}

/** Work out which blocks move and whether the push is blocked. */
function planPush(base, facing) {
  const step = DIRECTIONS[facing];
  const chain = [];
  let current = base.offset(step);
  while (current) {
    if (isReplaceable(current)) return { ok: true, chain, end: current };
    if (!isPushable(current) || chain.length >= PUSH_LIMIT) return { ok: false };
    chain.push(current);
    current = current.offset(step);
  }
  return { ok: false }; // ran into the world limit or an unloaded chunk
}

/**
 * Shift the chain one block forward, furthest block first. The cell in front of
 * the piston is left empty, the arm block is placed there once the head has
 * finished moving. The pistons' bookkeeping runs after all blocks have moved.
 */
function shiftChain(plan) {
  const movedPistons = [];
  let destination = plan.end;
  if (!destination.isAir) destroyBlock(destination);
  for (let i = plan.chain.length - 1; i >= 0; i--) {
    const source = plan.chain[i];
    if (source.typeId === PISTON_ID) movedPistons.push([source, destination]);
    destination.setPermutation(source.permutation);
    destination = source;
  }
  destination.setType(AIR);
  for (const [source, target] of movedPistons) movePiston(source, target);
}

/** Sticky retraction: pull the block behind the head into the head's cell. */
function pullBlock(base, facing) {
  const step = DIRECTIONS[facing];
  const front = base.offset(step);
  const source = base.offset(scale(step, 2));
  if (!front || !source || !front.isAir) return;
  if (isReplaceable(source) || !isPushable(source)) return;
  const wasPiston = source.typeId === PISTON_ID;
  front.setPermutation(source.permutation);
  source.setType(AIR);
  if (wasPiston) movePiston(source, front);
}

function placeArmBlock(front, sticky, facing) {
  let permutation;
  try {
    permutation = BlockPermutation.resolve(ARM_BLOCK_ID, {
      [STICKY_STATE]: sticky,
      [FACING_STATE]: facing,
    });
  } catch {
    // The arm block has no facing state (yet): only the up direction is supported visually.
    permutation = BlockPermutation.resolve(ARM_BLOCK_ID, { [STICKY_STATE]: sticky });
  }
  front.setPermutation(permutation);
}

/** Center of a block's cell at its bottom, which is where the arm entity's origin sits. */
function cellOrigin(block, offset = { x: 0, y: 0, z: 0 }) {
  const { x, y, z } = block.location;
  return { x: x + 0.5 + offset.x, y: y + offset.y, z: z + 0.5 + offset.z };
}

function spawnArmEntity(dimension, location, sticky, facing) {
  const arm = dimension.spawnEntity(ARM_ENTITY_ID, location);
  // Fixed yaw, so the resource pack can rotate the model to world directions.
  arm.setRotation({ x: 0, y: 0 });
  arm.setProperty(FACING_PROPERTY, facing);
  arm.triggerEvent(sticky ? "custom:set_sticky" : "custom:set_normal");
  return arm;
}

/** Moves the arm entity a fraction t (0..1) of the way from one cell to the next. Returns false when it is gone. */
function glideTo(rec, from, to, t) {
  const arm = currentArm(rec);
  if (!arm) return false;
  arm.teleport({
    x: from.x + (to.x - from.x) * t,
    y: from.y + (to.y - from.y) * t,
    z: from.z + (to.z - from.z) * t,
  });
  return true;
}

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

function enter(rec, state) {
  const previous = rec.state;
  rec.state = state;
  rec.gen += 1;
  persist(rec);
  debug(`${rec.key} ${previous} -> ${state}`);
  if (state === State.RETRACTED || state === State.EXTENDED) {
    later(rec, VERIFY_DELAY_TICKS, () => verify(rec, state));
  }
}

/** Runs fn after `ticks` game ticks, unless the piston changed state (gen) or was dropped in the meantime. */
function later(rec, ticks, fn) {
  const gen = rec.gen;
  system.runTimeout(() => {
    if (rec.cancelled || rec.gen !== gen) return;
    try {
      fn();
    } catch (error) {
      console.warn(`[custom piston] ${error}`);
      failSafe(rec);
    }
  }, ticks);
}

function failSafe(rec) {
  try {
    resync(rec, "error");
  } catch (error) {
    console.warn(`[custom piston] ${error}`);
    dropPiston(rec);
  }
}

/** Decides what a piston does with its current state and readings. Called after every reading. */
function step(rec) {
  switch (rec.state) {
    case State.RETRACTED:
      if (wantsExtended(rec)) {
        enter(rec, State.PENDING_EXTEND);
        later(rec, START_DELAY_TICKS, () => tryPush(rec));
      }
      break;
    case State.BLOCKED:
      if (!wantsExtended(rec)) enter(rec, State.RETRACTED); // the power changed while blocked
      else tryPush(rec); // maybe free by now
      break;
    case State.EXTENDED:
    case State.HEADLESS:
      if (!wantsExtended(rec)) {
        enter(rec, State.PENDING_RETRACT);
        later(rec, START_DELAY_TICKS, () => startRetraction(rec));
      }
      break;
    default:
      break; // transient states advance on their own timers
  }
}

/** Plans the push; blocked -> BLOCKED (and nothing else), otherwise pushes and starts the head animation. */
function tryPush(rec) {
  const piston = pistonAt(rec.dimension, rec.location);
  if (!piston) return dropPiston(rec);

  const facing = headOf(piston.permutation);
  const plan = planPush(piston, facing);
  if (!plan.ok) {
    if (rec.state !== State.BLOCKED) {
      debug(`${rec.key} push blocked, waiting for the power to change or the way to clear`);
      enter(rec, State.BLOCKED);
    }
    return;
  }

  const sticky = Boolean(piston.permutation.getState(STICKY_STATE));
  rec.pushed = plan.chain.length > 0;
  rec.headless = false;
  setExtended(piston, rec, true);
  markSettling(rec);
  shiftChain(plan);

  const from = cellOrigin(piston);
  const to = cellOrigin(piston, DIRECTIONS[facing]);
  const arm = spawnArmEntity(piston.dimension, from, sticky, facing);
  rec.entity = arm;
  rec.armId = arm.id;
  playPistonSound(piston, true);
  enter(rec, State.EXTENDING);

  for (let i = 1; i < MOVE_TICKS; i++) {
    later(rec, i, () => extendStep(rec, from, to, i / MOVE_TICKS));
  }
  later(rec, MOVE_TICKS, () => finishExtension(rec));
}

/** Intermediate extension tick: reads the cached signal (inside the settle window) and moves the arm entity. */
function extendStep(rec, from, to, t) {
  if (!wantsExtended(rec)) return cancelExtension(rec, "signal dropped (cached reading)");
  if (!glideTo(rec, from, to, t) && !rec.headless) {
    rec.headless = true;
    persist(rec);
    debug(`${rec.key} arm entity lost, the piston will end up headless`);
  }
}

/** Last extension tick: fresh reading, then place the arm block (or end up headless). */
function finishExtension(rec) {
  const base = pistonAt(rec.dimension, rec.location);
  if (!base) return dropPiston(rec);

  sampleNormal(base, rec, "extension finished");
  if (!currentArm(rec)) rec.headless = true;
  if (!wantsExtended(rec)) return cancelExtension(rec, "signal gone when the head arrived");

  clearArm(rec);
  debug(
    `${rec.key} extend done: normal ${rec.normal}, quasi ${rec.quasi}, manual ${rec.manual}, ` +
      `pushed ${rec.pushed}, headless ${rec.headless}`
  );
  if (rec.headless) {
    enter(rec, State.HEADLESS);
    return;
  }
  const facing = headOf(base.permutation);
  const sticky = Boolean(base.permutation.getState(STICKY_STATE));
  placeArmBlock(base.offset(DIRECTIONS[facing]), sticky, facing);
  enter(rec, State.EXTENDED);
}

/**
 * The signal ended before the head arrived: no arm block is placed and the
 * piston is retracted at once. Pushed blocks stay where they are (spit); a
 * sticky piston that pushed nothing pulls the block behind the empty cell.
 */
function cancelExtension(rec, reason) {
  clearArm(rec);
  const piston = pistonAt(rec.dimension, rec.location);
  if (!piston) return dropPiston(rec);

  const facing = headOf(piston.permutation);
  const sticky = Boolean(piston.permutation.getState(STICKY_STATE));
  debug(
    `${rec.key} extension cancelled (${reason}): ` +
      `${rec.pushed ? "blocks stay pushed (spit)" : sticky ? "sticky, pulling" : "nothing to pull"}`
  );
  setExtended(piston, rec, false);
  markSettling(rec);
  if (sticky && !rec.pushed) pullBlock(piston, facing);
  rec.headless = false;
  enter(rec, State.RETRACTED);
}

function startRetraction(rec) {
  const piston = pistonAt(rec.dimension, rec.location);
  if (!piston) return dropPiston(rec);

  const facing = headOf(piston.permutation);
  const step = DIRECTIONS[facing];
  const sticky = Boolean(piston.permutation.getState(STICKY_STATE));
  const head = piston.offset(step);
  const hadHead = head?.typeId === ARM_BLOCK_ID;

  // Swap the arm block for the animated entity, toggle the extended state and
  // pull. A headless piston has no head to remove and nothing to animate, but
  // keeps the timing and still pulls.
  if (hadHead) head.setType(AIR);
  setExtended(piston, rec, false);
  markSettling(rec);
  if (sticky) pullBlock(piston, facing);
  rec.headless = false;
  rec.pushed = false;

  const from = cellOrigin(piston, step);
  const to = cellOrigin(piston);
  if (hadHead) {
    const arm = spawnArmEntity(piston.dimension, from, sticky, facing);
    rec.entity = arm;
    rec.armId = arm.id;
    playPistonSound(piston, false);
  } else {
    debug(`${rec.key} retracting without a head`);
  }
  enter(rec, State.RETRACTING);

  for (let i = 1; i < MOVE_TICKS; i++) {
    later(rec, i, () => glideTo(rec, from, to, i / MOVE_TICKS));
  }
  later(rec, MOVE_TICKS, () => finishRetraction(rec));
}

function finishRetraction(rec) {
  clearArm(rec);
  const piston = pistonAt(rec.dimension, rec.location);
  if (!piston) return dropPiston(rec);

  sampleNormal(piston, rec, "retraction finished");
  debug(
    `${rec.key} retract done: normal ${rec.normal}, quasi ${rec.quasi}, manual ${rec.manual}`
  );
  enter(rec, State.RETRACTED);
  step(rec);
}

/**
 * Runs VERIFY_DELAY_TICKS after entering RETRACTED or EXTENDED, outside the
 * settle window: takes a fresh normal reading, compares the state machine with
 * the world and logs it. It also catches a signal change that was ignored
 * while the piston was settling.
 */
function verify(rec, expected) {
  const block = pistonAt(rec.dimension, rec.location);
  if (!block) return dropPiston(rec);

  sampleNormal(block, rec, `check after ${expected}`);
  const extended = isExtended(block);
  const head = hasHead(block);
  const consistent = expected === State.EXTENDED ? extended && head : !extended;
  debug(
    `${rec.key} check ${expected}: normal ${rec.normal}, quasi ${rec.quasi}, manual ${rec.manual}, ` +
      `wanted ${wantsExtended(rec)}, extended ${extended}, head ${head}` +
      (consistent ? "" : " -> MISMATCH, resyncing")
  );
  if (!consistent) {
    resync(rec, "check mismatch");
    return;
  }
  step(rec);
}

/** Rebuilds the state from the world: the block's extended state and whether the head block exists. */
function resync(rec, reason) {
  const block = pistonAt(rec.dimension, rec.location);
  if (!block) return dropPiston(rec);
  clearArm(rec);
  rec.headless = false;
  rec.pushed = false;
  const next = initialState(block);
  debug(`${rec.key} resync (${reason}) -> ${next}`);
  enter(rec, next);
}

/**
 * A record that was just loaded from the block entity has no timers, so a
 * transient state cannot continue. Resolves it from what the world looks like:
 * PENDING_EXTEND / PENDING_RETRACT had not moved anything yet, EXTENDING is
 * finished (cancelled if the signal is gone, HEADLESS if the arm entity is gone,
 * otherwise the head is placed), RETRACTING is finished. Stable states are kept
 * and checked. A leftover arm entity is removed.
 */
function recover(rec, block) {
  const previous = rec.state;
  // Look at the arm entity before cleaning it up: a dead or missing one means
  // the piston cannot get a head any more.
  const armLost = !currentArm(rec);
  clearArm(rec);
  switch (previous) {
    case State.PENDING_EXTEND:
      enter(rec, State.RETRACTED);
      break;
    case State.PENDING_RETRACT:
      enter(rec, State.EXTENDED);
      break;
    case State.RETRACTING:
      enter(rec, State.RETRACTED);
      break;
    case State.EXTENDING: {
      if (armLost) rec.headless = true;
      sampleNormal(block, rec, "recovery");
      if (!wantsExtended(rec)) {
        cancelExtension(rec, "recovered, signal gone");
      } else if (rec.headless) {
        enter(rec, State.HEADLESS);
      } else {
        const facing = headOf(block.permutation);
        const sticky = Boolean(block.permutation.getState(STICKY_STATE));
        placeArmBlock(block.offset(DIRECTIONS[facing]), sticky, facing);
        enter(rec, State.EXTENDED);
      }
      break;
    }
    default:
      enter(rec, previous); // stable: saved again, EXTENDED / RETRACTED get their check
      break;
  }
  debug(`${rec.key} loaded from its block entity: ${previous} -> ${rec.state}`);
}

// ---------------------------------------------------------------------------
// Block components
// ---------------------------------------------------------------------------

system.beforeEvents.startup.subscribe(({ blockComponentRegistry }) => {
  blockComponentRegistry.registerCustomComponent("custom:piston_toggle", {
    // The polling function. Normal powering (front face ignored) is read every
    // game tick; quasi powering is read here too, but only on ticks after a
    // neighbor update fired (see onNeighborChanged). The block's minecraft:tick
    // component (interval_range [1, 1]) sends this event. A longer interval
    // misses pulses shorter than the interval. A blocked piston also re-plans
    // from here.
    onTick({ block }) {
      guard(() => {
        if (block.typeId !== PISTON_ID) return;
        const rec = getPiston(block, "tick");
        pollNormal(rec, block, "tick");
        pollQuasi(rec, block);
        step(rec);
      });
    },

    // Checks right after placement (a piston placed with normal power extends).
    // Quasi power is not checked here: the piston starts without it, and a
    // normal power change on placement does not refresh it either.
    onPlace({ block }) {
      guard(() => {
        if (block.typeId !== PISTON_ID) return;
        const rec = getPiston(block, "placement");
        pollNormal(rec, block, "placement", false);
        step(rec);
      });
    },

    // Quasi powering (BUD): a neighbor update only flags the piston, the next
    // onTick poll takes the quasi reading (a normal power change refreshes it
    // as well).
    onNeighborChanged(event) {
      guard(() => {
        const block = event.block;
        if (block.typeId !== PISTON_ID) return;
        const front = headOf(block.permutation);
        const changes = event.getChanges();
        // Ignore updates caused by the piston's own head.
        if (changes.every((change) => String(change.direction).toLowerCase() === front)) return;
        getPiston(block, "neighbor update").neighborChanged = true;
      });
    },

    onPlayerInteract({ block, player }) {
      guard(() => {
        if (block.typeId !== PISTON_ID) return;
        const rec = getPiston(block, "interact");
        if (isBusy(rec)) return;

        if (player?.isSneaking && !isExtended(block)) {
          const nextSticky = !block.permutation.getState(STICKY_STATE);
          block.setPermutation(block.permutation.withState(STICKY_STATE, nextSticky));
          persist(rec);
          markSettling(rec);
          player.onScreenDisplay?.setActionBar(`Piston Mode: ${nextSticky ? "Sticky" : "Normal"}`);
          return;
        }

        rec.manual = !rec.manual;
        persist(rec);
        step(rec);
      });
    },

    // Breaking the piston removes its head as well.
    onPlayerBreak({ block, brokenBlockPermutation }) {
      guard(() => {
        cleanupPiston(block);
        const head = block.offset(DIRECTIONS[headOf(brokenBlockPermutation)]);
        if (head?.typeId === ARM_BLOCK_ID) head.setType(AIR);
      });
    },
  });

  blockComponentRegistry.registerCustomComponent("custom:piston_arm", {
    // Breaking the arm breaks the piston block behind it.
    onPlayerBreak({ block, brokenBlockPermutation }) {
      guard(() => {
        const facing = facingOf(brokenBlockPermutation);
        const base = block.offset(scale(DIRECTIONS[facing], -1));
        if (!base || base.typeId !== PISTON_ID) return;
        cleanupPiston(base);
        destroyBlock(base);
      });
    },
  });
});
