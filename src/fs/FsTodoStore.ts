/**
 * The reference file-system `TodoStore`: a list directory with `TODO.md`,
 * task files and a done directory (spec Part 2). Reads never write; every
 * mutation takes the lock, normalizes the list, then applies its edits.
 */

import { DateTime, Effect, type FileSystem, Layer, type Path } from "effect"
import {
  allItems,
  basename,
  dirname,
  formatLinkedItem,
  formatTaskFile,
  groupSlug,
  hasUnescapedHeading,
  insertItem,
  joinPath,
  linkedItemFor,
  nextId,
  parseTaskFile,
  parseTodoFile,
  prependComment,
  removeItem,
  renameSection,
  replaceItem,
  setItemHead,
  type TaskFileChanges,
  type TodoFile,
  taskFileFor,
  taskPath,
} from "../markdown/index.ts"
import {
  allCapabilities,
  type Comment,
  CommentInput,
  ensureAcyclic,
  GroupNotFound,
  InvalidTransition,
  Label,
  type LockOptions,
  makeLock,
  Placement,
  type StoreError,
  type Task,
  type TaskId,
  TaskInput,
  TaskNotFound,
  TaskPatch,
  type TodoList,
  TodoStore,
  unique,
  ValidationError,
  validate,
} from "../spec/index.ts"
import { type Files, makeFiles } from "./files.ts"
import { rebaseTaskLinks } from "./links.ts"
import { type NormalizeReport, normalizeList } from "./normalization.ts"
import { makeParser, type Parser } from "./parsing.ts"
import {
  doneTask,
  type Entry,
  entryTask,
  isInterrupted,
  readSnapshot,
  type Snapshot,
  todoPath,
} from "./snapshot.ts"
import { cancelEntry, completeEntry, editTaskFile, itemLinesFor } from "./writing.ts"

export interface Options {
  /** Absolute path of the list root: the directory that contains `TODO.md`. */
  readonly root: string
  readonly lock?: Partial<LockOptions>
  /**
   * A directory to keep parsed task files in between processes, outside the
   * list. Without it, parses are only reused within this store.
   */
  readonly cacheDir?: string
}

/** Open entries as the model sees them: not checked and not mid-completion. */
const openEntries = (snapshot: Snapshot): ReadonlyArray<Entry> =>
  snapshot.entries.filter((entry) => !entry.item.checked && !isInterrupted(snapshot, entry))

const toList = (snapshot: Snapshot): TodoList => {
  const open = openEntries(snapshot)
  const [ungrouped, ...groups] = snapshot.todo.sections

  const tasksOf = (name: string | undefined) =>
    open.filter((entry) => entry.section.name === name).map(entryTask)

  return {
    title: snapshot.todo.title,
    description: snapshot.todo.description,
    ungrouped: ungrouped === undefined ? [] : tasksOf(undefined),
    groups: groups.map((group) => ({
      name: group.name ?? "",
      description: group.description,
      tasks: tasksOf(group.name),
    })),
  }
}

const findTask = (snapshot: Snapshot, id: TaskId): Effect.Effect<Task, TaskNotFound> => {
  const entry = snapshot.entries.find(
    (candidate) => candidate.id === id && !isInterrupted(snapshot, candidate),
  )

  if (entry !== undefined) return Effect.succeed(entryTask(entry))

  const done = snapshot.done.find((candidate) => candidate.id === id)

  return done === undefined ? Effect.fail(new TaskNotFound({ id })) : Effect.succeed(doneTask(done))
}

const findOpen = (
  snapshot: Snapshot,
  id: TaskId,
  operation: string,
): Effect.Effect<Entry, TaskNotFound | InvalidTransition> => {
  const entry = openEntries(snapshot).find((candidate) => candidate.id === id)

  if (entry !== undefined) return Effect.succeed(entry)

  const known = snapshot.done.some((d) => d.id === id) || snapshot.entries.some((e) => e.id === id)

  return Effect.fail(
    known ? new InvalidTransition({ id, status: "done", operation }) : new TaskNotFound({ id }),
  )
}

const allTasks = (snapshot: Snapshot): ReadonlyArray<Task> => [
  ...snapshot.entries.map(entryTask),
  ...snapshot.done.map(doneTask),
]

/** Resolves a placement against `todo`, which must not contain the task being placed. */
const resolve = (
  todo: TodoFile,
  placement: Placement,
): Effect.Effect<
  { readonly group: string | undefined; readonly index: number },
  TaskNotFound | ValidationError
> => {
  if (placement.before !== undefined && placement.after !== undefined) {
    return Effect.fail(
      new ValidationError({ issues: ["a placement takes before or after, not both"] }),
    )
  }

  const anchorId = placement.before ?? placement.after

  if (anchorId === undefined) {
    const section = todo.sections.find((candidate) => candidate.name === placement.group)

    return Effect.succeed({ group: placement.group, index: section?.items.length ?? 0 })
  }

  for (const section of todo.sections) {
    const index = section.items.findIndex((item) => item.id === anchorId && !item.checked)

    if (index === -1) continue

    if (placement.group !== undefined && placement.group !== section.name) {
      return Effect.fail(
        new ValidationError({ issues: [`task ${anchorId} is not in group ${placement.group}`] }),
      )
    }

    return Effect.succeed({
      group: section.name,
      index: placement.before === undefined ? index + 1 : index,
    })
  }

  return Effect.fail(new TaskNotFound({ id: anchorId }))
}

const applyPatch = (task: Task, patch: TaskPatch): Task => ({
  ...task,
  title: patch.title ?? task.title,
  description: patch.description ?? task.description,
  tags: patch.tags === undefined ? task.tags : unique(patch.tags),
  assignee: patch.assignee === undefined ? task.assignee : (patch.assignee ?? undefined),
  dependsOn: patch.dependsOn === undefined ? task.dependsOn : unique(patch.dependsOn),
  extra: patch.extra ?? task.extra,
})

const changesOf = (patch: TaskPatch): TaskFileChanges => ({
  ...(patch.title === undefined ? {} : { title: patch.title }),
  ...(patch.description === undefined ? {} : { description: patch.description }),
  ...(patch.tags === undefined ? {} : { tags: unique(patch.tags) }),
  ...(patch.assignee === undefined ? {} : { assignee: patch.assignee }),
  ...(patch.dependsOn === undefined ? {} : { dependsOn: unique(patch.dependsOn) }),
  ...(patch.extra === undefined ? {} : { extra: patch.extra }),
})

/** The directory a task file of `group` lives in by convention. */
const groupDir = (tasksDir: string, group: string | undefined) =>
  dirname(taskPath(tasksDir, group, "0", "x"))

const byCompletion = (a: Task, b: Task) =>
  (b.completedAt === undefined ? 0 : DateTime.toEpochMillis(b.completedAt)) -
  (a.completedAt === undefined ? 0 : DateTime.toEpochMillis(a.completedAt))

const makeStore = (files: Files, parser: Parser, options: Options) =>
  Effect.gen(function* () {
    const lock = yield* makeLock(files.root, options.lock)
    const read = readSnapshot(files, parser)

    const writeTodo = (text: string) => files.write(todoPath, text)

    /** Runs `f` under the lock, on a freshly normalized snapshot (spec §2.11). */
    const mutate = <A, E>(f: (snapshot: Snapshot) => Effect.Effect<A, E>) =>
      lock(normalizeList(files, parser).pipe(Effect.andThen(read), Effect.flatMap(f)))

    return TodoStore.of({
      capabilities: allCapabilities,

      load: () => Effect.map(read, toList),

      get: (id) => Effect.flatMap(read, (snapshot) => findTask(snapshot, id)),

      listDone: () =>
        Effect.map(read, (snapshot) => [
          ...snapshot.entries
            .filter((entry) => entry.item.checked && !isInterrupted(snapshot, entry))
            .map(entryTask),
          ...snapshot.done.map(doneTask).sort(byCompletion),
        ]),

      add: (input, placement = {}) =>
        Effect.all([validate(TaskInput, input), validate(Placement, placement)]).pipe(
          Effect.flatMap(([valid, where]) =>
            mutate((snapshot) =>
              Effect.gen(function* () {
                const target = yield* resolve(snapshot.todo, where)
                const task: Task = {
                  id: nextId(snapshot.usedIds, where.reserved ?? []),
                  title: valid.title,
                  description: valid.description ?? "",
                  status: "open",
                  tags: unique(valid.tags ?? []),
                  assignee: valid.assignee,
                  dependsOn: unique(valid.dependsOn ?? []),
                  comments: [],
                  group: target.group,
                  extra: valid.extra ?? {},
                }

                yield* ensureAcyclic([...allTasks(snapshot), task])
                const lines = yield* itemLinesFor(files, snapshot.todo.config, task)

                yield* writeTodo(insertItem(snapshot.todo, target.group, target.index, lines))

                return task
              }),
            ),
          ),
        ),

      update: (id, patch) =>
        validate(TaskPatch, patch).pipe(
          Effect.flatMap((valid) =>
            mutate((snapshot) =>
              Effect.gen(function* () {
                const updated = applyPatch(yield* findTask(snapshot, id), valid)

                yield* ensureAcyclic(
                  allTasks(snapshot).map((task) => (task.id === id ? updated : task)),
                )
                const done = snapshot.done.find((candidate) => candidate.id === id)

                if (done !== undefined) {
                  yield* files.write(
                    done.path,
                    yield* editTaskFile(done.path, done.source, changesOf(valid)),
                  )

                  return updated
                }

                const entry = snapshot.entries.find((candidate) => candidate.id === id)

                if (entry === undefined) return yield* new TaskNotFound({ id })

                const { item } = entry

                if (!item.linked) {
                  const lines = yield* itemLinesFor(files, snapshot.todo.config, updated)

                  yield* writeTodo(replaceItem(snapshot.todo, item, lines))
                } else if (item.path !== undefined) {
                  const edited =
                    entry.source === undefined
                      ? formatTaskFile(taskFileFor(updated))
                      : yield* editTaskFile(item.path, entry.source, changesOf(valid))

                  yield* files.write(item.path, edited)

                  if (updated.title !== item.title) {
                    yield* writeTodo(setItemHead(snapshot.todo, item, id, updated.title))
                  }
                }

                return updated
              }),
            ),
          ),
        ),

      move: (id, placement) =>
        validate(Placement, placement).pipe(
          Effect.flatMap((where) =>
            mutate((snapshot) =>
              Effect.gen(function* () {
                const entry = yield* findOpen(snapshot, id, "move")

                if (where.before === id || where.after === id) {
                  return yield* new ValidationError({
                    issues: [`task ${id} cannot be placed next to itself`],
                  })
                }

                const { item } = entry
                const rest = parseTodoFile(removeItem(snapshot.todo, item))
                const target = yield* resolve(rest, where)
                const task: Task = { ...entryTask(entry), group: target.group }
                let lines = snapshot.todo.text.lines.slice(item.start, item.end)
                const { tasksDir } = snapshot.todo.config

                if (
                  target.group !== entry.section.name &&
                  item.linked &&
                  item.path !== undefined &&
                  dirname(item.path) === groupDir(tasksDir, entry.section.name)
                ) {
                  const path = joinPath(groupDir(tasksDir, target.group), basename(item.path))

                  const body =
                    entry.source === undefined
                      ? undefined
                      : yield* rebaseTaskLinks(files, item.path, path, entry.source)

                  yield* files.move(item.path, path)

                  if (body !== undefined && body !== entry.source) yield* files.write(path, body)

                  lines = linkedItemFor(task, path)
                }

                yield* writeTodo(insertItem(rest, target.group, target.index, lines))

                return task
              }),
            ),
          ),
        ),

      complete: (id) =>
        mutate((snapshot) =>
          findOpen(snapshot, id, "complete").pipe(
            Effect.flatMap((entry) => completeEntry(files, snapshot, entry)),
          ),
        ),

      cancel: (id, reason) =>
        reason.trim() === ""
          ? new ValidationError({ issues: [`cancelling task ${id} needs a reason`] })
          : mutate((snapshot) =>
              findOpen(snapshot, id, "cancel").pipe(
                Effect.flatMap((entry) => cancelEntry(files, snapshot, entry, reason)),
              ),
            ),

      reopen: (id) =>
        mutate((snapshot) =>
          Effect.gen(function* () {
            const done = snapshot.done.find((candidate) => candidate.id === id)

            if (done === undefined) {
              return yield* Effect.fail(
                snapshot.entries.some((entry) => entry.id === id)
                  ? new InvalidTransition({ id, status: "open", operation: "reopen" })
                  : new TaskNotFound({ id }),
              )
            }

            const task = doneTask(done)
            const section = snapshot.todo.sections.find(
              (candidate) => candidate.name !== undefined && candidate.name === task.group,
            )

            const group = section?.name
            const reopened: Task = {
              ...task,
              status: "open",
              completedAt: undefined,
              outcome: undefined,
              cancelledReason: undefined,
              group,
            }

            const path = taskPath(snapshot.todo.config.tasksDir, group, id, reopened.title)
            // The done file is the commit point, so it is deleted last (spec §2.10).
            const end = (section ?? snapshot.todo.sections[0])?.items.length ?? 0

            const text = yield* rebaseTaskLinks(
              files,
              done.path,
              path,
              yield* editTaskFile(done.path, done.source, {
                group: null,
                completedAt: null,
                outcome: null,
                cancelledReason: null,
              }),
              undefined,
              true,
            )

            yield* writeTodo(insertItem(snapshot.todo, group, end, linkedItemFor(reopened, path)))
            yield* files.write(path, text)
            yield* files.remove(done.path)

            const body = parseTaskFile(text, path)

            return { ...reopened, description: body.description, comments: body.comments }
          }),
        ),

      remove: (id) =>
        mutate((snapshot) =>
          Effect.gen(function* () {
            const entry = snapshot.entries.find((candidate) => candidate.id === id)

            if (entry !== undefined) {
              yield* writeTodo(removeItem(snapshot.todo, entry.item))

              if (entry.item.linked && entry.item.path !== undefined) {
                yield* files.remove(entry.item.path)
              }

              return
            }

            const done = snapshot.done.find((candidate) => candidate.id === id)

            if (done === undefined) return yield* new TaskNotFound({ id })

            yield* files.remove(done.path)
          }),
        ),

      renameGroup: (from, to) =>
        mutate((snapshot) =>
          Effect.gen(function* () {
            const section = snapshot.todo.sections.find(
              (candidate) => candidate.name !== undefined && candidate.name === from,
            )

            if (section === undefined) return yield* new GroupNotFound({ name: from })

            const name = yield* validate(Label, to)

            if (name === from) return

            const taken = snapshot.todo.sections.some(
              (other) =>
                other !== section &&
                other.name !== undefined &&
                (other.name === name || groupSlug(other.name) === groupSlug(name)),
            )

            if (taken) {
              return yield* new ValidationError({ issues: [`group ${name} already exists`] })
            }

            const { tasksDir } = snapshot.todo.config
            const oldDir = groupDir(tasksDir, from)
            const newDir = groupDir(tasksDir, name)
            let text = renameSection(snapshot.todo, from, name)

            if (oldDir !== newDir && (yield* files.exists(oldDir))) {
              const moveWhole = !(yield* files.exists(newDir))

              const inside = (candidate: string) => candidate.startsWith(`${oldDir}/`)
              const newPathOf = (candidate: string) =>
                `${newDir}/${candidate.slice(oldDir.length + 1)}`

              const moving = new Set(
                snapshot.entries.flatMap(({ item }) =>
                  item.path !== undefined && inside(item.path) ? [item.path] : [],
                ),
              )

              const relocate = (candidate: string) =>
                moveWhole && candidate === oldDir
                  ? newDir
                  : inside(candidate) && (moveWhole || moving.has(candidate))
                    ? newPathOf(candidate)
                    : candidate

              const rebased = new Map<string, string>()

              for (const { item, source } of snapshot.entries) {
                if (item.path === undefined || source === undefined || !inside(item.path)) continue

                const body = yield* rebaseTaskLinks(
                  files,
                  item.path,
                  newPathOf(item.path),
                  source,
                  relocate,
                )

                if (body !== source) rebased.set(newPathOf(item.path), body)
              }

              if (moveWhole) yield* files.move(oldDir, newDir)

              while (true) {
                const todo = parseTodoFile(text)
                const item = allItems(todo).find((candidate) =>
                  candidate.path?.startsWith(`${oldDir}/`),
                )

                if (item?.path === undefined || item.id === undefined) break

                const path = `${newDir}/${item.path.slice(oldDir.length + 1)}`

                if (!moveWhole) yield* files.move(item.path, path)

                const body = rebased.get(path)

                if (body !== undefined) yield* files.write(path, body)

                text = replaceItem(
                  todo,
                  item,
                  formatLinkedItem({ id: item.id, title: item.title, path }),
                )
              }
            }

            yield* writeTodo(text)
          }),
        ),

      comment: (id, input) =>
        Effect.gen(function* () {
          const valid = yield* validate(CommentInput, input)

          if (hasUnescapedHeading(valid.body)) {
            return yield* new ValidationError({
              issues: ["comment body must not contain unescaped headings"],
            })
          }

          return yield* mutate((snapshot) =>
            Effect.gen(function* () {
              const task = yield* findTask(snapshot, id)
              const comment: Comment = {
                author: valid.author,
                body: valid.body,
                at: yield* DateTime.now,
              }

              const done = snapshot.done.find((candidate) => candidate.id === id)
              const entry = snapshot.entries.find((candidate) => candidate.id === id)

              if (done !== undefined) {
                yield* files.write(done.path, prependComment(done.source, comment))
              } else if (
                entry?.item.linked &&
                entry.item.path !== undefined &&
                entry.source !== undefined
              ) {
                yield* files.write(entry.item.path, prependComment(entry.source, comment))
              } else if (entry !== undefined) {
                // An inline task, or a link to a missing file: (re)write the file with the comment.
                const withComment: Task = { ...task, comments: [comment, ...task.comments] }
                const path = entry.item.linked ? entry.item.path : undefined
                const lines = yield* itemLinesFor(files, snapshot.todo.config, withComment, path)

                if (!entry.item.linked) {
                  yield* writeTodo(replaceItem(snapshot.todo, entry.item, lines))
                }
              }

              return comment
            }),
          )
        }),

      promote: (id) =>
        mutate((snapshot) =>
          Effect.gen(function* () {
            const task = yield* findTask(snapshot, id)
            // A linked item already has its file, and a done task lives in its
            // done file: either way there is nothing left to promote (§2.9).
            const entry = snapshot.entries.find((candidate) => candidate.id === id)

            if (entry === undefined || entry.item.linked) return task

            const path = taskPath(snapshot.todo.config.tasksDir, task.group, task.id, task.title)
            const lines = yield* itemLinesFor(files, snapshot.todo.config, task, path)

            yield* writeTodo(replaceItem(snapshot.todo, entry.item, lines))

            return task
          }),
        ),

      diagnostics: () => Effect.map(read, (snapshot) => snapshot.diagnostics),
    })
  })

/** A `TodoStore` over the list at `options.root`. */
export const layer = (
  options: Options,
): Layer.Layer<TodoStore, never, FileSystem.FileSystem | Path.Path> =>
  Layer.effect(
    TodoStore,
    Effect.gen(function* () {
      const files = yield* makeFiles(options.root)
      const parser = yield* makeParser(options.root, options.cacheDir)

      return yield* makeStore(files, parser, options)
    }),
  )

/** Normalizes the list at `root` on request, holding the lock (spec §2.11). Backs `todo fmt`. */
export const normalize = (
  root: string,
  lock?: Partial<LockOptions>,
): Effect.Effect<NormalizeReport, StoreError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const files = yield* makeFiles(root)
    const parser = yield* makeParser(root, undefined)
    const withLock = yield* makeLock(root, lock)

    return yield* withLock(normalizeList(files, parser))
  })
