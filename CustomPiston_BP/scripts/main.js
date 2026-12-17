import { BlockPermutation, system } from "@minecraft/server";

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

const PUSH_LIMIT = 12;

// Set to true to log power readings and movements (with the game tick they
// happened on) to the content log. Handy to see how a 1 redstone tick pulse
// (2 game ticks) is actually read.
const DEBUG = true;

function debug(message) {
  if (DEBUG) console.warn(`[custom piston @${system.currentTick}] ${message}`);
}

// Notes: an extension/retraction takes 3 game ticks from signal to completion,
// including a 1 tick start delay. That leaves 2 ticks of movement, during which
// the arm entity is teleported once per tick (no client side animation).
// The extended state is toggled and the blocks are shifted right after the
// start delay, the arm entity then animates over the remaining ticks.
const START_DELAY_TICKS = 1;
const MOVE_TICKS = 2;

// Changing the piston's own extended state resets its circuit component: on
// that tick getRedstonePower reads undefined even though the power is still
// applied (seen in the debug log). Normal power readings on the tick of that
// change and the SETTLE_TICKS after it are ignored, a fresh reading is taken
// when the movement finishes.
const SETTLE_TICKS = 1;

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

function setExtended(block, extended) {
  block.setPermutation(block.permutation.withState(EXTENDED_STATE, extended));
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
// Per piston runtime state
//
// normal:      powered through redstone (front face ignored), polled with
//              getRedstonePower every game tick from onTick
// quasi:       power at the block above, sampled with getRedstonePower on
//              neighbor updates only (BUD)
// manual:      toggled by right clicking, handy for testing without redstone
//
// motion:      "extending" / "retracting" while busy
// opposed:     the signal dropped while the head was extending. It is latched,
//              so a gap of a single tick still retracts the piston once the
//              head is out, even when the signal is already back by then.
// settleUntil: last game tick on which normal power readings are ignored
//              (see SETTLE_TICKS)
// ---------------------------------------------------------------------------

const pistons = new Map();

function getPiston(block) {
  const key = keyOf(block);
  let state = pistons.get(key);
  if (!state) {
    // State is lost on world reload, so sample the world instead of assuming "off".
    state = {
      key,
      normal: isNormallyPowered(block, headOf(block.permutation)),
      quasi: isQuasiPowered(block),
      manual: false,
      busy: false,
      motion: undefined,
      opposed: false,
      settleUntil: 0,
      cancelled: false,
      entity: undefined,
    };
    pistons.set(key, state);
  }
  return state;
}

/** Call right after changing the piston block's own permutation. */
function markSettling(state) {
  state.settleUntil = system.currentTick + SETTLE_TICKS;
}

function cleanupPiston(block) {
  const state = pistons.get(keyOf(block));
  if (!state) return;
  state.cancelled = true;
  removeEntity(state.entity);
  pistons.delete(state.key);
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

/** Takes a fresh normal power reading, used when a movement finishes. */
function sampleNormal(block, state, reason) {
  const normal = isNormallyPowered(block, headOf(block.permutation));
  if (normal !== state.normal) debug(`${state.key} normal ${state.normal} -> ${normal} (${reason})`);
  state.normal = normal;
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

function wantsExtended(state) {
  return state.manual || state.normal || state.quasi;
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

/** Step 1: work out which blocks move and whether the push is blocked. */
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
 * Step 3 of extension: shift the chain one block forward, furthest block first.
 * The cell in front of the piston is left empty, the arm block is placed there
 * once the head has finished moving.
 */
function shiftChain(plan) {
  let destination = plan.end;
  if (!destination.isAir) destroyBlock(destination);
  for (let i = plan.chain.length - 1; i >= 0; i--) {
    const source = plan.chain[i];
    destination.setPermutation(source.permutation);
    if (source.typeId === PISTON_ID) pistons.delete(keyOf(source));
    destination = source;
  }
  destination.setType(AIR);
}

/** Step 3 of a sticky retraction: pull the block behind the head into the head's cell. */
function pullBlock(base, facing) {
  const step = DIRECTIONS[facing];
  const front = base.offset(step);
  const source = base.offset(scale(step, 2));
  if (!front || !source || !front.isAir) return;
  if (isReplaceable(source) || !isPushable(source)) return;
  front.setPermutation(source.permutation);
  if (source.typeId === PISTON_ID) pistons.delete(keyOf(source));
  source.setType(AIR);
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

// ---------------------------------------------------------------------------
// Extension / retraction
// ---------------------------------------------------------------------------

function later(state, ticks, fn) {
  system.runTimeout(() => {
    if (state.cancelled) return;
    try {
      fn();
    } catch (error) {
      console.warn(`[custom piston] ${error}`);
      removeEntity(state.entity);
      state.entity = undefined;
      state.busy = false;
      state.motion = undefined;
      state.opposed = false;
    }
  }, ticks);
}

function abort(state) {
  removeEntity(state.entity);
  state.entity = undefined;
  state.busy = false;
  state.motion = undefined;
  state.opposed = false;
  state.cancelled = true;
  pistons.delete(state.key);
}

/**
 * Moves the arm entity from one cell to the next by teleporting it once per
 * tick, then calls `done` when the movement time is over.
 */
function glide(state, from, to, done) {
  for (let i = 1; i < MOVE_TICKS; i++) {
    const t = i / MOVE_TICKS;
    later(state, i, () => {
      if (!isAlive(state.entity)) return;
      state.entity.teleport({
        x: from.x + (to.x - from.x) * t,
        y: from.y + (to.y - from.y) * t,
        z: from.z + (to.z - from.z) * t,
      });
    });
  }
  later(state, MOVE_TICKS, done);
}

function evaluate(base) {
  const state = getPiston(base);
  if (state.busy) {
    // Re-evaluated when the current movement finishes. A signal that drops
    // while the head is extending is latched, so a 1 tick gap is not lost.
    if (state.motion === "extending" && !wantsExtended(state) && !state.opposed) {
      state.opposed = true;
      debug(`${state.key} signal dropped while extending, latched`);
    }
    return;
  }
  const extended = isExtended(base);
  const wanted = wantsExtended(state);
  if (wanted && !extended) beginExtension(base, state);
  else if (!wanted && extended) beginRetraction(base, state, true);
}

function beginExtension(base, state) {
  const facing = headOf(base.permutation);
  if (!planPush(base, facing).ok) return; // 1. blocked: stay retracted

  state.busy = true;
  state.motion = "extending";
  state.opposed = false;
  debug(`${state.key} extend start`);
  const sticky = Boolean(base.permutation.getState(STICKY_STATE));
  const { dimension, location } = base;

  later(state, START_DELAY_TICKS, () => {
    // 2. after one tick: toggle the extended state, shift the blocks and
    // spawn the arm entity to animate the head
    const piston = pistonAt(dimension, location);
    if (!piston) return abort(state);

    // Plan again: the world may have changed during the start delay.
    const plan = planPush(piston, facing);
    if (!plan.ok) {
      // Blocked in the meantime (for example by another piston arm): give up.
      state.busy = false;
      state.motion = undefined;
      state.opposed = false;
      debug(`${state.key} extend blocked after the start delay`);
      return;
    }

    setExtended(piston, true);
    markSettling(state);
    // Blocks that were really pushed are still moving when a short pulse ends.
    const pushed = plan.chain.length > 0;
    shiftChain(plan); // 3. shift blocks

    const from = cellOrigin(piston);
    const to = cellOrigin(piston, DIRECTIONS[facing]);
    state.entity = spawnArmEntity(dimension, from, sticky, facing);
    playPistonSound(piston, true);

    glide(state, from, to, () =>
      finishExtension(dimension, location, state, sticky, facing, pushed)
    );
  });
}

function finishExtension(dimension, location, state, sticky, facing, pushed) {
  removeEntity(state.entity);
  state.entity = undefined;

  const base = pistonAt(dimension, location);
  if (!base) return abort(state);

  // 2 (end). replace the entity with the arm block
  placeArmBlock(base.offset(DIRECTIONS[facing]), sticky, facing);

  // 3 (end). the signal ended during the movement (even if it is already
  // back), so retract at once. Like Java, only a head that pushed blocks spits
  // them out (those blocks are still moving, so nothing is pulled back). A head
  // that extended into free space pulls normally, even after a short pulse.
  sampleNormal(base, state, "extension finished");
  const retract = state.opposed || !wantsExtended(state);
  debug(
    `${state.key} extend done: normal ${state.normal}, quasi ${state.quasi}, manual ${state.manual}, ` +
      `latched ${state.opposed}, pushed ${pushed} -> ` +
      `${retract ? (pushed ? "spit" : "retract and pull") : "stay extended"}`
  );
  state.busy = false;
  state.motion = undefined;
  state.opposed = false;
  if (retract) beginRetraction(base, state, !pushed);
}

function beginRetraction(base, state, pull) {
  const facing = headOf(base.permutation);
  const step = DIRECTIONS[facing];

  if (base.offset(step)?.typeId !== ARM_BLOCK_ID) {
    // No head left to pull back (it was broken or never placed).
    setExtended(base, false);
    markSettling(state);
    return;
  }

  state.busy = true;
  state.motion = "retracting";
  state.opposed = false;
  debug(`${state.key} retract start (${pull ? "pull" : "no pull"})`);
  const sticky = Boolean(base.permutation.getState(STICKY_STATE));
  const { dimension, location } = base;

  later(state, START_DELAY_TICKS, () => {
    // 2. after one tick: swap the arm block for the animated entity, toggle
    // the extended state and shift the blocks
    const piston = pistonAt(dimension, location);
    if (!piston) return abort(state);
    const head = piston.offset(step);
    if (head?.typeId === ARM_BLOCK_ID) head.setType(AIR);
    setExtended(piston, false);
    markSettling(state);
    if (pull && sticky) pullBlock(piston, facing); // 3. shift blocks

    const from = cellOrigin(piston, step);
    const to = cellOrigin(piston);
    state.entity = spawnArmEntity(dimension, from, sticky, facing);
    playPistonSound(piston, false);

    glide(state, from, to, () => {
      removeEntity(state.entity);
      state.entity = undefined;

      const retracted = pistonAt(dimension, location);
      if (!retracted) return abort(state);
      sampleNormal(retracted, state, "retraction finished");
      debug(
        `${state.key} retract done: normal ${state.normal}, quasi ${state.quasi}, manual ${state.manual}`
      );
      state.busy = false;
      state.motion = undefined;
      state.opposed = false;
      evaluate(retracted);
    });
  });
}

// ---------------------------------------------------------------------------
// Block components
// ---------------------------------------------------------------------------

system.beforeEvents.startup.subscribe(({ blockComponentRegistry }) => {
  blockComponentRegistry.registerCustomComponent("custom:piston_toggle", {
    // Normal powering (front face ignored): polled every game tick. The
    // block's minecraft:tick component (interval_range [1, 1]) sends this
    // event. A longer interval misses pulses shorter than the interval.
    onTick({ block }) {
      guard(() => {
        if (block.typeId !== PISTON_ID) return;
        const state = getPiston(block);
        if (system.currentTick <= state.settleUntil) {
          // Unreliable right after the piston changed its own state, keep the last value.
          if (DEBUG) {
            debug(
              `${state.key} ignoring reading while settling (piston ${block.getRedstonePower()}), ` +
                `keeping normal ${state.normal}`
            );
          }
        } else {
          const front = headOf(block.permutation);
          const normal = isNormallyPowered(block, front);
          if (normal !== state.normal) {
            debug(
              `${state.key} normal ${state.normal} -> ${normal} (piston ${block.getRedstonePower()}, ` +
                `front ${emittedPower(block.offset(DIRECTIONS[front]))}, extended ${isExtended(block)}, busy ${state.busy})`
            );
          }
          state.normal = normal;
        }
        evaluate(block);
      });
    },

    // Quasi powering (BUD): only refreshed when a neighbor changes.
    onNeighborChanged(event) {
      guard(() => {
        const block = event.block;
        if (block.typeId !== PISTON_ID) return;
        const front = headOf(block.permutation);
        const changes = event.getChanges();
        // Ignore updates caused by the piston's own head.
        if (changes.every((change) => String(change.direction).toLowerCase() === front)) return;
        const state = getPiston(block);
        const quasi = isQuasiPowered(block);
        if (quasi !== state.quasi) debug(`${state.key} quasi ${state.quasi} -> ${quasi}`);
        state.quasi = quasi;
        evaluate(block);
      });
    },

    onPlayerInteract({ block, player }) {
      guard(() => {
        if (block.typeId !== PISTON_ID) return;
        const state = getPiston(block);
        if (state.busy) return;

        if (player?.isSneaking && !isExtended(block)) {
          const nextSticky = !block.permutation.getState(STICKY_STATE);
          block.setPermutation(block.permutation.withState(STICKY_STATE, nextSticky));
          markSettling(state);
          player.onScreenDisplay?.setActionBar(`Piston Mode: ${nextSticky ? "Sticky" : "Normal"}`);
          return;
        }

        state.manual = !state.manual;
        evaluate(block);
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
