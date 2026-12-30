import assert from "node:assert/strict";
import { windowsAclDenyPrincipal } from "./akasha-ui-backend-v0.js";

const user = "example-host\\codexsandboxoffline";
const groups = [
  '"EXAMPLE-HOST\\CodexSandboxUsers","Alias","S-1-5-21-1000000000-2000000000-3000000000-1003","Enabled"',
  '"BUILTIN\\Users","Alias","S-1-5-32-545","Enabled"',
].join("\r\n");

assert.equal(windowsAclDenyPrincipal([
  "C:\\run EXAMPLE-HOST\\Owner:(OI)(CI)(DENY)(DE,WD,AD,WEA,DC,WA)",
  "       EXAMPLE-HOST\\CodexSandboxUsers:(I)(OI)(CI)(M)",
].join("\r\n"), user, groups), null, "an unrelated owner's deny must never cover the current process");

assert.equal(windowsAclDenyPrincipal([
  "C:\\run EXAMPLE-HOST\\CodexSandboxUsers:(OI)(CI)(DENY)(DE,WD,AD,WEA,DC,WA)",
  "       EXAMPLE-HOST\\Owner:(I)(OI)(CI)(F)",
].join("\r\n"), user, groups), "EXAMPLE-HOST\\CodexSandboxUsers", "an enabled-group deny covers the current process");

assert.equal(windowsAclDenyPrincipal(
  "C:\\run EXAMPLE-HOST\\CODEXSANDBOXOFFLINE:(OI)(CI)(DENY)(DE,WD,AD,WEA,DC,WA)",
  user,
  groups,
), user, "an exact-user deny remains idempotent");

assert.equal(windowsAclDenyPrincipal(
  "C:\\run EXAMPLE-HOST\\CodexSandboxUsers:(OI)(CI)(DENY)(WD,AD)",
  user,
  groups,
), null, "partial write rights do not satisfy the read-only invariant");

assert.equal(windowsAclDenyPrincipal(
  "C:\\run EXAMPLE-HOST\\CODEXSANDBOXOFFLINE:(OI)(CI)(DENY)(W)",
  user,
  groups,
), null, "icacls' W shorthand is not read as the explicit write rights");

assert.equal(windowsAclDenyPrincipal(
  "C:\\run EXAMPLE-HOST\\CODEXSANDBOXOFFLINE:(OI)(CI)(DENY)(WD,AD,WEA)",
  user,
  groups,
), user, "the write rights alone make a run root read-only; delete is not needed");

console.log("RUN_ROOT_READONLY_ACL_V0_PASS cases=6");
