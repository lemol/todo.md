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



## Hub and sources

Multi-project support: the hub library, projects, sync, and git and Jira
sources. Design: [hub design](../docs/superpowers/specs/2026-09-13-hub-design.md).


## Release




## Later




## M3 — @lemol/ui adoption

## Read cost







