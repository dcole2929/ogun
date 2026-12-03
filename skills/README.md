# Built-in skills

Skills Ogun ships to **other** repositories. A worker in any project can name one of
these without the project having a copy — the runner materializes it into the workspace
at run time.

A project defining a skill with the same name overrides the built-in. That is the
specialisation path: start here, and when a repo needs its own take, run
`ogun skill new <name>` inside it.

These are universal disciplines only. Anything that depends on a particular codebase
belongs in that codebase.

**A skill cannot read another skill.** The runner materializes the one skill a job names
and nothing else (`ensureSkillAvailable`), so a path from `review-a-pr` into
`adversarial-review/references/` resolves to nothing inside the sandbox. Where two
reviewers must agree — today that is the severity ladder and the evidence standard,
shared by `adversarial-review` and `review-a-pr` — the words are duplicated and each
copy says so, naming its sibling. A third reviewer copies them too. The alternative, a
cross-reference, fails silently: the agent reads an empty file and invents a ladder.

---

Not to be confused with `.agents/skills/`, which is Ogun reviewing *itself* — the same
relationship any other project has to its own skills. If a skill here is also useful
against Ogun, a worker in `.ogun/config.yaml` can just name it.
