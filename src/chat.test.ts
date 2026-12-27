import { test } from "node:test";
import assert from "node:assert/strict";
import { chatTarget, jobMessages, joinMessages, pageTalk } from "./chat.ts";

test("chatTarget: a PR built for the issue gets a revise on that PR", () => {
  assert.deepEqual(chatTarget({ n: 5, isPr: false, stack: { pr: 9, branch: "5-x" }, building: false }), { kind: "revise", number: 9, branch: "5-x" });
});
test("chatTarget: a PR pr-daemon didn't build gets a revise on its own branch", () => {
  assert.deepEqual(chatTarget({ n: 7, isPr: true, prBranch: "feat/y", building: false }), { kind: "revise", number: 7, branch: "feat/y" });
  assert.equal(chatTarget({ n: 7, isPr: true, building: false }).kind, "hold");
});
test("chatTarget: an issue being built waits for the PR; otherwise it is a discussion", () => {
  assert.equal(chatTarget({ n: 5, isPr: false, stack: { pr: null, branch: "5-x" }, building: true }).kind, "hold");
  assert.deepEqual(chatTarget({ n: 5, isPr: false, building: false }), { kind: "discuss", number: 5, branch: "discuss-5" });
});
test("joinMessages and pageTalk skip empty messages", () => {
  const msgs = [{ text: " a ", at: 0 }, { text: "", at: 1 }, { text: "b", at: 2 }];
  assert.equal(joinMessages(msgs), "a\n\nb");
  assert.equal(pageTalk(msgs), "--- the owner, on the pr-daemon status page, 1970-01-01T00:00:00.000Z\na\n\n--- the owner, on the pr-daemon status page, 1970-01-01T00:00:00.002Z\nb");
});
test("jobMessages: only a page job's messages, and bad JSON is none", () => {
  assert.deepEqual(jobMessages(JSON.stringify({ fromPage: true, messages: [{ text: "x", at: 1 }] })), [{ text: "x", at: 1 }]);
  assert.deepEqual(jobMessages(JSON.stringify({ feedback: "x", commentId: 3 })), []);
  assert.deepEqual(jobMessages("{"), []);
});
test("jobMessages: messages taken back to edit no longer count", () => {
  assert.deepEqual(jobMessages(JSON.stringify({ fromPage: true, withdrawn: true, messages: [{ text: "x", at: 1 }] })), []);
});
