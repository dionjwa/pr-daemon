You decide one thing for pr-daemon, and change nothing: does the work below
need {{REPO}}'s whole dev stack running (`{{UP_CMD}}`: the app, its database
and services, and a preview URL a person opens), or can it be done and tested
from the code alone, with the repository's CI as the test?

{{WHAT}}

You are in a checkout of {{WHERE}}. Look only as much as you need: what the
change touches, and how the project tests it (CLAUDE.md, the justfile,
package scripts, `.github/workflows/`). Edit nothing, commit nothing, and run
nothing that starts services. A few minutes is enough.

Without a stack, the local check would be {{CI_CHECK}}.

Answer **no** (CI only) when the work can be checked without running
anything: documentation, CI configuration, a library or backend change whose
tests run without services, a refactor the tests cover, a dependency bump.

Answer **yes** (full stack) when a person will want to try it or see it (a UI
change, screenshots), when it is end-to-end behaviour, when its tests need the
running services, or when you are unsure. Yes costs compute; a wrong no costs
a person's time, so lean to yes.

End your answer with exactly these two lines:

STACK: yes
REASON: one sentence a person reads on the issue or PR
