# todo.md

- [ ] 74 - add writes an item it cannot read back when the description ends in a bare list marker
  #bug filed_by:01M6PBJ4EB815VYMX0ZTGVZGAB
  Evidence (from nzila:946, 2026-11-05): an nzila filing with the body "-" made todo-md's FsTodoStore `add` write the item inline:

  ```
  - [ ] 944 - A filing into a project with no list ...
    filed_by:01M6P5KQQNT9FJV9ETEE934FD2
    -
  ```

  The store then could not read it back: `todo show 944` says `no task 944`, and `usedIds` leaves 944 out. So the next `add` took 944 again. In nzila's list, that closed a new, unworked task as done (nzila commit 8af25d1b2, repaired by hand in 870bb9194).

  Repro, in any list:

  ```
  printf '%s' 'x
  -' | todo add "probe title" --no-group --description -
  # error: no task <id>   (the item is already written to TODO.md)
  ```

  The description `-` alone fails the same way. Bodies `- x`, `*`, `+`, `1.` and `#` go to a task file and read back fine. Only the inline form breaks.

  Fix: `add` (and `update`) must never write an item the parser cannot read back. Either escape or indent a description line that is a bare list marker, or put such a description in a task file, or refuse it with a ValidationError. Whatever is chosen, an id that is written must count in `usedIds`, so `nextId` never hands it out twice.

  Tests: add with the description `-`, and with `x\n-`; then `show` finds the task, its description round-trips (or the add is refused), and a second add takes the next id.
- [ ] 76 - Default todo add reserves open epic task ids in nzila projects
  #epics filed_by:01M7RA0Y6FE9S22JAM1T8ZEDZD
  nzila:1411 needs `bun todo add` without `--reserve` to skip ids held on open epic branches when the list belongs to an nzila-registered project.

  **What.** When the todo CLI resolves a project whose registry metadata marks it as nzila-managed (or reads `NZILA_HOME` and queries reserved ids the same way nzila's `openEpicTaskIds` does), plain `add` passes those ids as `placement.reserved` automatically. Keep explicit `--reserve` as override/addition.

  **Tests.** In a scratch list with main at 06 and epic branch holding 07, `todo add 'After epic seven' --quick` allocates 08 without manual `--reserve 7`.

  **Note.** Placement `reserved`, `nextId`, `--reserve` flag and Fs wiring landed in todo-md:33ceb43; this task is only the default path.
- [ ] 77 - Skip foreign dependency resolution for done tasks and re-read only changed files in FsTodoStore
  filed_by:01M81AKRWPW0MKEWZBTB64RF4B
  Profiling nzila's task-list reads (nzila:1552) surfaced two costs in `@lemol/todo-md`:

  1. `TodoService.board` (`src/core/TodoService.ts`) collects `foreignIdsOf([...inPriorityOrder(list), ...done])` and calls `resolver.satisfied(foreignIds)`, even though `viewOf` (`src/core/views.ts`) returns `{ state: "done", blockedBy: [] }` for every done task without inspecting `satisfiedIds`. On lists with historical cross-project dependencies in `done/`, this loads every foreign list ever referenced (e.g. reading `xonton`'s 522-file list with 0 open foreign deps loaded `nzila`'s 1,535-file list, `docs-md`, and `mionso`, adding ~2.5 s cold).
  2. `FsTodoStore`'s `readSnapshot` (`src/fs/snapshot.ts`) re-reads all task files from disk whenever any single file's stat moves, instead of reusing the previously read text/parse for files whose individual stat did not change (~49 ms vs ~1 ms for 1,535 files on a 1-file edit).
- [ ] 78 - Resolve a task's foreign dependencies with one read per project
  #defect filed_by:01M8W9H2G9SEP1MXP4Z92SN238
  **Why.** `show` on a task whose `depends_on` names tasks in other registered projects resolves them through the hub's `DependencyResolver.resolve` (src/hub/dependencies.ts). `resolve` walks the ids one at a time and calls the other project's full `show` for each one, which reads that project's board again and resolves that task's own foreign dependencies in turn. Measured on a real workspace: one task with 62 foreign dependencies across two projects (42 and 20) took 1.1 s per `show`, against about 34 ms for a task in the same list with none, so about 18 ms per dependency. `satisfied` in the same file already groups the ids by project and answers them all from one `tasks()` read (its comment: a read per id was a stat pass over the whole list per dependency).

  **What to build.** Make `resolve` group the ids by project and answer every id of a project from one read of it. Each answer keeps what it gives now: the title, and the state (`cancelled`, or the dependency's state in its own project's view, which a project-wide read gives without a `show` per id). Keep the cycle guard (`VisitedRef`) and the `unknown` answers for a missing project, a missing service and a missing task.

  **Done when.** A test drives a `show` whose foreign dependencies sit in one other project and holds that the other project is read once, however many ids are asked of it, with each dependency's title and state as before. `show` on a task with dozens of foreign dependencies costs about one read of each project they name, not one `show` per dependency.



## Hub and sources

Multi-project support: the hub library, projects, sync, and git and Jira
sources. Design: [hub design](../docs/superpowers/specs/2026-09-13-hub-design.md).


## Release




## Later




## M3 — @lemol/ui adoption

## Read cost







