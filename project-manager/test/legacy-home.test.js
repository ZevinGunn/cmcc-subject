import assert from "node:assert/strict";
import test from "node:test";

process.env.PROJECT_MANAGER_NO_LISTEN = "1";
process.env.MANAGER_PASSWORD ||= "test-manager-password";
process.env.MANAGER_SESSION_SECRET ||= "test-session-secret-at-least-32-bytes";

const { testHelpers } = await import("../server.js");

test("旧版项目工作台展示晋速办管理入口", () => {
  assert.equal(testHelpers.legacyProjectIds().includes("shanxi"), true);
  assert.equal(testHelpers.legacyProjectIds().includes("home"), true);
});
