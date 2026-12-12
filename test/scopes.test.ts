import assert from "node:assert/strict";
import { test } from "node:test";
import { MODULES } from "../src/modules/index.ts";
import { LOGIN_SCOPES, SCOPES } from "../src/scopes.ts";

const READ_ONLY_SCOPE = /^(offline_access|[a-z0-9_.:]+:(read|readonly|get_as_user|download|export))$/;

test("every scope in src/scopes.ts is unique and strictly read-only", () => {
  const seen = new Set<string>();
  for (const entry of SCOPES) {
    assert.ok(!seen.has(entry.scope), `duplicate scope: ${entry.scope}`);
    seen.add(entry.scope);
    assert.match(entry.scope, READ_ONLY_SCOPE, `non-read-only scope: ${entry.scope}`);
  }
  assert.deepEqual(LOGIN_SCOPES, SCOPES.map((entry) => entry.scope));
});

test("every backup module step scope is declared in src/scopes.ts", () => {
  const declared = new Set(SCOPES.map((entry) => entry.scope));
  for (const module of MODULES) {
    for (const step of module.steps) {
      for (const scope of step.scopes) {
        assert.ok(declared.has(scope), `${module.id}/${step.id} uses undeclared scope ${scope}`);
      }
    }
  }
});
