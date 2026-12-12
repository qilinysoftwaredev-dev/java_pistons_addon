import { system, world } from "@minecraft/server";

const PISTON_BLOCK_ID = "custom:piston_block";
const PISTON_ARM_ID = "custom:piston_arm";

function getArmSpawnLocation(block) {
  return {
    x: block.location.x + 0.5,
    y: block.location.y,
    z: block.location.z + 0.5,
  };
}

function findArmEntity(block) {
  const center = getArmSpawnLocation(block);
  const entities = block.dimension.getEntities({
    type: PISTON_ARM_ID,
    location: center,
    maxDistance: 0.75,
  });
  return entities.length > 0 ? entities[0] : undefined;
}

function isEntityAlive(entity) {
  if (!entity) return false;
  try {
    return typeof entity.isValid === "function" ? entity.isValid() : Boolean(entity.isValid);
  } catch {
    return false;
  }
}

function setPistonExtended(block, shouldExtend) {
  const perm = block.permutation;
  const isSticky = Boolean(perm.getState("custom:sticky"));
  block.setPermutation(perm.withState("custom:extended", shouldExtend));

  const spawnPos = getArmSpawnLocation(block);
  let arm = findArmEntity(block);

  if (shouldExtend) {
    if (!isEntityAlive(arm)) {
      arm = block.dimension.spawnEntity(PISTON_ARM_ID, spawnPos);
    }
    if (isEntityAlive(arm)) {
      arm.triggerEvent(isSticky ? "custom:set_sticky" : "custom:set_normal");
      arm.triggerEvent("custom:extend");
    }
    block.dimension.playSound("tile.piston.out", spawnPos);
  } else {
    if (isEntityAlive(arm)) {
      arm.triggerEvent("custom:retract");
      const targetArm = arm;
      system.runTimeout(() => {
        if (isEntityAlive(targetArm)) {
          targetArm.remove();
        }
      }, 4);
    }
    block.dimension.playSound("tile.piston.in", spawnPos);
  }
}

system.beforeEvents.startup.subscribe(({ blockComponentRegistry }) => {
  blockComponentRegistry.registerCustomComponent("custom:piston_toggle", {
    onPlayerInteract({ block, player }) {
      if (!block || block.typeId !== PISTON_BLOCK_ID) return;

      const currentExtended = Boolean(block.permutation.getState("custom:extended"));
      if (player && player.isSneaking && !currentExtended) {
        const nextSticky = !Boolean(block.permutation.getState("custom:sticky"));
        block.setPermutation(
          block.permutation.withState("custom:sticky", nextSticky)
        );
        player.onScreenDisplay?.setActionBar(
          `Piston Mode: ${nextSticky ? "Sticky" : "Normal"}`
        );
        return;
      }

      setPistonExtended(block, !currentExtended);
    },
    onPlayerBreak({ block }) {
      const arm = findArmEntity(block);
      if (isEntityAlive(arm)) {
        arm.remove();
      }
    },
  });
});
