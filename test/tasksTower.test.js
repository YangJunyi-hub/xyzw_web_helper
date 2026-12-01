import assert from "node:assert/strict";
import test from "node:test";
import * as gameValue from "../src/utils/gameValue.js";
import * as towerActId from "../src/utils/towerActId.js";
import * as towerClimbLimit from "../src/utils/towerClimbLimit.js";
import { loadModule } from "./helpers/loadModule.js";

// Execute the real task module without connecting to game accounts.
const { createTasksTower } = await loadModule(
  new URL("../src/utils/batch/tasksTower.js", import.meta.url),
  {
    "@/utils/gameValue.js": gameValue,
    "../towerActId.js": towerActId,
    "../towerClimbLimit.js": towerClimbLimit,
  },
  {
    setTimeout: (callback) => {
      callback();
      return 0;
    },
    console: { ...console, error() {} },
  },
);

const emptyBoard = () => ({
  mergeBox: { freeEnergy: 0, costTotalCnt: 102, gridMap: {}, taskMap: {} },
});
const pairBoard = () => ({
  mergeBox: {
    freeEnergy: 0,
    costTotalCnt: 102,
    taskMap: { 251212208: 1 },
    taskClaimMap: { 251212208: true },
    gridMap: {
      0: {
        0: { gridConfId: 0, gridItemId: 10, isLock: false },
        1: { gridConfId: 0, gridItemId: 10, isLock: false },
      },
    },
  },
});

function harness(respond, { ownsConnection = true, onConnect = null } = {}) {
  const calls = [];
  const logs = [];
  const shouldStop = { value: false };
  const tokenStatus = { value: {} };
  const notifications = [];
  let closed = 0;
  let released = 0;
  const deps = {
    selectedTokens: { value: ["review-account"] },
    tokens: { value: [{ id: "review-account", name: "Review account" }] },
    tokenStatus,
    isRunning: { value: false },
    shouldStop,
    ensureConnection: async (_id, _retries, onSlotChange) => {
      onSlotChange?.(ownsConnection);
      await onConnect?.(shouldStop, onSlotChange);
    },
    releaseConnectionSlot: () => {
      released++;
    },
    connectionQueue: { active: 0 },
    batchSettings: {},
    tokenStore: {
      sendMessageWithPromise: async (_id, command, params, timeout) => {
        calls.push({ command, params, timeout, afterStop: shouldStop.value });
        return respond(command, { calls, shouldStop });
      },
      closeWebSocketConnection: () => {
        closed++;
      },
    },
    addLog: (entry) => logs.push(entry),
    message: Object.fromEntries(
      ["success", "warning", "info"].map((type) => [
        type,
        (message) => notifications.push({ type, message }),
      ]),
    ),
    currentRunningTokenId: { value: null },
  };
  return {
    tasks: createTasksTower(deps),
    calls,
    logs,
    tokenStatus,
    shouldStop,
    notifications,
    assertCleanup() {
      assert.equal(closed, ownsConnection ? 1 : 0);
      assert.equal(released, ownsConnection ? 1 : 0);
      assert.equal(deps.isRunning.value, false);
    },
  };
}

test("normal use of two keys completes, claims rewards, and releases connection", async () => {
  let keys = 2;
  const h = harness(async (command) => {
    if (command === "evotower_getinfo")
      return { evoTower: { lotteryLeftCnt: keys } };
    if (command === "mergebox_getinfo") return emptyBoard();
    if (command === "mergebox_openbox") keys--;
    return {};
  });
  await h.tasks.batchUseAndMergeItems();
  assert.equal(keys, 0);
  assert.equal(
    h.calls.filter((c) => c.command === "mergebox_openbox").length,
    2,
  );
  assert.ok(h.calls.some((c) => c.command === "mergebox_claimcostprogress"));
  assert.equal(h.tokenStatus.value["review-account"], "completed");
  h.assertCleanup();
});

test("full board merges and resumes remaining keys", async () => {
  let keys = 1;
  let full = true;
  const h = harness(async (command) => {
    if (command === "evotower_getinfo")
      return { evoTower: { lotteryLeftCnt: keys } };
    if (command === "mergebox_getinfo")
      return full ? pairBoard() : emptyBoard();
    if (command === "mergebox_openbox") {
      if (full) throw new Error("服务器错误: 12300040 - 没有空格子了");
      keys--;
    }
    if (command === "mergebox_automergeitem") full = false;
    return {};
  });
  await h.tasks.batchUseAndMergeItems();
  assert.equal(keys, 0);
  assert.equal(
    h.calls.filter((c) => c.command === "mergebox_automergeitem").length,
    1,
  );
  assert.equal(h.tokenStatus.value["review-account"], "completed");
  h.assertCleanup();
});

test("closed module skips account without repeatedly opening boxes", async () => {
  const h = harness(async (command) => {
    if (command === "evotower_getinfo")
      throw new Error("服务器错误: 200160 - 模块未开启");
    return emptyBoard();
  });
  await h.tasks.batchUseAndMergeItems();
  assert.equal(
    h.calls.filter((c) => c.command === "evotower_getinfo").length,
    1,
  );
  assert.equal(
    h.calls.filter((c) => c.command === "mergebox_openbox").length,
    0,
  );
  assert.equal(h.tokenStatus.value["review-account"], "completed");
  h.assertCleanup();
});

test("full board without possible merges stops after three failed opens", async () => {
  const h = harness(async (command) => {
    if (command === "evotower_getinfo")
      return { evoTower: { lotteryLeftCnt: 1 } };
    if (command === "mergebox_getinfo") return emptyBoard();
    if (command === "mergebox_openbox")
      throw new Error("服务器错误: 12300040 - 没有空格子了");
    return {};
  });
  await h.tasks.batchUseAndMergeItems();
  assert.equal(
    h.calls.filter((c) => c.command === "mergebox_openbox").length,
    3,
  );
  assert.equal(h.tokenStatus.value["review-account"], "failed");
  h.assertCleanup();
});

test("zero keys and a settled board still claim pending cumulative rewards", async () => {
  const h = harness(async (command) => {
    if (command === "evotower_getinfo")
      return { evoTower: { lotteryLeftCnt: 0 } };
    if (command === "mergebox_getinfo") return emptyBoard();
    return {};
  });
  await h.tasks.batchUseAndMergeItems();
  h.assertCleanup();
  assert.ok(
    h.calls.some((c) => c.command === "mergebox_claimcostprogress"),
    "task exits before ever requesting pending cumulative rewards",
  );
});

test("unreadable board with zero keys retries three times and reports failure", async () => {
  let boardReads = 0;
  const h = harness(async (command) => {
    if (command === "evotower_getinfo")
      return { evoTower: { lotteryLeftCnt: 0 } };
    if (command === "mergebox_getinfo") {
      if (++boardReads === 1) return emptyBoard();
      throw new Error("request timeout");
    }
    return {};
  });
  await h.tasks.batchUseAndMergeItems();
  h.assertCleanup();
  assert.equal(boardReads, 4);
  assert.equal(
    h.calls.filter((c) => c.command === "mergebox_claimcostprogress").length,
    0,
  );
  assert.equal(
    h.tokenStatus.value["review-account"],
    "failed",
    `board read timed out, reads=${boardReads}, but account was marked completed`,
  );
});

test("stop during the final open prevents new merge/claim actions", async () => {
  let keys = 1;
  const h = harness(async (command, { shouldStop }) => {
    if (command === "evotower_getinfo")
      return { evoTower: { lotteryLeftCnt: keys } };
    if (command === "mergebox_getinfo") return pairBoard();
    if (command === "mergebox_openbox") {
      keys--;
      shouldStop.value = true;
    }
    return {};
  });
  await h.tasks.batchUseAndMergeItems();
  h.assertCleanup();
  const actionsAfterStop = h.calls
    .filter((c) => c.afterStop && !c.command.endsWith("getinfo"))
    .map((c) => c.command);
  assert.deepEqual(
    actionsAfterStop,
    [],
    "new mutating commands were sent after stop",
  );
  assert.equal(h.tokenStatus.value["review-account"], "stopped");
  assert.equal(h.notifications.at(-1).type, "info");
});

test("existing merge-only button reports rejected auto-merge as failed", async () => {
  const h = harness(async (command) => {
    if (command === "mergebox_getinfo") return pairBoard();
    if (command === "mergebox_automergeitem")
      throw new Error("request timeout");
    return {};
  });
  await h.tasks.batchMergeItems();
  h.assertCleanup();
  assert.equal(
    h.tokenStatus.value["review-account"],
    "failed",
    "existing merge-only button silently swallowed failed auto-merge",
  );
  assert.equal(h.notifications.at(-1).type, "warning");
});

test("a transient board-read failure retries from fresh state and still claims rewards", async () => {
  let boardReads = 0;
  const h = harness(async (command) => {
    if (command === "evotower_getinfo")
      return { evoTower: { lotteryLeftCnt: 0 } };
    if (command === "mergebox_getinfo") {
      if (++boardReads === 2) throw new Error("request timeout");
      return emptyBoard();
    }
    return {};
  });
  await h.tasks.batchUseAndMergeItems();
  assert.equal(boardReads, 4);
  assert.equal(h.tokenStatus.value["review-account"], "completed");
  assert.equal(
    h.calls.filter((c) => c.command === "mergebox_claimcostprogress").length,
    1,
  );
  h.assertCleanup();
});

test("free keys discovered on the final check are used before normal exit", async () => {
  let boardReads = 0;
  let keys = 0;
  const h = harness(async (command) => {
    if (command === "evotower_getinfo")
      return { evoTower: { lotteryLeftCnt: keys } };
    if (command === "mergebox_getinfo") {
      const board = emptyBoard();
      if (++boardReads === 3) board.mergeBox.freeEnergy = 1;
      return board;
    }
    if (command === "mergebox_claimfreeenergy") keys++;
    if (command === "mergebox_openbox") keys--;
    return {};
  });
  await h.tasks.batchUseAndMergeItems();
  assert.equal(
    h.calls.filter((c) => c.command === "mergebox_openbox").length,
    1,
  );
  assert.equal(keys, 0);
  assert.equal(h.tokenStatus.value["review-account"], "completed");
  h.assertCleanup();
});

test("lost auto-merge acknowledgement rechecks the board without replaying a completed merge", async () => {
  let hasPair = true;
  const h = harness(async (command) => {
    if (command === "evotower_getinfo")
      return { evoTower: { lotteryLeftCnt: 0 } };
    if (command === "mergebox_getinfo")
      return hasPair ? pairBoard() : emptyBoard();
    if (command === "mergebox_automergeitem") {
      hasPair = false;
      throw new Error("acknowledgement lost");
    }
    return {};
  });
  await h.tasks.batchUseAndMergeItems();
  assert.equal(
    h.calls.filter((c) => c.command === "mergebox_automergeitem").length,
    1,
  );
  assert.equal(h.tokenStatus.value["review-account"], "completed");
  h.assertCleanup();
});

test("repeated auto-merge failures stop after three rounds instead of reporting success", async () => {
  const h = harness(async (command) => {
    if (command === "evotower_getinfo")
      return { evoTower: { lotteryLeftCnt: 0 } };
    if (command === "mergebox_getinfo") return pairBoard();
    if (command === "mergebox_automergeitem")
      throw new Error("request timeout");
    return {};
  });
  await h.tasks.batchUseAndMergeItems();
  assert.equal(
    h.calls.filter((c) => c.command === "mergebox_automergeitem").length,
    3,
  );
  assert.equal(h.tokenStatus.value["review-account"], "failed");
  h.assertCleanup();
});

test("failed manual merges also report failure rather than a settled board", async () => {
  const h = harness(async (command) => {
    if (command === "mergebox_getinfo") {
      const board = pairBoard();
      board.mergeBox.taskMap = {};
      return board;
    }
    if (command === "mergebox_mergeitem") throw new Error("request timeout");
    return {};
  });
  await h.tasks.batchMergeItems();
  assert.equal(h.tokenStatus.value["review-account"], "failed");
  assert.equal(
    h.calls.filter((c) => c.command === "mergebox_mergeitem").length,
    1,
  );
  h.assertCleanup();
});

test("missing tower data is retried, never treated as zero remaining keys", async () => {
  const h = harness(async (command) => {
    if (command === "evotower_getinfo") return {};
    return emptyBoard();
  });
  await h.tasks.batchUseAndMergeItems();
  assert.equal(
    h.calls.filter((c) => c.command === "evotower_getinfo").length,
    3,
  );
  assert.equal(
    h.calls.filter((c) => c.command === "mergebox_openbox").length,
    0,
  );
  assert.equal(h.tokenStatus.value["review-account"], "failed");
  h.assertCleanup();
});

test("real merge progress resets the consecutive no-progress guard", async () => {
  let merges = 0;
  const h = harness(async (command) => {
    if (command === "evotower_getinfo")
      return { evoTower: { lotteryLeftCnt: 1 } };
    if (command === "mergebox_getinfo")
      return merges < 2 ? pairBoard() : emptyBoard();
    if (command === "mergebox_openbox")
      throw new Error("服务器错误: 12300040 - 没有空格子了");
    if (command === "mergebox_automergeitem") merges++;
    return {};
  });
  await h.tasks.batchUseAndMergeItems();
  assert.equal(merges, 2);
  assert.equal(
    h.calls.filter((c) => c.command === "mergebox_openbox").length,
    5,
  );
  assert.equal(h.tokenStatus.value["review-account"], "failed");
  h.assertCleanup();
});

test("the 50-round safety cap does not report unfinished work as complete", async () => {
  const h = harness(async (command) => {
    if (command === "evotower_getinfo")
      return { evoTower: { lotteryLeftCnt: 0 } };
    if (command === "mergebox_getinfo") return pairBoard();
    return {};
  });
  await h.tasks.batchUseAndMergeItems();
  assert.equal(
    h.calls.filter((c) => c.command === "mergebox_automergeitem").length,
    50,
  );
  assert.equal(h.tokenStatus.value["review-account"], "failed");
  h.assertCleanup();
});

for (const [phase, stopCommand, occurrence] of [
  ["initial free-item query", "mergebox_getinfo", 1],
  ["open position query", "mergebox_getinfo", 2],
  ["merge board query", "mergebox_getinfo", 3],
  ["level reward claim", "mergebox_claimmergeprogress", 1],
  ["auto-merge response", "mergebox_automergeitem", 1],
  ["cumulative reward claim", "mergebox_claimcostprogress", 1],
  ["free-item top-up query", "mergebox_getinfo", 4],
]) {
  test(`stop during ${phase} prevents all subsequent resource actions`, async () => {
    const occurrences = {};
    const h = harness(async (command, { shouldStop }) => {
      occurrences[command] = (occurrences[command] || 0) + 1;
      if (command === stopCommand && occurrences[command] === occurrence) {
        shouldStop.value = true;
      }
      if (command === "evotower_getinfo")
        return { evoTower: { lotteryLeftCnt: 1 } };
      if (command === "mergebox_getinfo") {
        const board = pairBoard();
        board.mergeBox.freeEnergy = 1;
        if (stopCommand === "mergebox_claimmergeprogress")
          board.mergeBox.taskClaimMap = {};
        return board;
      }
      return {};
    });
    await h.tasks.batchUseAndMergeItems();
    assert.equal(occurrences[stopCommand], occurrence);
    assert.deepEqual(
      h.calls.filter((c) => c.afterStop),
      [],
    );
    assert.equal(h.tokenStatus.value["review-account"], "stopped");
    h.assertCleanup();
  });
}

for (const taskName of ["batchMergeItems", "batchUseAndMergeItems"]) {
  test(`${taskName} preserves an existing connection owned by another caller`, async () => {
    const h = harness(
      async (command) => {
        if (command === "evotower_getinfo")
          return { evoTower: { lotteryLeftCnt: 0 } };
        return emptyBoard();
      },
      { ownsConnection: false },
    );
    await h.tasks[taskName]();
    assert.equal(h.tokenStatus.value["review-account"], "completed");
    h.assertCleanup();
  });

  test(`${taskName} stops while waiting for a connection without new commands`, async () => {
    const h = harness(
      async () => {
        throw new Error("no request may run after connection stop");
      },
      {
        ownsConnection: false,
        onConnect: async (shouldStop) => {
          shouldStop.value = true;
          throw new Error("批量任务已停止，取消等待连接槽位");
        },
      },
    );
    await h.tasks[taskName]();
    assert.deepEqual(h.calls, []);
    assert.equal(h.tokenStatus.value["review-account"], "stopped");
    h.assertCleanup();
  });
}
